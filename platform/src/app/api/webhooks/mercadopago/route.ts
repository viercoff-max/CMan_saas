// Mercado Pago webhook: POST /api/webhooks/mercadopago. Order is the security contract:
//   1. Mercado Pago billing off -> 404; no MP_WEBHOOK_SECRET -> 503 (fail closed)
//   2. size cap (64 KB)  3. x-signature (HMAC-SHA256 over "id:<data.id>;request-id:<x-request-id>;ts:<ts>;", constant
//   time) -> 401 when invalid  4. the resource is READ again from Mercado Pago with our token (the body is never
//   trusted) and applied only to the business that owns OUR stored id (lib/billing/mp-flows.ts). Applying is
//   idempotent, so a repeated notification is harmless. A failure answers 500 so Mercado Pago retries.
// Logs carry the topic and short codes only: never amounts, e-mails, names or payer data.
import { mpEnabled, mpErrorCode, mpSignatureDiag, mpWebhookSecret, verifyMpSignature } from "@/lib/billing/mercadopago";
import { handleAuthorizedPayment, handlePayment, syncPreapproval } from "@/lib/billing/mp-flows";
import { MP_ID_RE } from "@/lib/data/rules";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;
const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function POST(req: Request) {
  if (!mpEnabled()) return json(404, { error: "not_found" });
  const secret = mpWebhookSecret();
  if (!secret) {
    console.error("[mercadopago webhook] MP_WEBHOOK_SECRET is not set: rejecting");
    return json(503, { error: "not_configured" });
  }
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return json(413, { error: "payload_too_large" });
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return json(413, { error: "payload_too_large" });

  const url = new URL(req.url);
  let body: { type?: unknown; topic?: unknown; data?: { id?: unknown } } = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { return json(400, { error: "invalid_body" }); }
  // Mercado Pago signs the data.id of the query string; the body must name the same resource.
  const qId = url.searchParams.get("data.id");
  const bId = body?.data?.id == null ? null : String(body.data.id);
  const dataId = qId ?? bId;
  if (qId && bId && qId !== bId) return json(400, { error: "id_mismatch" });
  if (!verifyMpSignature({ signature: req.headers.get("x-signature"), requestId: req.headers.get("x-request-id"), dataId, secret })) {
    const diag = mpSignatureDiag({
      signature: req.headers.get("x-signature"), requestId: req.headers.get("x-request-id"), queryDataId: qId, bodyDataId: bId,
      queryId: url.searchParams.get("id"), secret, sourceNews: url.searchParams.get("source_news"),
      topic: String(body?.type ?? url.searchParams.get("type") ?? url.searchParams.get("topic") ?? body?.topic ?? ""),
    });
    console.warn(`[mercadopago webhook] rejected: signature_invalid ${diag}`); // codes only: no secret, id or payer data
    return json(401, { error: "invalid_signature" });
  }
  const topic = String(body?.type ?? url.searchParams.get("type") ?? body?.topic ?? "");
  if (!dataId || !MP_ID_RE.test(dataId)) return json(200, { received: true });
  try {
    const out = topic === "subscription_preapproval" ? await syncPreapproval(dataId)
      : topic === "subscription_authorized_payment" ? await handleAuthorizedPayment(dataId)
      : topic === "payment" ? await handlePayment(dataId)
      : null;
    if (out) console.info(`[mercadopago webhook] topic=${topic} ${out.applied ? "applied" : "ignored"}=${out.code}`);
    return json(200, { received: true });
  } catch (e) {
    console.error(`[mercadopago webhook] topic=${topic.slice(0, 40)} failed=${mpErrorCode(e)}`);
    return json(500, { error: "failed" });
  }
}
