// Stripe client and configuration (SERVER ONLY). Never import this from a "use client" file: the secret key must
// never reach the browser. With STRIPE_SECRET_KEY empty billing is OFF and the whole app behaves as before.
// Logs carry codes only (never amounts, e-mails or tax data).
import Stripe from "stripe";
import { billingProvider } from "./provider";

/** Pinned on purpose: the SDK types and our field reads match exactly this API version. */
export const STRIPE_API_VERSION = "2026-11-18.endive" as const;

type Env = Record<string, string | undefined>;
const clean = (v: string | undefined) => v?.trim() ?? "";

/** Stripe billing is on only with BILLING_PROVIDER=stripe AND a secret key (off by default since 2026-12-04). */
export function billingEnabled(env: Env = process.env): boolean {
  return billingProvider(env) === "stripe" && clean(env.STRIPE_SECRET_KEY) !== "";
}

/** "test" / "live" from the key prefix (a boolean-like fact, never the key itself). null = billing off. */
export function stripeMode(env: Env = process.env): "test" | "live" | null {
  const k = clean(env.STRIPE_SECRET_KEY);
  if (!k || billingProvider(env) !== "stripe") return null;
  return k.startsWith("sk_live_") || k.startsWith("rk_live_") ? "live" : "test";
}

export const proPriceId = (env: Env = process.env): string => clean(env.STRIPE_PRO_PRICE_ID);
export const businessProductId = (env: Env = process.env): string => clean(env.STRIPE_BUSINESS_PRODUCT_ID);
export const webhookSecret = (env: Env = process.env): string => clean(env.STRIPE_WEBHOOK_SECRET);

let client: { key: string; stripe: Stripe } | null = null;
let override: Stripe | null = null;

/** Tests only: replaces the SDK client (no network). Pass null to restore. */
export function setStripeForTests(s: Stripe | null): void {
  override = s;
  priceCache = null;
}

/** Lazy singleton. Throws when billing is off: callers check billingEnabled() first. */
export function getStripe(env: Env = process.env): Stripe {
  if (override) return override;
  const key = clean(env.STRIPE_SECRET_KEY);
  if (!key) throw new Error("stripe_not_configured");
  if (!client || client.key !== key) {
    client = { key, stripe: new Stripe(key, { apiVersion: STRIPE_API_VERSION, maxNetworkRetries: 1, timeout: 15_000 }) };
  }
  return client.stripe;
}

// ---------------------------------------------------------------- Pro price (shown on /precios and "Plan y uso")
export type TaxBehavior = "inclusive" | "exclusive" | "unspecified";
export interface ProPrice {
  /** Smallest currency unit (centavos). */
  amount: number;
  /** Lower case ISO code, e.g. "mxn". */
  currency: string;
  taxBehavior: TaxBehavior;
}

const PRICE_TTL_MS = 10 * 60 * 1000;
let priceCache: { at: number; key: string; value: ProPrice | null } | null = null;

/**
 * The Pro price read from Stripe (prices.retrieve), cached in memory for 10 minutes. null when billing is off, the
 * price id is missing, the price is not a usable recurring monthly amount or Stripe could not be reached (failures
 * are cached for one minute so a Stripe outage does not slow every page).
 */
export async function getProPrice(now = Date.now(), env: Env = process.env): Promise<ProPrice | null> {
  if (!billingEnabled(env) && !override) return null;
  const id = proPriceId(env);
  if (!id) return null;
  if (priceCache && priceCache.key === id && now - priceCache.at < (priceCache.value ? PRICE_TTL_MS : 60_000)) return priceCache.value;
  let value: ProPrice | null = null;
  try {
    const p = await getStripe(env).prices.retrieve(id);
    if (p.active && p.unit_amount != null && p.recurring?.interval === "month") {
      const tb = p.tax_behavior;
      value = { amount: p.unit_amount, currency: String(p.currency).toLowerCase(), taxBehavior: tb === "inclusive" ? "inclusive" : tb === "exclusive" ? "exclusive" : "unspecified" };
    }
  } catch (e) {
    console.error(`[billing] pro price not read: ${errorCode(e)}`);
  }
  priceCache = { at: now, key: id, value };
  return value;
}

/** Short, non-sensitive code of an error (Stripe type/code or the error name): never the message. */
export function errorCode(e: unknown): string {
  const x = e as { type?: unknown; code?: unknown; name?: unknown } | null;
  const pick = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.-]{1,60}$/.test(v) ? v : "");
  return pick(x?.code) || pick(x?.type) || pick(x?.name) || "error";
}

// ---------------------------------------------------------------- configuration facts (names only, never values)
/**
 * PUBLIC_URL without a trailing slash, only when it is an https address (or plain http on localhost for development).
 * Checkout and the Portal return URLs are built from it and NEVER from the request's Host header, which a client controls.
 */
export function publicBaseUrl(env: Env = process.env): string {
  const u = clean(env.PUBLIC_URL).replace(/\/+$/, "");
  return /^https:\/\/[^/\s]+$/.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u) ? u : "";
}

export interface BillingConfig {
  enabled: boolean; mode: "test" | "live" | null;
  /** Variables billing needs to work end to end and that are still empty. */
  missing: string[];
  /** Negocio quotes need STRIPE_BUSINESS_PRODUCT_ID. */
  quotesReady: boolean;
}
export function billingConfig(env: Env = process.env): BillingConfig {
  const enabled = billingEnabled(env);
  const missing: string[] = [];
  if (enabled) {
    if (!webhookSecret(env)) missing.push("STRIPE_WEBHOOK_SECRET");
    if (!proPriceId(env)) missing.push("STRIPE_PRO_PRICE_ID");
    if (!publicBaseUrl(env)) missing.push("PUBLIC_URL");
  }
  return { enabled, mode: stripeMode(env), missing, quotesReady: enabled && businessProductId(env) !== "" };
}

/** Test keys on a production site: the payment screens stay hidden from real owners unless STRIPE_TEST_OPEN=1. */
export const testOpen = (env: Env = process.env): boolean => clean(env.STRIPE_TEST_OPEN) === "1";
/** Grace days a past_due subscription keeps its plan (counted from when we first saw it). Default 14. */
export function pastDueGraceDays(env: Env = process.env): number {
  const raw = clean(env.BILLING_PAST_DUE_GRACE_DAYS);
  const n = Number(raw);
  return raw !== "" && Number.isInteger(n) && n >= 0 && n <= 90 ? n : 14; // empty / invalid = the default, never 0
}
