// Owner-side billing flows: subscribe (Stripe Checkout) and manage payment (Stripe Customer Portal). SERVER ONLY.
// Only the business OWNER may start either. No card data ever touches this app: Checkout and the Portal collect and
// store it at Stripe. The price comes from the server (the Pro price id, or this business's OWN open quote): nothing
// the browser sends can pick a price. Errors are short codes; Stripe's messages are never shown or logged.
//
// Safety rules:
//  - Never a second subscription: before a Checkout session the customer's subscriptions are listed at Stripe; any that
//    is live (active, trialing, past_due, unpaid, incomplete, paused) sends the owner to the Portal instead.
//  - Test keys: the payment flows are refused for everyone but platform admins unless STRIPE_TEST_OPEN=1 (access.ts).
//  - Demo businesses cannot pay.
//  - Return URLs come from PUBLIC_URL (passed in by the caller), never from the request's Host header.
import { getData } from "../data";
import { hasLiveSubscription } from "../data/rules";
import type { BillingPlan } from "../data/types";
import { isDemoBusiness } from "../demo/business";
import { billingVisibleTo } from "./access";
import { billingEnabled, errorCode, getStripe, proPriceId, stripeMode } from "./stripe";

export interface BillingActor { tenantId: string; userId: string; email: string; role: string; locale: "es" | "en" }
export type StartError = "not_configured" | "forbidden" | "no_offer" | "no_customer" | "demo" | "test_mode" | "failed";
export type StartResult = { ok: true; url: string } | { ok: false; error: StartError };
const fail = (error: StartError): StartResult => ({ ok: false, error });

/** A subscription in any of these states already occupies the business's plan: no second one may be created. */
const BLOCKING = new Set(["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]);
const livemode = () => stripeMode() === "live";

/** Common gate of both flows. null = go ahead. */
async function gate(a: BillingActor, baseUrl: string): Promise<StartResult | null> {
  if (!billingEnabled() || !baseUrl) return fail("not_configured");
  if (a.role !== "owner") return fail("forbidden");
  if (!(await billingVisibleTo(a.userId))) return fail("test_mode");
  return null;
}
/** Stripe says the CUSTOMER does not exist (deleted in the dashboard): `param` is "customer". */
const customerMissing = (e: unknown) => errorCode(e) === "resource_missing" && (e as { param?: unknown } | null)?.param === "customer";

/** Stripe Customer Portal: change card, see receipts, cancel. `baseUrl` = PUBLIC_URL (return page = /billing). */
export async function openPortal(a: BillingActor, baseUrl: string): Promise<StartResult> {
  const g = await gate(a, baseUrl);
  if (g) return g;
  const row = await getData().billing.get(a.tenantId);
  if (!row?.stripeCustomerId) return fail("no_customer");
  try {
    const s = await getStripe().billingPortal.sessions.create({ customer: row.stripeCustomerId, return_url: `${baseUrl}/billing` });
    return s.url ? { ok: true, url: s.url } : fail("failed");
  } catch (e) {
    console.error(`[billing] portal failed: ${errorCode(e)}`);
    return fail(customerMissing(e) ? "no_customer" : "failed");
  }
}

async function createCustomer(a: BillingActor, idempotencyKey: string): Promise<string> {
  const tenant = await getData().tenants.get(a.tenantId);
  const customer = await getStripe().customers.create(
    { email: a.email || undefined, name: tenant?.name || undefined, metadata: { tenant_id: a.tenantId } },
    { idempotencyKey },
  );
  return customer.id;
}

/** The business's Stripe customer id: the stored one, or a new customer (tenant id in metadata, for our own reference only). */
async function ensureCustomer(a: BillingActor, existing: string | null | undefined): Promise<string> {
  if (existing) return existing;
  const id = await createCustomer(a, `momentia-customer-${a.tenantId}`);
  return getData().billing.ensureCustomer(a.tenantId, id, livemode());
}

/** The customer was deleted at Stripe: create a new one and point the business at it. */
async function replaceMissingCustomer(a: BillingActor, oldId: string): Promise<string> {
  const id = await createCustomer(a, `momentia-customer-${a.tenantId}-after-${oldId}`);
  if (await getData().billing.replaceCustomer(a.tenantId, oldId, id, livemode())) return id;
  return (await getData().billing.get(a.tenantId))?.stripeCustomerId ?? id; // a concurrent request already replaced it
}

/**
 * Starts Checkout for a monthly subscription. A business that already has a subscription (in our table OR at Stripe)
 * gets the Portal instead. Pro uses STRIPE_PRO_PRICE_ID; Negocio uses THIS business's open quote.
 */
export async function startCheckout(a: BillingActor, plan: BillingPlan, baseUrl: string, now = Date.now()): Promise<StartResult> {
  const g = await gate(a, baseUrl);
  if (g) return g;
  const data = getData();
  if (await isDemoBusiness(a.tenantId).catch(() => false)) return fail("demo");
  const row = await data.billing.get(a.tenantId);
  if (hasLiveSubscription(row?.status)) return openPortal(a, baseUrl);

  let priceId: string;
  if (plan === "pro") {
    priceId = proPriceId();
    if (!priceId) return fail("not_configured");
  } else {
    const offer = await data.billing.openOffer(a.tenantId);
    if (!offer) return fail("no_offer");
    priceId = offer.stripePriceId;
  }

  const attempt = async (customer: string): Promise<StartResult> => {
    const stripe = getStripe();
    // Our table can lag behind Stripe (webhook not landed yet, double click, two tabs): ask Stripe itself.
    const subs = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
    if (subs.data.some((s) => BLOCKING.has(s.status))) return openPortal(a, baseUrl);
    // Same business + plan + price inside a 10-minute window = the same session (a double click opens one Checkout).
    const key = `momentia-checkout-${a.tenantId}-${plan}-${priceId}-${Math.floor(now / 600_000)}`;
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer,
      client_reference_id: a.tenantId,
      line_items: [{ price: priceId, quantity: 1 }],
      subscription_data: { metadata: { tenant_id: a.tenantId } },
      locale: a.locale,
      success_url: `${baseUrl}/billing?checkout=success`,
      cancel_url: `${baseUrl}/billing?checkout=canceled`,
      allow_promotion_codes: true,
      billing_address_collection: "auto",
      customer_update: { name: "auto", address: "auto" },
      tax_id_collection: { enabled: true },
    }, { idempotencyKey: key });
    return session.url ? { ok: true, url: session.url } : fail("failed");
  };

  try {
    const customer = await ensureCustomer(a, row?.stripeCustomerId);
    try {
      return await attempt(customer);
    } catch (e) {
      if (!row?.stripeCustomerId || !customerMissing(e)) throw e;
      return await attempt(await replaceMissingCustomer(a, customer)); // deleted at Stripe: recreate and re-link, once
    }
  } catch (e) {
    console.error(`[billing] checkout failed: ${errorCode(e)}`);
    return fail("failed");
  }
}
