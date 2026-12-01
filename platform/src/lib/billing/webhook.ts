// Applies a VERIFIED Stripe event to our data (the route handler verifies the signature first and claims the event id).
// Tenant mapping: the business is found by OUR stored stripe_customer_id (billing.findTenantByCustomer), never by the
// tenant id written in the event's metadata or client_reference_id: those are only cross-checked, so a forged or
// mixed-up value can never move another business's plan. An unknown customer changes nothing.
// Logs and audit rows carry event ids, types and short codes only (never amounts, e-mails or tax data).
import type Stripe from "stripe";
import { getData } from "../data";
import { DataConflictError } from "../data/errors";
import { planAiCap } from "../data/rules";
import type { DataStore, TenantPlan } from "../data/types";
import { businessProductId, proPriceId } from "./stripe";
import {
  decideSubscription, isStaleEvent, planOfSnapshot, snapshotFromSubscription, statusAfterInvoicePaid, statusAfterPaymentFailed,
} from "./sync";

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

/** Sets the business's plan (and the plan's AI cap) only when the plan actually changes. Returns "from>to" or null. */
async function applyPlan(data: DataStore, tenantId: string, plan: TenantPlan): Promise<string | null> {
  const t = await data.tenants.get(tenantId);
  if (!t || t.status === "deleted" || t.plan === plan) return null;
  await data.platform.updateTenant(tenantId, { plan, aiMonthlyTokenCap: planAiCap(plan, data.backend) });
  return `${t.plan}>${plan}`;
}

async function onSubscription(event: Stripe.Event, sub: Stripe.Subscription, deleted: boolean): Promise<EventOutcome> {
  const data = getData();
  const snap = snapshotFromSubscription(sub);
  if (!snap) return ignored("malformed_subscription");
  const tenantId = await data.billing.findTenantByCustomer(snap.customerId);
  if (!tenantId) return ignored("unknown_customer");
  const row = await data.billing.get(tenantId);
  if (isStaleEvent(row?.lastEventAt ?? null, event.created)) return ignored("stale_event");
  // The end of an OLD subscription must not cancel the one the business has now (e.g. it cancelled and re-subscribed).
  const ending = deleted || snap.status === "canceled" || snap.status === "unpaid" || snap.status === "incomplete_expired";
  if (ending && row?.stripeSubscriptionId && row.stripeSubscriptionId !== snap.subscriptionId) return ignored("other_subscription");
  const ownsOffer = !!snap.priceId && (await data.billing.hasOfferPrice(tenantId, snap.priceId));
  const plan = planOfSnapshot(snap, { proPriceId: proPriceId(), businessProductId: businessProductId(), ownsOfferPrice: ownsOffer });
  const d = decideSubscription(snap, plan, event.created, deleted);
  try {
    await data.billing.save(tenantId, d.patch);
  } catch (e) {
    if (e instanceof DataConflictError) return ignored("subscription_conflict");
    throw e;
  }
  let planChange: string | null = null;
  if (d.tenantPlan) planChange = await applyPlan(data, tenantId, d.tenantPlan);
  if (d.acceptOfferPrice) await data.billing.acceptOffer(tenantId, d.acceptOfferPrice);
  if (planChange || row?.status !== d.patch.status) {
    await data.audit.log(tenantId, BILLING_AUDIT_ACTOR, "billing.subscription", `status=${d.patch.status}${planChange ? `;plan=${planChange}` : ""}`).catch(() => undefined);
  }
  return done(deleted ? "subscription_deleted" : "subscription_synced");
}

async function onCheckoutCompleted(session: Stripe.Checkout.Session): Promise<EventOutcome> {
  if (session.mode !== "subscription") return ignored("not_subscription");
  const data = getData();
  const customerId = idOf(session.customer), subscriptionId = idOf(session.subscription);
  if (!customerId || !subscriptionId) return ignored("malformed_session");
  const tenantId = await data.billing.findTenantByCustomer(customerId);
  if (!tenantId) return ignored("unknown_customer");
  // Cross-check only: the reference we put on the session must agree with the customer's business.
  if (session.client_reference_id && session.client_reference_id !== tenantId) return ignored("reference_mismatch");
  const row = await data.billing.get(tenantId);
  if (row?.stripeSubscriptionId === subscriptionId) return done("already_linked");
  try {
    await data.billing.save(tenantId, { stripeSubscriptionId: subscriptionId });
  } catch (e) {
    if (e instanceof DataConflictError) return ignored("subscription_conflict");
    throw e;
  }
  return done("subscription_linked");
}

async function onInvoice(event: Stripe.Event, invoice: Stripe.Invoice, paid: boolean): Promise<EventOutcome> {
  const data = getData();
  const customerId = idOf(invoice.customer);
  if (!customerId) return ignored("malformed_invoice");
  const tenantId = await data.billing.findTenantByCustomer(customerId);
  if (!tenantId) return ignored("unknown_customer");
  const row = await data.billing.get(tenantId);
  if (!row || isStaleEvent(row.lastEventAt, event.created)) return ignored(row ? "stale_event" : "no_billing_row");
  // Only the subscription we track for this business (when both are known).
  const subId = idOf(invoice.parent?.subscription_details?.subscription);
  if (subId && row.stripeSubscriptionId && subId !== row.stripeSubscriptionId) return ignored("other_subscription");
  const next = paid ? statusAfterInvoicePaid(row.status) : statusAfterPaymentFailed(row.status);
  if (!next) return ignored("no_status_change");
  await data.billing.save(tenantId, { status: next, lastEventAt: new Date(event.created * 1000).toISOString() });
  await data.audit.log(tenantId, BILLING_AUDIT_ACTOR, "billing.subscription", `status=${next}`).catch(() => undefined);
  return done(paid ? "invoice_paid" : "payment_failed");
}

/** Throws on a real failure (the route then answers 500 so Stripe retries); returns a code otherwise. */
export async function applyStripeEvent(event: Stripe.Event): Promise<EventOutcome> {
  switch (event.type) {
    case "checkout.session.completed": return onCheckoutCompleted(event.data.object);
    case "customer.subscription.created":
    case "customer.subscription.updated": return onSubscription(event, event.data.object, false);
    case "customer.subscription.deleted": return onSubscription(event, event.data.object, true);
    case "invoice.payment_failed": return onInvoice(event, event.data.object, false);
    case "invoice.paid": return onInvoice(event, event.data.object, true);
    default: return ignored("unhandled_type");
  }
}
