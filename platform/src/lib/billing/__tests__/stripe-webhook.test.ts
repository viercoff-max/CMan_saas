// POST /api/webhooks/stripe (the real handler on the SQLite store): signature over the RAW body, two-phase idempotency,
// "the event is a trigger, the retrieved subscription is the truth", the compare-and-set against concurrent / older reads,
// every state transition, test/live mode, the "Negocio" quote, cross-tenant negatives and log hygiene. Stripe itself is
// never called: events are built here and signed with the SDK's own generateTestHeaderString and a test secret; the
// subscriptions.retrieve call is a mock that returns whatever "Stripe" currently holds.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());

import { POST } from "@/app/api/webhooks/stripe/route";
import { newTenant, type TestTenant } from "@/e2e/helpers";
import { getData } from "@/lib/data";
import { PLAN_UIA, TENANT_DEFAULTS, planAiCap } from "@/lib/data/rules";
import { setStripeForTests, STRIPE_API_VERSION } from "../stripe";
import { enforcePastDueGrace } from "../webhook";

const SECRET = "whsec_test_secret_for_unit_tests_0123456789";
const PRO = "price_test_pro";
const BIZ_PRODUCT = "prod_test_business";
const ENV_KEYS = ["BILLING_PROVIDER", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRO_PRICE_ID", "STRIPE_BUSINESS_PRODUCT_ID", "AI_CAP_PRO", "AI_CAP_BUSINESS", "BILLING_PAST_DUE_GRACE_DAYS"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function configure(on = true, key = "sk_test_dummy_key_not_real") {
  for (const k of ENV_KEYS) delete process.env[k];
  if (on) Object.assign(process.env, { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_PRO_PRICE_ID: PRO, STRIPE_BUSINESS_PRODUCT_ID: BIZ_PRODUCT });
}
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const NOW = Math.floor(Date.now() / 1000);
let seq = 0;
const sid = (p: string) => `${p}_${randomUUID().replace(/-/g, "")}`;

// ---------------------------------------------------------------- "Stripe": the subscriptions it currently holds
type Obj = Record<string, unknown>;
let stripeSubs: Map<string, Obj>;
let retrieved: string[];
let gate: Promise<void> | null;
function installStripe() {
  stripeSubs = new Map(); retrieved = []; gate = null;
  const client = new Stripe("sk_test_dummy_key_not_real", { apiVersion: STRIPE_API_VERSION });
  vi.spyOn(client.subscriptions, "retrieve").mockImplementation((async (id: string) => {
    retrieved.push(id);
    const snapshot = stripeSubs.get(id) ? structuredClone(stripeSubs.get(id)!) : null; // the state AT THE MOMENT of the read
    if (gate) await gate; // a slow read: it resolves later with the state it read earlier
    if (!snapshot) throw Object.assign(new Error("No such subscription"), { type: "StripeInvalidRequestError", code: "resource_missing" });
    return snapshot;
  }) as never);
  setStripeForTests(client);
}

// ---------------------------------------------------------------- builders
const subscription = (o: { id?: string; customer: string; status?: string; price?: string; product?: string; amount?: number; cancelAtPeriodEnd?: boolean; cancelAt?: number | null; livemode?: boolean; metadata?: Record<string, string> }): Obj => ({
  id: o.id ?? "sub_default", object: "subscription", customer: o.customer, status: o.status ?? "active", livemode: o.livemode ?? false,
  cancel_at_period_end: o.cancelAtPeriodEnd ?? false, cancel_at: o.cancelAt ?? null, metadata: o.metadata ?? {},
  items: { data: [{ current_period_end: NOW + 30 * 86400, price: { id: o.price ?? PRO, product: o.product ?? "prod_test_pro", unit_amount: o.amount ?? 29900, currency: "mxn" } }] },
});
const event = (type: string, object: Obj, o: { livemode?: boolean; api_version?: string } = {}) => ({
  id: sid("evt"), object: "event", api_version: o.api_version ?? STRIPE_API_VERSION, created: NOW + ++seq, livemode: o.livemode ?? false, type, data: { object },
});
const sessionObj = (o: { customer: string; subscription: string; ref?: string | null; mode?: string }): Obj =>
  ({ id: sid("cs_test"), object: "checkout.session", mode: o.mode ?? "subscription", customer: o.customer, subscription: o.subscription, client_reference_id: o.ref ?? null, metadata: {} });
const invoiceObj = (o: { customer: string; subscription?: string; email?: string }): Obj =>
  ({ id: sid("in"), object: "invoice", customer: o.customer, customer_email: o.email, amount_due: 29900, parent: o.subscription ? { type: "subscription_details", subscription_details: { subscription: o.subscription } } : null });

const sign = (payload: string, opts: { secret?: string; timestamp?: number } = {}) =>
  Stripe.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? SECRET, ...(opts.timestamp ? { timestamp: opts.timestamp } : {}) });
function post(payload: string, signature: string | null, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...extra };
  if (signature !== null) headers["stripe-signature"] = signature;
  return POST(new Request("https://inbox.test/api/webhooks/stripe", { method: "POST", headers, body: payload }));
}
async function send(ev: Record<string, unknown>) {
  const payload = JSON.stringify(ev);
  return (await post(payload, sign(payload))).status;
}
/** Stripe now holds `sub`, and a subscription event of `type` about it arrives. */
async function sendSub(type: "created" | "updated" | "deleted", sub: Obj, o: { livemode?: boolean } = {}) {
  stripeSubs.set(String(sub.id), sub);
  return send(event(`customer.subscription.${type}`, sub, o));
}

// ---------------------------------------------------------------- fixtures
interface Biz { t: TestTenant; customer: string }
async function business(name: string): Promise<Biz> {
  const t = await newTenant(name, { plan: "free" });
  const customer = sid("cus");
  await getData().billing.ensureCustomer(t.tenantId, customer, false);
  return { t, customer };
}
const tenantOf = (b: Biz) => getData().tenants.get(b.t.tenantId);
const billingOf = (b: Biz) => getData().billing.get(b.t.tenantId);

let logs: string[];
beforeEach(() => {
  configure(true);
  installStripe();
  logs = [];
  for (const m of ["log", "info", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); setStripeForTests(null); });

// ================================================================== signature and configuration
describe("signature (RAW body, fail closed)", () => {
  const ev = () => JSON.stringify(event("invoice.paid", invoiceObj({ customer: "cus_nobody", subscription: "sub_x" })));

  it("a valid signature over the exact body is accepted", async () => {
    const p = ev();
    expect((await post(p, sign(p))).status).toBe(200);
  });
  it("a missing header, a malformed header, the wrong secret and an altered body are all rejected with 400", async () => {
    const p = ev();
    expect((await post(p, null)).status).toBe(400);
    expect((await post(p, "garbage")).status).toBe(400);
    expect((await post(p, sign(p, { secret: "whsec_someone_elses_secret" }))).status).toBe(400);
    const header = sign(p);
    expect((await post(p.replace("cus_nobody", "cus_attacker"), header)).status).toBe(400);
    expect((await post(`${p} `, header)).status).toBe(400);
  });
  it("a signature older than the default tolerance (5 minutes) is rejected (replay)", async () => {
    const p = ev();
    expect((await post(p, sign(p, { timestamp: Math.floor(Date.now() / 1000) - 600 }))).status).toBe(400);
  });
  it("a rejected request changes nothing: no event is claimed and Stripe is never asked", async () => {
    const e = event("customer.subscription.updated", subscription({ customer: "cus_nobody" }));
    await post(JSON.stringify(e), "t=1,v1=00");
    expect(await getData().billing.claimEvent(e.id, "customer.subscription.updated")).toBe("claimed"); // was never claimed
    expect(retrieved).toEqual([]);
  });
  it("a body over 1 MB is refused before the signature check", async () => {
    const big = JSON.stringify({ id: sid("evt"), pad: "x".repeat(1_000_100) });
    expect((await post(big, sign(big))).status).toBe(413);
    expect((await post("{}", sign("{}"), { "content-length": "2000000" })).status).toBe(413);
  });
  it("billing off: the endpoint does not exist (404); a missing webhook secret fails closed with 503", async () => {
    const p = ev();
    configure(false);
    expect((await post(p, sign(p))).status).toBe(404);
    configure(true); delete process.env.STRIPE_WEBHOOK_SECRET;
    expect((await post(p, sign(p))).status).toBe(503);
  });
  it("only POST exists", async () => {
    const mod = await import("@/app/api/webhooks/stripe/route");
    expect(Object.keys(mod).filter((k) => /^(GET|PUT|PATCH|DELETE)$/.test(k))).toEqual([]);
  });
});

// ================================================================== idempotency (two phases)
describe("idempotency", () => {
  it("the same event delivered twice is applied once", async () => {
    const b = await business("Idem");
    const sub = subscription({ id: sid("sub"), customer: b.customer });
    stripeSubs.set(String(sub.id), sub);
    const e = event("customer.subscription.created", sub);
    expect(await send(e)).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("pro");
    await getData().platform.updateTenant(b.t.tenantId, { plan: "free" }); // something changes meanwhile
    const calls = retrieved.length;
    expect(await send(e)).toBe(200); // the replay is a duplicate: nothing re-applied, Stripe not asked again
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(retrieved.length).toBe(calls);
    expect(logs.join("\n")).toMatch(new RegExp(`event=${e.id} type=customer\\.subscription\\.created applied=subscription_synced`));
  });
  it("a duplicate that arrives while the first delivery is still PROCESSING gets 409 (Stripe retries); a crashed claim is retaken after 5 minutes", async () => {
    const b = await business("Processing");
    const sub = subscription({ id: sid("sub"), customer: b.customer });
    stripeSubs.set(String(sub.id), sub);
    const e = event("customer.subscription.created", sub);
    await getData().billing.claimEvent(e.id, e.type, { now: new Date() }); // another request is on it
    expect(await send(e)).toBe(409);
    expect((await tenantOf(b))?.plan).toBe("free");
    await getData().billing.releaseEvent(e.id);
    await getData().billing.claimEvent(e.id, e.type, { now: new Date(Date.now() - 10 * 60_000) }); // its owner crashed 10 minutes ago
    expect(await send(e)).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("pro");
  });
  it("a processing failure releases the event so the retry runs it again; if even the release fails the event is not lost", async () => {
    const b = await business("Retry");
    const sub = subscription({ id: sid("sub"), customer: b.customer });
    stripeSubs.set(String(sub.id), sub);
    const e = event("customer.subscription.created", sub);
    const spy = vi.spyOn(getData().billing, "applySync").mockRejectedValueOnce(new Error("db down (secret detail)"));
    expect(await send(e)).toBe(500);
    spy.mockRestore();
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(await send(e)).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("pro");
    expect(logs.join("\n")).not.toContain("secret detail");
    // The release itself fails: the row stays "processing" (409 for a quick retry) and is retaken after the 5 minutes.
    const c = await business("RetryRelease");
    const sub2 = subscription({ id: sid("sub"), customer: c.customer });
    stripeSubs.set(String(sub2.id), sub2);
    const e2 = event("customer.subscription.created", sub2);
    vi.spyOn(getData().billing, "applySync").mockRejectedValueOnce(new Error("db down"));
    vi.spyOn(getData().billing, "releaseEvent").mockRejectedValueOnce(new Error("db still down"));
    expect(await send(e2)).toBe(500);
    expect(await send(e2)).toBe(409);
    expect(await getData().billing.claimEvent(e2.id, e2.type, { now: new Date(Date.now() + 6 * 60_000) })).toBe("claimed");
  });
  it("event types we do not handle are acknowledged without being stored", async () => {
    const e = event("customer.created", { id: "cus_x", object: "customer" });
    expect(await send(e)).toBe(200);
    expect(await getData().billing.claimEvent(e.id, "customer.created")).toBe("claimed");
  });
});

// ================================================================== the event is a trigger; Stripe's CURRENT state is the truth
describe("the retrieved subscription decides, not the payload", () => {
  it("a payload that says active while Stripe holds canceled applies canceled", async () => {
    const b = await business("Truth");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    expect((await tenantOf(b))?.plan).toBe("pro");
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "canceled" }));
    expect(await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, status: "active" })))).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("free");
    expect((await billingOf(b))?.status).toBe("canceled");
  });
  it("invoice and checkout events trigger the same retrieval (no invoice data is stored)", async () => {
    const b = await business("Triggers");
    const subId = sid("sub");
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer }));
    expect(await send(event("checkout.session.completed", sessionObj({ customer: b.customer, subscription: subId, ref: b.t.tenantId })))).toBe(200);
    expect(await billingOf(b)).toMatchObject({ stripeSubscriptionId: subId, status: "active", plan: "pro" });
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "past_due" }));
    expect(await send(event("invoice.payment_failed", invoiceObj({ customer: b.customer, subscription: subId, email: "dueno@example.test" })))).toBe(200);
    expect(await billingOf(b)).toMatchObject({ status: "past_due", amount: 29900 }); // amount = the subscription's, never the invoice's
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "active" }));
    expect(await send(event("invoice.paid", invoiceObj({ customer: b.customer, subscription: subId })))).toBe(200);
    expect((await billingOf(b))?.status).toBe("active");
    expect(retrieved.filter((i) => i === subId)).toHaveLength(3);
  });
  it("an invoice without a subscription, a one-time checkout and an unknown customer never reach Stripe", async () => {
    const b = await business("NoCalls");
    await send(event("invoice.paid", invoiceObj({ customer: b.customer })));
    await send(event("checkout.session.completed", sessionObj({ customer: b.customer, subscription: sid("sub"), mode: "payment" })));
    await send(event("invoice.payment_failed", invoiceObj({ customer: "cus_unknown_to_us", subscription: sid("sub") })));
    await send(event("customer.subscription.updated", subscription({ id: sid("sub"), customer: "cus_unknown_to_us" })));
    expect(retrieved).toEqual([]);
  });
  it("a deleted subscription that Stripe no longer returns is cancelled from the event's own payload; any other missing one is ignored", async () => {
    const b = await business("Gone");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    stripeSubs.delete(subId);
    expect(await send(event("customer.subscription.deleted", subscription({ id: subId, customer: b.customer, status: "canceled" })))).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(await send(event("customer.subscription.updated", subscription({ id: sid("sub"), customer: b.customer })))).toBe(200);
    expect(logs.join("\n")).toContain("ignored=subscription_missing");
  });
  it("a Stripe outage while reading is a 500 (Stripe retries), never a half-applied state", async () => {
    const b = await business("Outage");
    const sub = subscription({ id: sid("sub"), customer: b.customer });
    const client = new Stripe("sk_test_dummy_key_not_real", { apiVersion: STRIPE_API_VERSION });
    vi.spyOn(client.subscriptions, "retrieve").mockRejectedValue(Object.assign(new Error("boom with secret@example.test"), { type: "StripeConnectionError" }));
    setStripeForTests(client);
    expect(await send(event("customer.subscription.updated", sub))).toBe(500);
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(logs.join("\n")).not.toContain("secret@example.test");
  });
});

// ================================================================== concurrency: compare-and-set
describe("a slower, older read can never overwrite a newer one", () => {
  it("event A reads 'active' slowly while event B (cancel) reads and writes 'canceled' first: the late write loses and the plan stays free", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // deterministic: the order is the clock, never two writes in the same millisecond
    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
    const b = await business("Race");
    const subId = sid("sub");
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "active" }));
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    const slow = send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer }))); // starts first, read held back
    await vi.waitFor(() => expect(retrieved).toHaveLength(1));
    // Later: Stripe now holds canceled and a second delivery completes fully.
    vi.setSystemTime(new Date("2026-12-01T10:00:10.000Z"));
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "canceled" }));
    gate = null;
    expect(await send(event("customer.subscription.deleted", subscription({ id: subId, customer: b.customer, status: "canceled" })))).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("free");
    expect((await billingOf(b))?.status).toBe("canceled");
    // Now the slow, older read finally returns its OLD 'active' state.
    open();
    expect(await slow).toBe(200);
    expect(await billingOf(b)).toMatchObject({ status: "canceled", syncedAt: "2026-12-01T10:00:10.000Z" });
    expect((await tenantOf(b))?.plan).toBe("free"); // the plan was NOT derived from the write that did not happen
    expect(logs.join("\n")).toContain("ignored=stale_sync");
  });
  it("a late invoice event does not block a later subscription update (every event is just a trigger)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
    const b = await business("InvoiceThenSub");
    const subId = sid("sub");
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "active" }));
    await send(event("invoice.paid", invoiceObj({ customer: b.customer, subscription: subId })));
    vi.setSystemTime(new Date("2026-12-01T10:00:05.000Z"));
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "past_due" }));
    await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, status: "past_due" })));
    expect((await billingOf(b))?.status).toBe("past_due");
  });
});

// ================================================================== test / live mode
describe("test and live keys never mix", () => {
  it("a LIVE event on a test key, or a TEST event on a live key, is ignored (200, logged, nothing changes)", async () => {
    const b = await business("Mode");
    const sub = subscription({ id: sid("sub"), customer: b.customer, livemode: true });
    stripeSubs.set(String(sub.id), sub);
    expect(await send(event("customer.subscription.created", sub, { livemode: true }))).toBe(200); // key is sk_test_
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(logs.join("\n")).toContain("ignored=livemode_mismatch");
    expect(retrieved).toEqual([]);
    configure(true, "sk_live_dummy_key_not_real");
    expect(await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: b.customer }), { livemode: false }))).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("free");
  });
  it("matching modes work, the customer's mode is remembered, and a subscription of the other mode is ignored", async () => {
    const b = await business("ModeOk");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer, livemode: false }));
    expect(await billingOf(b)).toMatchObject({ livemode: false, plan: "pro" });
    // A live-mode subscription object for a customer recorded as test-mode: refused even if the event looked right.
    const other = await business("ModeRow");
    const s2 = subscription({ id: sid("sub"), customer: other.customer, livemode: true });
    stripeSubs.set(String(s2.id), s2);
    expect(await send(event("customer.subscription.created", s2, { livemode: false }))).toBe(200);
    expect((await tenantOf(other))?.plan).toBe("free");
    expect(logs.join("\n")).toContain("ignored=livemode_mismatch");
  });
  it("an event whose api_version differs only logs a warning with no data", async () => {
    const b = await business("ApiVersion");
    const sub = subscription({ id: sid("sub"), customer: b.customer });
    stripeSubs.set(String(sub.id), sub);
    const e = event("customer.subscription.created", sub, { api_version: "2020-08-27" });
    expect(await send(e)).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("pro"); // still processed: the state is read with OUR pinned version
    const warn = logs.find((l) => l.includes("api_version_mismatch"));
    expect(warn).toBe(`[stripe webhook] event=${e.id} api_version_mismatch`);
  });
});

// ================================================================== transitions
describe("subscription lifecycle", () => {
  it("created (active, Pro price): plan Pro with the Pro AI cap, billing row filled", async () => {
    const b = await business("Pro");
    const subId = sid("sub");
    expect(await sendSub("created", subscription({ id: subId, customer: b.customer }))).toBe(200);
    expect(await tenantOf(b)).toMatchObject({ plan: "pro", aiMonthlyUia: PLAN_UIA.pro, aiMonthlyTokenCap: planAiCap("pro", "sqlite") });
    expect(await billingOf(b)).toMatchObject({ stripeCustomerId: b.customer, stripeSubscriptionId: subId, plan: "pro", status: "active", priceId: PRO, amount: 29900, currency: "mxn", cancelAtPeriodEnd: false, cancelAt: null, pastDueSince: null });
    expect((await billingOf(b))?.currentPeriodEnd).toBeTruthy();
    expect((await billingOf(b))?.syncedAt).toBeTruthy();
  });
  it("UIA and AI cap on activation = max(current, plan), also when the plan name is already right; free gets 0 UIA and the free cap", async () => {
    const PRO_CAP = planAiCap("pro", "sqlite");
    const b = await business("Cap");
    await sendSub("created", subscription({ id: sid("sub"), customer: b.customer }));
    expect(await tenantOf(b)).toMatchObject({ aiMonthlyUia: PLAN_UIA.pro, aiMonthlyTokenCap: PRO_CAP });
    // Plan name already pro but the cap was lowered by hand: the next event brings it back up.
    const c = await business("CapLowered");
    await getData().platform.updateTenant(c.t.tenantId, { plan: "pro", aiMonthlyTokenCap: 100, aiMonthlyUia: 5 });
    await sendSub("updated", subscription({ id: sid("sub"), customer: c.customer }));
    expect(await tenantOf(c)).toMatchObject({ aiMonthlyUia: PLAN_UIA.pro, aiMonthlyTokenCap: PRO_CAP });
    // A higher manual cap is never lowered.
    const d = await business("CapHigh");
    await getData().platform.updateTenant(d.t.tenantId, { aiMonthlyTokenCap: 500_000_000, aiMonthlyUia: 99_000 });
    const subD = sid("sub");
    await sendSub("created", subscription({ id: subD, customer: d.customer }));
    expect(await tenantOf(d)).toMatchObject({ plan: "pro", aiMonthlyUia: 99_000, aiMonthlyTokenCap: 500_000_000 });
    // Downgrade: the free cap, whatever it was.
    await sendSub("deleted", subscription({ id: subD, customer: d.customer, status: "canceled" }));
    expect(await tenantOf(d)).toMatchObject({ plan: "free", aiMonthlyUia: 0, aiMonthlyTokenCap: TENANT_DEFAULTS.aiMonthlyTokenCap });
  });
  it("trialing counts as the paid plan; incomplete leaves the plan alone", async () => {
    const a = await business("Trial"), c = await business("Incomplete");
    await sendSub("created", subscription({ id: sid("sub"), customer: a.customer, status: "trialing" }));
    expect((await tenantOf(a))?.plan).toBe("pro");
    await sendSub("created", subscription({ id: sid("sub"), customer: c.customer, status: "incomplete" }));
    expect(await tenantOf(c)).toMatchObject({ plan: "free", aiMonthlyTokenCap: TENANT_DEFAULTS.aiMonthlyTokenCap });
    expect((await billingOf(c))?.status).toBe("incomplete");
  });
  it("paused goes back to Free", async () => {
    const b = await business("Paused");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    await sendSub("updated", subscription({ id: subId, customer: b.customer, status: "paused" }));
    expect((await tenantOf(b))?.plan).toBe("free");
    expect((await billingOf(b))?.status).toBe("paused");
  });
  it("cancel at period end keeps the plan and stores the end date; a set cancel_at date is stored as it is; deleted goes back to Free and keeps the data", async () => {
    const b = await business("Cancel");
    const subId = sid("sub");
    await getData().settings.save(b.t.tenantId, { agentName: "Bot que se queda" });
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    await sendSub("updated", subscription({ id: subId, customer: b.customer, cancelAtPeriodEnd: true }));
    const row = await billingOf(b);
    expect(row).toMatchObject({ cancelAtPeriodEnd: true, status: "active", cancelAt: row?.currentPeriodEnd });
    const on = NOW + 45 * 86400;
    await sendSub("updated", subscription({ id: subId, customer: b.customer, cancelAt: on }));
    expect(await billingOf(b)).toMatchObject({ cancelAtPeriodEnd: true, cancelAt: new Date(on * 1000).toISOString() });
    expect((await tenantOf(b))?.plan).toBe("pro");
    await sendSub("deleted", subscription({ id: subId, customer: b.customer, status: "canceled" }));
    expect(await tenantOf(b)).toMatchObject({ plan: "free", aiMonthlyTokenCap: TENANT_DEFAULTS.aiMonthlyTokenCap });
    expect(await billingOf(b)).toMatchObject({ status: "canceled", cancelAtPeriodEnd: false, cancelAt: null, plan: "pro" });
    expect((await getData().settings.get(b.t.tenantId)).agentName).toBe("Bot que se queda");
  });
  it("unpaid and incomplete_expired also go back to Free", async () => {
    for (const status of ["unpaid", "incomplete_expired"]) {
      const b = await business(`End-${status}`);
      const subId = sid("sub");
      await sendSub("created", subscription({ id: subId, customer: b.customer }));
      expect((await tenantOf(b))?.plan).toBe("pro");
      await sendSub("updated", subscription({ id: subId, customer: b.customer, status }));
      expect((await tenantOf(b))?.plan, status).toBe("free");
      expect((await billingOf(b))?.status).toBe(status);
    }
  });
  it("a price we do not know records the status but never changes the plan", async () => {
    const b = await business("Unknown");
    await sendSub("created", subscription({ id: sid("sub"), customer: b.customer, price: "price_mystery", product: "prod_mystery" }));
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(await billingOf(b)).toMatchObject({ status: "active", priceId: "price_mystery" });
  });
  it("the end of an OLD subscription does not cancel the current one", async () => {
    const b = await business("Resub");
    const oldSub = sid("sub"), newSub = sid("sub");
    await sendSub("created", subscription({ id: oldSub, customer: b.customer }));
    await sendSub("created", subscription({ id: newSub, customer: b.customer }));
    expect((await billingOf(b))?.stripeSubscriptionId).toBe(newSub);
    await sendSub("deleted", subscription({ id: oldSub, customer: b.customer, status: "canceled" }));
    expect(await tenantOf(b)).toMatchObject({ plan: "pro" });
    expect(await billingOf(b)).toMatchObject({ status: "active", stripeSubscriptionId: newSub });
  });
  it("a subscription id that belongs to ANOTHER business is never taken over", async () => {
    const a = await business("OwnerOfSub"), c = await business("Thief");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: a.customer }));
    expect(await sendSub("created", subscription({ id: subId, customer: c.customer }))).toBe(200); // Stripe says it is c's now: the unique id refuses
    expect((await tenantOf(c))?.plan).toBe("free");
    expect((await billingOf(c))?.stripeSubscriptionId).toBeNull();
    expect((await billingOf(a))?.stripeSubscriptionId).toBe(subId);
  });
});

// ================================================================== past_due grace period
describe("past_due keeps the plan only for the grace period", () => {
  const DAY = 86_400_000;
  it("remembers when it first saw past_due (later events do not reset it); a later event after the grace period downgrades", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-01T10:00:00.000Z");
    vi.setSystemTime(t0);
    const b = await business("Grace");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    await sendSub("updated", subscription({ id: subId, customer: b.customer, status: "past_due" }));
    expect(await billingOf(b)).toMatchObject({ status: "past_due", pastDueSince: t0.toISOString() });
    expect((await tenantOf(b))?.plan).toBe("pro");
    vi.setSystemTime(new Date(t0.getTime() + 10 * DAY));
    await sendSub("updated", subscription({ id: subId, customer: b.customer, status: "past_due" }));
    expect(await billingOf(b)).toMatchObject({ pastDueSince: t0.toISOString() }); // not reset
    expect((await tenantOf(b))?.plan).toBe("pro");
    vi.setSystemTime(new Date(t0.getTime() + 15 * DAY));
    await sendSub("updated", subscription({ id: subId, customer: b.customer, status: "past_due" }));
    expect(await tenantOf(b)).toMatchObject({ plan: "free", aiMonthlyTokenCap: TENANT_DEFAULTS.aiMonthlyTokenCap });
    // Paid at last: back to Pro and the clock is cleared.
    await sendSub("updated", subscription({ id: subId, customer: b.customer, status: "active" }));
    expect(await billingOf(b)).toMatchObject({ status: "active", pastDueSince: null });
    expect((await tenantOf(b))?.plan).toBe("pro");
  });
  it("the panel-load check downgrades without any event (no cron), only after the grace period, and is idempotent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-01T10:00:00.000Z");
    vi.setSystemTime(t0);
    const b = await business("GraceLoad");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    await sendSub("updated", subscription({ id: subId, customer: b.customer, status: "past_due" }));
    expect(await enforcePastDueGrace(b.t.tenantId, new Date(t0.getTime() + 13 * DAY))).toBe(false);
    expect((await tenantOf(b))?.plan).toBe("pro");
    vi.setSystemTime(new Date(t0.getTime() + 15 * DAY));
    expect(await enforcePastDueGrace(b.t.tenantId)).toBe(true);
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(await enforcePastDueGrace(b.t.tenantId)).toBe(false);
    expect((await getData().audit.list(b.t.tenantId, { action: "billing.subscription" })).some((r) => /status=past_due;plan=pro>free/.test(r.detail))).toBe(true);
  });
  it("BILLING_PAST_DUE_GRACE_DAYS changes the length (default 14)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-01T10:00:00.000Z");
    vi.setSystemTime(t0);
    process.env.BILLING_PAST_DUE_GRACE_DAYS = "3";
    const b = await business("GraceShort");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    await sendSub("updated", subscription({ id: subId, customer: b.customer, status: "past_due" }));
    expect(await enforcePastDueGrace(b.t.tenantId, new Date(t0.getTime() + 2 * DAY))).toBe(false);
    expect(await enforcePastDueGrace(b.t.tenantId, new Date(t0.getTime() + 3 * DAY))).toBe(true);
  });
});

describe("checkout.session.completed", () => {
  it("ignores one-time payments and sessions without a customer or subscription", async () => {
    const b = await business("CheckoutIgnored");
    await send(event("checkout.session.completed", sessionObj({ customer: b.customer, subscription: sid("sub"), mode: "payment" })));
    await send(event("checkout.session.completed", { ...sessionObj({ customer: b.customer, subscription: sid("sub") }), customer: null }));
    expect((await billingOf(b))?.stripeSubscriptionId).toBeNull();
  });
});

// ================================================================== the "Negocio" quote
describe("Negocio quote", () => {
  it("a subscription on THIS business's quote becomes the Negocio plan and accepts the quote", async () => {
    const b = await business("Quote");
    const price = sid("price");
    await getData().billing.createOffer(b.t.tenantId, { amount: 149900, currency: "mxn", stripePriceId: price, createdBy: "admin" });
    await sendSub("created", subscription({ id: sid("sub"), customer: b.customer, price, product: "prod_other", amount: 149900 }));
    expect(await tenantOf(b)).toMatchObject({ plan: "business", aiMonthlyUia: PLAN_UIA.business, aiMonthlyTokenCap: planAiCap("business", "sqlite") });
    expect(await billingOf(b)).toMatchObject({ plan: "business", amount: 149900, priceId: price });
    expect(await getData().billing.openOffer(b.t.tenantId)).toBeNull();
    expect(await getData().billing.hasOfferPrice(b.t.tenantId, price)).toBe(true);
  });
  it("Pro -> Negocio by swapping the price on the SAME subscription: the next event maps it to business and accepts the quote", async () => {
    const b = await business("Swap");
    const subId = sid("sub"), price = sid("price");
    await sendSub("created", subscription({ id: subId, customer: b.customer }));
    expect((await tenantOf(b))?.plan).toBe("pro");
    await getData().billing.createOffer(b.t.tenantId, { amount: 149900, currency: "mxn", stripePriceId: price, createdBy: "admin" });
    await sendSub("updated", subscription({ id: subId, customer: b.customer, price, product: "prod_other", amount: 149900 }));
    expect(await tenantOf(b)).toMatchObject({ plan: "business", aiMonthlyUia: PLAN_UIA.business, aiMonthlyTokenCap: planAiCap("business", "sqlite") });
    expect(await billingOf(b)).toMatchObject({ plan: "business", stripeSubscriptionId: subId, amount: 149900 });
    expect(await getData().billing.openOffer(b.t.tenantId)).toBeNull();
  });
  it("a price of the Negocio product is Negocio too", async () => {
    const b = await business("BizProduct");
    await sendSub("created", subscription({ id: sid("sub"), customer: b.customer, price: sid("price"), product: BIZ_PRODUCT }));
    expect((await tenantOf(b))?.plan).toBe("business");
  });
  it("a quote made for ANOTHER business does not make this one Negocio", async () => {
    const a = await business("QuoteOwner"), c = await business("QuoteStranger");
    const price = sid("price");
    await getData().billing.createOffer(a.t.tenantId, { amount: 99900, currency: "mxn", stripePriceId: price, createdBy: "admin" });
    await sendSub("created", subscription({ id: sid("sub"), customer: c.customer, price, product: "prod_other" }));
    expect((await tenantOf(c))?.plan).toBe("free");
    expect((await getData().billing.openOffer(a.t.tenantId))?.stripePriceId).toBe(price);
  });
});

// ================================================================== cross-tenant negative tests
describe("cross-tenant: the business comes from OUR customer mapping, never from metadata", () => {
  it("an event for A's customer that carries B's tenant id in every metadata field only ever touches A", async () => {
    const A = await business("TenantA"), B = await business("TenantB");
    await sendSub("created", subscription({ id: sid("sub"), customer: B.customer }));
    expect((await tenantOf(B))?.plan).toBe("pro");
    const bBefore = await billingOf(B);
    const forged = subscription({ id: sid("sub"), customer: A.customer, metadata: { tenant_id: B.t.tenantId } });
    expect(await sendSub("created", forged)).toBe(200);
    expect((await tenantOf(A))?.plan).toBe("pro");
    expect(await billingOf(B)).toEqual(bBefore);
    await sendSub("deleted", { ...forged, status: "canceled", metadata: { tenant_id: B.t.tenantId } });
    expect((await tenantOf(A))?.plan).toBe("free");
    expect((await tenantOf(B))?.plan).toBe("pro");
    expect(await billingOf(B)).toEqual(bBefore);
  });
  it("an event that NAMES A's customer but whose real subscription (read from Stripe) belongs to B's customer never changes A", async () => {
    const A = await business("PayloadA"), B = await business("PayloadB");
    const subId = sid("sub");
    stripeSubs.set(subId, subscription({ id: subId, customer: B.customer, status: "canceled" })); // the truth: B's, cancelled
    await sendSub("created", subscription({ id: sid("sub"), customer: B.customer }));
    const aBefore = await billingOf(A);
    expect(await send(event("customer.subscription.updated", subscription({ id: subId, customer: A.customer, status: "active" })))).toBe(200);
    expect(await billingOf(A)).toEqual(aBefore);
    expect((await tenantOf(A))?.plan).toBe("free");
  });
  it("a checkout session of A's customer that names B as client_reference_id links nothing and asks Stripe nothing", async () => {
    const A = await business("RefA"), B = await business("RefB");
    expect(await send(event("checkout.session.completed", sessionObj({ customer: A.customer, subscription: sid("sub"), ref: B.t.tenantId })))).toBe(200);
    expect((await billingOf(A))?.stripeSubscriptionId).toBeNull();
    expect((await billingOf(B))?.stripeSubscriptionId).toBeNull();
    expect(retrieved).toEqual([]);
    expect(logs.join("\n")).toContain("ignored=reference_mismatch");
  });
  it("a customer we do not know changes nothing, even with a real tenant id in the metadata", async () => {
    const B = await business("Known");
    const before = await billingOf(B);
    for (const type of ["created", "updated", "deleted"] as const) expect(await sendSub(type, subscription({ id: sid("sub"), customer: "cus_unknown_to_us", metadata: { tenant_id: B.t.tenantId } }))).toBe(200);
    expect(await billingOf(B)).toEqual(before);
    expect((await tenantOf(B))?.plan).toBe("free");
    expect(logs.join("\n")).toContain("ignored=unknown_customer");
  });
});

// ================================================================== log hygiene
describe("logs carry event ids, types and codes only", () => {
  it("never an amount, an e-mail, a customer id, a tenant id or a name", async () => {
    const b = await business("Hygiene");
    const subId = sid("sub");
    await sendSub("created", subscription({ id: subId, customer: b.customer, amount: 777_123, metadata: { email: "secreto@example.test" } }));
    stripeSubs.set(subId, subscription({ id: subId, customer: b.customer, status: "past_due", amount: 777_123 }));
    await send(event("invoice.payment_failed", invoiceObj({ customer: b.customer, subscription: subId, email: "secreto@example.test" })));
    await sendSub("deleted", subscription({ id: subId, customer: b.customer, status: "canceled" }));
    const all = logs.join("\n");
    expect(all).toContain("[stripe webhook]");
    for (const secret of ["777123", "777_123", "7771.23", "secreto@example.test", b.customer, b.t.tenantId, "Hygiene", "sk_test_dummy", SECRET]) expect(all, secret).not.toContain(secret);
    const rows = await getData().audit.list(b.t.tenantId, { action: "billing.subscription" });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.detail).toMatch(/^status=[a-z_]+(;plan=[a-z]+>[a-z]+)?$/);
  });
});
