// Pure subscription-state logic (no I/O): turns a Stripe subscription (always the one just RETRIEVED from Stripe, never
// an event payload) into what we store and which plan the business gets. Everything that can go wrong lives here so it
// is unit-tested without Stripe or a database. No amounts, e-mails or tax data are ever logged from here.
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
  /** When it ends: the set cancel_at date, or the period end when it cancels at the period end. null = it renews. */
  cancelAt: string | null;
  livemode: boolean | null;
}

const idOf = (v: unknown): string | null => {
  if (typeof v === "string") return v || null;
  const id = (v as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id ? id : null;
};
const isoOfSec = (n: unknown): string | null => (typeof n === "number" && n > 0 ? new Date(n * 1000).toISOString() : null);

/** null = the object is not a usable subscription (no id / customer / known status): the event is ignored. */
export function snapshotFromSubscription(sub: Stripe.Subscription): SubscriptionSnapshot | null {
  const subscriptionId = idOf(sub?.id), customerId = idOf(sub?.customer);
  if (!subscriptionId || !customerId || !isSubscriptionStatus(sub.status)) return null;
  const item = sub.items?.data?.[0];
  const price = item?.price;
  // In this API version the billing period lives on the subscription item; the newest item end wins.
  const ends = (sub.items?.data ?? []).map((i) => i.current_period_end).filter((n): n is number => typeof n === "number" && n > 0);
  const currentPeriodEnd = ends.length ? isoOfSec(Math.max(...ends)) : null;
  const cancelAt = isoOfSec(sub.cancel_at);
  return {
    subscriptionId, customerId, status: sub.status,
    priceId: idOf(price), productId: idOf(price?.product),
    amount: typeof price?.unit_amount === "number" && price.unit_amount >= 0 ? Math.floor(price.unit_amount) : null,
    currency: typeof price?.currency === "string" && /^[A-Za-z]{3}$/.test(price.currency) ? price.currency.toLowerCase() : null,
    currentPeriodEnd,
    // "Cancel at the end of the period" and "cancel on a set date" both mean it will not renew.
    cancelAtPeriodEnd: sub.cancel_at_period_end === true || cancelAt !== null,
    cancelAt: cancelAt ?? (sub.cancel_at_period_end === true ? currentPeriodEnd : null),
    livemode: typeof (sub as { livemode?: unknown }).livemode === "boolean" ? (sub as { livemode: boolean }).livemode : null,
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

const DAY_MS = 86_400_000;
/** A past_due subscription keeps its plan for `graceDays` from the first time we saw it past_due (Stripe retries meanwhile). */
export function graceExpired(pastDueSince: string | null, now: Date, graceDays: number): boolean {
  if (!pastDueSince) return false;
  const since = Date.parse(pastDueSince);
  return Number.isFinite(since) && now.getTime() >= since + graceDays * DAY_MS;
}

/**
 * The plan a business should have for a subscription status:
 *  - active / trialing: the subscription's plan;
 *  - past_due: the same during the grace period, then the free plan;
 *  - canceled / unpaid / incomplete_expired / paused: the free plan (data is never deleted);
 *  - incomplete (or an unknown plan): null = leave the business's plan as it is.
 */
export function tenantPlanFor(status: SubscriptionStatus, plan: BillingPlan | null, pastDueGraceExpired = false): TenantPlan | null {
  switch (status) {
    case "active": case "trialing": return plan;
    case "past_due": return pastDueGraceExpired ? "free" : plan;
    case "canceled": case "unpaid": case "incomplete_expired": case "paused": return "free";
    default: return null;
  }
}

export interface SubscriptionDecision {
  patch: BillingPatch;
  /** null = do not touch the business's plan. */
  tenantPlan: TenantPlan | null;
  /** The quote price to mark as accepted (only when the subscription is live on a quoted price). */
  acceptOfferPrice: string | null;
}

/**
 * `prevPastDueSince` is what we stored before (to keep the first-seen time while it stays past_due); `deleted` forces the
 * status to canceled even if the payload still says otherwise.
 */
export function decideSubscription(s: SubscriptionSnapshot, plan: BillingPlan | null, now: Date, opts: { deleted?: boolean; prevPastDueSince?: string | null; graceDays?: number } = {}): SubscriptionDecision {
  const status: SubscriptionStatus = opts.deleted ? "canceled" : s.status;
  const pastDueSince = status === "past_due" ? (opts.prevPastDueSince ?? now.toISOString()) : null;
  const expired = status === "past_due" && graceExpired(pastDueSince, now, opts.graceDays ?? 14);
  return {
    patch: {
      stripeSubscriptionId: s.subscriptionId, status, priceId: s.priceId, amount: s.amount, currency: s.currency,
      currentPeriodEnd: s.currentPeriodEnd, cancelAtPeriodEnd: opts.deleted ? false : s.cancelAtPeriodEnd, cancelAt: opts.deleted ? null : s.cancelAt,
      pastDueSince, ...(s.livemode !== null ? { livemode: s.livemode } : {}),
      // Keep the last known plan when the price is unrecognised (undefined = leave as is).
      ...(plan ? { plan } : {}),
    },
    tenantPlan: tenantPlanFor(status, plan, expired),
    acceptOfferPrice: (status === "active" || status === "trialing") && plan === "business" ? s.priceId : null,
  };
}
