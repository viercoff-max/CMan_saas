// Applies a VERIFIED Stripe event to our data (the route handler verifies the signature first and claims the event id).
//
// An event is only a TRIGGER: for every subscription-related event we ask Stripe for the subscription's CURRENT state
// (subscriptions.retrieve) and apply that. This removes any dependence on event order and on the API version of the
// webhook endpoint's payload. The write is a compare-and-set on the START time of the retrieval (billing.applySync): a
// slower, older read can never overwrite a newer one, and the business's plan is derived only from a successful write.
//
// Tenant mapping: the business is found by OUR stored stripe_customer_id (billing.findTenantByCustomer), never by the
// tenant id written in metadata or client_reference_id (those are only cross-checked). An unknown customer changes nothing.
// Logs and audit rows carry event ids, types and short codes only (never amounts, e-mails or tax data).
import type Stripe from "stripe";
import { getData } from "../data";
import { DataConflictError } from "../data/errors";
import { planPatch } from "../data/rules";
import type { DataStore, TenantPlan } from "../data/types";
import { businessProductId, errorCode, getStripe, pastDueGraceDays, proPriceId, stripeMode } from "./stripe";
import { decideSubscription, graceExpired, planOfSnapshot, snapshotFromSubscription } from "./sync";

export const BILLING_AUDIT_ACTOR = "stripe";
export const STRIPE_EVENT_TYPES = [
  "checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
  "invoice.payment_failed", "invoice.paid",
] as const;

export type EventOutcome = { applied: true; code: string } | { applied: false; code: string };
const ignored = (code: string): EventOutcome => ({ applied: false, code });
const done = (code: string): EventOutcome => ({ applied: true, code });

const idOf = (v: unknown): string | null => {
  if (typeof v === "string") return v || null;
  const id = (v as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id ? id : null;
};

/**
 * Sets the business's plan, its monthly UIA and its token guard. Going to a paid plan: each = max(current, the plan's),
 * also when the plan name is unchanged (a value that was lowered or never raised is brought up). Going to free: the free
 * values. Returns "from>to" when something changed, else null. Used by every billing provider.
 */
export async function applyPlan(data: DataStore, tenantId: string, target: TenantPlan): Promise<string | null> {
  const t = await data.tenants.get(tenantId);
  if (!t || t.status === "deleted") return null;
  const p = planPatch(target, data.backend);
  if (target === "free") {
    if (t.plan === "free") return null;
    await data.platform.updateTenant(tenantId, p);
    return `${t.plan}>free`;
  }
  const cap = Math.max(t.aiMonthlyTokenCap, p.aiMonthlyTokenCap);
  const uia = Math.max(t.aiMonthlyUia, p.aiMonthlyUia);
  if (t.plan === target && cap === t.aiMonthlyTokenCap && uia === t.aiMonthlyUia) return null;
  await data.platform.updateTenant(tenantId, { plan: target, aiMonthlyTokenCap: cap, aiMonthlyUia: uia });
  return `${t.plan}>${target}`;
}

/**
 * Cheap check (no cron): a past_due subscription whose grace period ran out loses the paid plan. Call it where the panel
 * already reads the billing row. Idempotent; returns true when it downgraded the business.
 */
export async function enforcePastDueGrace(tenantId: string, now = new Date()): Promise<boolean> {
  const data = getData();
  const row = await data.billing.get(tenantId);
  if (row?.status !== "past_due" || !graceExpired(row.pastDueSince, now, pastDueGraceDays())) return false;
  const change = await applyPlan(data, tenantId, "free");
  if (change) await data.audit.log(tenantId, BILLING_AUDIT_ACTOR, "billing.subscription", `status=past_due;plan=${change}`).catch(() => undefined);
  return !!change;
}

/** Retrieves the subscription from Stripe and applies its current state to the business that owns its customer. */
async function syncSubscription(subscriptionId: string, opts: { deletedPayload?: Stripe.Subscription; deleted?: boolean }): Promise<EventOutcome> {
  const data = getData();
  const startedAt = new Date(); // BEFORE the read: a read that starts later is at least as new
  let sub: Stripe.Subscription;
  try {
    sub = await getStripe().subscriptions.retrieve(subscriptionId);
  } catch (e) {
    if (errorCode(e) !== "resource_missing") throw e; // a real failure: the route answers 500 and Stripe retries
    if (!opts.deleted || !opts.deletedPayload) return ignored("subscription_missing");
    sub = opts.deletedPayload; // gone at Stripe: the deletion event's own payload is all there is
  }
  const snap = snapshotFromSubscription(sub);
  if (!snap) return ignored("malformed_subscription");
  const tenantId = await data.billing.findTenantByCustomer(snap.customerId);
  if (!tenantId) return ignored("unknown_customer");
  const row = await data.billing.get(tenantId);
  if (!row) return ignored("no_billing_row");
  if (snap.livemode !== null && row.livemode !== null && snap.livemode !== row.livemode) return ignored("livemode_mismatch");
  // The end of an OLD subscription must not cancel the one the business has now (e.g. it cancelled and re-subscribed).
  const ending = !!opts.deleted || snap.status === "canceled" || snap.status === "unpaid" || snap.status === "incomplete_expired";
  if (ending && row.stripeSubscriptionId && row.stripeSubscriptionId !== snap.subscriptionId) return ignored("other_subscription");
  const ownsOffer = !!snap.priceId && (await data.billing.hasOfferPrice(tenantId, snap.priceId));
  const plan = planOfSnapshot(snap, { proPriceId: proPriceId(), businessProductId: businessProductId(), ownsOfferPrice: ownsOffer });
  const d = decideSubscription(snap, plan, startedAt, { deleted: opts.deleted, prevPastDueSince: row.status === "past_due" ? row.pastDueSince : null, graceDays: pastDueGraceDays() });
  let result;
  try {
    result = await data.billing.applySync(tenantId, d.patch, startedAt.toISOString());
  } catch (e) {
    if (e instanceof DataConflictError) return ignored("subscription_conflict"); // that subscription belongs to another business
    throw e;
  }
  if (result !== "applied") return ignored(result === "stale" ? "stale_sync" : "no_billing_row"); // never derive a plan from a write that did not happen
  let planChange: string | null = null;
  if (d.tenantPlan) planChange = await applyPlan(data, tenantId, d.tenantPlan);
  if (d.acceptOfferPrice) await data.billing.acceptOffer(tenantId, d.acceptOfferPrice);
  if (planChange || row.status !== d.patch.status) {
    await data.audit.log(tenantId, BILLING_AUDIT_ACTOR, "billing.subscription", `status=${d.patch.status}${planChange ? `;plan=${planChange}` : ""}`).catch(() => undefined);
  }
  return done(opts.deleted ? "subscription_deleted" : "subscription_synced");
}

/** Throws on a real failure (the route then answers 500 so Stripe retries); returns a code otherwise. */
export async function applyStripeEvent(event: Stripe.Event): Promise<EventOutcome> {
  // Test events on a live key (or the reverse) must never touch real customers.
  const mode = stripeMode();
  if (mode && event.livemode !== (mode === "live")) return ignored("livemode_mismatch");
  const data = getData();
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const o = event.data.object;
      const customerId = idOf(o.customer), subId = idOf(o.id);
      if (!customerId || !subId) return ignored("malformed_subscription");
      if (!(await data.billing.findTenantByCustomer(customerId))) return ignored("unknown_customer"); // no need to ask Stripe
      const deleted = event.type === "customer.subscription.deleted";
      return syncSubscription(subId, { deleted, deletedPayload: deleted ? o : undefined });
    }
    case "checkout.session.completed": {
      const s = event.data.object;
      if (s.mode !== "subscription") return ignored("not_subscription");
      const customerId = idOf(s.customer), subId = idOf(s.subscription);
      if (!customerId || !subId) return ignored("malformed_session");
      const tenantId = await data.billing.findTenantByCustomer(customerId);
      if (!tenantId) return ignored("unknown_customer");
      // Cross-check only: the reference we put on the session must agree with the customer's business.
      if (s.client_reference_id && s.client_reference_id !== tenantId) return ignored("reference_mismatch");
      return syncSubscription(subId, {});
    }
    case "invoice.payment_failed":
    case "invoice.paid": {
      const inv = event.data.object;
      const customerId = idOf(inv.customer), subId = idOf(inv.parent?.subscription_details?.subscription);
      if (!customerId) return ignored("malformed_invoice");
      if (!subId) return ignored("no_subscription");
      if (!(await data.billing.findTenantByCustomer(customerId))) return ignored("unknown_customer");
      return syncSubscription(subId, {});
    }
    default: return ignored("unhandled_type");
  }
}
