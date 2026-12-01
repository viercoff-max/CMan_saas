// Owner-side billing flows: subscribe (Stripe Checkout) and manage payment (Stripe Customer Portal). SERVER ONLY.
// Only the business OWNER may start either. No card data ever touches this app: Checkout and the Portal collect and
// store it at Stripe. The price comes from the server (the Pro price id, or this business's OWN open quote): nothing
// the browser sends can pick a price. Errors are short codes; Stripe's messages are never shown or logged.
import { getData } from "../data";
import { hasLiveSubscription } from "../data/rules";
import type { BillingPlan } from "../data/types";
import { billingEnabled, errorCode, getStripe, proPriceId } from "./stripe";

export interface BillingActor { tenantId: string; userId: string; email: string; role: string; locale: "es" | "en" }
export type StartError = "not_configured" | "forbidden" | "no_offer" | "no_customer" | "failed";
export type StartResult = { ok: true; url: string } | { ok: false; error: StartError };
const fail = (error: StartError): StartResult => ({ ok: false, error });

/** Stripe Customer Portal: change card, see receipts, cancel. `baseUrl` = PUBLIC_URL (return page = /billing). */
export async function openPortal(a: BillingActor, baseUrl: string): Promise<StartResult> {
  if (!billingEnabled()) return fail("not_configured");
  if (a.role !== "owner") return fail("forbidden");
  const row = await getData().billing.get(a.tenantId);
  if (!row?.stripeCustomerId) return fail("no_customer");
  try {
    const s = await getStripe().billingPortal.sessions.create({ customer: row.stripeCustomerId, return_url: `${baseUrl}/billing` });
    return s.url ? { ok: true, url: s.url } : fail("failed");
  } catch (e) {
    console.error(`[billing] portal failed: ${errorCode(e)}`);
    return fail("failed");
  }
}

/** The business's Stripe customer id: the stored one, or a new customer (tenant id in metadata, for our own reference only). */
async function ensureCustomer(a: BillingActor, existing: string | null | undefined): Promise<string> {
  if (existing) return existing;
  const data = getData();
  const tenant = await data.tenants.get(a.tenantId);
  const customer = await getStripe().customers.create(
    { email: a.email || undefined, name: tenant?.name || undefined, metadata: { tenant_id: a.tenantId } },
    { idempotencyKey: `momentia-customer-${a.tenantId}` },
  );
  return data.billing.ensureCustomer(a.tenantId, customer.id);
}

/**
 * Starts Checkout for a monthly subscription. A business that already has a live subscription gets the Portal instead
 * (never a second subscription). Pro uses STRIPE_PRO_PRICE_ID; Negocio uses THIS business's open quote.
 */
export async function startCheckout(a: BillingActor, plan: BillingPlan, baseUrl: string): Promise<StartResult> {
  if (!billingEnabled()) return fail("not_configured");
  if (a.role !== "owner") return fail("forbidden");
  const data = getData();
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
  try {
    const customer = await ensureCustomer(a, row?.stripeCustomerId);
    const session = await getStripe().checkout.sessions.create({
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
    });
    return session.url ? { ok: true, url: session.url } : fail("failed");
  } catch (e) {
    console.error(`[billing] checkout failed: ${errorCode(e)}`);
    return fail("failed");
  }
}
