// Platform console (owner of the platform): overview, businesses with filters, business detail, compliance, log.
// SERVER ONLY. Security contract, same as admin.ts: every loader and action calls requirePlatformAdmin() (404 for
// anyone else) BEFORE any cross-tenant read or write. Counts and configuration only: never message text, customer
// names or contact data of a business's customers. Every write leaves an audit row (codes only, no free text).
import { getData } from "../data";
import { cancelBusinessOffer, createBusinessOffer, pesosToCents } from "../billing/offers";
import { billingConfig, billingEnabled, businessProductId, stripeMode } from "../billing/stripe";
import { billingProvider } from "../billing/provider";
import { mpConfig, mpEnabled } from "../billing/mercadopago";
import { DataValidationError } from "../data/errors";
import {
  AUDIT_GLOBAL_TENANT, LEGAL_HOLD_LIFT_REASONS, type BillingOffer, type LeadStatus, type LegalHoldRow, type Member, type ModelPrice, type MpPackOrder, type MpSubscription, type PlatformAdminRow,
  type PlatformAuditRow, type PlatformStats, type SalesLead, type SubscriptionStatus, type TaxInfo, type TenantBilling, type TenantInfo, type TenantOverview, type UiaPack, type UiaStatus,
} from "../data/types";
import { hashKey, hit } from "../security/rate-limit";
import { platformDailyCap } from "../engine/spend";
import { deleteDemoBusiness } from "../demo/business";
import { legalHoldMaskDays, outboxRetentionDays, retentionDays, salesLeadRetentionDays } from "../retention";
import { hasLiveSubscription, isLeadStatus, isPlan, planPatch, SUPABASE_FREE_TOKEN_CAP, TENANT_DEFAULTS, validateModelPrice } from "../data/rules";
import { selectProvider, type Provider } from "../engine/llm";
import { aiPercent, parsePlatformQuery, recordPlatformView, requirePlatformAdmin, type PlatformAdmin } from "./admin";
import { buildPriceBook, costOf, forecast, newestPriceDate, priceMonth, projectMonth, type Forecast, type MonthCost, type PriceBook } from "./ai-cost";

export { projectMonth };

const DAY_MS = 86_400_000;
export const INACTIVE_DAYS = 30;
export const NEAR_CAP_PCT = 80;
const MAX_TENANTS = 1000;

// ---------------------------------------------------------------- pure helpers

export const TENANT_FILTERS = ["all", "active", "suspended", "demo", "inactive", "near_cap", "paying", "past_due"] as const;
export type TenantFilter = (typeof TENANT_FILTERS)[number];
export const parseFilter = (v: unknown): TenantFilter =>
  (TENANT_FILTERS as readonly string[]).includes(String(v)) ? (v as TenantFilter) : "all";

/** `?plan=` of the businesses list: a plan, or "all" (any other value = all). */
export const PLAN_FILTERS = ["all", "free", "basic", "pro", "business"] as const;
export type PlanFilter = (typeof PLAN_FILTERS)[number];
export const parsePlan = (v: unknown): PlanFilter => (typeof v === "string" && (PLAN_FILTERS as readonly string[]).includes(v) ? (v as PlanFilter) : "all");

/** The subscription of a business (Stripe): only filled while billing is configured. Never the Stripe ids. */
export interface SubInfo { status: SubscriptionStatus; plan: "pro" | "business" | null; amount: number | null; currency: string | null }
export interface TenantRow extends TenantOverview { demo: boolean; lastActivityAt: string | null; aiPct: number; sub?: SubInfo | null }

/** No real-customer message in INACTIVE_DAYS days, and the business is older than that. */
export function isInactive(t: Pick<TenantRow, "lastActivityAt" | "createdAt">, now: Date): boolean {
  const cutoff = now.getTime() - INACTIVE_DAYS * DAY_MS;
  const last = t.lastActivityAt ? Date.parse(t.lastActivityAt) : NaN;
  if (!Number.isNaN(last)) return last < cutoff;
  const created = Date.parse(t.createdAt);
  return !Number.isNaN(created) && created < cutoff;
}

export function matchesFilter(t: TenantRow, f: TenantFilter, now: Date): boolean {
  switch (f) {
    case "active": return t.status === "active" && !t.demo;
    case "suspended": return t.status === "suspended";
    case "demo": return t.demo;
    case "inactive": return t.status === "active" && isInactive(t, now);
    case "near_cap": return t.aiPct >= NEAR_CAP_PCT;
    case "paying": return isPaying(t.sub?.status);
    case "past_due": return t.sub?.status === "past_due";
    default: return t.status !== "deleted";
  }
}

export function filterCounts(rows: TenantRow[], now: Date): Record<TenantFilter, number> {
  const out = {} as Record<TenantFilter, number>;
  for (const f of TENANT_FILTERS) out[f] = rows.filter((r) => matchesFilter(r, f, now)).length;
  return out;
}

export type AlertKind = "channel_error" | "cap_reached" | "near_cap" | "inactive" | "urgent";
export interface Alert { kind: AlertKind; severity: "bad" | "warn" | "info"; tenantId: string; tenantName: string; channel?: string; pct?: number; days?: number }

/** Things the owner should look at, most severe first (max 20). */
export function buildAlerts(rows: TenantRow[], stats: Pick<PlatformStats, "channelErrors">, now: Date): Alert[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: Alert[] = [];
  for (const e of stats.channelErrors) {
    const t = byId.get(e.tenantId);
    if (t && t.status !== "deleted") out.push({ kind: "channel_error", severity: "bad", tenantId: t.id, tenantName: t.name, channel: e.channel });
  }
  for (const t of rows) {
    if (t.status !== "active") continue;
    if (t.aiPct >= 100) out.push({ kind: "cap_reached", severity: "warn", tenantId: t.id, tenantName: t.name, pct: t.aiPct });
    else if (t.aiPct >= NEAR_CAP_PCT) out.push({ kind: "near_cap", severity: "warn", tenantId: t.id, tenantName: t.name, pct: t.aiPct });
    if (!t.demo && isInactive(t, now)) {
      const ref = Date.parse(t.lastActivityAt ?? t.createdAt);
      out.push({ kind: "inactive", severity: "info", tenantId: t.id, tenantName: t.name, days: Math.floor((now.getTime() - ref) / DAY_MS) });
    }
  }
  const rank = { bad: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, 20);
}

/** Console billing numbers. Amounts are centavos; only MXN subscriptions are added up (others are counted apart). */
export interface BillingSummary { mrr: number; paying: number; pastDue: number; otherCurrency: number }
/** "Pagando" = active or trialing: the ONE definition behind the filter, the tile and the badge. */
export const isPaying = (status: SubscriptionStatus | null | undefined): boolean => status === "active" || status === "trialing";
/**
 * Paying = `isPaying` (active + trialing); MRR adds the monthly amount of those. A `past_due` subscription is counted apart as
 * "pago pendiente". Pure: tested without a database.
 */
export function summarizeBilling(subs: { status: SubscriptionStatus | null; amount: number | null; currency: string | null }[]): BillingSummary {
  const out: BillingSummary = { mrr: 0, paying: 0, pastDue: 0, otherCurrency: 0 };
  for (const x of subs) {
    if (x.status === "past_due") out.pastDue++;
    if (!isPaying(x.status)) continue;
    out.paying++;
    if ((x.currency ?? "mxn") === "mxn") out.mrr += Math.max(0, x.amount ?? 0);
    else out.otherCurrency++;
  }
  return out;
}

// Cost and forecast formulas live in ./ai-cost.ts (pure, tested): one formula for every screen.

// ---------------------------------------------------------------- loaders (admin only)

async function allTenantRows(now: Date): Promise<{ rows: TenantRow[]; stats: PlatformStats; period: string }> {
  const data = getData();
  const [stats, demoIds] = await Promise.all([data.platform.stats({ now, days: 30 }), data.platform.demoTenantIds()]);
  const items: TenantOverview[] = [];
  let period = "";
  for (let offset = 0; offset < MAX_TENANTS; offset += 200) {
    const page = await data.tenants.listAll({ limit: 200, offset, now });
    period = page.period;
    items.push(...page.items);
    if (items.length >= page.total || page.items.length === 0) break;
  }
  const demo = new Set(demoIds);
  const last = new Map(stats.activity.map((a) => [a.tenantId, a.lastMessageAt]));
  // Subscriptions are read only when Stripe is configured (and never take the console down if the table is missing).
  const subs = billingEnabled() ? new Map(((await safe(() => data.billing.listSubscribed())) ?? []).map((b) => [b.tenantId, b])) : new Map<string, TenantBilling>();
  const rows = items.map((t): TenantRow => {
    const b = subs.get(t.id);
    return { ...t, demo: demo.has(t.id), lastActivityAt: last.get(t.id) ?? null, aiPct: aiPercent(t), sub: b?.status ? { status: b.status, plan: b.plan, amount: b.amount, currency: b.currency } : null };
  });
  return { rows, stats, period };
}

/** Async reads that must not take a page down (AI usage tables not migrated yet, a transient error): null instead. */
async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch { return null; }
}

export interface AiView {
  /** Last months, oldest first; the last one is the current month. */
  months: MonthCost[];
  current: MonthCost;
  forecast: Forecast;
  defaultModel: string;
  /** The default model has no row in the price table (AI_PRICE_* or built-in fallback is used). */
  defaultFromFallback: boolean;
  /** Newest update of the price table (ISO), null if unknown. */
  pricesUpdatedAt: string | null;
}

/** Usage per model + price list -> priced months and forecast. null when the data cannot be read. */
async function loadAi(now: Date, months: number, tenantId?: string): Promise<AiView | null> {
  const data = getData();
  const [usage, prices] = await Promise.all([
    safe(() => data.platform.aiUsage({ now, months, tenantId })), safe(() => data.platform.modelPrices()),
  ]);
  if (!usage?.length || !prices) return null;
  const book = buildPriceBook(prices);
  const priced = usage.map((m) => priceMonth(m, book));
  const current = priced[priced.length - 1];
  return {
    months: priced, current, forecast: forecast(priced.map((m) => ({ period: m.period, cost: m.cost })), now),
    defaultModel: book.defaultModel, defaultFromFallback: book.defaultFromFallback, pricesUpdatedAt: newestPriceDate(prices),
  };
}

/** Month cost when the per-model usage cannot be read: every token priced with the default price (estimate). */
const flatCost = (input: number, output: number, book: PriceBook = buildPriceBook([])) =>
  costOf({ input, cacheWrite: 0, cacheRead: 0, output }, book.defaultPrice);

export interface OverviewView {
  admin: PlatformAdmin; days: 7 | 30; stats: PlatformStats; period: string;
  activeTenants: number; newTenants: number; demoTenants: number; conversations: number;
  aiTodayTokens: number; aiDailyCap: number; costMonth: number; costProjection: number;
  /** Per model and per month cost + forecast (null: could not be read). */
  ai: AiView | null;
  alerts: Alert[];
  /** Subscriptions (MRR, paying, past due). null while Stripe is not configured. */
  billing: BillingSummary | null;
}

export async function loadOverview(sp: Record<string, string | string[] | undefined>, now = new Date()): Promise<OverviewView> {
  const admin = await requirePlatformAdmin();
  await recordPlatformView(admin.userId, now.getTime());
  const days = String(Array.isArray(sp.days) ? sp.days[0] : sp.days) === "30" ? 30 : 7;
  const { rows, stats, period } = await allTenantRows(now);
  const ranged = await getData().platform.stats({ now, days });
  const since = now.getTime() - days * DAY_MS;
  const ai = await loadAi(now, 6);
  const costMonth = ai ? ai.current.cost : flatCost(stats.aiInputTokens, stats.aiOutputTokens);
  return {
    admin, days, period, stats: { ...stats, byDay: ranged.byDay }, ai,
    activeTenants: rows.filter((r) => r.status === "active" && !r.demo).length,
    newTenants: rows.filter((r) => Date.parse(r.createdAt) >= since).length,
    demoTenants: rows.filter((r) => r.demo).length,
    conversations: ranged.byDay.reduce((s, d) => s + d.count, 0),
    aiTodayTokens: await getData().platform.aiReservedToday(now), aiDailyCap: platformDailyCap(),
    costMonth, costProjection: ai ? ai.forecast.close : projectMonth(costMonth, now),
    alerts: buildAlerts(rows, stats, now),
    billing: billingEnabled() ? summarizeBilling(rows.map((r) => r.sub ?? { status: null, amount: null, currency: null })) : null,
  };
}

export interface TenantsView {
  admin: PlatformAdmin; filter: TenantFilter; plan: PlanFilter; q: string; page: number; pages: number; total: number;
  items: TenantRow[]; counts: Record<TenantFilter, number>; planCounts: Record<PlanFilter, number>; period: string;
  /** Stripe is configured: only then the payment filters exist. */
  billing: boolean;
}
export const TENANTS_PAGE = 25;

export async function loadTenants(sp: Record<string, string | string[] | undefined>, now = new Date()): Promise<TenantsView> {
  const admin = await requirePlatformAdmin();
  await recordPlatformView(admin.userId, now.getTime());
  const { q, page: pageN } = parsePlatformQuery(sp);
  const filter = parseFilter(Array.isArray(sp.filter) ? sp.filter[0] : sp.filter);
  const plan = parsePlan(Array.isArray(sp.plan) ? sp.plan[0] : sp.plan);
  const { rows, period } = await allTenantRows(now);
  const needle = q.toLowerCase();
  const searched = needle ? rows.filter((r) => r.name.toLowerCase().includes(needle) || r.slug.toLowerCase().includes(needle)) : rows;
  const byPlan = (r: TenantRow) => plan === "all" || r.plan === plan;
  // Each group of counts honours the OTHER filter (status counts respect the plan; plan counts respect the status).
  const matched = searched.filter((r) => matchesFilter(r, filter, now) && byPlan(r));
  const inStatus = searched.filter((r) => matchesFilter(r, filter, now));
  const planCounts = Object.fromEntries(PLAN_FILTERS.map((p) => [p, p === "all" ? inStatus.length : inStatus.filter((r) => r.plan === p).length])) as Record<PlanFilter, number>;
  const pages = Math.max(1, Math.ceil(matched.length / TENANTS_PAGE));
  const page = Math.min(pageN, pages);
  return {
    admin, filter, plan, q, page, pages, total: matched.length, period, planCounts, billing: billingEnabled(),
    items: matched.slice((page - 1) * TENANTS_PAGE, page * TENANTS_PAGE), counts: filterCounts(searched.filter(byPlan), now),
  };
}

export interface TenantDetailView {
  admin: PlatformAdmin; tenant: TenantRow; stats: PlatformStats; members: Pick<Member, "role" | "name" | "email">[];
  channels: { channel: string; status: string }[]; holds: LegalHoldRow[]; log: PlatformAuditRow[];
  costMonth: number;
  /** This business's UIA this month: plan allowance, used, pack balance, total left (null: could not be read). */
  uia: UiaStatus | null;
  /** This business's UIA packs, newest first (bought or granted; no payment data). */
  packs: UiaPack[];
  /** This business's usage of the current month by model, priced (null: could not be read). Only this tenant's rows. */
  ai: AiView | null;
  /** Subscription, quote and fiscal data of this business. null while Stripe is not configured. */
  billing: TenantBillingView | null;
  /** Mercado Pago subscriptions, pack purchases and fiscal data of this business. null while Mercado Pago is off. */
  mp: TenantMpView | null;
  /**
   * A live Stripe subscription row controls the plan, whether or not Stripe is configured right now (the same rule the
   * action applies). Fails CLOSED: if the row cannot be read the plan is shown as locked.
   */
  planLocked: boolean;
}
export interface TenantMpView {
  subscriptions: MpSubscription[];
  packOrders: MpPackOrder[];
  /** Fiscal data for the CFDI, issued by hand (personal data: only platform admins see it, never logged). */
  tax: TaxInfo | null;
}
export interface TenantBillingView {
  subscription: TenantBilling | null; offer: BillingOffer | null;
  /** Fiscal data for the CFDI (personal data: only platform admins see it, never logged). */
  tax: TaxInfo | null;
  /** Link to the customer in Stripe's dashboard, or null when there is no customer yet. */
  stripeUrl: string | null;
  /** STRIPE_BUSINESS_PRODUCT_ID is set, so a quote can be created. */
  canQuote: boolean;
  /** The business already has a live Pro subscription: a quote cannot just be accepted, the price must be swapped in Stripe. */
  liveOnPro: boolean;
}

/** null = no such tenant (the page shows a 404). */
export async function loadTenantDetail(tenantId: string, now = new Date()): Promise<TenantDetailView | null> {
  const admin = await requirePlatformAdmin();
  const data = getData();
  const base = await data.tenants.get(tenantId).catch(() => null);
  if (!base) return null;
  const { rows } = await allTenantRows(now);
  const tenant = rows.find((r) => r.id === base.id);
  if (!tenant) return null;
  const [billing, mp, planLocked] = await Promise.all([loadTenantBilling(tenant.id), loadTenantMp(tenant.id), isPlanLocked(tenant.id)]);
  const [stats, members, holds, log, ai, uia, packs] = await Promise.all([
    data.platform.stats({ now, days: 14, tenantId: tenant.id }),
    data.members.list(tenant.id).catch(() => [] as Member[]),
    data.platform.legalHolds({ tenantId: tenant.id }),
    data.platform.audit({ prefixes: ["platform.", "demo.", "privacy."], tenantId: tenant.id, limit: 30 }),
    loadAi(now, 1, tenant.id),
    safe(() => data.usage.uia(tenant.id, now)),
    safe(() => data.usage.uiaPacks(tenant.id)).then((x) => x ?? []),
  ]);
  return {
    admin, tenant, stats, holds, log, ai, billing, mp, planLocked, uia, packs,
    // The owner's contact is the platform's own customer record (not an end customer's data).
    members: members.map((m) => ({ role: m.role, name: m.name, email: m.role === "owner" ? m.email : "" })),
    channels: stats.channels.map(({ channel, status }) => ({ channel, status })),
    costMonth: ai ? ai.current.cost : flatCost(stats.aiInputTokens, stats.aiOutputTokens),
  };
}

/** Stripe's dashboard link to a customer ("/test" in test mode). */
export function stripeCustomerUrl(customerId: string | null, mode: "test" | "live" | null): string | null {
  if (!customerId || !mode || !/^cus_[A-Za-z0-9]+$/.test(customerId)) return null;
  return `https://dashboard.stripe.com${mode === "test" ? "/test" : ""}/customers/${customerId}`;
}

/** This business's own Mercado Pago rows only (tenant-scoped reads). */
async function loadTenantMp(tenantId: string): Promise<TenantMpView | null> {
  if (!mpEnabled()) return null;
  const data = getData();
  const [subscriptions, packOrders, tax] = await Promise.all([
    safe(() => data.mercadopago.subscriptions(tenantId)), safe(() => data.mercadopago.packOrders(tenantId)), safe(() => data.billing.getTaxInfo(tenantId)),
  ]);
  return { subscriptions: subscriptions ?? [], packOrders: packOrders ?? [], tax };
}

async function loadTenantBilling(tenantId: string): Promise<TenantBillingView | null> {
  if (!billingEnabled()) return null;
  const data = getData();
  const [subscription, offer, tax] = await Promise.all([
    safe(() => data.billing.get(tenantId)), safe(() => data.billing.openOffer(tenantId)), safe(() => data.billing.getTaxInfo(tenantId)),
  ]);
  return {
    subscription, offer, tax, stripeUrl: stripeCustomerUrl(subscription?.stripeCustomerId ?? null, stripeMode()),
    canQuote: businessProductId() !== "", liveOnPro: hasLiveSubscription(subscription?.status) && subscription?.plan === "pro",
  };
}

/** true = a live subscription row exists, or it could not be read (fail closed). */
async function isPlanLocked(tenantId: string): Promise<boolean> {
  try { return hasLiveSubscription((await getData().billing.get(tenantId))?.status); } catch { return true; }
}

export interface ComplianceView {
  admin: PlatformAdmin; holds: (LegalHoldRow & { tenantName: string; ageDays: number })[];
  requests: (PlatformAuditRow & { tenantName: string })[]; requestsThisMonth: number;
  retentionDays: number;
}

export async function loadCompliance(now = new Date()): Promise<ComplianceView> {
  const admin = await requirePlatformAdmin();
  const data = getData();
  const [{ rows }, holds, requests] = await Promise.all([
    allTenantRows(now), data.platform.legalHolds(), data.platform.audit({ prefixes: ["privacy."], limit: 100 }),
  ]);
  const name = new Map(rows.map((r) => [r.id, r.name]));
  const month = now.toISOString().slice(0, 7);
  return {
    admin,
    holds: holds.map((h) => ({ ...h, tenantName: name.get(h.tenantId) ?? "—", ageDays: Math.max(0, Math.floor((now.getTime() - Date.parse(h.createdAt)) / DAY_MS)) })),
    requests: requests.map((r) => ({ ...r, tenantName: r.tenantId ? name.get(r.tenantId) ?? "—" : "—" })),
    requestsThisMonth: requests.filter((r) => r.createdAt.startsWith(month)).length,
    retentionDays: retentionDays(),
  };
}

export interface AuditView { admin: PlatformAdmin; rows: (PlatformAuditRow & { tenantName: string })[] }

export async function loadAuditLog(now = new Date()): Promise<AuditView> {
  const admin = await requirePlatformAdmin();
  const [{ rows }, log] = await Promise.all([
    allTenantRows(now), getData().platform.audit({ prefixes: ["platform.", "demo.", "privacy."], limit: 200 }),
  ]);
  const name = new Map(rows.map((r) => [r.id, r.name]));
  // "platform.view" (one row per admin per hour) is noise here.
  return { admin, rows: log.filter((r) => r.action !== "platform.view").map((r) => ({ ...r, tenantName: r.tenantId ? name.get(r.tenantId) ?? "—" : "—" })) };
}

// ---------------------------------------------------------------- settings (read-only)

export type SettingState = "ok" | "missing" | "warn";
export const INTEGRATION_KEYS = ["ai", "meta", "instagram", "shopify", "mercadopago", "stripe", "stripeBusiness", "publicUrl", "unsigned", "email"] as const;
export interface IntegrationStatus { key: (typeof INTEGRATION_KEYS)[number]; state: SettingState }

/** Whether each integration is configured. Booleans only: never a value, a prefix or a length of any secret. */
export function integrationStatus(env: Record<string, string | undefined> = process.env): IntegrationStatus[] {
  const set = (k: string) => !!env[k]?.trim();
  const url = env.PUBLIC_URL?.trim() ?? "";
  return [
    { key: "ai", state: set("ANTHROPIC_API_KEY") || set("OPENAI_API_KEY") ? "ok" : "missing" },
    { key: "meta", state: set("META_APP_SECRET") && set("META_VERIFY_TOKEN") ? "ok" : "missing" },
    { key: "instagram", state: set("META_IG_APP_SECRET") ? "ok" : "missing" },
    { key: "shopify", state: set("SHOPIFY_API_KEY") && set("SHOPIFY_API_SECRET") ? "ok" : "missing" },
    // Payments: BILLING_PROVIDER picks one. The other provider reads "missing" (off), whatever keys are set.
    // Mercado Pago: the token without the webhook secret or an https PUBLIC_URL is a half setup.
    { key: "mercadopago", state: billingProvider(env) !== "mercadopago" ? "missing" : mpConfig(env).missing.length === 0 ? "ok" : "warn" },
    // Stripe (kept in the code, off since 2026-12-04): a key without the webhook secret, the Pro price or an https PUBLIC_URL is a half setup.
    { key: "stripe", state: !billingEnabled(env) ? "missing" : billingConfig(env).missing.length === 0 ? "ok" : "warn" },
    // Negocio quotes need the Negocio product. Only a problem once Stripe is on.
    { key: "stripeBusiness", state: !billingEnabled(env) ? "missing" : set("STRIPE_BUSINESS_PRODUCT_ID") ? "ok" : "warn" },
    { key: "publicUrl", state: url.startsWith("https://") ? "ok" : url ? "warn" : "missing" },
    { key: "unsigned", state: set("ALLOW_UNSIGNED_WEBHOOKS") ? "warn" : "ok" },
    // The platform's own sender (Resend SMTP) is not built yet: sign-up mail goes through Supabase's default sender.
    { key: "email", state: "warn" },
  ];
}

export interface SettingsView {
  admin: PlatformAdmin; admins: PlatformAdminRow[]; backend: string;
  ai: {
    provider: Provider; model: string; dailyCap: number; reservedToday: number; newTenantCap: number;
    /** The platform price list (null: could not be read). */
    prices: ModelPrice[] | null; pricesUpdatedAt: string | null; defaultModel: string; defaultFromFallback: boolean; customPrices: boolean;
  };
  retention: { conversations: number; legalHoldMask: number; outbox: number };
  integrations: IntegrationStatus[];
}

export async function loadSettings(now = new Date(), env: Record<string, string | undefined> = process.env): Promise<SettingsView> {
  const admin = await requirePlatformAdmin();
  const data = getData();
  const [admins, reservedToday, prices] = await Promise.all([data.platformAdmins.list(), data.platform.aiReservedToday(now), safe(() => data.platform.modelPrices())]);
  const { provider, model } = selectProvider(env); // the key it also returns is dropped here
  const book = buildPriceBook(prices ?? [], env);
  return {
    admin, admins, backend: data.backend,
    ai: {
      provider, model, dailyCap: platformDailyCap(env), reservedToday,
      newTenantCap: data.backend === "supabase" ? SUPABASE_FREE_TOKEN_CAP : TENANT_DEFAULTS.aiMonthlyTokenCap,
      prices, pricesUpdatedAt: prices ? newestPriceDate(prices) : null, defaultModel: book.defaultModel, defaultFromFallback: book.defaultFromFallback,
      customPrices: !!(env.AI_PRICE_INPUT_PER_MTOK?.trim() || env.AI_PRICE_OUTPUT_PER_MTOK?.trim()),
    },
    retention: { conversations: retentionDays(), legalHoldMask: legalHoldMaskDays(), outbox: outboxRetentionDays() },
    integrations: integrationStatus(env),
  };
}

// ---------------------------------------------------------------- actions (admin only, audited)

export const SUSPEND_REASONS = ["payment", "abuse", "customer_request", "other"] as const;
export const CHANGE_REASONS = ["upgrade", "downgrade", "courtesy", "season", "support", "other"] as const;
export type ActionResult = { ok: true; tenant?: TenantInfo } | { ok: false; error: "not_found" | "invalid" | "confirm" | "rate_limited" | "legal_hold" | "not_demo" | "failed" | "stripe_controlled" | "not_configured" | "exists" | "has_subscription" };

const ACTIONS_PER_HOUR = 60;
async function guard(): Promise<PlatformAdmin | null> {
  const admin = await requirePlatformAdmin();
  const r = await hit(hashKey("platform-action", admin.userId), ACTIONS_PER_HOUR, 60 * 60 * 1000, Date.now()).catch(() => ({ ok: false }));
  return r.ok ? admin : null;
}
const isOne = <T extends string>(list: readonly T[], v: unknown): v is T => (list as readonly string[]).includes(String(v));

async function update(tenantId: string, patch: Parameters<ReturnType<typeof getData>["platform"]["updateTenant"]>[1], admin: PlatformAdmin, action: string, detail: string): Promise<ActionResult> {
  try {
    const tenant = await getData().platform.updateTenant(tenantId, patch);
    if (!tenant) return { ok: false, error: "not_found" };
    await getData().audit.log(tenant.id, admin.userId, action, detail).catch(() => undefined);
    return { ok: true, tenant };
  } catch (e) {
    return { ok: false, error: e instanceof DataValidationError ? "invalid" : "failed" };
  }
}

/** Suspends a business: the typed short address must match (guards against suspending the wrong one). */
export async function suspendTenant(tenantId: string, reason: string, confirmSlug: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  if (!isOne(SUSPEND_REASONS, reason)) return { ok: false, error: "invalid" };
  const t = await getData().tenants.get(tenantId).catch(() => null);
  if (!t || t.status === "deleted") return { ok: false, error: "not_found" };
  if (confirmSlug.trim().toLowerCase() !== t.slug.toLowerCase()) return { ok: false, error: "confirm" };
  return update(t.id, { status: "suspended" }, admin, "platform.tenant.suspended", reason);
}

export async function reactivateTenant(tenantId: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  return update(tenantId, { status: "active" }, admin, "platform.tenant.reactivated", "");
}

export async function changePlan(tenantId: string, plan: string, reason: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  if (!isPlan(plan) || !isOne(CHANGE_REASONS, reason)) return { ok: false, error: "invalid" };
  const before = await getData().tenants.get(tenantId).catch(() => null);
  if (!before) return { ok: false, error: "not_found" };
  // A live Stripe subscription controls the plan (the webhook sets it): "Este plan lo controla Stripe".
  // The rule does not depend on Stripe being configured right now, and it fails CLOSED if the row cannot be read.
  let sub: TenantBilling | null = null;
  try { sub = await getData().billing.get(before.id); } catch { return { ok: false, error: "failed" }; }
  if (hasLiveSubscription(sub?.status)) return { ok: false, error: "stripe_controlled" };
  // The plan brings its monthly UIA and its token guard (rules.ts planPatch).
  return update(before.id, planPatch(plan, getData().backend), admin, "platform.tenant.plan", `${before.plan}>${plan} ${reason}`);
}

export async function setAiCap(tenantId: string, cap: number, reason: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  if (!Number.isInteger(cap) || cap < 0 || !isOne(CHANGE_REASONS, reason)) return { ok: false, error: "invalid" };
  const before = await getData().tenants.get(tenantId).catch(() => null);
  if (!before) return { ok: false, error: "not_found" };
  return update(before.id, { aiMonthlyTokenCap: cap }, admin, "platform.tenant.ai_cap", `${before.aiMonthlyTokenCap}>${cap} ${reason}`);
}

/** Most UIA one grant can add (a courtesy, not a plan): 40,000 = one month of Negocio. */
export const UIA_GRANT_MAX = 40_000;

/** Gives a business extra UIA as a pack that never expires (source "grant"). Audited with the amount and the reason. */
export async function grantUia(tenantId: string, units: number, reason: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  if (!Number.isInteger(units) || units < 1 || units > UIA_GRANT_MAX || !isOne(CHANGE_REASONS, reason)) return { ok: false, error: "invalid" };
  const t = await getData().tenants.get(tenantId).catch(() => null);
  if (!t || t.status === "deleted") return { ok: false, error: "not_found" };
  try {
    await getData().usage.addUiaPack(t.id, { units, source: "grant", createdBy: admin.userId });
  } catch (e) {
    return { ok: false, error: e instanceof DataValidationError ? "invalid" : "failed" };
  }
  await getData().audit.log(t.id, admin.userId, "platform.tenant.uia_grant", `${units} ${reason}`).catch(() => undefined);
  return { ok: true };
}

/** Only demo businesses, and never one holding a real conversation under legal hold (demo/business.ts). */
export async function deleteDemoTenant(tenantId: string, confirmSlug: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  const t = await getData().tenants.get(tenantId).catch(() => null);
  if (!t) return { ok: false, error: "not_found" };
  if (confirmSlug.trim().toLowerCase() !== t.slug.toLowerCase()) return { ok: false, error: "confirm" };
  const r = await deleteDemoBusiness(t.id, admin.userId);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

export async function liftLegalHold(tenantId: string, conversationId: string, reason: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  if (!isOne(LEGAL_HOLD_LIFT_REASONS, reason)) return { ok: false, error: "invalid" };
  try {
    return (await getData().platform.liftLegalHold(tenantId, conversationId, admin.userId, reason)) ? { ok: true } : { ok: false, error: "not_found" };
  } catch {
    return { ok: false, error: "failed" };
  }
}

/**
 * Audit detail of a price change: codes and numbers only (never the label): `model=<id>;output=10->12`, only the
 * fields that changed. A new model: `model=<id>;new;input=2;cache_write=2.5;...`. `known` = the old list was readable.
 */
export function priceChangeDetail(old: ModelPrice | null, now: ModelPrice, known = true): string {
  const parts = [`model=${now.model}`];
  const fields = [["input", "inputPerMtok"], ["cache_write", "cacheWritePerMtok"], ["cache_read", "cacheReadPerMtok"], ["output", "outputPerMtok"]] as const;
  if (!old) {
    if (!known) return parts[0];
    parts.push("new");
    for (const [code, k] of fields) parts.push(`${code}=${now[k]}`);
  } else {
    for (const [code, k] of fields) if (old[k] !== now[k]) parts.push(`${code}=${old[k]}->${now[k]}`);
  }
  return parts.join(";");
}

/**
 * Creates the "Negocio" quote of a business: a monthly price in MXN, VAT included (`pesos` as typed: "499", "1,299.50").
 * Audited with the amount in centavos (a number) and the currency, never free text.
 */
export async function createOffer(tenantId: string, pesos: string | number): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  const cents = pesosToCents(pesos);
  if (cents === null) return { ok: false, error: "invalid" };
  const r = await createBusinessOffer(tenantId, cents, admin.userId);
  if (!r.ok) return { ok: false, error: r.error };
  await getData().audit.log(r.offer.tenantId, admin.userId, "platform.billing.offer_created", `amount=${r.offer.amount};currency=${r.offer.currency}`).catch(() => undefined);
  return { ok: true };
}

export async function cancelOffer(tenantId: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  const t = await getData().tenants.get(tenantId).catch(() => null);
  if (!t) return { ok: false, error: "not_found" };
  const r = await cancelBusinessOffer(t.id);
  if (!r.ok) return { ok: false, error: r.error === "not_found" ? "not_found" : "failed" };
  await getData().audit.log(t.id, admin.userId, "platform.billing.offer_canceled", "").catch(() => undefined);
  return { ok: true };
}

export interface PriceInput { model: string; label: string; input: number; cacheWrite: number; cacheRead: number; output: number }

/** Adds or edits one model's prices (USD per million tokens). Audited with the model code only (never free text). */
export async function setModelPrice(p: PriceInput): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  let price: ModelPrice;
  try {
    price = validateModelPrice({ model: p.model, label: p.label, inputPerMtok: p.input, cacheWritePerMtok: p.cacheWrite, cacheReadPerMtok: p.cacheRead, outputPerMtok: p.output });
  } catch {
    return { ok: false, error: "invalid" };
  }
  const data = getData();
  const before = await safe(() => data.platform.modelPrices());
  try {
    await data.platform.setModelPrice(price, admin.userId);
  } catch (e) {
    return { ok: false, error: e instanceof DataValidationError ? "invalid" : "failed" };
  }
  await data.audit.log(AUDIT_GLOBAL_TENANT, admin.userId, "platform.price.updated", priceChangeDetail(before?.find((x) => x.model === price.model) ?? null, price, before !== null)).catch(() => undefined);
  return { ok: true };
}

// ---------------------------------------------------------------- sales contact requests (/contacto)
// The platform's OWN prospects (people who asked to talk to sales), not a business's customers: the console may show
// their contact data to platform admins. Status changes and deletions are audited with codes only (never the data).
/** Sales plan filter: a plan, "none" (no plan of interest) or "all". */
export const LEAD_PLAN_FILTERS = ["all", "free", "basic", "pro", "business", "none"] as const;
export type LeadPlanFilter = (typeof LEAD_PLAN_FILTERS)[number];
export const parseLeadPlan = (v: unknown): LeadPlanFilter => (typeof v === "string" && (LEAD_PLAN_FILTERS as readonly string[]).includes(v) ? (v as LeadPlanFilter) : "all");

export interface SalesView { admin: PlatformAdmin; leads: SalesLead[]; newCount: number; retentionDays: number; status: "all" | LeadStatus; plan: LeadPlanFilter }

/** `status` and `plan` come from the URL: anything unknown means "all". Both filters combine. */
export async function loadSales(status?: string, plan?: string): Promise<SalesView> {
  const admin = await requirePlatformAdmin();
  const data = getData();
  const st = isLeadStatus(status) ? status : "all";
  const pl = parseLeadPlan(plan);
  // Both filters run in the query (before the 200-row cap), never after it.
  const leads = await data.salesLeads.list({ ...(st === "all" ? {} : { status: st }), ...(pl === "all" ? {} : { plan: pl === "none" ? "" : pl }) });
  return { admin, leads, newCount: await data.salesLeads.countNew(), retentionDays: salesLeadRetentionDays(), status: st, plan: pl };
}

export async function setLeadStatus(id: string, status: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  if (!isLeadStatus(status)) return { ok: false, error: "invalid" };
  const ok = await getData().salesLeads.setStatus(id, status as LeadStatus).catch(() => false);
  if (!ok) return { ok: false, error: "not_found" };
  await getData().audit.log(AUDIT_GLOBAL_TENANT, admin.userId, "platform.lead.status", status).catch(() => undefined);
  return { ok: true };
}

export async function deleteLead(id: string): Promise<ActionResult> {
  const admin = await guard();
  if (!admin) return { ok: false, error: "rate_limited" };
  const ok = await getData().salesLeads.delete(id).catch(() => false);
  if (!ok) return { ok: false, error: "not_found" };
  await getData().audit.log(AUDIT_GLOBAL_TENANT, admin.userId, "platform.lead.deleted", "").catch(() => undefined);
  return { ok: true };
}
