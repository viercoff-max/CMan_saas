// Server-side loader for "Plan y uso" and the dashboard AI KPI. Every read is scoped to the ACTIVE tenant.
import { getData } from "@/lib/data";
import { hasRole } from "@/lib/auth/roles";
import { billingVisibleTo } from "@/lib/billing/access";
import { enforcePastDueGrace } from "@/lib/billing/webhook";
import { billingEnabled, getProPrice, publicBaseUrl, stripeMode, type ProPrice } from "@/lib/billing/stripe";
import type { BillingOffer, MpPackOrder, MpSubscription, TaxInfo, TenantBilling, TenantPlan } from "@/lib/data/types";
import { mpEnabled, mpMode } from "@/lib/billing/mercadopago";
import { enforceMpPlan } from "@/lib/billing/mp-flows";
import { countConversationsThisMonth, renewalDate, uiaMeter, type UsageMeter } from "./usage";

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
  const [tenant, uia] = await Promise.all([data.tenants.get(tenantId), data.usage.uia(tenantId, now)]);
  // Unknown tenant: fail closed (no UIA), like usage.remaining.
  return { plan: tenant?.plan ?? "free", ai: tenant ? uiaMeter(uia) : uiaMeter({ allowance: 0, used: 0, packBalance: 0 }), renewsAt: renewalDate(now) };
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
  if (!billingEnabled() || !(await billingVisibleTo(userId))) return NO_BILLING; // Stripe only (BILLING_PROVIDER=stripe)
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

// ---------------------------------------------------------------- Mercado Pago (BILLING_PROVIDER=mercadopago)
export interface MpView {
  enabled: boolean;
  /** The live subscription (authorized or paused), newest first. */
  current: MpSubscription | null;
  /** A checkout started in the last hour and not paid yet (the owner may come back from Mercado Pago). */
  pending: MpSubscription | null;
  packs: MpPackOrder[];
  /** Fiscal data (owner / admin only). */
  tax: TaxInfo | null;
  canPay: boolean;
  testMode: boolean;
}
export const NO_MP: MpView = { enabled: false, current: null, pending: null, packs: [], tax: null, canPay: false, testMode: false };

export async function loadMpView(tenantId: string, role: string, userId: string, now: Date = new Date()): Promise<MpView> {
  if (!mpEnabled() || !(await billingVisibleTo(userId))) return NO_MP;
  const data = getData();
  await safe(() => enforceMpPlan(tenantId, now)); // unpaid past the grace period / paid period over: back to Gratis
  const [subs, packs, tax] = await Promise.all([
    safe(() => data.mercadopago.subscriptions(tenantId)),
    safe(() => data.mercadopago.packOrders(tenantId)),
    hasRole(role, "admin") ? safe(() => data.billing.getTaxInfo(tenantId)) : Promise.resolve(null),
  ]);
  const list = subs ?? [];
  const current = list.find((s) => s.status === "authorized" || s.status === "paused" || (s.status === "cancelled" && !!s.endsAt && Date.parse(s.endsAt) > now.getTime())) ?? null;
  const pending = list.find((s) => s.status === "pending" && now.getTime() - Date.parse(s.createdAt) < 3_600_000) ?? null;
  return { enabled: true, current, pending, packs: packs ?? [], tax, canPay: publicBaseUrl() !== "", testMode: mpMode() === "test" };
}
