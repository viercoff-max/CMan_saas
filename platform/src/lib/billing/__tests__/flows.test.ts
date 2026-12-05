// Owner flows (Checkout, Customer Portal), the "Negocio" quote and the Pro price, on the SQLite store with a FAKE Stripe
// SDK (no network). Also the server actions: only the OWNER may start a payment; nobody can pick a price.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());

import { asUser, newTenant, type TestTenant } from "@/e2e/helpers";
import { getDb } from "@/lib/db";
import { sign } from "@/lib/crypto";
import { hashPassword } from "@/lib/auth";
import { getData } from "@/lib/data";
import { portalAction, saveTaxInfoAction, deleteTaxInfoAction, subscribeAction } from "@/app/(app)/billing/actions";
import { openPortal, startCheckout, type BillingActor } from "../flows";
import { cancelBusinessOffer, createBusinessOffer } from "../offers";
import { billingConfig, getProPrice, pastDueGraceDays, publicBaseUrl, setStripeForTests } from "../stripe";
import { DEMO_ACTOR } from "@/lib/demo/content";
import { DEMO_BUSINESS_ACTION } from "@/lib/demo/business";

const ENV_KEYS = ["BILLING_PROVIDER", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRO_PRICE_ID", "STRIPE_BUSINESS_PRODUCT_ID", "STRIPE_TEST_OPEN", "PLATFORM_ADMIN_EMAILS", "PUBLIC_URL", "BILLING_PAST_DUE_GRACE_DAYS"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
const sid = (p: string) => `${p}_${randomUUID().replace(/-/g, "")}`;

// ---------------------------------------------------------------- a fake Stripe SDK that records every call
interface Calls { customers: unknown[][]; sessions: Record<string, unknown>[]; sessionOpts: Record<string, unknown>[]; lists: Record<string, unknown>[]; portals: Record<string, unknown>[]; pricesCreated: Record<string, unknown>[]; pricesUpdated: unknown[][]; retrieved: string[] }
let calls: Calls;
let behaviour: { existingSubs?: { status: string }[]; failList?: boolean; missingCustomer?: Set<string>; failCheckout?: boolean; failPrices?: boolean; failCustomer?: boolean; proPrice?: Record<string, unknown> | "fail" };
function fakeStripe() {
  const stripe = {
    customers: { create: vi.fn(async (params: Record<string, unknown>, opts: unknown) => {
      calls.customers.push([params, opts]);
      if (behaviour.failCustomer) throw Object.assign(new Error("Customer exploded with secret@example.test"), { type: "StripeAPIError", code: "api_error" });
      return { id: sid("cus") };
    }) },
    subscriptions: { list: vi.fn(async (params: Record<string, unknown>) => {
      calls.lists.push(params);
      if (behaviour.failList) throw Object.assign(new Error("list failed"), { type: "StripeAPIError", code: "api_error" });
      if (behaviour.missingCustomer?.has(String(params.customer))) throw Object.assign(new Error("No such customer"), { type: "StripeInvalidRequestError", code: "resource_missing", param: "customer" });
      return { data: behaviour.existingSubs ?? [] };
    }) },
    checkout: { sessions: { create: vi.fn(async (params: Record<string, unknown>, opts?: Record<string, unknown>) => {
      calls.sessions.push(params); calls.sessionOpts.push(opts ?? {});
      if (behaviour.failCheckout) throw Object.assign(new Error("Checkout exploded with secret@example.test"), { type: "StripeInvalidRequestError", code: "resource_missing" });
      return { id: sid("cs_test"), url: `https://checkout.stripe.test/c/${sid("pay")}` };
    }) } },
    billingPortal: { sessions: { create: vi.fn(async (params: Record<string, unknown>) => { calls.portals.push(params); return { url: `https://billing.stripe.test/p/${sid("bps")}` }; }) } },
    prices: {
      create: vi.fn(async (params: Record<string, unknown>) => { calls.pricesCreated.push(params); if (behaviour.failPrices) throw Object.assign(new Error("nope"), { type: "StripeAPIError" }); return { id: sid("price") }; }),
      update: vi.fn(async (...a: unknown[]) => { calls.pricesUpdated.push(a); return {}; }),
      retrieve: vi.fn(async (id: string) => {
        calls.retrieved.push(id);
        if (behaviour.proPrice === "fail") throw Object.assign(new Error("down"), { type: "StripeConnectionError" });
        return { id, active: true, unit_amount: 29900, currency: "MXN", tax_behavior: "inclusive", recurring: { interval: "month" }, ...(behaviour.proPrice ?? {}) };
      }),
    },
  };
  return stripe as unknown as Stripe;
}

const PRO = "price_pro_for_tests", BIZ = "prod_business_for_tests";
beforeEach(() => {
  calls = { customers: [], sessions: [], sessionOpts: [], lists: [], portals: [], pricesCreated: [], pricesUpdated: [], retrieved: [] };
  behaviour = {};
  for (const k of ENV_KEYS) delete process.env[k];
  // Test keys with the payment screens open (STRIPE_TEST_OPEN) unless a test says otherwise.
  Object.assign(process.env, { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_dummy_key_not_real", STRIPE_PRO_PRICE_ID: PRO, STRIPE_BUSINESS_PRODUCT_ID: BIZ, STRIPE_TEST_OPEN: "1", PUBLIC_URL: "https://inbox.test" });
  setStripeForTests(fakeStripe());
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { setStripeForTests(null); asUser(null); vi.restoreAllMocks(); });

const actor = (t: TestTenant, over: Partial<BillingActor> = {}): BillingActor => ({ tenantId: t.tenantId, userId: t.userId, email: "dueno@example.test", role: "owner", locale: "es", ...over });
const BASE = "https://inbox.test";

async function addUser(tenantId: string, role: "agent" | "admin" | "owner"): Promise<TestTenant> {
  const userId = randomUUID();
  getDb().prepare("INSERT INTO users (id, tenant_id, email, name, password_hash, role) VALUES (?,?,?,?,?,?)")
    .run(userId, tenantId, `${role}-${userId}@example.test`, role, hashPassword("not-a-real-password"), role);
  const payload = `${userId}.${tenantId}.${Date.now() + 3_600_000}`;
  return { tenantId, userId, cookie: `${payload}.${sign(payload)}` };
}
const digestOf = async (p: Promise<unknown>) => (await p.then(() => ({ digest: "no-throw" }), (e: { digest?: string }) => e)).digest ?? "";
const thrownStatus = async (p: Promise<unknown>) => { const e = await p.then(() => null, (x) => x); return e instanceof Response ? e.status : -1; };

// ================================================================== Checkout
describe("startCheckout", () => {
  it("Pro: creates the customer once (tenant in metadata, idempotency key) and a subscription Checkout with the agreed parameters", async () => {
    const t = await newTenant("Checkout Pro");
    const r = await startCheckout(actor(t), "pro", BASE);
    expect(r).toMatchObject({ ok: true });
    expect((r as { url: string }).url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    expect(calls.customers).toHaveLength(1);
    expect(calls.customers[0][0]).toMatchObject({ email: "dueno@example.test", name: "Checkout Pro", metadata: { tenant_id: t.tenantId } });
    expect(calls.customers[0][1]).toEqual({ idempotencyKey: `momentia-customer-${t.tenantId}` });
    const stored = (await getData().billing.get(t.tenantId))?.stripeCustomerId;
    expect(stored).toMatch(/^cus_/);
    expect(calls.sessions).toHaveLength(1);
    expect(calls.sessions[0]).toEqual({
      mode: "subscription", customer: stored, client_reference_id: t.tenantId, line_items: [{ price: PRO, quantity: 1 }],
      subscription_data: { metadata: { tenant_id: t.tenantId } }, locale: "es",
      success_url: `${BASE}/billing?checkout=success`, cancel_url: `${BASE}/billing?checkout=canceled`,
      allow_promotion_codes: true, billing_address_collection: "auto", customer_update: { name: "auto", address: "auto" }, tax_id_collection: { enabled: true },
    });
    // Second time: the stored customer is reused (no second Stripe customer).
    await startCheckout(actor(t), "pro", BASE);
    expect(calls.customers).toHaveLength(1);
    expect(calls.sessions[1].customer).toBe(stored);
  });
  it("English locale reaches Checkout", async () => {
    const t = await newTenant("Checkout En");
    await startCheckout(actor(t, { locale: "en" }), "pro", BASE);
    expect(calls.sessions[0].locale).toBe("en");
  });
  it("only the OWNER: an admin or agent gets 'forbidden' and Stripe is never called", async () => {
    const t = await newTenant("Checkout Roles");
    for (const role of ["admin", "agent"]) {
      expect(await startCheckout(actor(t, { role }), "pro", BASE)).toEqual({ ok: false, error: "forbidden" });
      expect(await openPortal(actor(t, { role }), BASE)).toEqual({ ok: false, error: "forbidden" });
    }
    expect(calls.customers.length + calls.sessions.length + calls.portals.length).toBe(0);
    expect(await getData().billing.get(t.tenantId)).toBeNull();
  });
  it("billing off: 'not_configured' and nothing happens", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    setStripeForTests(null);
    const t = await newTenant("Checkout Off");
    expect(await startCheckout(actor(t), "pro", BASE)).toEqual({ ok: false, error: "not_configured" });
    expect(await openPortal(actor(t), BASE)).toEqual({ ok: false, error: "not_configured" });
    expect(await getData().billing.get(t.tenantId)).toBeNull();
  });
  it("Pro without STRIPE_PRO_PRICE_ID is not configured", async () => {
    delete process.env.STRIPE_PRO_PRICE_ID;
    const t = await newTenant("Checkout NoPrice");
    expect(await startCheckout(actor(t), "pro", BASE)).toEqual({ ok: false, error: "not_configured" });
    expect(calls.sessions).toHaveLength(0);
  });
  it("a business with a live subscription is sent to the portal and never gets a second subscription", async () => {
    const t = await newTenant("Checkout Live");
    const customer = sid("cus");
    await getData().billing.ensureCustomer(t.tenantId, customer);
    await getData().billing.save(t.tenantId, { status: "active", plan: "pro", stripeSubscriptionId: sid("sub") });
    const r = await startCheckout(actor(t), "pro", BASE);
    expect((r as { url: string }).url).toMatch(/^https:\/\/billing\.stripe\.test\//);
    expect(calls.sessions).toHaveLength(0);
    expect(calls.portals).toEqual([{ customer, return_url: `${BASE}/billing` }]);
    for (const status of ["past_due", "trialing"] as const) { await getData().billing.save(t.tenantId, { status }); calls.sessions.length = 0; await startCheckout(actor(t), "pro", BASE); expect(calls.sessions).toHaveLength(0); }
    // A cancelled one can subscribe again.
    await getData().billing.save(t.tenantId, { status: "canceled" });
    await startCheckout(actor(t), "pro", BASE);
    expect(calls.sessions).toHaveLength(1);
  });
  it("Negocio: needs THIS business's open quote and charges exactly its price; another business's quote is never used", async () => {
    const A = await newTenant("Quote A"), B = await newTenant("Quote B");
    const priceB = sid("price");
    await getData().billing.createOffer(B.tenantId, { amount: 99900, currency: "mxn", stripePriceId: priceB, createdBy: "admin" });
    expect(await startCheckout(actor(A), "business", BASE)).toEqual({ ok: false, error: "no_offer" });
    expect(calls.sessions).toHaveLength(0);
    const priceA = sid("price");
    await getData().billing.createOffer(A.tenantId, { amount: 149900, currency: "mxn", stripePriceId: priceA, createdBy: "admin" });
    expect(await startCheckout(actor(A), "business", BASE)).toMatchObject({ ok: true });
    expect(calls.sessions[0].line_items).toEqual([{ price: priceA, quantity: 1 }]);
    expect(calls.sessions[0].client_reference_id).toBe(A.tenantId);
    // Once the quote is cancelled it cannot be paid.
    await getData().billing.cancelOffer(A.tenantId);
    expect(await startCheckout(actor(A), "business", BASE)).toEqual({ ok: false, error: "no_offer" });
  });
  it("a Stripe failure is a short code: the message (which can hold personal data) is neither returned nor logged", async () => {
    const t = await newTenant("Checkout Fail");
    behaviour.failCheckout = true;
    expect(await startCheckout(actor(t), "pro", BASE)).toEqual({ ok: false, error: "failed" });
    behaviour.failCustomer = true;
    const t2 = await newTenant("Checkout Fail 2");
    expect(await startCheckout(actor(t2), "pro", BASE)).toEqual({ ok: false, error: "failed" });
    const logged = vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain("[billing] checkout failed: resource_missing");
    expect(logged).not.toContain("secret@example.test");
  });
});

describe("openPortal", () => {
  it("needs a Stripe customer; returns the portal with the return page /billing", async () => {
    const t = await newTenant("Portal");
    expect(await openPortal(actor(t), BASE)).toEqual({ ok: false, error: "no_customer" });
    const customer = sid("cus");
    await getData().billing.ensureCustomer(t.tenantId, customer);
    const r = await openPortal(actor(t), BASE);
    expect(r).toMatchObject({ ok: true });
    expect(calls.portals).toEqual([{ customer, return_url: `${BASE}/billing` }]);
  });
  it("uses the caller's own customer, never another business's", async () => {
    const A = await newTenant("Portal A"), B = await newTenant("Portal B");
    const cb = sid("cus");
    await getData().billing.ensureCustomer(B.tenantId, cb);
    expect(await openPortal(actor(A), BASE)).toEqual({ ok: false, error: "no_customer" });
    expect(calls.portals).toHaveLength(0);
  });
});

// ================================================================== server actions
describe("server actions (role gate and redirects)", () => {
  const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

  it("subscribeAction: an admin or agent gets 403 and Stripe is never called; the owner is redirected to Checkout", async () => {
    const t = await newTenant("Action Roles");
    const owner = await addUser(t.tenantId, "owner"), admin = await addUser(t.tenantId, "admin"), agent = await addUser(t.tenantId, "agent");
    for (const u of [admin, agent]) { asUser(u); expect(await thrownStatus(subscribeAction(form({ plan: "pro" })))).toBe(403); expect(await thrownStatus(portalAction())).toBe(403); }
    expect(calls.customers.length + calls.sessions.length).toBe(0);
    asUser(owner);
    const d = await digestOf(subscribeAction(form({ plan: "pro" })));
    expect(d).toMatch(/^NEXT_REDIRECT;[a-z]+;https:\/\/checkout\.stripe\.test\//);
    expect(calls.sessions).toHaveLength(1);
    expect(calls.sessions[0].client_reference_id).toBe(t.tenantId); // the tenant is the session's, never a form field
  });
  it("the browser cannot choose a price: a forged price / tenant field is ignored", async () => {
    const t = await newTenant("Action Forge");
    const owner = await addUser(t.tenantId, "owner");
    asUser(owner);
    await digestOf(subscribeAction(form({ plan: "pro", price: "price_cheapest", priceId: "price_cheapest", tenantId: "someone-else", customer: "cus_other" })));
    expect(calls.sessions[0].line_items).toEqual([{ price: PRO, quantity: 1 }]);
    expect(calls.sessions[0].client_reference_id).toBe(t.tenantId);
    expect(JSON.stringify(calls.sessions[0])).not.toMatch(/cheapest|someone-else|cus_other/);
  });
  it("a failure comes back as /billing?billing_error=<code>", async () => {
    const t = await newTenant("Action Fail");
    asUser(await addUser(t.tenantId, "owner"));
    expect(await digestOf(subscribeAction(form({ plan: "business" })))).toMatch(/^NEXT_REDIRECT;[a-z]+;\/billing\?billing_error=no_offer;/);
    expect(await digestOf(portalAction())).toMatch(/billing_error=no_customer/);
  });
  it("fiscal data: owner and admin can save and delete; an agent cannot; invalid data says which field", async () => {
    const t = await newTenant("Action Tax");
    const admin = await addUser(t.tenantId, "admin"), agent = await addUser(t.tenantId, "agent");
    const ok = { rfc: "xaxx010101000", legalName: "Negocio Ejemplo", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "facturas@example.test" };
    asUser(agent);
    expect(await thrownStatus(saveTaxInfoAction({ status: "idle" }, form(ok)))).toBe(403);
    asUser(admin);
    expect(await saveTaxInfoAction({ status: "idle" }, form({ ...ok, rfc: "123" }))).toEqual({ status: "invalid", field: "rfc" });
    expect(await saveTaxInfoAction({ status: "idle" }, form({ ...ok, postalCode: "66" }))).toEqual({ status: "invalid", field: "postalCode" });
    expect(await saveTaxInfoAction({ status: "idle" }, form({ ...ok, taxRegime: "6" }))).toEqual({ status: "invalid", field: "taxRegime" });
    expect(await saveTaxInfoAction({ status: "idle" }, form({ ...ok, taxRegime: "601" }))).toEqual({ status: "invalid", field: "taxRegime" }); // a company regime on a person's RFC
    expect(await saveTaxInfoAction({ status: "idle" }, form({ ...ok, rfc: "XAXX011301000" }))).toEqual({ status: "invalid", field: "rfc" }); // month 13
    expect(await saveTaxInfoAction({ status: "idle" }, form({ ...ok, cfdiUse: "" }))).toEqual({ status: "invalid", field: "cfdiUse" });
    expect(await getData().billing.getTaxInfo(t.tenantId)).toBeNull();
    expect(await saveTaxInfoAction({ status: "idle" }, form(ok))).toEqual({ status: "saved" });
    expect(await getData().billing.getTaxInfo(t.tenantId)).toMatchObject({ rfc: "XAXX010101000", cfdiUse: "G03" });
    // Audited without the data.
    const rows = await getData().audit.list(t.tenantId, { action: "billing.tax_info_saved" });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/XAXX|facturas@|Negocio Ejemplo/);
    asUser(agent);
    expect(await thrownStatus(deleteTaxInfoAction())).toBe(403);
    asUser(admin);
    expect(await deleteTaxInfoAction()).toEqual({ status: "deleted" });
    expect(await getData().billing.getTaxInfo(t.tenantId)).toBeNull();
  });
  it("one business's fiscal data is never written to or read from another", async () => {
    const A = await newTenant("Tax A"), B = await newTenant("Tax B");
    const ok = { rfc: "XAXX010101000", legalName: "Solo de A", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "a@example.test" };
    asUser(await addUser(A.tenantId, "owner"));
    await saveTaxInfoAction({ status: "idle" }, form({ ...ok, tenantId: B.tenantId }));
    expect(await getData().billing.getTaxInfo(A.tenantId)).toMatchObject({ legalName: "Solo de A" });
    expect(await getData().billing.getTaxInfo(B.tenantId)).toBeNull();
  });
});

// ================================================================== quotes (Negocio)
describe("createBusinessOffer / cancelBusinessOffer", () => {
  it("creates a monthly MXN price (VAT included) under the Negocio product and stores the quote", async () => {
    const t = await newTenant("Offer");
    const r = await createBusinessOffer(t.tenantId, 149900, "admin-1");
    expect(r).toMatchObject({ ok: true, offer: { tenantId: t.tenantId, amount: 149900, currency: "mxn", status: "open", createdBy: "admin-1" } });
    expect(calls.pricesCreated).toEqual([{ currency: "mxn", unit_amount: 149900, recurring: { interval: "month" }, product: BIZ, tax_behavior: "inclusive", metadata: { tenant_id: t.tenantId } }]);
    expect((await getData().billing.openOffer(t.tenantId))?.stripePriceId).toMatch(/^price_/);
  });
  it("only one open quote per business; the amount is validated; the product must be configured", async () => {
    const t = await newTenant("Offer Rules");
    expect(await createBusinessOffer(t.tenantId, 500, "a")).toEqual({ ok: false, error: "invalid" }); // below 10.00
    expect(await createBusinessOffer(t.tenantId, 100_000_001, "a")).toEqual({ ok: false, error: "invalid" });
    expect(await createBusinessOffer(t.tenantId, 1999.5, "a")).toEqual({ ok: false, error: "invalid" });
    expect(calls.pricesCreated).toHaveLength(0);
    expect((await createBusinessOffer(t.tenantId, 99900, "a")).ok).toBe(true);
    expect(await createBusinessOffer(t.tenantId, 109900, "a")).toEqual({ ok: false, error: "exists" });
    expect(calls.pricesCreated).toHaveLength(1); // no second Stripe price for a refused quote
    delete process.env.STRIPE_BUSINESS_PRODUCT_ID;
    const t2 = await newTenant("Offer NoProduct");
    expect(await createBusinessOffer(t2.tenantId, 99900, "a")).toEqual({ ok: false, error: "not_configured" });
    expect(await createBusinessOffer("no-such-tenant", 99900, "a")).toEqual({ ok: false, error: "not_configured" });
  });
  it("an unknown business has no quote; a Stripe failure leaves nothing behind", async () => {
    expect(await createBusinessOffer("no-such-tenant", 99900, "a")).toEqual({ ok: false, error: "not_found" });
    const t = await newTenant("Offer Fail");
    behaviour.failPrices = true;
    expect(await createBusinessOffer(t.tenantId, 99900, "a")).toEqual({ ok: false, error: "failed" });
    expect(await getData().billing.openOffer(t.tenantId)).toBeNull();
  });
  it("cancelling closes the quote and switches its Stripe price off; a second cancel finds nothing", async () => {
    const t = await newTenant("Offer Cancel");
    const created = await createBusinessOffer(t.tenantId, 99900, "a");
    const priceId = (created as { offer: { stripePriceId: string } }).offer.stripePriceId;
    expect(await cancelBusinessOffer(t.tenantId)).toMatchObject({ ok: true, offer: { status: "canceled" } });
    expect(calls.pricesUpdated).toEqual([[priceId, { active: false }]]);
    expect(await getData().billing.openOffer(t.tenantId)).toBeNull();
    expect(await cancelBusinessOffer(t.tenantId)).toEqual({ ok: false, error: "not_found" });
    expect((await createBusinessOffer(t.tenantId, 109900, "a")).ok).toBe(true); // a new one can be made
  });
  it("cancelling one business's quote never touches another's", async () => {
    const A = await newTenant("Offer A"), B = await newTenant("Offer B");
    await createBusinessOffer(A.tenantId, 99900, "a"); await createBusinessOffer(B.tenantId, 88800, "a");
    await cancelBusinessOffer(A.tenantId);
    expect(await getData().billing.openOffer(B.tenantId)).toMatchObject({ amount: 88800, status: "open" });
  });
});

// ================================================================== the Pro price
describe("getProPrice", () => {
  it("reads amount, currency and tax behaviour from Stripe and caches it for 10 minutes", async () => {
    const t0 = Date.now() + 1_000_000_000;
    const p = await getProPrice(t0);
    expect(p).toEqual({ amount: 29900, currency: "mxn", taxBehavior: "inclusive" });
    await getProPrice(t0 + 9 * 60_000);
    expect(calls.retrieved).toEqual([PRO]); // cached
    await getProPrice(t0 + 11 * 60_000);
    expect(calls.retrieved).toHaveLength(2); // refreshed
  });
  it("exclusive / unspecified tax, and prices that cannot be shown (inactive, one-time, not monthly) are null", async () => {
    let t = Date.now() + 2_000_000_000;
    const next = () => (t += 60 * 60_000);
    behaviour.proPrice = { tax_behavior: "exclusive" };
    expect((await getProPrice(next()))?.taxBehavior).toBe("exclusive");
    behaviour.proPrice = { tax_behavior: null };
    expect((await getProPrice(next()))?.taxBehavior).toBe("unspecified");
    for (const bad of [{ active: false }, { unit_amount: null }, { recurring: null }, { recurring: { interval: "year" } }]) {
      behaviour.proPrice = bad;
      expect(await getProPrice(next()), JSON.stringify(bad)).toBeNull();
    }
  });
  it("a Stripe outage is null (and logged as a code), a missing configuration is null without calling Stripe", async () => {
    behaviour.proPrice = "fail";
    expect(await getProPrice(Date.now() + 3_000_000_000)).toBeNull();
    expect(vi.mocked(console.error).mock.calls.map((c) => c.join(" ")).join("\n")).toContain("StripeConnectionError");
    calls.retrieved.length = 0;
    delete process.env.STRIPE_PRO_PRICE_ID;
    expect(await getProPrice(Date.now() + 4_000_000_000)).toBeNull();
    expect(calls.retrieved).toHaveLength(0);
    delete process.env.STRIPE_SECRET_KEY; setStripeForTests(null);
    expect(await getProPrice(Date.now() + 5_000_000_000)).toBeNull();
  });
});

// ================================================================== review fixes
const sub = (status: string) => ({ status });
const addOwner = async (t: TestTenant) => addUser(t.tenantId, "owner");

describe("never a second subscription (H1)", () => {
  it("before creating a session it lists the customer's subscriptions at Stripe; any live one sends the owner to the Portal", async () => {
    for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]) {
      const t = await newTenant(`Dup ${status}`);
      behaviour.existingSubs = [sub("canceled"), sub(status)];
      const before = calls.sessions.length;
      const r = await startCheckout(actor(t), "pro", BASE);
      expect((r as { url: string }).url, status).toMatch(/^https:\/\/billing\.stripe\.test\//);
      expect(calls.sessions.length, status).toBe(before); // no Checkout session
      const customer = (await getData().billing.get(t.tenantId))?.stripeCustomerId;
      expect(calls.lists.at(-1)).toEqual({ customer, status: "all", limit: 100 });
      expect(calls.portals.at(-1)).toEqual({ customer, return_url: `${BASE}/billing` });
    }
  });
  it("cancelled and expired subscriptions do not block; a failing list fails closed (no session)", async () => {
    const t = await newTenant("Dup ended");
    behaviour.existingSubs = [sub("canceled"), sub("incomplete_expired")];
    expect(await startCheckout(actor(t), "pro", BASE)).toMatchObject({ ok: true });
    expect(calls.sessions).toHaveLength(1);
    behaviour.failList = true;
    const t2 = await newTenant("Dup list fails");
    expect(await startCheckout(actor(t2), "pro", BASE)).toEqual({ ok: false, error: "failed" });
    expect(calls.sessions).toHaveLength(1);
  });
  it("the session is created with an idempotency key per business + plan + price + 10-minute window", async () => {
    const t = await newTenant("Idem key");
    const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);
    await startCheckout(actor(t), "pro", BASE, t0);
    await startCheckout(actor(t), "pro", BASE, t0 + 5 * 60_000); // double click: the same key = the same session
    await startCheckout(actor(t), "pro", BASE, t0 + 11 * 60_000); // a later attempt: a new key
    const keys = calls.sessionOpts.map((o) => o.idempotencyKey as string);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[0]).toBe(`momentia-checkout-${t.tenantId}-pro-${PRO}-${Math.floor(t0 / 600_000)}`);
    // Another plan or another business never shares a key.
    const o = await newTenant("Idem other");
    await startCheckout(actor(o), "pro", BASE, t0);
    expect(calls.sessionOpts.at(-1)?.idempotencyKey).not.toBe(keys[0]);
  });
});

describe("a customer deleted at Stripe is recreated and re-linked", () => {
  it("subscriptions.list says 'No such customer': a new customer replaces the old one and the flow continues once", async () => {
    const t = await newTenant("Deleted customer");
    const old = sid("cus");
    await getData().billing.ensureCustomer(t.tenantId, old, false);
    behaviour.missingCustomer = new Set([old]);
    const r = await startCheckout(actor(t), "pro", BASE);
    expect(r).toMatchObject({ ok: true });
    const row = await getData().billing.get(t.tenantId);
    expect(row?.stripeCustomerId).not.toBe(old);
    expect(row?.stripeCustomerId).toMatch(/^cus_/);
    expect(calls.customers).toHaveLength(1);
    expect(calls.customers[0][1]).toEqual({ idempotencyKey: `momentia-customer-${t.tenantId}-after-${old}` });
    expect(calls.sessions).toHaveLength(1);
    expect(calls.sessions[0].customer).toBe(row?.stripeCustomerId);
    expect(await getData().billing.findTenantByCustomer(old)).toBeNull();
  });
  it("it does not loop: a second 'missing customer' is a failure, and a missing PRICE never replaces a good customer", async () => {
    const t = await newTenant("Deleted twice");
    const old = sid("cus");
    await getData().billing.ensureCustomer(t.tenantId, old, false);
    vi.mocked((await import("../stripe")).getStripe().subscriptions.list).mockRejectedValue(Object.assign(new Error("No such customer"), { code: "resource_missing", param: "customer" }));
    expect(await startCheckout(actor(t), "pro", BASE)).toEqual({ ok: false, error: "failed" });
    expect(calls.customers).toHaveLength(1); // recreated once, never again
    const u = await newTenant("Missing price");
    const good = sid("cus");
    await getData().billing.ensureCustomer(u.tenantId, good, false);
    vi.mocked((await import("../stripe")).getStripe().subscriptions.list).mockRejectedValue(Object.assign(new Error("No such price"), { code: "resource_missing", param: "line_items[0][price]" }));
    expect(await startCheckout(actor(u), "pro", BASE)).toEqual({ ok: false, error: "failed" });
    expect((await getData().billing.get(u.tenantId))?.stripeCustomerId).toBe(good);
  });
  it("the portal of a deleted customer says there is nothing to manage", async () => {
    const t = await newTenant("Portal deleted");
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"), false);
    vi.mocked((await import("../stripe")).getStripe().billingPortal.sessions.create).mockRejectedValue(Object.assign(new Error("No such customer"), { code: "resource_missing", param: "customer" }));
    expect(await openPortal(actor(t), BASE)).toEqual({ ok: false, error: "no_customer" });
  });
  it("the customer's Stripe mode is recorded when it is created", async () => {
    const t = await newTenant("Mode recorded");
    await startCheckout(actor(t), "pro", BASE);
    expect((await getData().billing.get(t.tenantId))?.livemode).toBe(false); // sk_test_
    process.env.BILLING_PROVIDER = "stripe"; process.env.STRIPE_SECRET_KEY = "sk_live_dummy_not_real";
    const u = await newTenant("Mode recorded live");
    await startCheckout(actor(u), "pro", BASE);
    expect((await getData().billing.get(u.tenantId))?.livemode).toBe(true);
  });
});

describe("demo businesses cannot pay (H4)", () => {
  it("a demo business gets 'demo' and Stripe is never touched", async () => {
    const t = await newTenant("Demo pay");
    await getData().audit.log(t.tenantId, DEMO_ACTOR, DEMO_BUSINESS_ACTION, "template:cocina");
    expect(await startCheckout(actor(t), "pro", BASE)).toEqual({ ok: false, error: "demo" });
    expect(calls.customers.length + calls.lists.length + calls.sessions.length).toBe(0);
    expect(await getData().billing.get(t.tenantId)).toBeNull();
  });
});

describe("test keys never reach a real customer (H3)", () => {
  const asAdminOwner = async (name: string) => {
    const t = await newTenant(name);
    const owner = await addOwner(t);
    process.env.PLATFORM_ADMIN_EMAILS = `owner-${owner.userId}@example.test`;
    return { t, owner };
  };
  it("test key, no STRIPE_TEST_OPEN: an ordinary owner is refused (checkout and portal); a platform admin can test", async () => {
    delete process.env.STRIPE_TEST_OPEN;
    const t = await newTenant("Test closed");
    const owner = await addOwner(t);
    const a = actor(t, { userId: owner.userId });
    expect(await startCheckout(a, "pro", BASE)).toEqual({ ok: false, error: "test_mode" });
    expect(await openPortal(a, BASE)).toEqual({ ok: false, error: "test_mode" });
    expect(calls.customers.length + calls.sessions.length + calls.portals.length).toBe(0);
    const ad = await asAdminOwner("Test admin");
    expect(await startCheckout(actor(ad.t, { userId: ad.owner.userId }), "pro", BASE)).toMatchObject({ ok: true });
  });
  it("STRIPE_TEST_OPEN=1 opens it to everyone; live keys never need it", async () => {
    const t = await newTenant("Test open");
    const o = await addOwner(t);
    expect(await startCheckout(actor(t, { userId: o.userId }), "pro", BASE)).toMatchObject({ ok: true }); // STRIPE_TEST_OPEN=1 from beforeEach
    delete process.env.STRIPE_TEST_OPEN;
    process.env.BILLING_PROVIDER = "stripe"; process.env.STRIPE_SECRET_KEY = "sk_live_dummy_not_real";
    const u = await newTenant("Live key");
    const uo = await addOwner(u);
    expect(await startCheckout(actor(u, { userId: uo.userId }), "pro", BASE)).toMatchObject({ ok: true });
  });
  it("the server actions enforce it too (a forged POST cannot skip the hidden button)", async () => {
    delete process.env.STRIPE_TEST_OPEN;
    const t = await newTenant("Action closed");
    const owner = await addOwner(t);
    asUser(owner);
    const f = new FormData(); f.set("plan", "pro");
    expect(await digestOf(subscribeAction(f))).toMatch(/billing_error=test_mode/);
    expect(await digestOf(portalAction())).toMatch(/billing_error=test_mode/);
    expect(calls.sessions).toHaveLength(0);
  });
});

describe("return URLs come from PUBLIC_URL only (no Host-header fallback)", () => {
  it("publicBaseUrl accepts https (and localhost over http) and nothing else", () => {
    expect(publicBaseUrl({ PUBLIC_URL: "https://holaconversa.com/" })).toBe("https://holaconversa.com");
    expect(publicBaseUrl({ PUBLIC_URL: "http://localhost:3000" })).toBe("http://localhost:3000");
    for (const bad of ["", "http://holaconversa.com", "holaconversa.com", "https://", "ftp://x.test", "https://a.test/path", "javascript:alert(1)"]) expect(publicBaseUrl({ PUBLIC_URL: bad }), bad).toBe("");
    expect(publicBaseUrl({})).toBe("");
  });
  it("without a base URL both flows are 'not_configured' and nothing reaches Stripe; the actions use PUBLIC_URL, never the request", async () => {
    const t = await newTenant("No base");
    expect(await startCheckout(actor(t), "pro", "")).toEqual({ ok: false, error: "not_configured" });
    expect(await openPortal(actor(t), "")).toEqual({ ok: false, error: "not_configured" });
    expect(calls.customers.length + calls.sessions.length).toBe(0);
    const owner = await addOwner(t);
    asUser(owner);
    process.env.PUBLIC_URL = "http://not-https.example";
    const f = new FormData(); f.set("plan", "pro");
    expect(await digestOf(subscribeAction(f))).toMatch(/billing_error=not_configured/);
    process.env.PUBLIC_URL = "https://holaconversa.example";
    await digestOf(subscribeAction(f));
    expect(calls.sessions.at(-1)).toMatchObject({ success_url: "https://holaconversa.example/billing?checkout=success", cancel_url: "https://holaconversa.example/billing?checkout=canceled" });
  });
  it("billingConfig says exactly which variable is missing (names only)", () => {
    expect(billingConfig({})).toEqual({ enabled: false, mode: null, missing: [], quotesReady: false });
    expect(billingConfig({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_x" })).toMatchObject({ enabled: true, mode: "test", missing: ["STRIPE_WEBHOOK_SECRET", "STRIPE_PRO_PRICE_ID", "PUBLIC_URL"], quotesReady: false });
    expect(billingConfig({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_live_x", STRIPE_WEBHOOK_SECRET: "w", STRIPE_PRO_PRICE_ID: "p", PUBLIC_URL: "https://a.test", STRIPE_BUSINESS_PRODUCT_ID: "prod_1" }))
      .toEqual({ enabled: true, mode: "live", missing: [], quotesReady: true });
    expect(JSON.stringify(billingConfig({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_secretvalue" }))).not.toContain("secretvalue");
  });
  it("the past-due grace is 14 days unless BILLING_PAST_DUE_GRACE_DAYS is a valid number (empty is not zero)", () => {
    expect(pastDueGraceDays({})).toBe(14);
    expect(pastDueGraceDays({ BILLING_PAST_DUE_GRACE_DAYS: "" })).toBe(14);
    expect(pastDueGraceDays({ BILLING_PAST_DUE_GRACE_DAYS: "7" })).toBe(7);
    expect(pastDueGraceDays({ BILLING_PAST_DUE_GRACE_DAYS: "0" })).toBe(0);
    for (const bad of ["abc", "-1", "1.5", "91"]) expect(pastDueGraceDays({ BILLING_PAST_DUE_GRACE_DAYS: bad }), bad).toBe(14);
  });
});

describe("fiscal data actions need billing on (and audit only real deletions)", () => {
  const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
  const ok = { rfc: "XAXX010101000", legalName: "Negocio Ejemplo", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "facturas@example.test" };
  it("with billing off (or test mode closed) saving and deleting are refused and nothing is stored", async () => {
    const t = await newTenant("Tax off");
    const admin = await addUser(t.tenantId, "admin");
    asUser(admin);
    delete process.env.STRIPE_SECRET_KEY; setStripeForTests(null);
    expect(await saveTaxInfoAction({ status: "idle" }, form(ok))).toEqual({ status: "failed" });
    expect(await getData().billing.getTaxInfo(t.tenantId)).toBeNull();
    process.env.BILLING_PROVIDER = "stripe"; process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key_not_real"; delete process.env.STRIPE_TEST_OPEN; setStripeForTests(fakeStripe());
    expect(await saveTaxInfoAction({ status: "idle" }, form(ok))).toEqual({ status: "failed" });
    expect(await getData().billing.getTaxInfo(t.tenantId)).toBeNull();
  });
  it("deleting when there is nothing to delete writes no audit row", async () => {
    const t = await newTenant("Tax audit");
    asUser(await addUser(t.tenantId, "owner"));
    expect(await deleteTaxInfoAction()).toEqual({ status: "deleted" });
    expect(await getData().audit.list(t.tenantId, { action: "billing.tax_info_deleted" })).toHaveLength(0);
    await saveTaxInfoAction({ status: "idle" }, form(ok));
    await deleteTaxInfoAction();
    await deleteTaxInfoAction();
    expect(await getData().audit.list(t.tenantId, { action: "billing.tax_info_deleted" })).toHaveLength(1);
  });
});
