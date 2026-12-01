// Stripe webhook: POST /api/webhooks/stripe. Order is the security contract:
//   1. billing off -> 404 (the endpoint does not exist); no webhook secret -> 503 (fail closed)
//   2. size cap (1 MB)  3. signature over the RAW body with the official SDK (stripe.webhooks.constructEvent, default
//   tolerance)  4. idempotency (one row per event id)  5. apply (lib/billing/webhook.ts); a failure releases the id and
//   answers 500 so Stripe retries.
// Logs carry the event id, its type and short codes only: never amounts, e-mails, names or tax data.
import { getData } from "@/lib/data";
import { billingEnabled, errorCode, getStripe, STRIPE_API_VERSION, webhookSecret } from "@/lib/billing/stripe";
import { applyStripeEvent, STRIPE_EVENT_TYPES } from "@/lib/billing/webhook";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 1_000_000;
const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function POST(req: Request) {
  if (!billingEnabled()) return json(404, { error: "not_found" });
  const secret = webhookSecret();
  if (!secret) {
    console.error("[stripe webhook] STRIPE_WEBHOOK_SECRET is not set: rejecting");
    return json(503, { error: "not_configured" });
  }
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return json(413, { error: "payload_too_large" });
  const raw = await req.text(); // RAW body: the signature is computed over these exact bytes
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return json(413, { error: "payload_too_large" });

  const signature = req.headers.get("stripe-signature");
  if (!signature) return json(400, { error: "missing_signature" });
  let event;
  try {
    event = getStripe().webhooks.constructEvent(raw, signature, secret);
  } catch {
    console.warn("[stripe webhook] rejected: signature_invalid");
    return json(400, { error: "invalid_signature" });
  }

  if (!(STRIPE_EVENT_TYPES as readonly string[]).includes(event.type)) return json(200, { received: true });
  // The state is read from Stripe with our pinned API version, so the endpoint's version only matters for the payload ids we use.
  if (event.api_version && event.api_version !== STRIPE_API_VERSION) console.warn(`[stripe webhook] event=${event.id} api_version_mismatch`);
  const data = getData();
  try {
    const claim = await data.billing.claimEvent(event.id, event.type);
    if (claim === "duplicate") return json(200, { received: true, duplicate: true });
    if (claim === "processing") return json(409, { error: "processing" }); // another delivery is on it: Stripe retries later
  } catch (e) {
    console.error(`[stripe webhook] event=${event.id} type=${event.type} claim_failed=${errorCode(e)}`);
    return json(500, { error: "failed" });
  }
  try {
    const out = await applyStripeEvent(event);
    await data.billing.completeEvent(event.id);
    const log = out.code === "livemode_mismatch" ? console.warn : console.info;
    log(`[stripe webhook] event=${event.id} type=${event.type} ${out.applied ? "applied" : "ignored"}=${out.code}`);
    return json(200, { received: true });
  } catch (e) {
    console.error(`[stripe webhook] event=${event.id} type=${event.type} failed=${errorCode(e)}`);
    // Stripe retries and the event is processed again. If the release itself fails the row stays "processing" and can be
    // claimed again after 5 minutes, so the event is never lost.
    await data.billing.releaseEvent(event.id).catch(() => undefined);
    return json(500, { error: "failed" });
  }
}
