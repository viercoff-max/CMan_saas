// Mercado Pago billing on the SQLite store with a FAKE Mercado Pago API (setMpFetchForTests: no network):
// signature check, pure sync rules, owner flows (subscribe / cancel / pack), applying Mercado Pago's state, the lazy
// "paid period is over" check, the webhook route and the server actions. Cross-tenant: a notification only ever
// changes the business that owns OUR stored id.
import "@/e2e/setup";
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());

import { asUser, newTenant, type TestTenant } from "@/e2e/helpers";
import { getDb } from "@/lib/db";
import { sign } from "@/lib/crypto";
import { hashPassword } from "@/lib/auth";
import { getData } from "@/lib/data";
import { DEMO_ACTOR } from "@/lib/demo/content";
import { DEMO_BUSINESS_ACTION } from "@/lib/demo/business";
import { mpBuyPackAction, mpCancelAction, mpSubscribeAction } from "@/app/(app)/billing/actions";
import { POST as webhook } from "@/app/api/webhooks/mercadopago/route";
import type { TenantPlan } from "@/lib/data/types";
import type { BillingActor } from "../flows";
import { billingEnabled } from "../stripe";
import { mpConfig, mpEnabled, mpMode, mpSignatureDiag, setMpFetchForTests, verifyMpSignature } from "../mercadopago";
import { cancelMpSubscriptions, enforceMpPlan, handlePayment, isMpCheckoutUrl, startMpSubscription, startPackPurchase, syncPreapproval } from "../mp-flows";
import { givesPlan, lapsedPlan, matchesRow, planFromSubscriptions, snapshotFromPreapproval, subscriptionRef } from "../mp-sync";

const ENV_KEYS = ["BILLING_PROVIDER", "MP_ACCESS_TOKEN", "MP_WEBHOOK_SECRET", "BILLING_TEST_OPEN", "MP_LIVE", "PUBLIC_URL", "PLATFORM_ADMIN_EMAILS", "BILLING_PAST_DUE_GRACE_DAYS", "STRIPE_SECRET_KEY"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const SECRET = "mp_webhook_secret_for_unit_tests_0123456789";
const BASE = "https://inbox.test";
const DAY = 86_400_000;

// ---------------------------------------------------------------- the fake Mercado Pago API
type Obj = Record<string, unknown>;
interface Call { method: string; path: string; body: Obj | null; headers: Record<string, string> }
let calls: Call[];
let preapprovals: Map<string, Obj>;
let payments: Map<string, Obj>;
let authorized: Map<string, Obj>;
let failNext: { path: RegExp; status: number } | null;
let seq = 0;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const body = init?.body ? (JSON.parse(String(init.body)) as Obj) : null;
  calls.push({ method, path: url.pathname, body, headers: (init?.headers ?? {}) as Record<string, string> });
  if (failNext && failNext.path.test(url.pathname)) { const s = failNext.status; failNext = null; return reply(s, { error: "internal_error", message: "boom with payer@example.test" }); }
  if (method === "POST" && url.pathname === "/preapproval") {
    const id = `pre${(++seq).toString().padStart(6, "0")}${randomUUID().slice(0, 8)}`;
    const p = { id, status: "pending", external_reference: body!.external_reference, auto_recurring: body!.auto_recurring, init_point: `https://www.mercadopago.com.mx/subscriptions/checkout?preapproval_id=${id}` };
    preapprovals.set(id, p);
    return reply(201, p);
  }
  const m = url.pathname.match(/^\/preapproval\/([^/]+)$/);
  if (m) {
    const p = preapprovals.get(decodeURIComponent(m[1]));
    if (!p) return reply(404, { error: "not_found" });
    if (method === "PUT") Object.assign(p, body);
    return reply(200, p);
  }
  if (method === "POST" && url.pathname === "/checkout/preferences") {
    const id = `pref-${++seq}`;
    return reply(201, { id, init_point: `https://www.mercadopago.com.mx/checkout/v1/redirect?pref_id=${id}`, sandbox_init_point: `https://sandbox.mercadopago.com.mx/checkout/v1/redirect?pref_id=${id}` });
  }
  const pay = url.pathname.match(/^\/v1\/payments\/([^/]+)$/);
  if (pay) { const p = payments.get(pay[1]); return p ? reply(200, p) : reply(404, { error: "not_found" }); }
  const ap = url.pathname.match(/^\/authorized_payments\/([^/]+)$/);
  if (ap) { const p = authorized.get(ap[1]); return p ? reply(200, p) : reply(404, { error: "not_found" }); }
  return reply(404, { error: "not_found" });
}

function mpOn(over: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-0000-not-a-real-token", MP_WEBHOOK_SECRET: SECRET, BILLING_TEST_OPEN: "1", PUBLIC_URL: BASE, ...over });
}
beforeEach(() => {
  calls = []; preapprovals = new Map(); payments = new Map(); authorized = new Map(); failNext = null;
  mpOn();
  setMpFetchForTests(fakeFetch as typeof fetch);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => { setMpFetchForTests(null); asUser(null); vi.restoreAllMocks(); });

const actor = (t: TestTenant, over: Partial<BillingActor> = {}): BillingActor => ({ tenantId: t.tenantId, userId: t.userId, email: "dueno@example.test", role: "owner", locale: "es", ...over });
async function addUser(tenantId: string, role: "agent" | "admin" | "owner"): Promise<TestTenant> {
  const userId = randomUUID();
  getDb().prepare("INSERT INTO users (id, tenant_id, email, name, password_hash, role) VALUES (?,?,?,?,?,?)")
    .run(userId, tenantId, `${role}-${userId}@example.test`, role, hashPassword("not-a-real-password"), role);
  const payload = `${userId}.${tenantId}.${Date.now() + 3_600_000}`;
  return { tenantId, userId, cookie: `${payload}.${sign(payload)}` };
}
const planOf = async (tenantId: string): Promise<TenantPlan | undefined> => (await getData().tenants.get(tenantId))?.plan;
const subsOf = (tenantId: string) => getData().mercadopago.subscriptions(tenantId);
const redirectOf = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x) => x) as { digest?: string } | Response | null;
  if (e instanceof Response) return `status:${e.status}`;
  return String(e?.digest ?? "").split(";").find((s) => s.startsWith("/") || s.startsWith("http")) ?? String(e?.digest ?? "no-throw");
};
const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

/** Subscribes `t` to `plan` and lets Mercado Pago authorize it (next payment in `nextInDays`). */
async function subscribed(t: TestTenant, plan: "basic" | "pro" | "business", nextInDays = 30) {
  const r = await startMpSubscription(actor(t), plan, BASE);
  expect(r.ok).toBe(true);
  const [row] = await subsOf(t.tenantId);
  Object.assign(preapprovals.get(row.preapprovalId)!, { status: "authorized", next_payment_date: new Date(Date.now() + nextInDays * DAY).toISOString() });
  expect(await syncPreapproval(row.preapprovalId)).toEqual({ applied: true, code: "authorized" });
  return row.preapprovalId;
}

// ================================================================== configuration
describe("configuration", () => {
  it("BILLING_PROVIDER picks the provider: Stripe keys do nothing with mercadopago, and MP is off without its token", () => {
    expect(mpEnabled({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-x" })).toBe(true);
    expect(mpEnabled({ BILLING_PROVIDER: "stripe", MP_ACCESS_TOKEN: "TEST-x" })).toBe(false);
    expect(mpEnabled({ MP_ACCESS_TOKEN: "TEST-x" })).toBe(false);
    expect(mpEnabled({ BILLING_PROVIDER: "mercadopago" })).toBe(false);
    expect(billingEnabled({ BILLING_PROVIDER: "mercadopago", STRIPE_SECRET_KEY: "sk_live_x" })).toBe(false);
    expect(billingEnabled({ STRIPE_SECRET_KEY: "sk_live_x" })).toBe(false); // Stripe is off unless chosen
    expect(mpMode({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-x" })).toBe("test");
    // APP_USR- is also what Mercado Pago's test credentials look like: live only with MP_LIVE=1, never with TEST-.
    expect(mpMode({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "APP_USR-x" })).toBe("test");
    expect(mpMode({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "APP_USR-x", MP_LIVE: "true" })).toBe("test");
    expect(mpMode({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "APP_USR-x", MP_LIVE: "1" })).toBe("live");
    expect(mpMode({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-x", MP_LIVE: "1" })).toBe("test");
    expect(mpMode({ BILLING_PROVIDER: "", MP_ACCESS_TOKEN: "APP_USR-x", MP_LIVE: "1" })).toBeNull();
    expect(mpConfig({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-x", PUBLIC_URL: "http://a.test" }).missing).toEqual(["MP_WEBHOOK_SECRET", "PUBLIC_URL"]);
    expect(JSON.stringify(mpConfig({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-secretvalue" }))).not.toContain("secretvalue");
  });
  it("only follows checkout links on Mercado Pago's own sites", () => {
    expect(isMpCheckoutUrl("https://www.mercadopago.com.mx/checkout/v1/redirect?pref_id=1")).toBe(true);
    expect(isMpCheckoutUrl("https://sandbox.mercadopago.com.mx/x")).toBe(true);
    expect(isMpCheckoutUrl("https://mercadopago.com/x")).toBe(true);
    for (const u of ["http://www.mercadopago.com.mx/x", "https://mercadopago.com.mx.evil.test/x", "https://evilmercadopago.com/x", "javascript:alert(1)", 42, null])
      expect(isMpCheckoutUrl(u), String(u)).toBe(false);
  });
});

// ================================================================== signature
describe("mpSignatureDiag", () => {
  const sig = (manifest: string) => createHmac("sha256", SECRET).update(manifest).digest("hex");
  const ts = "1700000000";
  const base = { requestId: "req-1", queryDataId: "123456", bodyDataId: "123456", queryId: null, secret: SECRET, sourceNews: "webhooks", topic: "payment", nowMs: Number(ts) * 1000 + 5000 };
  it("names the alternative manifest that would match, as codes only (no secret, id, hash or request id)", () => {
    const noReq = `ts=${ts},v1=${sig(`id:123456;ts:${ts};`)}`;
    const out = mpSignatureDiag({ ...base, signature: noReq });
    expect(out).toBe("sig=1 ts=1 v1=1 drift_s=5 req=1 qdid=1 bdid=1 qid=0 src=webhooks topic=payment alt=query_noreq");
    for (const leak of [SECRET, "123456", "req-1", sig(`id:123456;ts:${ts};`)]) expect(out).not.toContain(leak);
    const ipn = `ts=${ts},v1=${sig(`id:777;request-id:req-1;ts:${ts};`)}`;
    expect(mpSignatureDiag({ ...base, queryDataId: null, bodyDataId: null, queryId: "777", signature: ipn, sourceNews: "ipn" })).toMatch(/ src=ipn .* alt=id$/);
  });
  it("wrong secret or no header: alt=none; unknown words are 'other'", () => {
    const other = `ts=${ts},v1=${createHmac("sha256", "not-the-secret").update(`id:123456;request-id:req-1;ts:${ts};`).digest("hex")}`;
    expect(mpSignatureDiag({ ...base, signature: other })).toContain("alt=none");
    expect(mpSignatureDiag({ ...base, signature: null, sourceNews: "<script>", topic: "x@y" })).toBe("sig=0 ts=0 v1=0 drift_s=- req=1 qdid=1 bdid=1 qid=0 src=other topic=other alt=none");
  });
});

describe("verifyMpSignature", () => {
  const ts = "1764850000";
  const sig = (manifest: string, secret = SECRET) => createHmac("sha256", secret).update(manifest).digest("hex");
  it("accepts Mercado Pago's manifest id;request-id;ts and rejects anything else", () => {
    const good = `ts=${ts},v1=${sig(`id:123456;request-id:req-1;ts:${ts};`)}`;
    expect(verifyMpSignature({ signature: good, requestId: "req-1", dataId: "123456", secret: SECRET })).toBe(true);
    expect(verifyMpSignature({ signature: ` ts = ${ts} , v1 = ${sig(`id:123456;request-id:req-1;ts:${ts};`)} `, requestId: "req-1", dataId: "123456", secret: SECRET })).toBe(true);
    expect(verifyMpSignature({ signature: good, requestId: "req-2", dataId: "123456", secret: SECRET })).toBe(false);
    expect(verifyMpSignature({ signature: good, requestId: "req-1", dataId: "123457", secret: SECRET })).toBe(false);
    expect(verifyMpSignature({ signature: good, requestId: "req-1", dataId: "123456", secret: "other" })).toBe(false);
    expect(verifyMpSignature({ signature: good, requestId: "req-1", dataId: "123456", secret: "" })).toBe(false);
    expect(verifyMpSignature({ signature: `ts=${Number(ts) + 1},v1=${sig(`id:123456;request-id:req-1;ts:${ts};`)}`, requestId: "req-1", dataId: "123456", secret: SECRET })).toBe(false);
    for (const bad of [null, "", "v1=abc", `ts=${ts}`, `ts=abc,v1=${sig("x")}`, `ts=${ts},v1=zz`, `ts=${ts},v1=${"a".repeat(600)}`])
      expect(verifyMpSignature({ signature: bad, requestId: "req-1", dataId: "123456", secret: SECRET }), String(bad)).toBe(false);
  });
  it("leaves out the parts that are absent, and accepts an alphanumeric id signed in lower case", () => {
    expect(verifyMpSignature({ signature: `ts=${ts},v1=${sig(`id:9;ts:${ts};`)}`, requestId: null, dataId: "9", secret: SECRET })).toBe(true);
    expect(verifyMpSignature({ signature: `ts=${ts},v1=${sig(`request-id:r;ts:${ts};`)}`, requestId: "r", dataId: null, secret: SECRET })).toBe(true);
    expect(verifyMpSignature({ signature: `ts=${ts},v1=${sig(`id:abc123XY;ts:${ts};`)}`, requestId: null, dataId: "abc123XY", secret: SECRET })).toBe(true);
    expect(verifyMpSignature({ signature: `ts=${ts},v1=${sig(`id:abc123xy;ts:${ts};`)}`, requestId: null, dataId: "abc123XY", secret: SECRET })).toBe(true);
  });
  it("rejects an old timestamp when a tolerance is given", () => {
    const s = `ts=${ts},v1=${sig(`id:1;ts:${ts};`)}`;
    expect(verifyMpSignature({ signature: s, requestId: null, dataId: "1", secret: SECRET, nowMs: Number(ts) * 1000 + 60_000, toleranceS: 300 })).toBe(true);
    expect(verifyMpSignature({ signature: s, requestId: null, dataId: "1", secret: SECRET, nowMs: Number(ts) * 1000 + 600_000, toleranceS: 300 })).toBe(false);
  });
});

// ================================================================== pure sync rules
describe("mp-sync", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");
  const sub = (o: Partial<{ plan: "basic" | "pro" | "business"; status: "pending" | "authorized" | "paused" | "cancelled"; nextPaymentDate: string | null; endsAt: string | null; createdAt: string }>) =>
    ({ plan: "basic" as const, status: "authorized" as const, nextPaymentDate: "2027-01-01T00:00:00.000Z", endsAt: null, createdAt: "2026-12-01T00:00:00.000Z", ...o });
  it("snapshotFromPreapproval keeps only well-formed fields", () => {
    expect(snapshotFromPreapproval({ id: "pre_1", status: "authorized", external_reference: "sub:t:basic", next_payment_date: "2027-01-01T00:00:00Z", auto_recurring: { transaction_amount: 1148.4, currency_id: "MXN" } }))
      .toEqual({ id: "pre_1", status: "authorized", externalReference: "sub:t:basic", amountCents: 114840, currency: "mxn", nextPaymentDate: "2027-01-01T00:00:00.000Z" });
    expect(snapshotFromPreapproval({ id: "pre_1", status: "weird" })).toBeNull();
    expect(snapshotFromPreapproval({ id: "bad id!", status: "authorized" })).toBeNull();
    expect(snapshotFromPreapproval(null)).toBeNull();
    expect(snapshotFromPreapproval({ id: 77, status: "pending", auto_recurring: { transaction_amount: -1, currency_id: "pesos" }, next_payment_date: "soon" }))
      .toMatchObject({ id: "77", amountCents: null, currency: null, nextPaymentDate: null });
  });
  it("matchesRow: same business+plan reference, amount and currency", () => {
    const row = { tenantId: "t1", plan: "basic" as const, amountCents: 114840, currency: "mxn" };
    const snap = { id: "p", status: "authorized" as const, externalReference: subscriptionRef("t1", "basic"), amountCents: 114840, currency: "mxn", nextPaymentDate: null };
    expect(matchesRow(snap, row)).toBe(true);
    expect(matchesRow({ ...snap, externalReference: subscriptionRef("t2", "basic") }, row)).toBe(false);
    expect(matchesRow({ ...snap, externalReference: subscriptionRef("t1", "pro") }, row)).toBe(false);
    expect(matchesRow({ ...snap, amountCents: 100 }, row)).toBe(false);
    expect(matchesRow({ ...snap, currency: "usd" }, row)).toBe(false);
  });
  it("givesPlan / planFromSubscriptions / lapsedPlan", () => {
    expect(givesPlan(sub({}), now, 14)).toBe(true);
    expect(givesPlan(sub({ nextPaymentDate: "2026-11-30T00:00:00.000Z" }), now, 14)).toBe(true); // inside grace
    expect(givesPlan(sub({ nextPaymentDate: "2026-11-30T00:00:00.000Z" }), now, 7)).toBe(false); // overdue
    expect(givesPlan(sub({ status: "cancelled", endsAt: "2026-12-20T00:00:00.000Z" }), now, 14)).toBe(true);
    expect(givesPlan(sub({ status: "cancelled", endsAt: "2026-12-01T00:00:00.000Z" }), now, 14)).toBe(false);
    expect(givesPlan(sub({ status: "paused" }), now, 14)).toBe(false);
    expect(planFromSubscriptions([], now, 14)).toBeNull();
    expect(planFromSubscriptions([sub({ status: "pending" })], now, 14)).toBeNull();
    expect(planFromSubscriptions([sub({ plan: "basic", createdAt: "2026-11-01T00:00:00.000Z" }), sub({ plan: "pro", createdAt: "2026-12-05T00:00:00.000Z" })], now, 14)).toBe("pro");
    expect(planFromSubscriptions([sub({ status: "paused" })], now, 14)).toBe("free");
    expect(lapsedPlan([sub({ status: "paused" })], "basic", now, 14)).toBe("free");
    expect(lapsedPlan([sub({ status: "paused" })], "business", now, 14)).toBeNull(); // a plan set by hand is left alone
    expect(lapsedPlan([sub({})], "basic", now, 14)).toBeNull();
    expect(lapsedPlan([sub({ status: "pending" })], "basic", now, 14)).toBeNull();
    expect(lapsedPlan([sub({ status: "paused" })], "free", now, 14)).toBeNull();
  });
});

// ================================================================== subscribe
describe("startMpSubscription", () => {
  it("creates a monthly MXN preapproval with the server's price + IVA, our reference and PUBLIC_URL; stores it pending", async () => {
    const t = await newTenant("MP Básico", { plan: "free" });
    const r = await startMpSubscription(actor(t), "basic", BASE);
    expect(r).toMatchObject({ ok: true });
    expect((r as { url: string }).url).toMatch(/^https:\/\/www\.mercadopago\.com\.mx\//);
    const post = calls.find((c) => c.method === "POST" && c.path === "/preapproval")!;
    expect(post.body).toMatchObject({
      external_reference: `sub:${t.tenantId}:basic`, payer_email: "dueno@example.test", back_url: `${BASE}/billing?mp=subscription`, status: "pending",
      auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 1148.4, currency_id: "MXN" },
    });
    expect(post.headers.authorization).toBe("Bearer TEST-0000-not-a-real-token");
    expect(post.headers["x-idempotency-key"]).toMatch(new RegExp(`^sub-${t.tenantId}-basic-\\d+$`));
    const [row] = await subsOf(t.tenantId);
    expect(row).toMatchObject({ plan: "basic", status: "pending", amountCents: 114840, currency: "mxn", livemode: false });
    expect(await planOf(t.tenantId)).toBe("free"); // nothing changes before Mercado Pago authorizes it
    expect(await getData().audit.find(t.tenantId, { action: "billing.mp_subscription_started" })).toBe("plan=basic");
  });
  it("prices: Pro $2,490 and Negocio $5,990 + IVA", async () => {
    const t = await newTenant("MP precios", { plan: "free" });
    await startMpSubscription(actor(t), "pro", BASE);
    await startMpSubscription(actor(t), "business", BASE);
    expect(calls.filter((c) => c.path === "/preapproval").map((c) => (c.body!.auto_recurring as Obj).transaction_amount)).toEqual([2888.4, 6948.4]);
  });
  it("refuses: not the owner, no e-mail, already on that plan, a demo business, test mode for real owners, billing off", async () => {
    const t = await newTenant("MP refusals", { plan: "free" });
    for (const role of ["admin", "agent"]) expect(await startMpSubscription(actor(t, { role }), "pro", BASE)).toEqual({ ok: false, error: "forbidden" });
    expect(await startMpSubscription(actor(t, { email: "" }), "pro", BASE)).toEqual({ ok: false, error: "no_email" });
    expect(await startMpSubscription(actor(t), "pro", "")).toEqual({ ok: false, error: "not_configured" });
    expect(calls).toEqual([]);
    await subscribed(t, "pro");
    expect(await startMpSubscription(actor(t), "pro", BASE)).toEqual({ ok: false, error: "already" });

    const demo = await newTenant("MP demo", { plan: "free" });
    await getData().audit.log(demo.tenantId, DEMO_ACTOR, DEMO_BUSINESS_ACTION, "template:cocina");
    expect(await startMpSubscription(actor(demo), "basic", BASE)).toEqual({ ok: false, error: "demo" });

    const owner = await newTenant("MP test mode", { plan: "free" });
    delete process.env.BILLING_TEST_OPEN; // TEST- credentials: real owners do not see payments
    expect(await startMpSubscription(actor(owner), "basic", BASE)).toEqual({ ok: false, error: "test_mode" });
    process.env.MP_ACCESS_TOKEN = "APP_USR-0000-not-a-real-token"; // test credentials with the APP_USR- prefix, no MP_LIVE
    expect(await startMpSubscription(actor(owner), "basic", BASE)).toEqual({ ok: false, error: "test_mode" });
    process.env.MP_ACCESS_TOKEN = "TEST-0000-not-a-real-token";
    mpOn({ BILLING_PROVIDER: "stripe" });
    expect(await startMpSubscription(actor(owner), "basic", BASE)).toEqual({ ok: false, error: "not_configured" });
    expect(await subsOf(owner.tenantId)).toEqual([]);
  });
  it("a Mercado Pago error or a checkout link off Mercado Pago is 'failed' and logs a code only (no payer data)", async () => {
    const t = await newTenant("MP failure", { plan: "free" });
    failNext = { path: /^\/preapproval$/, status: 500 };
    expect(await startMpSubscription(actor(t), "basic", BASE)).toEqual({ ok: false, error: "failed" });
    const logged = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(" ");
    expect(logged).toContain("500_internal_error");
    expect(logged).not.toContain("@example.test");
    expect(await subsOf(t.tenantId)).toEqual([]);
  });
});

// ================================================================== applying Mercado Pago's state
describe("syncPreapproval", () => {
  it("authorized -> the plan with its UIA; a later upgrade cancels the old subscription at Mercado Pago", async () => {
    const t = await newTenant("MP sync", { plan: "free" });
    const basic = await subscribed(t, "basic");
    expect(await planOf(t.tenantId)).toBe("basic");
    expect(await getData().audit.find(t.tenantId, { action: "billing.subscription" })).toMatch(/^mp;status=authorized;plan=/);
    const pro = await subscribed(t, "pro");
    expect(await planOf(t.tenantId)).toBe("pro");
    expect(calls.some((c) => c.method === "PUT" && c.path === `/preapproval/${basic}` && c.body?.status === "cancelled")).toBe(true);
    const rows = await subsOf(t.tenantId);
    expect(rows.find((r) => r.preapprovalId === basic)?.status).toBe("cancelled");
    expect(rows.find((r) => r.preapprovalId === pro)?.status).toBe("authorized");
    // Down again to Básico: the exact Básico UIA, not the Pro ones.
    await subscribed(t, "basic");
    expect(await planOf(t.tenantId)).toBe("basic");
  });
  it("ignores unknown ids and a preapproval whose reference, amount or currency is not ours", async () => {
    const t = await newTenant("MP mismatch", { plan: "free" });
    expect(await syncPreapproval("pre_not_ours")).toEqual({ applied: false, code: "unknown_preapproval" });
    await startMpSubscription(actor(t), "basic", BASE);
    const [row] = await subsOf(t.tenantId);
    const p = preapprovals.get(row.preapprovalId)!;
    Object.assign(p, { status: "authorized", auto_recurring: { transaction_amount: 1, currency_id: "MXN" } });
    expect(await syncPreapproval(row.preapprovalId)).toEqual({ applied: false, code: "mismatch" });
    Object.assign(p, { auto_recurring: { transaction_amount: 1148.4, currency_id: "MXN" }, external_reference: "sub:someone-else:business" });
    expect(await syncPreapproval(row.preapprovalId)).toEqual({ applied: false, code: "mismatch" });
    expect(await planOf(t.tenantId)).toBe("free");
    expect((await subsOf(t.tenantId))[0].status).toBe("pending");
  });
  it("cross-tenant: a notification about B's subscription never changes A", async () => {
    const A = await newTenant("MP A", { plan: "free" }), B = await newTenant("MP B", { plan: "free" });
    // B's preapproval claims A in its reference: it does not match B's row, so nothing is applied anywhere.
    await startMpSubscription(actor(B), "business", BASE);
    const [bRow] = await subsOf(B.tenantId);
    Object.assign(preapprovals.get(bRow.preapprovalId)!, { status: "authorized", external_reference: subscriptionRef(A.tenantId, "business"), auto_recurring: { transaction_amount: 6948.4, currency_id: "MXN" } });
    expect(await syncPreapproval(bRow.preapprovalId)).toEqual({ applied: false, code: "mismatch" });
    expect(await planOf(A.tenantId)).toBe("free");
    expect(await planOf(B.tenantId)).toBe("free");
    expect(await subsOf(A.tenantId)).toEqual([]);
    // With B's own reference it applies to B only.
    preapprovals.get(bRow.preapprovalId)!.external_reference = subscriptionRef(B.tenantId, "business");
    expect((await syncPreapproval(bRow.preapprovalId)).applied).toBe(true);
    expect(await planOf(B.tenantId)).toBe("business");
    expect(await planOf(A.tenantId)).toBe("free");
  });
});

// ================================================================== cancel and the paid period
describe("cancel and lapse", () => {
  it("cancel: nothing more is charged, the plan stays until the paid date, then Gratis", async () => {
    const t = await newTenant("MP cancel", { plan: "free" });
    const id = await subscribed(t, "pro", 20);
    expect(await cancelMpSubscriptions(actor(t, { role: "agent" }), BASE)).toEqual({ ok: false, error: "forbidden" });
    expect(await cancelMpSubscriptions(actor(t), BASE)).toEqual({ ok: true });
    expect(calls.some((c) => c.method === "PUT" && c.path === `/preapproval/${id}` && c.body?.status === "cancelled")).toBe(true);
    const [row] = await subsOf(t.tenantId);
    expect(row.status).toBe("cancelled");
    expect(Date.parse(row.endsAt!)).toBeGreaterThan(Date.now() + 19 * DAY);
    expect(await planOf(t.tenantId)).toBe("pro");
    expect(await enforceMpPlan(t.tenantId)).toBe(false);
    expect(await enforceMpPlan(t.tenantId, new Date(Date.now() + 21 * DAY))).toBe(true);
    expect(await planOf(t.tenantId)).toBe("free");
    expect(await getData().audit.find(t.tenantId, { action: "billing.mp_subscription_cancelled" })).toBe("count=1");
  });
  it("unpaid past the grace days -> Gratis; a plan set by hand in the console is left alone", async () => {
    const t = await newTenant("MP overdue", { plan: "free" });
    await subscribed(t, "basic", 1);
    expect(await enforceMpPlan(t.tenantId, new Date(Date.now() + 10 * DAY))).toBe(false); // still inside 14 days
    expect(await enforceMpPlan(t.tenantId, new Date(Date.now() + 16 * DAY))).toBe(true);
    expect(await planOf(t.tenantId)).toBe("free");

    const manual = await newTenant("MP manual", { plan: "free" });
    await subscribed(manual, "basic", 1);
    await getData().platform.updateTenant(manual.tenantId, { plan: "business" });
    expect(await enforceMpPlan(manual.tenantId, new Date(Date.now() + 30 * DAY))).toBe(false);
    expect(await planOf(manual.tenantId)).toBe("business");
  });
  it("overdue here but paid at Mercado Pago (a lost notification): the re-read keeps the plan", async () => {
    const t = await newTenant("MP lost webhook", { plan: "free" });
    const id = await subscribed(t, "pro", 1);
    // Mercado Pago charged the renewal and moved the date, but we never got the notification.
    preapprovals.get(id)!.next_payment_date = new Date(Date.now() + 45 * DAY).toISOString();
    expect(await enforceMpPlan(t.tenantId, new Date(Date.now() + 16 * DAY))).toBe(false);
    expect(await planOf(t.tenantId)).toBe("pro");
    expect(calls.filter((c) => c.method === "GET" && c.path === `/preapproval/${id}`).length).toBeGreaterThanOrEqual(2);
    // Mercado Pago unreachable during the re-read: the local rule still applies (no plan forever on an outage).
    failNext = { path: /^\/preapproval\//, status: 503 };
    expect(await enforceMpPlan(t.tenantId, new Date(Date.now() + 60 * DAY))).toBe(true);
    expect(await planOf(t.tenantId)).toBe("free");
  });
  it("Mercado Pago off: the lazy check does nothing", async () => {
    const t = await newTenant("MP off lapse", { plan: "free" });
    await subscribed(t, "basic", 1);
    mpOn({ BILLING_PROVIDER: "" });
    expect(await enforceMpPlan(t.tenantId, new Date(Date.now() + 60 * DAY))).toBe(false);
    expect(await planOf(t.tenantId)).toBe("basic");
  });
});

// ================================================================== UIA packs
describe("UIA packs", () => {
  const uia = async (tenantId: string) => (await getData().usage.uiaPacks(tenantId)).reduce((n, p) => n + p.units, 0);
  async function boughtPack(t: TestTenant) {
    const r = await startPackPurchase(actor(t), BASE);
    expect(r).toMatchObject({ ok: true });
    return (await getData().mercadopago.packOrders(t.tenantId))[0];
  }
  it("free plan: refused (no AI to top up); paid plan: Checkout Pro with $490 + IVA and our order reference", async () => {
    const free = await newTenant("MP pack free", { plan: "free" });
    expect(await startPackPurchase(actor(free), BASE)).toEqual({ ok: false, error: "free_plan" });
    expect(calls).toEqual([]);
    const t = await newTenant("MP pack", { plan: "basic" });
    const order = await boughtPack(t);
    expect(order).toMatchObject({ units: 4000, amountCents: 56840, currency: "mxn", status: "pending" });
    const pref = calls.find((c) => c.path === "/checkout/preferences")!;
    expect(pref.body).toMatchObject({ external_reference: `pack:${order.id}`, notification_url: `${BASE}/api/webhooks/mercadopago?source_news=webhooks`, expires: true, items: [{ quantity: 1, currency_id: "MXN", unit_price: 568.4 }] });
    expect(pref.headers["x-idempotency-key"]).toBe(`pack-${order.id}`);
  });
  it("an approved payment credits the pack ONCE; other statuses, amounts, currencies or modes are ignored", async () => {
    const t = await newTenant("MP pack pay", { plan: "pro" });
    const order = await boughtPack(t);
    const before = await uia(t.tenantId);
    payments.set("9001", { id: 9001, status: "pending", external_reference: `pack:${order.id}`, transaction_amount: 568.4, currency_id: "MXN", live_mode: false });
    expect(await handlePayment("9001")).toEqual({ applied: false, code: "payment_pending" });
    payments.set("9002", { id: 9002, status: "approved", external_reference: `pack:${order.id}`, transaction_amount: 1, currency_id: "MXN", live_mode: false });
    expect(await handlePayment("9002")).toEqual({ applied: false, code: "mismatch" });
    payments.set("9003", { id: 9003, status: "approved", external_reference: `pack:${order.id}`, transaction_amount: 568.4, currency_id: "USD", live_mode: false });
    expect(await handlePayment("9003")).toEqual({ applied: false, code: "mismatch" });
    payments.set("9004", { id: 9004, status: "approved", external_reference: `pack:${order.id}`, transaction_amount: 568.4, currency_id: "MXN", live_mode: true });
    expect(await handlePayment("9004")).toEqual({ applied: false, code: "livemode_mismatch" });
    expect(await uia(t.tenantId)).toBe(before);
    payments.set("9005", { id: 9005, status: "approved", external_reference: `pack:${order.id}`, transaction_amount: 568.4, currency_id: "MXN", live_mode: false });
    expect(await handlePayment("9005")).toEqual({ applied: true, code: "pack_credited" });
    expect(await handlePayment("9005")).toEqual({ applied: false, code: "duplicate" });
    expect(await uia(t.tenantId)).toBe(before + 4000);
    expect((await getData().mercadopago.packOrders(t.tenantId))[0]).toMatchObject({ status: "paid", paymentId: "9005" });
    expect(await getData().audit.find(t.tenantId, { action: "billing.uia_pack" })).toBe("units=4000");
  });
  it("cross-tenant: a payment for A's order credits A only; unknown orders and non-pack payments are ignored", async () => {
    const A = await newTenant("MP pack A", { plan: "basic" }), B = await newTenant("MP pack B", { plan: "basic" });
    const aOrder = await boughtPack(A);
    const bBefore = await uia(B.tenantId), aBefore = await uia(A.tenantId);
    payments.set("7001", { id: 7001, status: "approved", external_reference: `pack:${aOrder.id}`, transaction_amount: 568.4, currency_id: "MXN", live_mode: false });
    expect((await handlePayment("7001")).applied).toBe(true);
    expect(await uia(A.tenantId)).toBe(aBefore + 4000);
    expect(await uia(B.tenantId)).toBe(bBefore);
    payments.set("7002", { id: 7002, status: "approved", external_reference: `pack:${randomUUID()}`, transaction_amount: 568.4, currency_id: "MXN" });
    expect(await handlePayment("7002")).toEqual({ applied: false, code: "unknown_order" });
    payments.set("7003", { id: 7003, status: "approved", external_reference: `sub:${B.tenantId}:basic`, transaction_amount: 568.4, currency_id: "MXN" });
    expect(await handlePayment("7003")).toEqual({ applied: false, code: "not_a_pack" });
    expect(await uia(B.tenantId)).toBe(bBefore);
  });
});

// ================================================================== webhook route
describe("POST /api/webhooks/mercadopago", () => {
  function signedReq(o: { type: string; id: string; queryId?: string | null; secret?: string; requestId?: string; body?: unknown; signature?: string }) {
    const qId = o.queryId === undefined ? o.id : o.queryId;
    const ts = String(Math.floor(Date.now() / 1000));
    const rid = o.requestId ?? `req-${randomUUID()}`;
    const manifest = `${qId ? `id:${qId};` : ""}request-id:${rid};ts:${ts};`;
    const v1 = createHmac("sha256", o.secret ?? SECRET).update(manifest).digest("hex");
    const url = `${BASE}/api/webhooks/mercadopago?type=${o.type}${qId ? `&data.id=${qId}` : ""}`;
    return new Request(url, {
      method: "POST", headers: { "content-type": "application/json", "x-request-id": rid, "x-signature": o.signature ?? `ts=${ts},v1=${v1}` },
      body: JSON.stringify(o.body ?? { type: o.type, action: `${o.type}.updated`, data: { id: o.id } }),
    });
  }
  it("off -> 404; no secret -> 503; bad signature -> 401; query/body id mismatch -> 400; nothing is read from Mercado Pago", async () => {
    mpOn({ BILLING_PROVIDER: "" });
    expect((await webhook(signedReq({ type: "payment", id: "1" }))).status).toBe(404);
    mpOn({ MP_WEBHOOK_SECRET: "" });
    expect((await webhook(signedReq({ type: "payment", id: "1" }))).status).toBe(503);
    mpOn();
    expect((await webhook(signedReq({ type: "payment", id: "1", secret: "wrong" }))).status).toBe(401);
    expect((await webhook(signedReq({ type: "payment", id: "1", signature: "ts=1,v1=00" }))).status).toBe(401);
    expect((await webhook(signedReq({ type: "payment", id: "1", body: { type: "payment", data: { id: "2" } } }))).status).toBe(400);
    const big = new Request(`${BASE}/api/webhooks/mercadopago`, { method: "POST", body: "x".repeat(70 * 1024) });
    expect((await webhook(big)).status).toBe(413);
    expect(calls).toEqual([]);
  });
  it("a signed payment notification credits the pack; a repeat is harmless; a Mercado Pago outage answers 500 (retry)", async () => {
    const t = await newTenant("MP hook", { plan: "basic" });
    await startPackPurchase(actor(t), BASE);
    const [order] = await getData().mercadopago.packOrders(t.tenantId);
    payments.set("5551", { id: 5551, status: "approved", external_reference: `pack:${order.id}`, transaction_amount: 568.4, currency_id: "MXN", live_mode: false });
    expect((await webhook(signedReq({ type: "payment", id: "5551" }))).status).toBe(200);
    expect((await webhook(signedReq({ type: "payment", id: "5551" }))).status).toBe(200);
    expect((await getData().usage.uiaPacks(t.tenantId)).filter((p) => p.source === "purchase")).toHaveLength(1);
    failNext = { path: /^\/v1\/payments\//, status: 503 };
    expect((await webhook(signedReq({ type: "payment", id: "5552" }))).status).toBe(500);
  });
  it("subscription notifications re-read the preapproval (also through an authorized payment)", async () => {
    const t = await newTenant("MP hook sub", { plan: "free" });
    await startMpSubscription(actor(t), "pro", BASE);
    const [row] = await subsOf(t.tenantId);
    Object.assign(preapprovals.get(row.preapprovalId)!, { status: "authorized", next_payment_date: new Date(Date.now() + 30 * DAY).toISOString() });
    // The body says "cancelled": ignored, the state comes from Mercado Pago.
    expect((await webhook(signedReq({ type: "subscription_preapproval", id: row.preapprovalId, body: { type: "subscription_preapproval", data: { id: row.preapprovalId }, status: "cancelled" } }))).status).toBe(200);
    expect(await planOf(t.tenantId)).toBe("pro");
    preapprovals.get(row.preapprovalId)!.status = "paused";
    authorized.set("8001", { id: 8001, preapproval_id: row.preapprovalId, status: "processed" });
    expect((await webhook(signedReq({ type: "subscription_authorized_payment", id: "8001" }))).status).toBe(200);
    expect((await subsOf(t.tenantId))[0].status).toBe("paused");
    expect(await planOf(t.tenantId)).toBe("free");
    // Unknown topics and ids are acknowledged without reading anything.
    const before = calls.length;
    expect((await webhook(signedReq({ type: "merchant_order", id: "1" }))).status).toBe(200);
    expect(calls.length).toBe(before);
  });
});

// ================================================================== server actions
describe("server actions", () => {
  it("only the OWNER: admins and agents get 403 and Mercado Pago is never called", async () => {
    const t = await newTenant("MP actions", { plan: "free" });
    for (const role of ["admin", "agent"] as const) {
      asUser(await addUser(t.tenantId, role));
      expect(await redirectOf(mpSubscribeAction(form({ plan: "pro" })))).toBe("status:403");
      expect(await redirectOf(mpCancelAction(form({ confirm: "yes" })))).toBe("status:403");
      expect(await redirectOf(mpBuyPackAction())).toBe("status:403");
    }
    expect(calls).toEqual([]);
  });
  it("owner: subscribe redirects to Mercado Pago; an unknown plan or a price in the form changes nothing; cancel needs confirm=yes", async () => {
    const t = await newTenant("MP actions owner", { plan: "free" });
    asUser(await addUser(t.tenantId, "owner"));
    expect(await redirectOf(mpSubscribeAction(form({ plan: "free" })))).toBe("/billing?mp_error=failed");
    expect(await redirectOf(mpSubscribeAction(form({ plan: "enterprise" })))).toBe("/billing?mp_error=failed");
    expect(await redirectOf(mpSubscribeAction(form({ plan: "basic", amount: "1", price: "1" })))).toMatch(/^https:\/\/www\.mercadopago\.com\.mx\//);
    expect((calls.find((c) => c.path === "/preapproval")!.body!.auto_recurring as Obj).transaction_amount).toBe(1148.4);
    expect(await redirectOf(mpCancelAction(form({})))).toBe("/billing");
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
    expect(await redirectOf(mpBuyPackAction())).toBe("/billing?mp_error=free_plan");
  });
});
