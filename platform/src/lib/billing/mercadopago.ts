// Mercado Pago client and configuration (SERVER ONLY: the access token must never reach the browser). Plain fetch to
// https://api.mercadopago.com with "Authorization: Bearer <MP_ACCESS_TOKEN>". With BILLING_PROVIDER other than
// "mercadopago", or no token, it is OFF. Logs carry short codes only (never amounts, e-mails, tokens or payer data).
import { createHmac, timingSafeEqual } from "node:crypto";
import { billingProvider } from "./provider";

type Env = Record<string, string | undefined>;
const clean = (v: string | undefined) => v?.trim() ?? "";
export const MP_API = "https://api.mercadopago.com";

export const mpAccessToken = (env: Env = process.env): string => clean(env.MP_ACCESS_TOKEN);
export const mpWebhookSecret = (env: Env = process.env): string => clean(env.MP_WEBHOOK_SECRET);

/** Mercado Pago billing is on with BILLING_PROVIDER=mercadopago and an access token. */
export function mpEnabled(env: Env = process.env): boolean {
  return billingProvider(env) === "mercadopago" && mpAccessToken(env) !== "";
}
/**
 * "live" only with MP_LIVE=1 and a token that is not TEST-...; "test" otherwise. null = off. Never the token itself.
 * The prefix alone cannot tell: Mercado Pago's test credentials (and a test seller's) are APP_USR-... too, so charging
 * real money is switched on by hand (fail closed: a forgotten MP_LIVE keeps the payment screens for platform admins).
 */
export function mpMode(env: Env = process.env): "test" | "live" | null {
  if (!mpEnabled(env)) return null;
  if (mpAccessToken(env).startsWith("TEST-")) return "test";
  return clean(env.MP_LIVE) === "1" ? "live" : "test";
}
/** Same rule as Stripe: in test mode only platform admins see the payment screens unless BILLING_TEST_OPEN=1. */
export const mpTestOpen = (env: Env = process.env): boolean => clean(env.BILLING_TEST_OPEN) === "1";
/** Days an unpaid subscription keeps its plan after its due payment date (Mercado Pago retries meanwhile). Default 14. */
export function mpGraceDays(env: Env = process.env): number {
  const raw = clean(env.BILLING_PAST_DUE_GRACE_DAYS);
  const n = Number(raw);
  return raw !== "" && Number.isInteger(n) && n >= 0 && n <= 90 ? n : 14;
}

export interface MpConfig { enabled: boolean; mode: "test" | "live" | null; missing: string[] }
/** Names of missing variables only, never values. */
export function mpConfig(env: Env = process.env): MpConfig {
  const enabled = mpEnabled(env);
  const missing: string[] = [];
  if (billingProvider(env) === "mercadopago") {
    if (!mpAccessToken(env)) missing.push("MP_ACCESS_TOKEN");
    if (!mpWebhookSecret(env)) missing.push("MP_WEBHOOK_SECRET");
    const u = clean(env.PUBLIC_URL);
    if (!/^https:\/\/[^/\s]+$/.test(u.replace(/\/+$/, ""))) missing.push("PUBLIC_URL");
  }
  return { enabled, mode: mpMode(env), missing };
}

// ---------------------------------------------------------------- HTTP
export class MpApiError extends Error {
  constructor(readonly status: number, readonly code: string) { super(`mercadopago_${status}_${code}`); }
}
type Fetch = typeof fetch;
let fetchOverride: Fetch | null = null;
/** Tests only: replaces fetch for Mercado Pago calls (no network). Pass null to restore. */
export function setMpFetchForTests(f: Fetch | null): void { fetchOverride = f; }

const CODE_RE = /^[A-Za-z0-9_.-]{1,60}$/;
async function call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, idempotencyKey?: string, env: Env = process.env): Promise<T> {
  const token = mpAccessToken(env);
  if (!token) throw new MpApiError(0, "not_configured");
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (idempotencyKey) headers["x-idempotency-key"] = idempotencyKey;
  let res: Response;
  try {
    res = await (fetchOverride ?? fetch)(`${MP_API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new MpApiError(0, "network");
  }
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    const c = (json as { error?: unknown; code?: unknown } | null);
    const code = [c?.error, c?.code].map((v) => String(v ?? "")).find((v) => CODE_RE.test(v)) ?? "error";
    throw new MpApiError(res.status, code);
  }
  return json as T;
}

/** Short, non-sensitive code of an error (never the message of a remote response). */
export function mpErrorCode(e: unknown): string {
  if (e instanceof MpApiError) return `${e.status}_${e.code}`;
  const n = (e as { name?: unknown } | null)?.name;
  return typeof n === "string" && CODE_RE.test(n) ? n : "error";
}

// ---------------------------------------------------------------- the resources we use (only the fields we read)
export interface MpPreapproval {
  id?: unknown; status?: unknown; external_reference?: unknown; init_point?: unknown; next_payment_date?: unknown;
  auto_recurring?: { transaction_amount?: unknown; currency_id?: unknown; frequency?: unknown; frequency_type?: unknown } | null;
}
export interface MpPreference { id?: unknown; init_point?: unknown; sandbox_init_point?: unknown }
export interface MpPayment { id?: unknown; status?: unknown; external_reference?: unknown; transaction_amount?: unknown; currency_id?: unknown; live_mode?: unknown }
export interface MpAuthorizedPayment { id?: unknown; preapproval_id?: unknown; status?: unknown }

/** Monthly subscription without a plan: the payer authorizes it on Mercado Pago (init_point) and pays there. */
export function createPreapproval(input: { reason: string; externalReference: string; payerEmail: string; amount: number; backUrl: string }, idempotencyKey: string): Promise<MpPreapproval> {
  return call("POST", "/preapproval", {
    reason: input.reason, external_reference: input.externalReference, payer_email: input.payerEmail, back_url: input.backUrl, status: "pending",
    auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: input.amount, currency_id: "MXN" },
  }, idempotencyKey);
}
export const getPreapproval = (id: string): Promise<MpPreapproval> => call("GET", `/preapproval/${encodeURIComponent(id)}`);
export const setPreapprovalStatus = (id: string, status: "cancelled" | "paused" | "authorized"): Promise<MpPreapproval> =>
  call("PUT", `/preapproval/${encodeURIComponent(id)}`, { status });

/** One-time Checkout Pro payment for a UIA pack. Expires after 24 h so an old link cannot be paid much later. */
export function createPackPreference(input: { orderId: string; title: string; amount: number; backUrl: string; notificationUrl: string; now?: Date }): Promise<MpPreference> {
  const now = input.now ?? new Date();
  return call("POST", "/checkout/preferences", {
    items: [{ id: "uia-pack", title: input.title, quantity: 1, currency_id: "MXN", unit_price: input.amount }],
    external_reference: `pack:${input.orderId}`,
    back_urls: { success: input.backUrl, pending: input.backUrl, failure: input.backUrl },
    auto_return: "approved",
    notification_url: input.notificationUrl,
    expires: true, expiration_date_from: now.toISOString(), expiration_date_to: new Date(now.getTime() + 86_400_000).toISOString(),
  }, `pack-${input.orderId}`);
}
export const getPayment = (id: string): Promise<MpPayment> => call("GET", `/v1/payments/${encodeURIComponent(id)}`);
export const getAuthorizedPayment = (id: string): Promise<MpAuthorizedPayment> => call("GET", `/authorized_payments/${encodeURIComponent(id)}`);

// ---------------------------------------------------------------- webhook signature
/**
 * Verifies Mercado Pago's `x-signature` header ("ts=<seconds>,v1=<hex>"): HMAC-SHA256 with MP_WEBHOOK_SECRET over the
 * manifest "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" (id and request-id left out when absent), compared in
 * constant time. Same algorithm as Mercado Pago's official Node SDK (src/utils/webhook). `toleranceS` rejects old ts.
 */
/**
 * Why a notification failed the signature check, as short codes only (never the secret, its length, a hash, an id or
 * payer data): which inputs were present, how old ts is, and which alternative manifest (if any) WOULD have matched.
 * Diagnostic for the rejected-notification log; never used to accept a notification.
 */
export function mpSignatureDiag(input: { signature: string | null; requestId: string | null; queryDataId: string | null; bodyDataId: string | null; queryId: string | null; secret: string; sourceNews: string | null; topic: string | null; nowMs?: number }): string {
  const sig = input.signature ?? "";
  const ts = /(?:^|,)\s*ts\s*=\s*(\d{1,13})/i.exec(sig)?.[1] ?? "";
  const v1 = (sig.match(/(?:^|,)\s*v1\s*=/gi) ?? []).length;
  const drift = ts ? Math.round(((input.nowMs ?? Date.now()) - Number(ts) * 1000) / 1000) : null;
  const word = (v: string | null, ok: string[]) => (v == null || v === "" ? "-" : ok.includes(v) ? v : "other");
  const tryIt = (dataId: string | null, requestId: string | null) =>
    verifyMpSignature({ signature: input.signature, requestId, dataId, secret: input.secret });
  const alts: [string, string | null, string | null][] = [
    ["query_noreq", input.queryDataId, null], ["body", input.bodyDataId, input.requestId], ["body_noreq", input.bodyDataId, null],
    ["id", input.queryId, input.requestId], ["id_noreq", input.queryId, null], ["noid", null, input.requestId], ["noid_noreq", null, null],
  ];
  const match = alts.find(([, d, r]) => tryIt(d, r))?.[0] ?? "none";
  return [
    `sig=${sig ? 1 : 0}`, `ts=${ts ? 1 : 0}`, `v1=${v1}`, `drift_s=${drift ?? "-"}`, `req=${input.requestId?.trim() ? 1 : 0}`,
    `qdid=${input.queryDataId ? 1 : 0}`, `bdid=${input.bodyDataId ? 1 : 0}`, `qid=${input.queryId ? 1 : 0}`,
    `src=${word(input.sourceNews, ["webhooks", "ipn"])}`,
    `topic=${word(input.topic, ["payment", "merchant_order", "subscription_preapproval", "subscription_authorized_payment", "subscription_preapproval_plan"])}`,
    `alt=${match}`,
  ].join(" ");
}

export function verifyMpSignature(input: { signature: string | null; requestId: string | null; dataId: string | null; secret: string; nowMs?: number; toleranceS?: number }): boolean {
  if (!input.secret || !input.signature || input.signature.length > 512) return false;
  let ts = "";
  const hashes: string[] = [];
  for (const part of input.signature.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim().toLowerCase(), v = part.slice(i + 1).trim();
    if (k === "ts") ts = v;
    else if (k === "v1") hashes.push(v);
  }
  if (!/^\d{1,13}$/.test(ts) || !hashes.length) return false;
  if (input.toleranceS !== undefined) {
    const drift = Math.abs((input.nowMs ?? Date.now()) - Number(ts) * 1000) / 1000;
    if (drift > input.toleranceS) return false;
  }
  const dataId = input.dataId?.trim();
  const requestId = input.requestId?.trim();
  // Mercado Pago's docs ask for an alphanumeric data.id in lower case; its SDK signs it as received. Accept either.
  const ids = dataId ? [...new Set([dataId, dataId.toLowerCase()])] : [""];
  const expected = ids.map((id) => {
    const parts: string[] = [];
    if (id) parts.push(`id:${id}`);
    if (requestId) parts.push(`request-id:${requestId}`);
    parts.push(`ts:${ts}`);
    return createHmac("sha256", input.secret).update(`${parts.join(";")};`).digest();
  });
  return hashes.some((h) => {
    if (!/^[0-9a-f]{64}$/i.test(h)) return false;
    const got = Buffer.from(h, "hex");
    return expected.some((e) => got.length === e.length && timingSafeEqual(got, e));
  });
}
