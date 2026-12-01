// Pure subscription-state logic (no I/O): turns a Stripe subscription into what we store and which plan the business
// gets. Everything that can go wrong lives here so it is unit-tested without Stripe or a database.
// No amounts, e-mails or tax data are ever logged from here (it does not log at all).
import type Stripe from "stripe";
import { isSubscriptionStatus } from "../data/rules";
import type { BillingPatch, BillingPlan, SubscriptionStatus, TenantPlan } from "../data/types";

/** The fields of a Stripe subscription we use, already validated and flattened. */
export interface SubscriptionSnapshot {
  subscriptionId: string;
  customerId: string;
  status: SubscriptionStatus;
  priceId: string | null;
  productId: string | null;
  /** Smallest currency unit. */
  amount: number | null;
  currency: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
}

const idOf = (v: unknown): string | null => {
  if (typeof v === "string") return v || null;
  const id = (v as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id ? id : null;
};

/** null = the object is not a usable subscription (no id / customer / known status): the event is ignored. */
export function snapshotFromSubscription(sub: Stripe.Subscription): SubscriptionSnapshot | null {
  const subscriptionId = idOf(sub?.id), customerId = idOf(sub?.customer);
  if (!subscriptionId || !customerId || !isSubscriptionStatus(sub.status)) return null;
  const item = sub.items?.data?.[0];
  const price = item?.price;
  // In this API version the billing period lives on the subscription item; the newest item end wins.
  const ends = (sub.items?.data ?? []).map((i) => i.current_period_end).filter((n): n is number => typeof n === "number" && n > 0);
  const end = ends.length ? Math.max(...ends) : null;
  return {
    subscriptionId, customerId, status: sub.status,
    priceId: idOf(price), productId: idOf(price?.product),
    amount: typeof price?.unit_amount === "number" && price.unit_amount >= 0 ? Math.floor(price.unit_amount) : null,
    currency: typeof price?.currency === "string" && /^[A-Za-z]{3}$/.test(price.currency) ? price.currency.toLowerCase() : null,
    currentPeriodEnd: end ? new Date(end * 1000).toISOString() : null,
    // "Cancel at the end of the period" and "cancel on a set date" both mean it will not renew.
    cancelAtPeriodEnd: sub.cancel_at_period_end === true || (typeof sub.cancel_at === "number" && sub.cancel_at > 0),
  };
}

export interface PlanContext {
  proPriceId: string;
  businessProductId: string;
  /** This business owns a quote (open or accepted) with the subscription's price. Looked up per tenant, never global. */
  ownsOfferPrice: boolean;
}

/**
 * Which paid plan the subscription is: Pro when it is the Pro price, Negocio when it is a quote of THIS business or a
 * price of the Negocio product. null = a price we do not recognise (the status is still recorded, the plan is not touched).
 */
export function planOfSnapshot(s: Pick<SubscriptionSnapshot, "priceId" | "productId">, ctx: PlanContext): BillingPlan | null {
  if (s.priceId && ctx.proPriceId && s.priceId === ctx.proPriceId) return "pro";
  if (s.priceId && ctx.ownsOfferPrice) return "business";
  if (s.productId && ctx.businessProductId && s.productId === ctx.businessProductId) return "business";
  return null;
}

/**
 * The plan a business should have for a subscription status:
 *  - active / trialing: the subscription's plan; past_due: the same (Stripe retries the payment);
 *  - canceled / unpaid / incomplete_expired: the free plan (data is never deleted);
 *  - incomplete / paused (or an unknown plan): null = leave the business's plan as it is.
 */
export function tenantPlanFor(status: SubscriptionStatus, plan: BillingPlan | null): TenantPlan | null {
  switch (status) {
    case "active": case "trialing": case "past_due": return plan;
    case "canceled": case "unpaid": case "incomplete_expired": return "free";
    default: return null;
  }
}

/** An event older than the state we already applied must not overwrite it (Stripe does not guarantee ordering). */
export function isStaleEvent(storedLastEventAt: string | null, eventCreatedSec: number): boolean {
  if (!storedLastEventAt) return false;
  const stored = Date.parse(storedLastEventAt);
  return Number.isFinite(stored) && eventCreatedSec * 1000 < stored;
}

export interface SubscriptionDecision {
  patch: BillingPatch;
  /** null = do not touch the business's plan. */
  tenantPlan: TenantPlan | null;
  /** The quote price to mark as accepted (only when the subscription is live on a quoted price). */
  acceptOfferPrice: string | null;
}

/** `deleted` forces the status to canceled even if the payload still says otherwise. */
export function decideSubscription(s: SubscriptionSnapshot, plan: BillingPlan | null, eventCreatedSec: number, deleted = false): SubscriptionDecision {
  const status: SubscriptionStatus = deleted ? "canceled" : s.status;
  return {
    patch: {
      stripeSubscriptionId: s.subscriptionId, status, priceId: s.priceId, amount: s.amount, currency: s.currency,
      currentPeriodEnd: s.currentPeriodEnd, cancelAtPeriodEnd: deleted ? false : s.cancelAtPeriodEnd,
      lastEventAt: new Date(eventCreatedSec * 1000).toISOString(),
      // Keep the last known plan when the price is unrecognised (undefined = leave as is).
      ...(plan ? { plan } : {}),
    },
    tenantPlan: tenantPlanFor(status, plan),
    acceptOfferPrice: (status === "active" || status === "trialing") && plan === "business" ? s.priceId : null,
  };
}

/** invoice.payment_failed: a live subscription that could not be charged becomes past_due (never revives a canceled one). */
export function statusAfterPaymentFailed(current: SubscriptionStatus | null): SubscriptionStatus | null {
  return current === "active" || current === "trialing" ? "past_due" : null;
}
/** invoice.paid: a past_due subscription is paid again. */
export function statusAfterInvoicePaid(current: SubscriptionStatus | null): SubscriptionStatus | null {
  return current === "past_due" ? "active" : null;
}
