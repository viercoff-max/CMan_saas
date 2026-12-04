// Backend-neutral data rules shared by every DataStore implementation (SQLite and Supabase must behave the same).
// They mirror the CHECK constraints of supabase/migrations so both backends reject the same input.
// NOTE: relative, type-only imports here (the CLI scripts load src/lib with Node's type stripping).
import type { AgentSettings } from "../types";
import { DataValidationError } from "./errors";
import { MP_SUBSCRIPTION_STATUSES, SUBSCRIPTION_STATUSES } from "./types";
import type { BillingPatch, BillingPlan, BrandSettings, ModelPrice, MpPackOrderInput, MpSubscriptionInput, MpSubscriptionPatch, MpSubscriptionStatus, TaxInfoInput, TenantPlan } from "./types";

// ---------- brand (white-label) ----------
export const BRAND_DEFAULTS = { primaryColor: "#D11C7F", accentColor: "#16133D", menuBgColor: "#FFFFFF", headingFont: "brand" } as const;
/**
 * The defaults before the "hola conversa" identity (also the column defaults of public.brand_settings). A row that
 * still holds exactly these values was never customised, so it reads as the current defaults: existing tenants get
 * the new identity without a data migration, and a tenant who did pick colours keeps them.
 */
export const LEGACY_BRAND_DEFAULTS = { primaryColor: "#0F766E", accentColor: "#14181F", menuBgColor: "#F6F7F9", headingFont: "system" } as const;
type BrandLook = { primaryColor: string; accentColor: string; menuBgColor: string; headingFont: string };
export function withCurrentDefaults<T extends BrandLook>(b: T): T {
  const L = LEGACY_BRAND_DEFAULTS;
  const same = (a: string, x: string) => String(a).toUpperCase() === x.toUpperCase();
  const legacy = same(b.primaryColor, L.primaryColor) && same(b.accentColor, L.accentColor) && same(b.menuBgColor, L.menuBgColor) && b.headingFont === L.headingFont;
  return legacy ? { ...b, ...BRAND_DEFAULTS } : b;
}
const HEX = /^#[0-9A-Fa-f]{6}$/;
const FONT = /^[A-Za-z0-9 ]{1,60}$/;

/** Same rules as the CHECK constraints of public.sales_leads. Returns the trimmed input. */
export const LEAD_SIZES = ["", "small", "mid", "large"] as const;
export const LEAD_PLANS = ["", "free", "basic", "pro", "business"] as const;
export const LEAD_STATUSES = ["new", "contacted", "closed"] as const;
export function validateSalesLead(i: import("./types").SalesLeadInput): import("./types").SalesLeadInput {
  const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const o = {
    name: t(i.name), company: t(i.company), email: t(i.email).toLowerCase(), phone: t(i.phone), message: t(i.message),
    companySize: i.companySize, plan: i.plan, locale: i.locale,
  };
  if (o.name.length < 1 || o.name.length > 120) throw new DataValidationError("name");
  if (o.company.length > 160) throw new DataValidationError("company");
  if (o.email.length < 3 || o.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email)) throw new DataValidationError("email");
  if (o.phone.length > 40) throw new DataValidationError("phone");
  if (o.message.length > 2000) throw new DataValidationError("message");
  if (!(LEAD_SIZES as readonly string[]).includes(o.companySize)) throw new DataValidationError("companySize");
  if (!(LEAD_PLANS as readonly string[]).includes(o.plan)) throw new DataValidationError("plan");
  if (o.locale !== "es" && o.locale !== "en") throw new DataValidationError("locale");
  return o;
}
export const isLeadStatus = (v: unknown): v is (typeof LEAD_STATUSES)[number] => typeof v === "string" && (LEAD_STATUSES as readonly string[]).includes(v);

/** Same rules as the CHECK constraints of public.brand_settings. */
export function validateBrand(b: Omit<BrandSettings, "tenantId" | "updatedAt">): void {
  if (typeof b.displayName !== "string" || b.displayName.length > 120) throw new DataValidationError("displayName");
  if (b.logoPath !== null && (typeof b.logoPath !== "string" || b.logoPath.length > 300)) throw new DataValidationError("logoPath");
  for (const k of ["primaryColor", "accentColor", "menuBgColor"] as const) if (!HEX.test(String(b[k]))) throw new DataValidationError(k);
  if (!FONT.test(String(b.headingFont))) throw new DataValidationError("headingFont");
}

// ---------- agent settings ----------
export const clampTone = (n: unknown) => Math.min(5, Math.max(1, Math.round(Number(n)))) as AgentSettings["toneLevel"];
export const clampCrossSell = (n: unknown) => Math.min(3, Math.max(0, Math.round(Number(n)))) as AgentSettings["crossSellLevel"];

// ---------- AI usage ----------
/** First day of the month of `at` (UTC), as "YYYY-MM-01" (Supabase ai_usage.period is a date). */
export const usagePeriod = (at: Date = new Date()) => `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}-01`;
export const nonNeg = (n: unknown) => Math.max(0, Math.floor(Number(n) || 0));

// ---------- AI usage per model / price list ----------
export const MODEL_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
/** Models that are never metered per model (no paid call, or the provider did not say which model answered). */
const UNMETERED_MODELS = new Set(["offline", "unknown", ""]);
/**
 * The model key stored in ai_usage_models: lower case, without a "-YYYYMMDD" date suffix; "other" when it does not
 * look like a model id. null = do not meter per model (offline / unknown / none).
 */
export function normalizeModel(model: unknown): string | null {
  if (typeof model !== "string") return null;
  const m = model.trim().toLowerCase().replace(/-\d{8}$/, "");
  if (UNMETERED_MODELS.has(m)) return null;
  return MODEL_RE.test(m) ? m : "other";
}
/** Splits a call's total input into [uncached, cacheWrite, cacheRead]; uncached never negative. */
export function splitInput(total: unknown, cacheWrite: unknown, cacheRead: unknown): { input: number; cacheWrite: number; cacheRead: number } {
  const cw = nonNeg(cacheWrite), cr = nonNeg(cacheRead);
  return { input: Math.max(0, nonNeg(total) - cw - cr), cacheWrite: cw, cacheRead: cr };
}
/** Same rules as the CHECK constraints of public.ai_model_prices (prices 0..1000, at most 4 decimals). */
export function validateModelPrice(p: ModelPrice): ModelPrice {
  if (typeof p.model !== "string" || !MODEL_RE.test(p.model)) throw new DataValidationError("model");
  if (typeof p.label !== "string" || p.label.length > 80) throw new DataValidationError("label");
  for (const k of ["inputPerMtok", "cacheWritePerMtok", "cacheReadPerMtok", "outputPerMtok"] as const) {
    const n = p[k];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1000 || Math.abs(n * 1e4 - Math.round(n * 1e4)) > 1e-6) throw new DataValidationError(k);
  }
  return { ...p, label: p.label.trim() };
}
/** Official list prices read on 2026-11-30 (https://platform.claude.com/docs/en/about-claude/pricing). Seeds SQLite and the fake; the migration has the same rows. */
export const DEFAULT_MODEL_PRICES: readonly ModelPrice[] = [
  { model: "claude-haiku-5-5", label: "Claude Haiku 5.5", inputPerMtok: 0.1, cacheWritePerMtok: 0.125, cacheReadPerMtok: 0.01, outputPerMtok: 0.5 },
  { model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", inputPerMtok: 2, cacheWritePerMtok: 2.5, cacheReadPerMtok: 0.1, outputPerMtok: 10 },
  { model: "claude-opus-5-5", label: "Claude Opus 5.5", inputPerMtok: 4, cacheWritePerMtok: 5, cacheReadPerMtok: 0.2, outputPerMtok: 20 },
  { model: "claude-fable-5-2", label: "Claude Fable 5.2", inputPerMtok: 8, cacheWritePerMtok: 10, cacheReadPerMtok: 0.2, outputPerMtok: 40 },
];

/** cap - used, never negative (usage.remaining in both backends). */
export const tokensRemaining = (cap: unknown, inputTokens: unknown, outputTokens: unknown): number =>
  Math.max(0, nonNeg(cap) - nonNeg(inputTokens) - nonNeg(outputTokens));

// ---------- legal hold (REVIEW-security-2 H1) ----------
/** Escalation reasons that put a conversation on a STICKY legal hold (product liability / PROFECO evidence). */
export const LEGAL_HOLD_REASONS = ["safety", "legal"] as const;
export const isLegalHoldReason = (r: unknown): boolean => typeof r === "string" && (LEGAL_HOLD_REASONS as readonly string[]).includes(r);

// ---------- tenants (platform-admin list) ----------
/** SQLite (on-prem, owner-operated) default. Supabase self-serve tenants default to SUPABASE_FREE_TOKEN_CAP. */
export const TENANT_DEFAULTS = { plan: "free", status: "active", aiMonthlyTokenCap: 2_000_000 } as const;
/** public.tenants.ai_monthly_token_cap default for new self-serve tenants (migration 20261120013724, REVIEW-security-2 M3). */
export const SUPABASE_FREE_TOKEN_CAP = 300_000;
/** tenants.listAll paging: limit 1..200 (default 50), offset >= 0, search trimmed to 100 chars ("" = no filter). */
export function tenantListArgs(q: { limit?: number; offset?: number; search?: string } = {}): { limit: number; offset: number; search: string } {
  const limit = Math.min(200, Math.max(1, Math.floor(Number(q.limit ?? 50)) || 50));
  const offset = Math.max(0, Math.floor(Number(q.offset ?? 0)) || 0);
  const search = String(q.search ?? "").trim().slice(0, 100);
  return { limit, offset, search };
}

// ---------- customers (same limits as the CHECK constraints of public.customers) ----------
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Trims and validates a customer patch; throws DataValidationError(field). Tags: trimmed, unique, max 20 x 40 chars. */
export function normalizeCustomerPatch(p: {
  name?: unknown; email?: unknown; phone?: unknown; tags?: unknown; notes?: unknown;
}): { name?: string; email?: string | null; phone?: string | null; tags?: string[]; notes?: string } {
  const out: { name?: string; email?: string | null; phone?: string | null; tags?: string[]; notes?: string } = {};
  if (p.name !== undefined) {
    const v = String(p.name ?? "").trim();
    if (v.length > 200) throw new DataValidationError("name");
    out.name = v;
  }
  if (p.email !== undefined) {
    const v = String(p.email ?? "").trim().toLowerCase();
    if (v && (v.length > 320 || !EMAIL_SHAPE.test(v))) throw new DataValidationError("email");
    out.email = v || null;
  }
  if (p.phone !== undefined) {
    const v = String(p.phone ?? "").trim();
    if (v && (v.length > 40 || !/^[+0-9 ()\-.]{4,40}$/.test(v))) throw new DataValidationError("phone");
    out.phone = v || null;
  }
  if (p.tags !== undefined) {
    if (!Array.isArray(p.tags)) throw new DataValidationError("tags");
    const tags = [...new Set(p.tags.map((t) => String(t ?? "").trim()).filter(Boolean))];
    if (tags.length > 20 || tags.some((t) => t.length > 40)) throw new DataValidationError("tags");
    out.tags = tags;
  }
  if (p.notes !== undefined) {
    const v = String(p.notes ?? "");
    if (v.length > 4000) throw new DataValidationError("notes");
    out.notes = v;
  }
  return out;
}

// ---------- billing (Stripe subscriptions) ----------
export const isSubscriptionStatus = (v: unknown): v is (typeof SUBSCRIPTION_STATUSES)[number] =>
  typeof v === "string" && (SUBSCRIPTION_STATUSES as readonly string[]).includes(v);
export const isBillingPlan = (v: unknown): v is BillingPlan => v === "pro" || v === "business";
/** Stripe object ids: cus_..., sub_..., price_..., evt_... (letters, digits, underscore). */
export const STRIPE_ID_RE = /^[A-Za-z0-9_]{3,255}$/;
export const STRIPE_EVENT_ID_RE = /^evt_[A-Za-z0-9_]{3,250}$/;
export const CURRENCY_RE = /^[a-z]{3}$/;
/** Largest amount we accept for one monthly price: 1,000,000.00 in the currency (in centavos). */
export const MAX_OFFER_CENTS = 100_000_000;
/** Smallest: 10.00 (Stripe's minimum charge in MXN). */
export const MIN_OFFER_CENTS = 1_000;

/** Same rules as the CHECK constraints of public.tenant_billing; throws DataValidationError(field). */
export function validateBillingPatch(p: BillingPatch): BillingPatch {
  const out: BillingPatch = {};
  const id = (k: "stripeSubscriptionId" | "priceId") => {
    const v = p[k];
    if (v === undefined) return;
    if (v !== null && (typeof v !== "string" || !STRIPE_ID_RE.test(v))) throw new DataValidationError(k);
    out[k] = v;
  };
  id("stripeSubscriptionId"); id("priceId");
  if (p.plan !== undefined) {
    if (p.plan !== null && !isBillingPlan(p.plan)) throw new DataValidationError("plan");
    out.plan = p.plan;
  }
  if (p.status !== undefined) {
    if (p.status !== null && !isSubscriptionStatus(p.status)) throw new DataValidationError("status");
    out.status = p.status;
  }
  if (p.amount !== undefined) {
    if (p.amount !== null && (!Number.isInteger(p.amount) || p.amount < 0 || p.amount > 1_000_000_000)) throw new DataValidationError("amount");
    out.amount = p.amount;
  }
  if (p.currency !== undefined) {
    const c = p.currency === null ? null : String(p.currency).toLowerCase();
    if (c !== null && !CURRENCY_RE.test(c)) throw new DataValidationError("currency");
    out.currency = c;
  }
  if (p.livemode !== undefined) {
    if (p.livemode !== null && typeof p.livemode !== "boolean") throw new DataValidationError("livemode");
    out.livemode = p.livemode;
  }
  for (const k of ["currentPeriodEnd", "syncedAt", "cancelAt", "pastDueSince"] as const) {
    const v = p[k];
    if (v === undefined) continue;
    if (v !== null && (typeof v !== "string" || Number.isNaN(Date.parse(v)))) throw new DataValidationError(k);
    out[k] = v === null ? null : new Date(v).toISOString();
  }
  if (p.cancelAtPeriodEnd !== undefined) {
    if (typeof p.cancelAtPeriodEnd !== "boolean") throw new DataValidationError("cancelAtPeriodEnd");
    out.cancelAtPeriodEnd = p.cancelAtPeriodEnd;
  }
  return out;
}

/** Offer amount in centavos: whole, MIN_OFFER_CENTS..MAX_OFFER_CENTS. */
export function validateOfferAmount(cents: unknown): number {
  if (typeof cents !== "number" || !Number.isInteger(cents) || cents < MIN_OFFER_CENTS || cents > MAX_OFFER_CENTS) throw new DataValidationError("amount");
  return cents;
}

/** Mexican fiscal data (CFDI 4.0 shapes). RFC: 12 (company) or 13 (person) characters. */
export const RFC_RE = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/;
export const TAX_REGIME_RE = /^\d{3}$/;
export const POSTAL_CODE_RE = /^\d{5}$/;
export const CFDI_USE_RE = /^[A-Z]{1,2}\d{2}$/;
/** SAT c_RegimenFiscal keys by taxpayer type: RFC of 12 characters = persona moral, 13 = persona física (610 and 626 apply to both). */
export const REGIMES_MORAL: readonly string[] = ["601", "603", "610", "620", "622", "623", "624", "626"];
export const REGIMES_FISICA: readonly string[] = ["605", "606", "607", "608", "610", "611", "612", "614", "615", "616", "621", "625", "626"];
/** The date inside an RFC (YYMMDD, after the 3-4 letters) must exist. Feb 29 needs a leap year; the century is unknown, so yy % 4 === 0. */
export function rfcDateValid(rfc: string): boolean {
  const m = /^[A-ZÑ&]{3,4}(\d{2})(\d{2})(\d{2})/.exec(rfc);
  if (!m) return false;
  const yy = Number(m[1]), mm = Number(m[2]), dd = Number(m[3]);
  if (mm < 1 || mm > 12 || dd < 1) return false;
  const days = [31, yy % 4 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mm - 1];
  return dd <= days;
}
/** Trims, upper-cases the RFC and validates like the CHECK constraints of public.tenant_tax_info. */
export function validateTaxInfo(i: TaxInfoInput): TaxInfoInput {
  const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const o = {
    rfc: t(i.rfc).toUpperCase().replace(/\s+/g, ""), legalName: t(i.legalName).replace(/\s+/g, " "), taxRegime: t(i.taxRegime),
    postalCode: t(i.postalCode), cfdiUse: t(i.cfdiUse).toUpperCase(), email: t(i.email).toLowerCase(),
  };
  if (!RFC_RE.test(o.rfc) || o.rfc.length < 12 || o.rfc.length > 13) throw new DataValidationError("rfc");
  if (o.legalName.length < 1 || o.legalName.length > 254) throw new DataValidationError("legalName");
  if (!rfcDateValid(o.rfc)) throw new DataValidationError("rfc");
  if (!TAX_REGIME_RE.test(o.taxRegime)) throw new DataValidationError("taxRegime");
  if (!(o.rfc.length === 12 ? REGIMES_MORAL : REGIMES_FISICA).includes(o.taxRegime)) throw new DataValidationError("taxRegime");
  if (!POSTAL_CODE_RE.test(o.postalCode)) throw new DataValidationError("postalCode");
  if (!CFDI_USE_RE.test(o.cfdiUse)) throw new DataValidationError("cfdiUse");
  if (o.email.length < 3 || o.email.length > 254 || !EMAIL_SHAPE.test(o.email)) throw new DataValidationError("email");
  return o;
}

/** Subscription states that count as "has a live subscription" (the plan is controlled by Stripe). */
export const LIVE_SUBSCRIPTION_STATUSES: readonly string[] = ["trialing", "active", "past_due"];
export const hasLiveSubscription = (status: unknown): boolean => typeof status === "string" && LIVE_SUBSCRIPTION_STATUSES.includes(status);

/** AI units (UIA) per month of each plan: 1 UIA = 1 answer from the assistant. Gratis has no AI (options menu). */
export const PLAN_UIA = { free: 0, basic: 4_000, pro: 12_000, business: 40_000 } as const satisfies Record<TenantPlan, number>;
/** One extra pack: units and price in MXN before IVA (paid once, never expires, used after the month's UIA). */
export const UIA_PACK = { units: 4_000, priceMxn: 490 } as const;
/** Monthly price of each plan in MXN before IVA (the public /precios page and Mercado Pago charge these). */
export const PLAN_PRICE_MXN = { free: 0, basic: 990, pro: 2_490, business: 5_990 } as const satisfies Record<TenantPlan, number>;
/** IVA in Mexico. Prices are shown "+ IVA" and charged with IVA included. */
export const IVA_RATE = 0.16;
/** What Mercado Pago charges for a price before IVA, in centavos (990 -> 114840 = $1,148.40). */
export const withIvaCents = (mxn: number): number => Math.round(mxn * 100 * (1 + IVA_RATE));
export const MP_PLANS = ["basic", "pro", "business"] as const;
export const isMpPlan = (p: unknown): p is "basic" | "pro" | "business" => typeof p === "string" && (MP_PLANS as readonly string[]).includes(p);
/** Mercado Pago ids we store (preapproval ids are alphanumeric; payment ids are numeric). */
export const MP_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Hidden token guard per UIA (an answer uses ~3k tokens; this only stops abuse, customers never see tokens). */
export const TOKENS_PER_UIA_GUARD = 8_000;
export const PLANS: readonly TenantPlan[] = ["free", "basic", "pro", "business"];
export const isPlan = (p: unknown): p is TenantPlan => typeof p === "string" && (PLANS as readonly string[]).includes(p);
/** Monthly token guard of a plan. Gratis keeps the backend's new-tenant default (it does not call the AI). */
export function planAiCap(plan: TenantPlan, backend: "sqlite" | "supabase"): number {
  if (plan === "free") return backend === "supabase" ? SUPABASE_FREE_TOKEN_CAP : TENANT_DEFAULTS.aiMonthlyTokenCap;
  return PLAN_UIA[plan] * TOKENS_PER_UIA_GUARD;
}
/** The tenant fields a plan sets: plan, its UIA and its token guard. */
export const planPatch = (plan: TenantPlan, backend: "sqlite" | "supabase") => ({ plan, aiMonthlyUia: PLAN_UIA[plan], aiMonthlyTokenCap: planAiCap(plan, backend) });
/** UIA left: unused monthly allowance plus the pack balance (both never negative). */
export const uiaRemaining = (allowance: unknown, used: unknown, packBalance: unknown): number =>
  Math.max(0, nonNeg(allowance) - nonNeg(used)) + Math.max(0, Number(packBalance) || 0);

// ---------------------------------------------------------------- Mercado Pago (both backends validate the same way)
const MAX_MP_CENTS = 100_000_000;
const isoOrNull = (v: unknown, field: string): string | null => {
  if (v == null) return null;
  if (typeof v !== "string" || !Number.isFinite(Date.parse(v))) throw new DataValidationError(field);
  return new Date(v).toISOString();
};
const cents = (v: unknown, field: string): number => {
  if (!Number.isInteger(v) || (v as number) <= 0 || (v as number) > MAX_MP_CENTS) throw new DataValidationError(field);
  return v as number;
};
export function validateMpSubscriptionInput(s: MpSubscriptionInput): MpSubscriptionInput {
  if (typeof s.preapprovalId !== "string" || !MP_ID_RE.test(s.preapprovalId)) throw new DataValidationError("preapprovalId");
  if (!isMpPlan(s.plan)) throw new DataValidationError("plan");
  if (typeof s.currency !== "string" || !CURRENCY_RE.test(s.currency)) throw new DataValidationError("currency");
  return { preapprovalId: s.preapprovalId, plan: s.plan, amountCents: cents(s.amountCents, "amountCents"), currency: s.currency, livemode: s.livemode === true, createdBy: String(s.createdBy ?? "").slice(0, 80) };
}
export const isMpStatus = (v: unknown): v is MpSubscriptionStatus => typeof v === "string" && (MP_SUBSCRIPTION_STATUSES as readonly string[]).includes(v);
export function validateMpPatch(p: MpSubscriptionPatch): MpSubscriptionPatch {
  if (!isMpStatus(p.status)) throw new DataValidationError("status");
  return { status: p.status, nextPaymentDate: isoOrNull(p.nextPaymentDate, "nextPaymentDate") };
}
export function validatePackOrderInput(o: MpPackOrderInput): MpPackOrderInput {
  if (!Number.isInteger(o.units) || o.units <= 0 || o.units > 1_000_000) throw new DataValidationError("units");
  if (typeof o.currency !== "string" || !CURRENCY_RE.test(o.currency)) throw new DataValidationError("currency");
  return { units: o.units, amountCents: cents(o.amountCents, "amountCents"), currency: o.currency, livemode: o.livemode === true, createdBy: String(o.createdBy ?? "").slice(0, 80) };
}
