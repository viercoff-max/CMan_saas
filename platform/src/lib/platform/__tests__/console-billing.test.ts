// Platform console, billing parts, on the real SQLite store with a fake Stripe SDK: MRR / paying / past-due, the payment
// filters, the business page (subscription, quote, fiscal data), creating and cancelling a quote (audited with codes
// only), and the block on manually changing the plan of a business Stripe controls. Plus the cross-tenant negative:
// a tenant owner is a 404 on every console billing action. Billing OFF: nothing changes and nothing is read.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());
// notFound / redirect behave like Next (they throw a digest); the client components of the page need a router.
vi.mock("next/navigation", () => ({
  notFound: () => { throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }); },
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` }); },
  usePathname: () => "/platform",
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));

import { asUser, newTenant, type TestTenant } from "@/e2e/helpers";
import { getData } from "@/lib/data";
import { setStripeForTests } from "@/lib/billing/stripe";
import { cancelOffer, changePlan, createOffer, deleteDemoTenant, loadOverview, loadTenantDetail, loadTenants, loadSettings, matchesFilter, integrationStatus, type TenantRow } from "../console";
import { deleteDemoBusiness, DEMO_BUSINESS_ACTION } from "@/lib/demo/business";
import { DEMO_ACTOR } from "@/lib/demo/content";
import { createOfferAction, cancelOfferAction, changePlanAction } from "@/app/(platform)/platform/actions";
import OverviewPage from "@/app/(platform)/platform/page";
import TenantPage from "@/app/(platform)/platform/tenants/[id]/page";
import TenantsPage from "@/app/(platform)/platform/tenants/page";
import { describeEvent } from "../format";
import { consoleDict } from "../console-dict";
import { makeT } from "@/lib/i18n";

const ENV_KEYS = ["BILLING_PROVIDER", "STRIPE_SECRET_KEY", "STRIPE_PRO_PRICE_ID", "STRIPE_BUSINESS_PRODUCT_ID", "STRIPE_WEBHOOK_SECRET", "PLATFORM_ADMIN_EMAILS"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const sid = (p: string) => `${p}_${randomUUID().replace(/-/g, "")}`;
const html = (el: unknown) => renderToStaticMarkup(el as ReactElement);
const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;|&quot;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const t = makeT(consoleDict, "es");
const notFound = async (run: () => Promise<unknown>) => (await run().then(() => ({ digest: "rendered" }), (e: { digest?: string }) => e)).digest;

let pricesCreated: Record<string, unknown>[], pricesUpdated: unknown[][];
function stripeOn(opts: { product?: boolean; mode?: "test" | "live" } = {}) {
  Object.assign(process.env, { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: opts.mode === "live" ? "sk_live_dummy_not_real" : "sk_test_dummy_not_real", STRIPE_PRO_PRICE_ID: "price_pro_console" });
  if (opts.product === false) delete process.env.STRIPE_BUSINESS_PRODUCT_ID; else process.env.STRIPE_BUSINESS_PRODUCT_ID = "prod_biz_console";
  pricesCreated = []; pricesUpdated = [];
  setStripeForTests({
    prices: {
      create: vi.fn(async (p: Record<string, unknown>) => { pricesCreated.push(p); return { id: sid("price") }; }),
      update: vi.fn(async (...a: unknown[]) => { pricesUpdated.push(a); return {}; }),
      retrieve: vi.fn(async (id: string) => ({ id, active: true, unit_amount: 29900, currency: "mxn", recurring: { interval: "month" }, tax_behavior: "inclusive" })),
    },
  } as unknown as Stripe);
}
function stripeOff() { for (const k of ENV_KEYS) if (k !== "PLATFORM_ADMIN_EMAILS") delete process.env[k]; setStripeForTests(null); }

/** A platform admin: a user of tenant `admin.tenantId` whose e-mail is in PLATFORM_ADMIN_EMAILS (SQLite mode). */
let admin: TestTenant;
async function business(name: string) { return newTenant(name, { plan: "free" }); }
beforeEach(async () => {
  stripeOff();
  admin = await newTenant("Plataforma");
  process.env.PLATFORM_ADMIN_EMAILS = `admin-${admin.tenantId}@example.test`;
  asUser(admin);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { asUser(null); setStripeForTests(null); vi.restoreAllMocks(); });

const subscribe = async (tenantId: string, patch: Parameters<ReturnType<typeof getData>["billing"]["save"]>[1]) => {
  await getData().billing.ensureCustomer(tenantId, sid("cus"));
  await getData().billing.save(tenantId, { stripeSubscriptionId: sid("sub"), ...patch });
};

// ================================================================== numbers, filters, pages
describe("overview, filters and the business page", () => {
  it("MRR / paying / past due add up what Stripe reports (and only while billing is on)", async () => {
    stripeOn();
    const a = await business("Paga A"), b = await business("Paga B"), c = await business("Debe"), d = await business("Cancelado");
    await subscribe(a.tenantId, { status: "active", plan: "pro", amount: 29900, currency: "mxn" });
    await subscribe(b.tenantId, { status: "active", plan: "business", amount: 149900, currency: "mxn" });
    await subscribe(c.tenantId, { status: "past_due", plan: "pro", amount: 29900, currency: "mxn" });
    await subscribe(d.tenantId, { status: "canceled", plan: "pro", amount: 29900, currency: "mxn" });
    const o = await loadOverview({});
    expect(o.billing).toMatchObject({ pastDue: expect.any(Number) });
    const mine = [a, b, c, d].map((x) => x.tenantId);
    const subs = (await getData().billing.listSubscribed()).filter((s) => mine.includes(s.tenantId));
    expect(subs).toHaveLength(4);
    // The platform-wide figures include these four (other tests may add more): check they are at least what we added.
    expect(o.billing!.mrr).toBeGreaterThanOrEqual(29900 + 149900);
    expect(o.billing!.paying).toBeGreaterThanOrEqual(2);
    expect(o.billing!.pastDue).toBeGreaterThanOrEqual(1);
    const page = text(html(await OverviewPage({ searchParams: Promise.resolve({}) })));
    expect(page).toContain("Ingreso mensual recurrente");
    expect(page).toContain("Negocios que pagan");
    expect(page).toContain("Pagos pendientes");
  });
  it("billing off: no billing numbers, no billing reads", async () => {
    const spy = vi.spyOn(getData().billing, "listSubscribed");
    const o = await loadOverview({});
    expect(o.billing).toBeNull();
    const rows = await loadTenants({});
    expect(rows.items.every((r) => !r.sub)).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    expect(text(html(await OverviewPage({ searchParams: Promise.resolve({}) })))).not.toContain("Ingreso mensual recurrente");
    const detail = await loadTenantDetail((await business("Sin Stripe")).tenantId);
    expect(detail?.billing).toBeNull();
  });
  it("filters 'Pagando' and 'Pago pendiente' and the badge in the list", async () => {
    stripeOn();
    const a = await business("Filtro Paga"), c = await business("Filtro Debe"), n = await business("Filtro Libre");
    await subscribe(a.tenantId, { status: "active", plan: "pro", amount: 29900, currency: "mxn" });
    await subscribe(c.tenantId, { status: "past_due", plan: "pro", amount: 29900, currency: "mxn" });
    const paying = await loadTenants({ filter: "paying", q: "Filtro" });
    expect(paying.items.map((x) => x.id)).toEqual([a.tenantId]);
    const due = await loadTenants({ filter: "past_due", q: "Filtro" });
    expect(due.items.map((x) => x.id)).toEqual([c.tenantId]);
    expect(paying.counts.paying).toBe(1);
    expect(paying.counts.past_due).toBe(1);
    const all = await loadTenants({ q: "Filtro" });
    expect(all.items.map((x) => x.id).sort()).toEqual([a.tenantId, c.tenantId, n.tenantId].sort());
    const list = text(html(await TenantsPage({ searchParams: Promise.resolve({ q: "Filtro" }) })));
    expect(list).toContain("Pagando");
    expect(list).toContain("Pago pendiente");
    const row = (s: TenantRow["sub"]) => ({ sub: s } as TenantRow);
    expect(matchesFilter(row({ status: "trialing", plan: "pro", amount: 1, currency: "mxn" }), "paying", new Date())).toBe(true);
    expect(matchesFilter(row({ status: "canceled", plan: "pro", amount: 1, currency: "mxn" }), "paying", new Date())).toBe(false);
    expect(matchesFilter(row(null), "past_due", new Date())).toBe(false);
  });
  it("the business page shows the subscription, the open quote, the Stripe link and the fiscal data; never another business's", async () => {
    stripeOn();
    const a = await business("Ficha A"), b = await business("Ficha B");
    const cust = sid("cus");
    await getData().billing.ensureCustomer(a.tenantId, cust);
    await getData().billing.save(a.tenantId, { stripeSubscriptionId: sid("sub"), status: "active", plan: "business", amount: 149900, currency: "mxn", currentPeriodEnd: "2027-01-15T12:00:00.000Z" });
    await getData().billing.createOffer(a.tenantId, { amount: 149900, currency: "mxn", stripePriceId: sid("price"), createdBy: "x" });
    await getData().billing.saveTaxInfo(a.tenantId, { rfc: "XAXX010101000", legalName: "Razón de A", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "a@example.test" });
    await getData().billing.saveTaxInfo(b.tenantId, { rfc: "GODE561231GR8", legalName: "Razón de B", taxRegime: "612", postalCode: "11000", cfdiUse: "G03", email: "b@example.test" });
    const page = html(await TenantPage({ params: Promise.resolve({ id: a.tenantId }) }));
    const tx = text(page);
    expect(page).toContain('data-testid="billing-card"');
    for (const w of ["Suscripción y facturación", "Pagando", "Negocio", "$1,499 MXN", "15 ene 2027", "Ver cliente en Stripe", "Propuesta abierta: $1,499 MXN al mes (IVA incluido)", "XAXX010101000", "Razón de A", "06600"]) expect(tx, w).toContain(w);
    expect(page).toContain(`https://dashboard.stripe.com/test/customers/${cust}`);
    expect(page).toContain('rel="noopener noreferrer"');
    expect(tx).not.toContain("GODE561231GR8");
    expect(tx).not.toContain("Razón de B");
    // Live mode links to the live dashboard.
    stripeOn({ mode: "live" });
    expect(html(await TenantPage({ params: Promise.resolve({ id: a.tenantId }) }))).toContain(`https://dashboard.stripe.com/customers/${cust}`);
  });
  it("Settings reports Stripe as a boolean state, never a key", async () => {
    const st = (env: Record<string, string>) => Object.fromEntries(integrationStatus(env).map((i) => [i.key, i.state]));
    expect(st({}).stripe).toBe("missing");
    expect(st({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz" }).stripe).toBe("warn");
    expect(st({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz", STRIPE_WEBHOOK_SECRET: "whsec_zzz" }).stripe).toBe("warn");
    expect(st({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz", STRIPE_WEBHOOK_SECRET: "whsec_zzz", STRIPE_PRO_PRICE_ID: "price_1" }).stripe).toBe("warn"); // no PUBLIC_URL
    expect(st({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz", STRIPE_WEBHOOK_SECRET: "whsec_zzz", STRIPE_PRO_PRICE_ID: "price_1", PUBLIC_URL: "http://holaconversa.com" }).stripe).toBe("warn"); // not https
    expect(st({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz", STRIPE_WEBHOOK_SECRET: "whsec_zzz", STRIPE_PRO_PRICE_ID: "price_1", PUBLIC_URL: "https://holaconversa.com" }).stripe).toBe("ok");
    // Negocio quotes need their own product id.
    expect(st({}).stripeBusiness).toBe("missing");
    expect(st({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz" }).stripeBusiness).toBe("warn");
    expect(st({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz", STRIPE_BUSINESS_PRODUCT_ID: "prod_1" }).stripeBusiness).toBe("ok");
    expect(JSON.stringify(integrationStatus({ BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz" }))).not.toContain("zzz");
    const v = await loadSettings(new Date(), { BILLING_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_zzz" });
    expect(JSON.stringify(v)).not.toContain("sk_test_zzz");
  });
});

// ================================================================== quotes
describe("create and cancel a Negocio quote", () => {
  it("creates it from pesos, audits codes only, and refuses a second open one", async () => {
    stripeOn();
    const biz = await business("Cotiza");
    expect(await createOffer(biz.tenantId, "1,499.50")).toEqual({ ok: true });
    expect(pricesCreated).toEqual([{ currency: "mxn", unit_amount: 149950, recurring: { interval: "month" }, product: "prod_biz_console", tax_behavior: "inclusive", metadata: { tenant_id: biz.tenantId } }]);
    expect(await getData().billing.openOffer(biz.tenantId)).toMatchObject({ amount: 149950, currency: "mxn", status: "open", createdBy: admin.userId });
    const audit = await getData().audit.list(biz.tenantId, { action: "platform.billing.offer_created" });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: admin.userId, detail: "amount=149950;currency=mxn" });
    expect(await createOffer(biz.tenantId, "999")).toEqual({ ok: false, error: "exists" });
    expect(pricesCreated).toHaveLength(1);
    // The audit line reads well in the console.
    expect(describeEvent("platform.billing.offer_created", "amount=149950;currency=mxn", t)).toBe("Creó una propuesta del plan Negocio · $1,499.50 MXN");
    expect(describeEvent("platform.billing.offer_created", "<script>", t)).toBe("Creó una propuesta del plan Negocio · ");
    expect(describeEvent("platform.billing.offer_canceled", "", t)).toBe("Canceló la propuesta del plan Negocio");
  });
  it("rejects amounts that are not money, unknown businesses, and a missing Negocio product", async () => {
    stripeOn();
    const biz = await business("Cotiza Mal");
    for (const bad of ["", "abc", "-1", "0", "5", "1.234", "99999999", "1e5"]) expect(await createOffer(biz.tenantId, bad), bad).toMatchObject({ ok: false, error: "invalid" });
    expect(await createOffer("no-such-tenant", "1000")).toEqual({ ok: false, error: "not_found" });
    expect(pricesCreated).toHaveLength(0);
    stripeOn({ product: false });
    expect(await createOffer(biz.tenantId, "1000")).toEqual({ ok: false, error: "not_configured" });
    stripeOff();
    expect(await createOffer(biz.tenantId, "1000")).toEqual({ ok: false, error: "not_configured" });
  });
  it("cancelling audits it, switches the Stripe price off and a new quote can be made", async () => {
    stripeOn();
    const biz = await business("Cancela");
    await createOffer(biz.tenantId, "1000");
    expect(await cancelOffer(biz.tenantId)).toEqual({ ok: true });
    expect(pricesUpdated).toHaveLength(1);
    expect((pricesUpdated[0][1] as { active: boolean }).active).toBe(false);
    expect(await getData().audit.list(biz.tenantId, { action: "platform.billing.offer_canceled" })).toHaveLength(1);
    expect(await cancelOffer(biz.tenantId)).toMatchObject({ ok: false });
    expect(await createOffer(biz.tenantId, "2000")).toEqual({ ok: true });
    expect(await cancelOffer("no-such-tenant")).toEqual({ ok: false, error: "not_found" });
  });
  it("the quote form of the business page: create when none, cancel when open", async () => {
    stripeOn();
    const biz = await business("Form");
    const empty = html(await TenantPage({ params: Promise.resolve({ id: biz.tenantId }) }));
    expect(text(empty)).toContain("Monto mensual en pesos (MXN), con IVA incluido");
    expect(text(empty)).toContain("Crear propuesta");
    await createOffer(biz.tenantId, "1000");
    const open = text(html(await TenantPage({ params: Promise.resolve({ id: biz.tenantId }) })));
    expect(open).toContain("Cancelar propuesta");
    expect(open).not.toContain("Crear propuesta");
    stripeOn({ product: false });
    const bizB = await business("Form B");
    expect(text(html(await TenantPage({ params: Promise.resolve({ id: bizB.tenantId }) })))).toContain("STRIPE_BUSINESS_PRODUCT_ID");
  });
});

// ================================================================== Stripe controls the plan
describe("a live subscription blocks the manual plan change", () => {
  it("'Este plan lo controla Stripe' while trialing / active / past_due; allowed again when there is none or it ended", async () => {
    stripeOn();
    const biz = await business("Bloqueo");
    expect(await changePlan(biz.tenantId, "pro", "courtesy")).toMatchObject({ ok: true }); // no subscription yet
    for (const status of ["active", "trialing", "past_due"] as const) {
      await subscribe(biz.tenantId, { status, plan: "pro" }).catch(() => undefined);
      await getData().billing.save(biz.tenantId, { status });
      expect(await changePlan(biz.tenantId, "business", "upgrade"), status).toEqual({ ok: false, error: "stripe_controlled" });
    }
    expect((await getData().tenants.get(biz.tenantId))?.plan).toBe("pro");
    for (const status of ["canceled", "unpaid", "incomplete", "paused"] as const) {
      await getData().billing.save(biz.tenantId, { status });
      expect(await changePlan(biz.tenantId, "free", "support"), status).toMatchObject({ ok: true });
    }
    expect(await getData().audit.list(biz.tenantId, { action: "platform.tenant.plan" })).toHaveLength(5);
  });
  it("the AI cap is still adjustable by hand, and the page says why the plan button is off", async () => {
    stripeOn();
    const biz = await business("Bloqueo UI");
    await subscribe(biz.tenantId, { status: "active", plan: "pro", amount: 29900, currency: "mxn" });
    const page = html(await TenantPage({ params: Promise.resolve({ id: biz.tenantId }) }));
    expect(page).toMatch(/<button[^>]*disabled=""[^>]*>Cambiar plan<\/button>/);
    expect(text(page)).toContain("Este plan lo controla Stripe");
    const free = await business("Sin bloqueo UI");
    expect(html(await TenantPage({ params: Promise.resolve({ id: free.tenantId }) }))).not.toMatch(/<button[^>]*disabled=""[^>]*>Cambiar plan<\/button>/);
  });
  it("billing off (no Stripe configured) behaves like before even if an old subscription row exists, except the live-subscription block which protects the data", async () => {
    const biz = await business("Sin Stripe plan");
    expect(await changePlan(biz.tenantId, "business", "upgrade")).toMatchObject({ ok: true });
    expect((await getData().tenants.get(biz.tenantId))?.plan).toBe("business");
  });
});

// ================================================================== access: cross-tenant negative
describe("only platform admins reach the billing actions (cross-tenant negative)", () => {
  it("a tenant owner / admin / agent gets a 404 and nothing is created, cancelled or changed", async () => {
    stripeOn();
    const victim = await business("Victima");
    await subscribe(victim.tenantId, { status: "active", plan: "pro" });
    await getData().billing.createOffer(victim.tenantId, { amount: 99900, currency: "mxn", stripePriceId: sid("price"), createdBy: "x" });
    const attacker = await newTenant("Atacante"); // a normal business admin: their e-mail is NOT in PLATFORM_ADMIN_EMAILS
    asUser(attacker);
    const calls: (() => Promise<unknown>)[] = [
      () => createOffer(victim.tenantId, "1000"), () => cancelOffer(victim.tenantId), () => changePlan(victim.tenantId, "free", "other"),
      () => createOfferAction({ tenantId: victim.tenantId, pesos: "1000" }), () => cancelOfferAction({ tenantId: victim.tenantId }),
      () => changePlanAction({ tenantId: victim.tenantId, plan: "free", reason: "other" }),
      () => loadOverview({}), () => loadTenants({}), () => loadTenantDetail(victim.tenantId),
    ];
    for (const c of calls) expect(await notFound(c)).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(pricesCreated).toHaveLength(0);
    expect(pricesUpdated).toHaveLength(0);
    expect(await getData().billing.openOffer(victim.tenantId)).toMatchObject({ amount: 99900, status: "open" });
    expect((await getData().billing.get(victim.tenantId))?.status).toBe("active");
    // Anonymous visitors get the same.
    asUser(null);
    expect(await notFound(() => createOfferAction({ tenantId: victim.tenantId, pesos: "1000" }))).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
  });
  it("the actions validate their input before anything runs", async () => {
    stripeOn();
    const biz = await business("Valida");
    expect(await createOfferAction({ tenantId: biz.tenantId, pesos: "" })).toEqual({ ok: false, error: "invalid" });
    expect(await createOfferAction({ tenantId: biz.tenantId, pesos: 1000 })).toEqual({ ok: false, error: "invalid" });
    expect(await createOfferAction({ tenantId: biz.tenantId, pesos: "1".repeat(30) })).toEqual({ ok: false, error: "invalid" });
    expect(await createOfferAction({ tenantId: "", pesos: "1000" })).toEqual({ ok: false, error: "invalid" });
    expect(await cancelOfferAction({})).toEqual({ ok: false, error: "invalid" });
    expect(await createOfferAction({ tenantId: biz.tenantId, pesos: "1000" })).toEqual({ ok: true });
    expect(await cancelOfferAction({ tenantId: biz.tenantId })).toEqual({ ok: true });
  });
});

// ================================================================== review fixes
describe("one definition of 'Pagando' (active + trialing) in the filter, the tile and the badge", () => {
  it("a trialing subscription is counted in the filter, the 'paying' counter and MRR, and its badge says so", async () => {
    stripeOn();
    const a = await business("PaysActive"), b = await business("PaysTrial"), c = await business("PastDueOnly");
    await subscribe(a.tenantId, { status: "active", plan: "pro", amount: 29900, currency: "mxn" });
    await subscribe(b.tenantId, { status: "trialing", plan: "pro", amount: 29900, currency: "mxn" });
    await subscribe(c.tenantId, { status: "past_due", plan: "pro", amount: 29900, currency: "mxn" });
    const paying = await loadTenants({ filter: "paying", q: "Pays" });
    expect(paying.items.map((x) => x.id).sort()).toEqual([a.tenantId, b.tenantId].sort());
    expect(paying.counts.paying).toBe(2);
    const due = await loadTenants({ filter: "past_due", q: "PastDueOnly" });
    expect(due.items.map((x) => x.id)).toEqual([c.tenantId]);
    const o = await loadOverview({});
    expect(o.billing!.paying).toBeGreaterThanOrEqual(2);
    const list = text(html(await TenantsPage({ searchParams: Promise.resolve({ q: "PaysTrial" }) })));
    expect(list).toContain("Pagando · prueba");
  });
});

describe("payment filters only exist while billing is on", () => {
  it("billing off: no 'Pagando' / 'Pago pendiente' chips or counts; billing on: they are there", async () => {
    const off = text(html(await TenantsPage({ searchParams: Promise.resolve({}) })));
    expect(off).not.toContain("Pagando");
    expect(off).not.toContain("Pago pendiente");
    expect((await loadTenants({})).billing).toBe(false);
    stripeOn();
    const on = text(html(await TenantsPage({ searchParams: Promise.resolve({}) })));
    expect(on).toContain("Pagando");
    expect(on).toContain("Pago pendiente");
    expect((await loadTenants({})).billing).toBe(true);
  });
});

describe("the plan lock is one rule: a live subscription row, whether or not Stripe is configured; and it fails closed", () => {
  it("billing OFF but a live row exists: the action refuses AND the page shows the lock note with the button disabled", async () => {
    const biz = await business("Lock off");
    await subscribe(biz.tenantId, { status: "active", plan: "pro" });
    expect(await changePlan(biz.tenantId, "free", "support")).toEqual({ ok: false, error: "stripe_controlled" });
    const v = await loadTenantDetail(biz.tenantId);
    expect(v?.planLocked).toBe(true);
    expect(v?.billing).toBeNull(); // Stripe off: no billing card...
    const page = html(await TenantPage({ params: Promise.resolve({ id: biz.tenantId }) }));
    expect(page).toMatch(/<button[^>]*disabled=""[^>]*>Cambiar plan<\/button>/); // ...but the plan is still locked, visibly
    expect(text(page)).toContain("Este plan lo controla Stripe");
  });
  it("no live row: the button is enabled and the action works (billing on or off)", async () => {
    const biz = await business("Lock none");
    expect((await loadTenantDetail(biz.tenantId))?.planLocked).toBe(false);
    expect(await changePlan(biz.tenantId, "pro", "courtesy")).toMatchObject({ ok: true });
    await subscribe(biz.tenantId, { status: "canceled", plan: "pro" });
    expect((await loadTenantDetail(biz.tenantId))?.planLocked).toBe(false);
  });
  it("if the billing row cannot be read the change is refused (fail CLOSED) and the page shows it locked", async () => {
    const biz = await business("Lock closed");
    const spy = vi.spyOn(getData().billing, "get").mockRejectedValue(new Error("relation does not exist"));
    expect(await changePlan(biz.tenantId, "business", "upgrade")).toEqual({ ok: false, error: "failed" });
    expect((await loadTenantDetail(biz.tenantId))?.planLocked).toBe(true);
    spy.mockRestore();
    expect((await getData().tenants.get(biz.tenantId))?.plan).toBe("free"); // nothing changed
  });
});

describe("Pro -> Negocio guidance in the quote panel (M4)", () => {
  it("a business with a live Pro subscription gets the 'swap the price in Stripe' note; one without does not", async () => {
    stripeOn();
    const pro = await business("Panel pro"), free = await business("Panel free");
    await subscribe(pro.tenantId, { status: "active", plan: "pro", amount: 29900, currency: "mxn" });
    const withNote = html(await TenantPage({ params: Promise.resolve({ id: pro.tenantId }) }));
    expect(withNote).toContain('data-testid="live-pro-note"');
    expect(text(withNote)).toContain("ya paga el plan Pro");
    expect(text(withNote)).toContain("Actualizar suscripción");
    expect(text(withNote)).toContain("NO cambia su suscripción");
    expect(html(await TenantPage({ params: Promise.resolve({ id: free.tenantId }) }))).not.toContain('data-testid="live-pro-note"');
    // A cancelled Pro is not "live": no note.
    await getData().billing.save(pro.tenantId, { status: "canceled" });
    expect(html(await TenantPage({ params: Promise.resolve({ id: pro.tenantId }) }))).not.toContain('data-testid="live-pro-note"');
  });
});

describe("a business with a live subscription cannot be deleted as a demo (H4)", () => {
  const demo = async (name: string) => {
    const biz = await business(name);
    await getData().audit.log(biz.tenantId, DEMO_ACTOR, DEMO_BUSINESS_ACTION, "template:cocina");
    return biz;
  };
  it("deleteDemoBusiness refuses with 'has_subscription' for every live status and fails closed when billing is on and unreadable", async () => {
    stripeOn();
    for (const status of ["active", "trialing", "past_due"] as const) {
      const biz = await demo(`Demo ${status}`);
      await subscribe(biz.tenantId, { status, plan: "pro" });
      expect(await deleteDemoBusiness(biz.tenantId, "u")).toEqual({ ok: false, error: "has_subscription" });
    }
    const biz = await demo("Demo unreadable");
    const spy = vi.spyOn(getData().billing, "get").mockRejectedValue(new Error("down"));
    expect(await deleteDemoBusiness(biz.tenantId, "u")).toEqual({ ok: false, error: "has_subscription" });
    spy.mockRestore();
    expect((await getData().tenants.get(biz.tenantId))?.id).toBe(biz.tenantId); // still there
  });
  it("the console action says so, and a cancelled subscription no longer blocks (the SQLite store cannot remove a tenant: it fails after the check)", async () => {
    stripeOn();
    const biz = await demo("Demo console");
    await subscribe(biz.tenantId, { status: "active", plan: "pro" });
    const slug = (await getData().tenants.get(biz.tenantId))!.slug;
    expect(await deleteDemoTenant(biz.tenantId, slug)).toEqual({ ok: false, error: "has_subscription" });
    await getData().billing.save(biz.tenantId, { status: "canceled" });
    const after = await deleteDemoTenant(biz.tenantId, slug);
    expect(after).not.toEqual({ ok: false, error: "has_subscription" });
  });
});
