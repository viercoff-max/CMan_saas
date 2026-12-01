// "Negocio" quotes: a platform admin sets a monthly price (MXN, VAT included) for ONE business. This creates a
// recurring monthly price under the Negocio product in Stripe (metadata.tenant_id is for our own reference only; the
// price is tied to the business by our billing_offers row) and stores the offer. SERVER ONLY; the console action
// (lib/platform/console.ts) checks platformAdmins first and writes the audit row.
import { getData } from "../data";
import { DataConflictError, DataValidationError } from "../data/errors";
import { validateOfferAmount } from "../data/rules";
import type { BillingOffer } from "../data/types";
import { billingEnabled, businessProductId, errorCode, getStripe } from "./stripe";

export const OFFER_CURRENCY = "mxn";
export type OfferError = "not_configured" | "not_found" | "invalid" | "exists" | "failed";
export type OfferResult = { ok: true; offer: BillingOffer } | { ok: false; error: OfferError };

/** Pesos as typed by the admin ("499", "499.50", "1,299.00") -> centavos, or null when it is not a valid money amount. */
export function pesosToCents(input: string | number): number | null {
  const raw = typeof input === "number" ? String(input) : String(input).trim().replace(/[\s$,]/g, "");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(raw)) return null;
  const [whole, frac = ""] = raw.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

async function deactivatePrice(priceId: string): Promise<void> {
  try { await getStripe().prices.update(priceId, { active: false }); }
  catch (e) { console.error(`[billing] price not deactivated: ${errorCode(e)}`); }
}

export async function createBusinessOffer(tenantId: string, cents: number, createdBy: string): Promise<OfferResult> {
  if (!billingEnabled() || !businessProductId()) return { ok: false, error: "not_configured" };
  try { validateOfferAmount(cents); } catch { return { ok: false, error: "invalid" }; }
  const data = getData();
  const tenant = await data.tenants.get(tenantId).catch(() => null);
  if (!tenant || tenant.status === "deleted") return { ok: false, error: "not_found" };
  if (await data.billing.openOffer(tenant.id)) return { ok: false, error: "exists" };
  let priceId: string;
  try {
    const price = await getStripe().prices.create({
      currency: OFFER_CURRENCY, unit_amount: cents, recurring: { interval: "month" }, product: businessProductId(),
      tax_behavior: "inclusive", metadata: { tenant_id: tenant.id },
    });
    priceId = price.id;
  } catch (e) {
    console.error(`[billing] offer price not created: ${errorCode(e)}`);
    return { ok: false, error: "failed" };
  }
  try {
    const offer = await data.billing.createOffer(tenant.id, { amount: cents, currency: OFFER_CURRENCY, stripePriceId: priceId, createdBy });
    return { ok: true, offer };
  } catch (e) {
    await deactivatePrice(priceId); // never leave a usable price that no offer points to
    if (e instanceof DataConflictError) return { ok: false, error: "exists" };
    if (e instanceof DataValidationError) return { ok: false, error: "invalid" };
    console.error(`[billing] offer not stored: ${errorCode(e)}`);
    return { ok: false, error: "failed" };
  }
}

export async function cancelBusinessOffer(tenantId: string): Promise<OfferResult> {
  const data = getData();
  let offer: BillingOffer | null;
  try { offer = await data.billing.cancelOffer(tenantId); } catch { return { ok: false, error: "failed" }; }
  if (!offer) return { ok: false, error: "not_found" };
  if (billingEnabled()) await deactivatePrice(offer.stripePriceId); // existing subscriptions on it keep running
  return { ok: true, offer };
}
