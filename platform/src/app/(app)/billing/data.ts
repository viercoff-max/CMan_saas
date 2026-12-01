// Server-side loader for "Plan y uso" and the dashboard AI KPI. Every read is scoped to the ACTIVE tenant.
import { getData } from "@/lib/data";
import { hasRole } from "@/lib/auth/roles";
import { billingVisibleTo } from "@/lib/billing/access";
import { enforcePastDueGrace } from "@/lib/billing/webhook";
import { getProPrice, publicBaseUrl, stripeMode, type ProPrice } from "@/lib/billing/stripe";
import type { BillingOffer, TaxInfo, TenantBilling, TenantPlan } from "@/lib/data/types";
import { countConversationsThisMonth, renewalDate, usageMeter, type UsageMeter } from "./usage";

/** Conversations are counted from the newest rows; more than this shows as "N+" (see docs/REQUESTS.md). */
export const CONVERSATION_SCAN_LIMIT = 1000;

export interface UsageSummary {
  plan: TenantPlan;
  ai: UsageMeter;
  renewsAt: Date;
  conversations: number;
  conversationsCapped: boolean;
}

export async function loadAiUsage(tenantId: string, now: Date = new Date()): Promise<{ plan: TenantPlan; ai: UsageMeter; renewsAt: Date }> {
  const data = getData();
  const [tenant, usage] = await Promise.all([data.tenants.get(tenantId), data.usage.get(tenantId)]);
  // Unknown tenant: fail closed (cap 0), like usage.remaining.
  return { plan: tenant?.plan ?? "free", ai: usageMeter(tenant?.aiMonthlyTokenCap ?? 0, usage.inputTokens, usage.outputTokens), renewsAt: renewalDate(now) };
}

export async function loadUsageSummary(tenantId: string, now: Date = new Date()): Promise<UsageSummary> {
  const [ai, rows] = await Promise.all([
    loadAiUsage(tenantId, now),
    getData().conversations.list(tenantId, { limit: CONVERSATION_SCAN_LIMIT }),
  ]);
  return { ...ai, conversations: countConversationsThisMonth(rows, now), conversationsCapped: rows.length >= CONVERSATION_SCAN_LIMIT };
}

// ---------------------------------------------------------------- subscription state (only when Stripe is configured)
export interface BillingView {
  /** STRIPE_SECRET_KEY is set. false = everything below is empty and the screen is exactly as before Stripe. */
  enabled: boolean;
  proPrice: ProPrice | null;
  billing: TenantBilling | null;
  /** This business's open "Negocio" quote. */
  offer: BillingOffer | null;
  /** Fiscal data (owner / admin only). */
  tax: TaxInfo | null;
  /** PUBLIC_URL is set, so Checkout / Portal can be started. */
  canPay: boolean;
  /** Test keys: only platform admins (or STRIPE_TEST_OPEN=1) get here. */
  testMode: boolean;
}
export const NO_BILLING: BillingView = { enabled: false, proPrice: null, billing: null, offer: null, tax: null, canPay: false, testMode: false };

/** A read that must not take the page down (migration not applied yet, Stripe unreachable): null instead. */
async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch { return null; }
}

/** `userId`: who is looking. With TEST keys only platform admins (or STRIPE_TEST_OPEN=1) see the payment screens. */
export async function loadBillingView(tenantId: string, role: string, userId: string): Promise<BillingView> {
  if (!(await billingVisibleTo(userId))) return NO_BILLING;
  const data = getData();
  await safe(() => enforcePastDueGrace(tenantId)); // a past_due subscription past its grace period loses the paid plan
  const [proPrice, billing, offer, tax] = await Promise.all([
    getProPrice(),
    safe(() => data.billing.get(tenantId)),
    safe(() => data.billing.openOffer(tenantId)),
    hasRole(role, "admin") ? safe(() => data.billing.getTaxInfo(tenantId)) : Promise.resolve(null),
  ]);
  // Payments need PUBLIC_URL (return pages): without it the buttons are not offered.
  return { enabled: true, proPrice, billing, offer, tax, canPay: publicBaseUrl() !== "", testMode: stripeMode() === "test" };
}
