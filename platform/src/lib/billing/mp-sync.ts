// Pure Mercado Pago subscription logic (no I/O): turns a preapproval JUST READ from Mercado Pago (never a notification
// body) into what we store, and decides the business's plan from all its subscriptions. Unit-tested without network.
import { PLAN_PRICE_MXN, isMpStatus, withIvaCents, MP_ID_RE } from "../data/rules";
import type { MpPlan, MpSubscription, MpSubscriptionStatus, TenantPlan } from "../data/types";
import type { MpPreapproval } from "./mercadopago";

/** external_reference we set on every subscription: ties it to the business and plan WE chose on the server. */
export const subscriptionRef = (tenantId: string, plan: MpPlan) => `sub:${tenantId}:${plan}`;
/** What a plan costs per month with IVA, in centavos (also what the preapproval must say). */
export const planAmountCents = (plan: MpPlan) => withIvaCents(PLAN_PRICE_MXN[plan]);

export interface PreapprovalSnapshot {
  id: string;
  status: MpSubscriptionStatus;
  externalReference: string | null;
  amountCents: number | null;
  currency: string | null;
  nextPaymentDate: string | null;
}

/** null = not a usable preapproval (no id or an unknown status): ignored. */
export function snapshotFromPreapproval(p: MpPreapproval | null | undefined): PreapprovalSnapshot | null {
  const id = typeof p?.id === "string" || typeof p?.id === "number" ? String(p.id) : "";
  if (!id || !MP_ID_RE.test(id) || !isMpStatus(p?.status)) return null;
  const amt = Number(p?.auto_recurring?.transaction_amount);
  const cur = typeof p?.auto_recurring?.currency_id === "string" ? p.auto_recurring.currency_id.toLowerCase() : null;
  const next = typeof p?.next_payment_date === "string" && Number.isFinite(Date.parse(p.next_payment_date)) ? new Date(p.next_payment_date).toISOString() : null;
  return {
    id, status: p!.status as MpSubscriptionStatus,
    externalReference: typeof p?.external_reference === "string" ? p.external_reference : null,
    amountCents: Number.isFinite(amt) && amt > 0 ? Math.round(amt * 100) : null,
    currency: cur && /^[a-z]{3}$/.test(cur) ? cur : null,
    nextPaymentDate: next,
  };
}

/** The preapproval is the one we created for this row: same reference (business + plan), amount and currency. */
export function matchesRow(s: PreapprovalSnapshot, row: Pick<MpSubscription, "tenantId" | "plan" | "amountCents" | "currency">): boolean {
  return s.externalReference === subscriptionRef(row.tenantId, row.plan) && s.amountCents === row.amountCents && s.currency === row.currency;
}

const DAY_MS = 86_400_000;
/** An authorized subscription whose payment date passed `graceDays` ago without Mercado Pago moving it forward. */
export function overdue(nextPaymentDate: string | null, now: Date, graceDays: number): boolean {
  if (!nextPaymentDate) return false;
  const t = Date.parse(nextPaymentDate);
  return Number.isFinite(t) && now.getTime() >= t + graceDays * DAY_MS;
}

type Sub = Pick<MpSubscription, "plan" | "status" | "nextPaymentDate" | "endsAt" | "createdAt">;
/** This subscription still gives its plan: authorized and paid on time, or cancelled by the owner inside the paid period. */
export function givesPlan(s: Sub, now: Date, graceDays: number): boolean {
  if (s.status === "authorized") return !overdue(s.nextPaymentDate, now, graceDays);
  if (s.status === "cancelled" && s.endsAt) return now.getTime() < Date.parse(s.endsAt);
  return false;
}
const newestFirst = (subs: Sub[]) => [...subs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

/**
 * The plan a business should have from its Mercado Pago subscriptions:
 *  - the newest one that still gives its plan (givesPlan) wins;
 *  - otherwise, if any subscription ever got past "pending" (paused, cancelled, overdue), the free plan;
 *  - otherwise (none, or only unpaid "pending" checkouts): null = leave the plan as it is.
 */
export function planFromSubscriptions(subs: Sub[], now: Date, graceDays: number): TenantPlan | null {
  const sorted = newestFirst(subs);
  const good = sorted.find((s) => givesPlan(s, now, graceDays));
  if (good) return good.plan;
  return sorted.some((s) => s.status !== "pending") ? "free" : null;
}

/**
 * The lazy check (page loads, the engine): the plan that Mercado Pago gave has run out (overdue, paused, or the paid
 * period after a cancel is over) and the business is still on it -> "free". Only a plan WE derived is taken away: a
 * plan set by hand in the console that differs from the last subscription is left alone. null = nothing to do.
 */
export function lapsedPlan(subs: Sub[], currentPlan: TenantPlan, now: Date, graceDays: number): "free" | null {
  if (currentPlan === "free") return null;
  const sorted = newestFirst(subs).filter((s) => s.status !== "pending");
  if (!sorted.length || sorted.some((s) => givesPlan(s, now, graceDays))) return null;
  return sorted[0].plan === currentPlan ? "free" : null;
}
