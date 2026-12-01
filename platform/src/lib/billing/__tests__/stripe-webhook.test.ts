// POST /api/webhooks/stripe (the real handler on the SQLite store): signature over the RAW body, idempotency, every
// state transition, the "Negocio" quote, the cross-tenant negative test and log hygiene. Stripe itself is never called:
// events are built here and signed with the SDK's own generateTestHeaderString and a test secret.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());

import { POST } from "@/app/api/webhooks/stripe/route";
import { newTenant, type TestTenant } from "@/e2e/helpers";
import { getData } from "@/lib/data";
import { PLAN_AI_CAPS, TENANT_DEFAULTS } from "@/lib/data/rules";
import { setStripeForTests } from "../stripe";

const SECRET = "whsec_test_secret_for_unit_tests_0123456789";
const PRO = "price_test_pro";
const BIZ_PRODUCT = "prod_test_business";
const ENV_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRO_PRICE_ID", "STRIPE_BUSINESS_PRODUCT_ID", "AI_CAP_PRO", "AI_CAP_BUSINESS"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function configure(on = true) {
  for (const k of ENV_KEYS) delete process.env[k];
  if (on) Object.assign(process.env, { STRIPE_SECRET_KEY: "sk_test_dummy_key_not_real", STRIPE_WEBHOOK_SECRET: SECRET, STRIPE_PRO_PRICE_ID: PRO, STRIPE_BUSINESS_PRODUCT_ID: BIZ_PRODUCT });
}
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const NOW = Math.floor(Date.now() / 1000);
let seq = 0;
const sid = (p: string) => `${p}_${randomUUID().replace(/-/g, "")}`;

// ---------------------------------------------------------------- builders
const subscription = (o: { id?: string; customer: string; status?: string; price?: string; product?: string; amount?: number; cancelAtPeriodEnd?: boolean; metadata?: Record<string, string> }) => ({
  id: o.id ?? "sub_default", object: "subscription", customer: o.customer, status: o.status ?? "active",
  cancel_at_period_end: o.cancelAtPeriodEnd ?? false, cancel_at: null, metadata: o.metadata ?? {},
  items: { data: [{ current_period_end: NOW + 30 * 86400, price: { id: o.price ?? PRO, product: o.product ?? "prod_test_pro", unit_amount: o.amount ?? 29900, currency: "mxn" } }] },
});
const event = (type: string, object: Record<string, unknown>, created = NOW + ++seq) => ({
  id: sid("evt"), object: "event", api_version: "2026-11-18.endive", created, livemode: false, type, data: { object },
});
const sessionObj = (o: { customer: string; subscription: string; ref?: string | null; mode?: string; metadata?: Record<string, string> }) =>
  ({ id: sid("cs_test"), object: "checkout.session", mode: o.mode ?? "subscription", customer: o.customer, subscription: o.subscription, client_reference_id: o.ref ?? null, metadata: o.metadata ?? {} });
const invoiceObj = (o: { customer: string; subscription?: string; email?: string }) =>
  ({ id: sid("in"), object: "invoice", customer: o.customer, customer_email: o.email, amount_due: 29900, parent: o.subscription ? { type: "subscription_details", subscription_details: { subscription: o.subscription } } : null });

const sign = (payload: string, opts: { secret?: string; timestamp?: number } = {}) =>
  Stripe.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? SECRET, ...(opts.timestamp ? { timestamp: opts.timestamp } : {}) });
function post(payload: string, signature: string | null, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...extra };
  if (signature !== null) headers["stripe-signature"] = signature;
  return POST(new Request("https://inbox.test/api/webhooks/stripe", { method: "POST", headers, body: payload }));
}
/** Sends a correctly signed event; returns the response status. */
async function send(ev: Record<string, unknown>) {
  const payload = JSON.stringify(ev);
  return (await post(payload, sign(payload))).status;
}

// ---------------------------------------------------------------- fixtures
interface Biz { t: TestTenant; customer: string }
async function business(name: string): Promise<Biz> {
  const t = await newTenant(name);
  const customer = sid("cus");
  await getData().billing.ensureCustomer(t.tenantId, customer);
  return { t, customer };
}
const tenantOf = (b: Biz) => getData().tenants.get(b.t.tenantId);
const billingOf = (b: Biz) => getData().billing.get(b.t.tenantId);

let logs: string[];
beforeEach(() => {
  configure(true);
  setStripeForTests(null);
  logs = [];
  for (const m of ["log", "info", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
});
afterEach(() => { vi.restoreAllMocks(); });

// ================================================================== signature and configuration
describe("signature (RAW body, fail closed)", () => {
  const ev = () => JSON.stringify(event("invoice.paid", invoiceObj({ customer: "cus_nobody" })));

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
    expect((await post(p.replace("cus_nobody", "cus_attacker"), header)).status).toBe(400); // body changed after signing
    expect((await post(`${p} `, header)).status).toBe(400); // even one extra byte
  });
  it("a signature older than the default tolerance (5 minutes) is rejected (replay)", async () => {
    const p = ev();
    expect((await post(p, sign(p, { timestamp: Math.floor(Date.now() / 1000) - 600 }))).status).toBe(400);
  });
  it("a rejected request changes nothing: no event is claimed", async () => {
    const e = event("customer.subscription.updated", subscription({ customer: "cus_nobody" }));
    const p = JSON.stringify(e);
    await post(p, "t=1,v1=00");
    expect(await getData().billing.claimEvent(e.id, "customer.subscription.updated")).toBe(true); // was never claimed
  });
  it("reads the body once as text: a body over 1 MB is refused before the signature check", async () => {
    const big = JSON.stringify({ id: sid("evt"), pad: "x".repeat(1_000_100) });
    expect((await post(big, sign(big))).status).toBe(413);
    expect((await post("{}", sign("{}"), { "content-length": "2000000" })).status).toBe(413);
  });
  it("billing off: the endpoint does not exist (404) and nothing is processed", async () => {
    configure(false);
    const p = ev();
    expect((await post(p, sign(p))).status).toBe(404);
  });
  it("a missing webhook secret fails closed with 503, even if the request looks signed", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const p = ev();
    expect((await post(p, sign(p))).status).toBe(503);
  });
  it("only POST exists", async () => {
    const mod = await import("@/app/api/webhooks/stripe/route");
    expect(Object.keys(mod).filter((k) => /^(GET|PUT|PATCH|DELETE)$/.test(k))).toEqual([]);
  });
});

// ================================================================== idempotency
describe("idempotency", () => {
  it("the same event delivered twice is applied once", async () => {
    const b = await business("Idem");
    const e = event("customer.subscription.created", subscription({ id: sid("sub"), customer: b.customer }));
    expect(await send(e)).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("pro");
    // Something changes the business meanwhile; the replay of the SAME event must not undo it.
    await getData().platform.updateTenant(b.t.tenantId, { plan: "free" });
    expect(await send(e)).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(logs.join("\n")).toMatch(new RegExp(`event=${e.id} type=customer\\.subscription\\.created applied=subscription_synced`));
  });
  it("a processing failure releases the event so Stripe's retry runs it again", async () => {
    const b = await business("Retry");
    const e = event("customer.subscription.created", subscription({ id: sid("sub"), customer: b.customer }));
    const spy = vi.spyOn(getData().billing, "save").mockRejectedValueOnce(new Error("db down (secret detail)"));
    expect(await send(e)).toBe(500);
    spy.mockRestore();
    expect((await tenantOf(b))?.plan).toBe("free"); // nothing was applied
    expect(await send(e)).toBe(200); // the retry works
    expect((await tenantOf(b))?.plan).toBe("pro");
    expect(logs.join("\n")).not.toContain("secret detail"); // the error text is never logged, only a code
  });
  it("event types we do not handle are acknowledged without being stored", async () => {
    const e = event("customer.created", { id: "cus_x", object: "customer" });
    expect(await send(e)).toBe(200);
    expect(await getData().billing.claimEvent(e.id, "customer.created")).toBe(true);
  });
});

// ================================================================== transitions
describe("subscription lifecycle", () => {
  it("created (active, Pro price): plan Pro with the Pro AI cap, billing row filled", async () => {
    const b = await business("Pro");
    const subId = sid("sub");
    expect(await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer, cancelAtPeriodEnd: false })))).toBe(200);
    expect(await tenantOf(b)).toMatchObject({ plan: "pro", aiMonthlyTokenCap: PLAN_AI_CAPS.pro });
    expect(await billingOf(b)).toMatchObject({ stripeCustomerId: b.customer, stripeSubscriptionId: subId, plan: "pro", status: "active", priceId: PRO, amount: 29900, currency: "mxn", cancelAtPeriodEnd: false });
    expect((await billingOf(b))?.currentPeriodEnd).toBeTruthy();
  });
  it("the AI caps follow AI_CAP_PRO / AI_CAP_BUSINESS when set", async () => {
    process.env.AI_CAP_PRO = "4200000";
    const b = await business("Cap");
    await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: b.customer })));
    expect((await tenantOf(b))?.aiMonthlyTokenCap).toBe(4_200_000);
  });
  it("trialing counts as the paid plan; incomplete leaves the plan alone", async () => {
    const a = await business("Trial"), c = await business("Incomplete");
    await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: a.customer, status: "trialing" })));
    expect((await tenantOf(a))?.plan).toBe("pro");
    await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: c.customer, status: "incomplete" })));
    expect(await tenantOf(c)).toMatchObject({ plan: "free", aiMonthlyTokenCap: TENANT_DEFAULTS.aiMonthlyTokenCap });
    expect((await billingOf(c))?.status).toBe("incomplete");
  });
  it("past_due keeps the plan; paid again returns to active; the plan was never touched", async () => {
    const b = await business("PastDue");
    const subId = sid("sub");
    await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer })));
    await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, status: "past_due" })));
    expect(await tenantOf(b)).toMatchObject({ plan: "pro", aiMonthlyTokenCap: PLAN_AI_CAPS.pro });
    expect((await billingOf(b))?.status).toBe("past_due");
    await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, status: "active" })));
    expect((await billingOf(b))?.status).toBe("active");
    expect((await tenantOf(b))?.plan).toBe("pro");
  });
  it("cancel at period end keeps the plan and records the flag; deleted goes back to Free and keeps the data", async () => {
    const b = await business("Cancel");
    const subId = sid("sub");
    await getData().settings.save(b.t.tenantId, { agentName: "Bot que se queda" }); // data is never deleted
    await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer })));
    await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, cancelAtPeriodEnd: true })));
    expect(await billingOf(b)).toMatchObject({ cancelAtPeriodEnd: true, status: "active" });
    expect((await tenantOf(b))?.plan).toBe("pro");
    await send(event("customer.subscription.deleted", subscription({ id: subId, customer: b.customer, status: "canceled" })));
    expect(await tenantOf(b)).toMatchObject({ plan: "free", aiMonthlyTokenCap: TENANT_DEFAULTS.aiMonthlyTokenCap });
    expect(await billingOf(b)).toMatchObject({ status: "canceled", cancelAtPeriodEnd: false, plan: "pro" });
    expect((await getData().settings.get(b.t.tenantId)).agentName).toBe("Bot que se queda");
  });
  it("unpaid and incomplete_expired also go back to Free", async () => {
    for (const status of ["unpaid", "incomplete_expired"]) {
      const b = await business(`End-${status}`);
      const subId = sid("sub");
      await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer })));
      expect((await tenantOf(b))?.plan).toBe("pro");
      await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, status })));
      expect((await tenantOf(b))?.plan, status).toBe("free");
      expect((await billingOf(b))?.status).toBe(status);
    }
  });
  it("a price we do not know records the status but never changes the plan", async () => {
    const b = await business("Unknown");
    await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: b.customer, price: "price_mystery", product: "prod_mystery" })));
    expect((await tenantOf(b))?.plan).toBe("free");
    expect(await billingOf(b)).toMatchObject({ status: "active", priceId: "price_mystery" });
  });
  it("Stripe does not guarantee order: an OLDER event never overwrites a newer state", async () => {
    const b = await business("Order");
    const subId = sid("sub");
    await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, status: "active" }), NOW + 100));
    await send(event("customer.subscription.deleted", subscription({ id: subId, customer: b.customer, status: "canceled" }), NOW + 200));
    expect((await tenantOf(b))?.plan).toBe("free");
    // A late, stale "active" (created before the deletion) arrives afterwards.
    expect(await send(event("customer.subscription.updated", subscription({ id: subId, customer: b.customer, status: "active" }), NOW + 150))).toBe(200);
    expect((await tenantOf(b))?.plan).toBe("free");
    expect((await billingOf(b))?.status).toBe("canceled");
  });
  it("the end of an OLD subscription does not cancel the current one", async () => {
    const b = await business("Resub");
    const oldSub = sid("sub"), newSub = sid("sub");
    await send(event("customer.subscription.created", subscription({ id: oldSub, customer: b.customer })));
    await send(event("customer.subscription.created", subscription({ id: newSub, customer: b.customer })));
    expect((await billingOf(b))?.stripeSubscriptionId).toBe(newSub);
    await send(event("customer.subscription.deleted", subscription({ id: oldSub, customer: b.customer, status: "canceled" })));
    expect(await tenantOf(b)).toMatchObject({ plan: "pro" });
    expect(await billingOf(b)).toMatchObject({ status: "active", stripeSubscriptionId: newSub });
  });
  it("a subscription id that belongs to ANOTHER business is never taken over", async () => {
    const a = await business("OwnerOfSub"), c = await business("Thief");
    const subId = sid("sub");
    await send(event("customer.subscription.created", subscription({ id: subId, customer: a.customer })));
    expect(await send(event("customer.subscription.created", subscription({ id: subId, customer: c.customer })))).toBe(200);
    expect((await tenantOf(c))?.plan).toBe("free");
    expect((await billingOf(c))?.stripeSubscriptionId).toBeNull();
    expect((await billingOf(a))?.stripeSubscriptionId).toBe(subId);
  });
});

describe("invoice events only touch the status", () => {
  it("payment_failed: active -> past_due (plan kept, nothing about the invoice stored); paid: -> active", async () => {
    const b = await business("Invoice");
    const subId = sid("sub");
    await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer })));
    expect(await send(event("invoice.payment_failed", invoiceObj({ customer: b.customer, subscription: subId, email: "dueno@example.test" })))).toBe(200);
    expect(await billingOf(b)).toMatchObject({ status: "past_due", amount: 29900 }); // amount is the subscription's, not the invoice's
    expect((await tenantOf(b))?.plan).toBe("pro");
    expect(await send(event("invoice.paid", invoiceObj({ customer: b.customer, subscription: subId })))).toBe(200);
    expect((await billingOf(b))?.status).toBe("active");
  });
  it("an invoice of another subscription, or one that does not change anything, is ignored", async () => {
    const b = await business("InvoiceOther");
    const subId = sid("sub");
    await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer })));
    await send(event("invoice.payment_failed", invoiceObj({ customer: b.customer, subscription: sid("sub") })));
    expect((await billingOf(b))?.status).toBe("active");
    await send(event("invoice.paid", invoiceObj({ customer: b.customer, subscription: subId }))); // already active: nothing to do
    expect((await billingOf(b))?.status).toBe("active");
    await send(event("customer.subscription.deleted", subscription({ id: subId, customer: b.customer, status: "canceled" })));
    await send(event("invoice.payment_failed", invoiceObj({ customer: b.customer, subscription: subId }))); // never revives a cancelled one
    expect((await billingOf(b))?.status).toBe("canceled");
  });
});

describe("checkout.session.completed", () => {
  it("links the subscription to the business that owns the customer", async () => {
    const b = await business("Checkout");
    const subId = sid("sub");
    expect(await send(event("checkout.session.completed", sessionObj({ customer: b.customer, subscription: subId, ref: b.t.tenantId })))).toBe(200);
    expect((await billingOf(b))?.stripeSubscriptionId).toBe(subId);
    expect((await tenantOf(b))?.plan).toBe("free"); // only subscription events change the plan
  });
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
    await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: b.customer, price, product: "prod_other", amount: 149900 })));
    expect(await tenantOf(b)).toMatchObject({ plan: "business", aiMonthlyTokenCap: PLAN_AI_CAPS.business });
    expect(await billingOf(b)).toMatchObject({ plan: "business", amount: 149900, priceId: price });
    expect(await getData().billing.openOffer(b.t.tenantId)).toBeNull(); // accepted
    expect(await getData().billing.hasOfferPrice(b.t.tenantId, price)).toBe(true);
  });
  it("a price of the Negocio product is Negocio too", async () => {
    const b = await business("BizProduct");
    await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: b.customer, price: sid("price"), product: BIZ_PRODUCT })));
    expect((await tenantOf(b))?.plan).toBe("business");
  });
  it("a quote made for ANOTHER business does not make this one Negocio", async () => {
    const a = await business("QuoteOwner"), c = await business("QuoteStranger");
    const price = sid("price");
    await getData().billing.createOffer(a.t.tenantId, { amount: 99900, currency: "mxn", stripePriceId: price, createdBy: "admin" });
    await send(event("customer.subscription.created", subscription({ id: sid("sub"), customer: c.customer, price, product: "prod_other" })));
    expect((await tenantOf(c))?.plan).toBe("free");
    expect((await getData().billing.openOffer(a.t.tenantId))?.stripePriceId).toBe(price); // A's quote is untouched
  });
  it("cancelling the subscription of an accepted quote goes back to Free", async () => {
    const b = await business("QuoteEnds");
    const price = sid("price"), subId = sid("sub");
    await getData().billing.createOffer(b.t.tenantId, { amount: 99900, currency: "mxn", stripePriceId: price, createdBy: "admin" });
    await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer, price, product: "prod_other" })));
    await send(event("customer.subscription.deleted", subscription({ id: subId, customer: b.customer, price, product: "prod_other", status: "canceled" })));
    expect((await tenantOf(b))?.plan).toBe("free");
  });
});

// ================================================================== cross-tenant negative tests
describe("cross-tenant: the business comes from OUR customer mapping, never from metadata", () => {
  it("an event for A's customer that carries B's tenant id in every metadata field only ever touches A", async () => {
    const A = await business("TenantA"), B = await business("TenantB");
    const subB = sid("sub");
    await send(event("customer.subscription.created", subscription({ id: subB, customer: B.customer })));
    expect((await tenantOf(B))?.plan).toBe("pro");
    const bBefore = await billingOf(B);

    const forged = subscription({ id: sid("sub"), customer: A.customer, metadata: { tenant_id: B.t.tenantId } });
    expect(await send(event("customer.subscription.created", forged))).toBe(200);
    expect((await tenantOf(A))?.plan).toBe("pro"); // A's own customer: A is updated
    expect(await billingOf(B)).toEqual(bBefore); // B is exactly as before
    expect((await tenantOf(B))?.plan).toBe("pro");

    // A cancels with B's id forged everywhere: B keeps its plan.
    await send(event("customer.subscription.deleted", { ...forged, status: "canceled", metadata: { tenant_id: B.t.tenantId } }));
    expect((await tenantOf(A))?.plan).toBe("free");
    expect((await tenantOf(B))?.plan).toBe("pro");
    expect(await billingOf(B)).toEqual(bBefore);
  });
  it("a checkout session of A's customer that names B as client_reference_id links nothing", async () => {
    const A = await business("RefA"), B = await business("RefB");
    const subId = sid("sub");
    expect(await send(event("checkout.session.completed", sessionObj({ customer: A.customer, subscription: subId, ref: B.t.tenantId, metadata: { tenant_id: B.t.tenantId } })))).toBe(200);
    expect((await billingOf(A))?.stripeSubscriptionId).toBeNull();
    expect((await billingOf(B))?.stripeSubscriptionId).toBeNull();
    expect(logs.join("\n")).toContain("ignored=reference_mismatch");
  });
  it("a customer we do not know changes nothing, even with a real tenant id in the metadata", async () => {
    const B = await business("Known");
    const before = await billingOf(B);
    for (const type of ["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]) {
      expect(await send(event(type, subscription({ id: sid("sub"), customer: "cus_unknown_to_us", metadata: { tenant_id: B.t.tenantId } })))).toBe(200);
    }
    expect(await send(event("invoice.payment_failed", invoiceObj({ customer: "cus_unknown_to_us" })))).toBe(200);
    expect(await send(event("checkout.session.completed", sessionObj({ customer: "cus_unknown_to_us", subscription: sid("sub"), ref: B.t.tenantId })))).toBe(200);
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
    await send(event("customer.subscription.created", subscription({ id: subId, customer: b.customer, amount: 777_123, metadata: { email: "secreto@example.test" } })));
    await send(event("invoice.payment_failed", invoiceObj({ customer: b.customer, subscription: subId, email: "secreto@example.test" })));
    await send(event("customer.subscription.deleted", subscription({ id: subId, customer: b.customer, status: "canceled" })));
    const all = logs.join("\n");
    expect(all).toContain("[stripe webhook]");
    for (const secret of ["777123", "777_123", "7771.23", "secreto@example.test", b.customer, b.t.tenantId, "Hygiene", "sk_test_dummy", SECRET]) expect(all, secret).not.toContain(secret);
    // The tenant's audit rows hold status / plan codes, nothing else.
    const rows = await getData().audit.list(b.t.tenantId, { action: "billing.subscription" });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.detail).toMatch(/^status=[a-z_]+(;plan=[a-z]+>[a-z]+)?$/);
  });
});
