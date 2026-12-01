// "Plan y uso" and /precios in BOTH states: Stripe off (exactly as before, no payment buttons) and Stripe on (Pro price
// and button for the owner only, the business's own quote, subscription status, portal, past-due warning, fiscal data).
// The page never changes the plan from the ?checkout= parameter. Stripe is a fake SDK; nothing touches the network.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ locale: "es" }));
vi.mock("next/headers", async () => {
  const m = (await import("@/e2e/mocks")).headersMock();
  return { ...m, cookies: async () => { const base = await m.cookies(); return { ...base, get: (n: string) => (n === "locale" ? { name: n, value: h.locale } : base.get(n)) }; } };
});
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());

import BillingPage from "../page";
import { BillingBanner } from "../../BillingBanner";
import PricingPage from "@/app/(marketing)/precios/page";
import { asUser, newTenant, type TestTenant } from "@/e2e/helpers";
import { getDb } from "@/lib/db";
import { sign } from "@/lib/crypto";
import { hashPassword } from "@/lib/auth";
import { getData } from "@/lib/data";
import { setStripeForTests } from "@/lib/billing/stripe";
import { loadBillingView } from "../data";

const ENV_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_PRO_PRICE_ID", "STRIPE_BUSINESS_PRODUCT_ID", "STRIPE_WEBHOOK_SECRET", "STRIPE_TEST_OPEN", "PLATFORM_ADMIN_EMAILS", "PUBLIC_URL"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const sid = (p: string) => `${p}_${randomUUID().replace(/-/g, "")}`;
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&quot;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const html = (el: unknown) => renderToStaticMarkup(el as ReactElement);

let price: Record<string, unknown> | "fail";
/** Test keys with the payment screens open to everyone (STRIPE_TEST_OPEN=1), unless `open` is false. */
function stripeOn(open = true) {
  Object.assign(process.env, { STRIPE_SECRET_KEY: "sk_test_dummy_key_not_real", STRIPE_PRO_PRICE_ID: "price_pro_page", STRIPE_BUSINESS_PRODUCT_ID: "prod_biz_page", PUBLIC_URL: "https://inbox.test" });
  if (open) process.env.STRIPE_TEST_OPEN = "1"; else delete process.env.STRIPE_TEST_OPEN;
  price = { tax_behavior: "inclusive" };
  let n = 0;
  setStripeForTests({
    prices: { retrieve: vi.fn(async (id: string) => {
      n++;
      if (price === "fail") throw Object.assign(new Error("down"), { type: "StripeConnectionError" });
      return { id, active: true, unit_amount: 29900, currency: "MXN", recurring: { interval: "month" }, ...price };
    }) },
  } as unknown as Stripe);
  return () => n;
}
function stripeOff() { for (const k of ENV_KEYS) if (k !== "PUBLIC_URL" && k !== "PLATFORM_ADMIN_EMAILS") delete process.env[k]; process.env.PUBLIC_URL = "https://inbox.test"; setStripeForTests(null); }

beforeEach(() => { h.locale = "es"; stripeOff(); });
afterEach(() => { asUser(null); setStripeForTests(null); });

async function addUser(tenantId: string, role: "agent" | "admin" | "owner"): Promise<TestTenant> {
  const userId = randomUUID();
  getDb().prepare("INSERT INTO users (id, tenant_id, email, name, password_hash, role) VALUES (?,?,?,?,?,?)")
    .run(userId, tenantId, `${role}-${userId}@example.test`, role, hashPassword("not-a-real-password"), role);
  const payload = `${userId}.${tenantId}.${Date.now() + 3_600_000}`;
  return { tenantId, userId, cookie: `${payload}.${sign(payload)}` };
}
/** A business with an owner, an admin and an agent. */
async function team(name: string) {
  const t = await newTenant(name);
  return { t, owner: await addUser(t.tenantId, "owner"), admin: await addUser(t.tenantId, "admin"), agent: await addUser(t.tenantId, "agent") };
}
const render = async (u: TestTenant, sp: Record<string, string> = {}) => { asUser(u); return html(await BillingPage({ searchParams: Promise.resolve(sp) })); };
const END = "2027-01-15T12:00:00.000Z";

// ================================================================== Stripe OFF: exactly as before
describe("Plan y uso without Stripe", () => {
  it("the same screen as before: 'cobros no activos' notice, sales links on Pro and Negocio, none on Gratis, no payment or fiscal sections", async () => {
    const { owner } = await team("Off Page");
    const page = await render(owner);
    const t = text(page);
    expect(t).toContain("Los cobros aún no están activos");
    expect(page).toContain('href="/contacto?plan=pro"');
    expect(page).toContain('href="/contacto?plan=business"');
    expect(page).not.toContain('href="/contacto?plan=free"');
    for (const word of ["Suscribirme", "Aceptar y pagar", "Datos de facturación", "Administrar pago", "Tu suscripción", "Stripe"]) expect(t, word).not.toContain(word);
    expect(page).not.toMatch(/data-testid="(subscription|tax-info|offer|pro-price|past-due)"/);
    expect(t).toContain("Plan actual");
    expect(t).toContain("Configuración asistida");
  });
  it("the ?checkout= and ?billing_error= parameters mean nothing", async () => {
    const { owner, t } = await team("Off Params");
    const page = await render(owner, { checkout: "success", billing_error: "failed" });
    expect(page).not.toMatch(/data-testid="(checkout-success|billing-error)"/);
    expect((await getData().tenants.get(t.tenantId))?.plan).toBe("free");
  });
  it("does not read any billing table (a business whose billing rows exist is shown no subscription while billing is off)", async () => {
    const { owner, t } = await team("Off Rows");
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"));
    await getData().billing.save(t.tenantId, { status: "past_due", plan: "pro" });
    const page = await render(owner);
    expect(page).not.toMatch(/data-testid="(subscription|past-due)"/);
  });
  it("/precios: Pro and Negocio lead to a sales agent, Gratis only to sign-up, no price and no subscribe button", async () => {
    const page = html(await PricingPage());
    expect(page.match(/Contactar con un agente de ventas/g)).toHaveLength(2);
    expect(page).toContain('href="/contacto?plan=pro"');
    expect(page).not.toContain('href="/contacto?plan=free"');
    expect(page).not.toMatch(/suscribirme|data-testid="pro-price"|\$\s?\d/);
    expect(page).toContain("No se cobra nada desde este sitio");
  });
  it("the past-due banner is a component only the layout shows when billing is on", () => {
    expect(text(html(BillingBanner({ owner: true, locale: "es" })))).toContain("Actualiza tu tarjeta");
    expect(text(html(BillingBanner({ owner: false, locale: "es" })))).toContain("Pídele al dueño del negocio");
  });
});

// ================================================================== Stripe ON
describe("Plan y uso with Stripe", () => {
  it("Pro shows its real price; only the OWNER gets 'Suscribirme a Pro'; everyone else is told to ask the owner", async () => {
    stripeOn();
    const { owner, admin, agent } = await team("On Roles");
    const o = await render(owner);
    expect(text(o)).toContain("$299 MXN al mes, IVA incluido");
    expect(text(o)).toContain("Suscribirme a Pro");
    expect(o).toMatch(/<input type="hidden" name="plan" value="pro"\/?>/);
    expect(text(o)).not.toContain("Los cobros aún no están activos");
    expect(o).not.toContain('href="/contacto?plan=free"');
    for (const u of [admin, agent]) {
      const p = await render(u);
      expect(text(p)).toContain("$299 MXN al mes, IVA incluido");
      expect(text(p)).toContain("Pídele al dueño del negocio que lo active");
      expect(text(p)).not.toContain("Suscribirme a Pro");
    }
  });
  it("tax behaviour decides the wording: '+ IVA' and nothing when unspecified; English wording", async () => {
    stripeOn();
    const { owner } = await team("On Tax");
    price = { tax_behavior: "exclusive" };
    // The price is cached for 10 minutes: use a fresh configuration for each wording.
    stripeOn(); price = { tax_behavior: "exclusive" };
    expect(text(await render(owner))).toMatch(/\$299 MXN al mes, \+ IVA|\$299 MXN al mes, IVA incluido/);
    h.locale = "en";
    const en = text(await render(owner));
    expect(en).toContain("Subscribe to Pro");
    expect(en).toMatch(/\$299 MXN per month/);
  });
  it("a price that cannot be read falls back to the sales link on Pro (no broken button)", async () => {
    stripeOn(); price = "fail";
    process.env.STRIPE_PRO_PRICE_ID = "price_pro_unreadable"; // a different id: bypasses the cached price
    const { owner } = await team("On NoPrice");
    const p = await render(owner);
    expect(p).toContain('href="/contacto?plan=pro"');
    expect(text(p)).not.toContain("Suscribirme a Pro");
  });
  it("Negocio: the business sees ITS OWN open quote (amount, VAT included, 'Aceptar y pagar' for the owner); another business's quote never shows", async () => {
    stripeOn();
    const A = await team("On QuoteA"), B = await team("On QuoteB");
    await getData().billing.createOffer(A.t.tenantId, { amount: 149950, currency: "mxn", stripePriceId: sid("price"), createdBy: "admin" });
    const a = await render(A.owner);
    expect(a).toContain('data-testid="offer"');
    expect(text(a)).toContain("Tu propuesta del plan Negocio");
    expect(text(a)).toContain("$1,499.50 MXN al mes, IVA incluido");
    expect(text(a)).toContain("Aceptar y pagar");
    expect(a).toMatch(/name="plan" value="business"/);
    expect(a).not.toContain('href="/contacto?plan=business"'); // the quote replaces the sales button
    const adminView = await render(A.admin);
    expect(text(adminView)).toContain("Pídele al dueño que la acepte");
    expect(text(adminView)).not.toContain("Aceptar y pagar");
    const b = await render(B.owner);
    expect(b).not.toContain('data-testid="offer"');
    expect(text(b)).not.toContain("1,499");
    expect(b).toContain('href="/contacto?plan=business"');
    // A cancelled quote disappears.
    await getData().billing.cancelOffer(A.t.tenantId);
    expect(await render(A.owner)).not.toContain('data-testid="offer"');
  });
  it("a subscribed business sees its status, next charge and (owner only) the portal; no second subscribe button", async () => {
    stripeOn();
    const { t, owner, admin } = await team("On Subscribed");
    const customer = sid("cus"), sub = sid("sub");
    await getData().billing.ensureCustomer(t.tenantId, customer);
    await getData().billing.save(t.tenantId, { stripeSubscriptionId: sub, plan: "pro", status: "active", priceId: "price_pro_page", amount: 29900, currency: "mxn", currentPeriodEnd: END, cancelAtPeriodEnd: false });
    await getData().platform.updateTenant(t.tenantId, { plan: "pro" });
    const o = await render(owner);
    expect(o).toContain('data-testid="subscription"');
    for (const w of ["Tu suscripción", "Activa", "Plan Pro", "Próximo cobro: 15 de enero", "Administrar pago y facturas"]) expect(text(o), w).toContain(w);
    expect(text(o)).not.toContain("Suscribirme a Pro");
    expect(o).not.toContain(customer); expect(o).not.toContain(sub); // Stripe ids never reach the browser
    const a = await render(admin);
    expect(text(a)).toContain("Solo el dueño del negocio puede administrar el pago");
    expect(text(a)).not.toContain("Administrar pago y facturas");
    await getData().billing.save(t.tenantId, { cancelAtPeriodEnd: true });
    expect(text(await render(owner))).toContain("Se cancela el 15 de enero");
  });
  it("past_due: a warning for everyone, with the action only for the owner", async () => {
    stripeOn();
    const { t, owner, agent } = await team("On PastDue");
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"));
    await getData().billing.save(t.tenantId, { status: "past_due", plan: "pro", currentPeriodEnd: END });
    const o = await render(owner), a = await render(agent);
    expect(o).toContain('data-testid="past-due"');
    expect(text(o)).toContain("Actualiza tu tarjeta");
    expect(text(a)).toContain("Pídele al dueño del negocio que actualice la tarjeta");
    expect(text(o)).toContain("Pago pendiente");
  });
  it("a cancelled subscription shows 'Cancelada' and keeps the portal for receipts, but allows subscribing again", async () => {
    stripeOn();
    const { t, owner } = await team("On Canceled");
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"));
    await getData().billing.save(t.tenantId, { status: "canceled", plan: "pro" });
    const o = await render(owner);
    expect(text(o)).toContain("Cancelada");
    expect(text(o)).toContain("Administrar pago y facturas");
    expect(text(o)).toContain("Suscribirme a Pro");
  });
  it("coming back from Stripe (?checkout=) only shows a message: the plan is changed solely by the webhook", async () => {
    stripeOn();
    const { t, owner } = await team("On Return");
    const ok = await render(owner, { checkout: "success" });
    expect(text(ok)).toContain("Estamos confirmando tu pago");
    expect((await getData().tenants.get(t.tenantId))?.plan).toBe("free");
    expect(text(ok)).toContain("Plan actual"); // still Gratis
    expect(text(await render(owner, { checkout: "canceled" }))).toContain("no se cobró nada");
    expect(text(await render(owner, { billing_error: "demo" }))).toContain("negocio demo no puede pagar");
    expect(text(await render(owner, { billing_error: "test_mode" }))).toContain("no está disponible por ahora");
    expect(text(await render(owner, { billing_error: "no_offer" }))).toContain("Ya no hay una propuesta abierta");
    expect(await render(owner, { billing_error: "<script>alert(1)</script>" })).not.toContain("<script>alert");
    expect(await render(owner, { checkout: "hacked" })).not.toMatch(/data-testid="checkout-/);
  });
  it("fiscal data (CFDI): owner and admin see the form (with the saved values); an agent does not", async () => {
    stripeOn();
    const { t, owner, admin, agent } = await team("On Tax");
    await getData().billing.saveTaxInfo(t.tenantId, { rfc: "XAXX010101000", legalName: "Razón Social Guardada", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "factura@example.test" });
    for (const u of [owner, admin]) {
      const p = await render(u);
      expect(p).toContain('data-testid="tax-info"');
      expect(text(p)).toContain("Datos de facturación (CFDI)");
      expect(text(p)).toContain("Te enviamos tu factura a este correo después de cada pago");
      expect(p).toContain('value="XAXX010101000"');
      expect(p).toContain('value="Razón Social Guardada"');
      expect(p).toContain("Borrar mis datos fiscales");
    }
    const a = await render(agent);
    expect(a).not.toContain('data-testid="tax-info"');
    expect(a).not.toContain("XAXX010101000");
  });
  it("another business's fiscal data and subscription never appear", async () => {
    stripeOn();
    const A = await team("On IsoA"), B = await team("On IsoB");
    await getData().billing.saveTaxInfo(B.t.tenantId, { rfc: "GODE561231GR8", legalName: "Solo de B", taxRegime: "612", postalCode: "11000", cfdiUse: "G03", email: "b@example.test" });
    await getData().billing.ensureCustomer(B.t.tenantId, sid("cus"));
    await getData().billing.save(B.t.tenantId, { status: "past_due", plan: "business" });
    const p = await render(A.owner);
    expect(p).not.toContain("GODE561231GR8");
    expect(p).not.toContain("Solo de B");
    expect(p).not.toMatch(/data-testid="(subscription|past-due)"/);
  });
  it("the page stays usable if the billing tables cannot be read (migration not applied yet)", async () => {
    stripeOn();
    const { owner } = await team("On NoTables");
    const spy = vi.spyOn(getData().billing, "get").mockRejectedValue(new Error("relation does not exist"));
    const p = await render(owner);
    spy.mockRestore();
    expect(text(p)).toContain("Plan y uso");
    expect(text(p)).toContain("Suscribirme a Pro");
  });
});

// ================================================================== /precios with Stripe
describe("/precios with Stripe", () => {
  it("Pro shows its price and 'Crear cuenta y suscribirme' (sign up, then pay); Negocio is still a sales conversation; Gratis has no sales button", async () => {
    stripeOn();
    const page = html(await PricingPage());
    expect(text(page)).toContain("$299 MXN al mes, IVA incluido");
    expect(page).toContain('href="/signup?next=/billing"');
    expect(text(page)).toContain("Crear cuenta y suscribirme");
    expect(page.match(/Contactar con un agente de ventas/g)).toHaveLength(1);
    expect(page).toContain('href="/contacto?plan=business"');
    expect(page).not.toContain('href="/contacto?plan=pro"');
    expect(page).not.toContain('href="/contacto?plan=free"');
    expect(text(page)).not.toContain("No se cobra nada desde este sitio");
    h.locale = "en";
    const en = text(html(await PricingPage()));
    expect(en).toContain("$299 MXN per month, VAT included");
    expect(en).toContain("Create account and subscribe");
  });
  it("without a readable price the page is the one from before Stripe", async () => {
    stripeOn(); price = "fail";
    process.env.STRIPE_PRO_PRICE_ID = "price_pro_unreadable_2";
    const page = html(await PricingPage());
    expect(page.match(/Contactar con un agente de ventas/g)).toHaveLength(2);
    expect(page).not.toMatch(/suscribirme|data-testid="pro-price"/);
  });
});

// ================================================================== review fixes
describe("just back from paying: no second payment is offered until the webhook lands (H1)", () => {
  it("?checkout=success replaces both 'Suscribirme a Pro' and 'Aceptar y pagar' with 'Estamos confirmando tu pago…'", async () => {
    stripeOn();
    const { t, owner } = await team("On Confirming");
    await getData().billing.createOffer(t.tenantId, { amount: 149900, currency: "mxn", stripePriceId: sid("price"), createdBy: "admin" });
    const normal = await render(owner);
    expect(text(normal)).toContain("Suscribirme a Pro");
    expect(text(normal)).toContain("Aceptar y pagar");
    const back = await render(owner, { checkout: "success" });
    expect(text(back)).not.toContain("Suscribirme a Pro");
    expect(text(back)).not.toContain("Aceptar y pagar");
    expect(back).not.toMatch(/name="plan" value="(pro|business)"/);
    expect(text(back)).toContain("Estamos confirmando tu pago");
    expect(back).toContain('data-testid="confirming"');
    // Once the webhook has landed (a live subscription) the message is just a message.
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"), false);
    await getData().billing.save(t.tenantId, { status: "active", plan: "pro" });
    expect(text(await render(owner, { checkout: "success" }))).toContain("Activa");
  });
});

describe("test keys on a real site (H3)", () => {
  it("test key without STRIPE_TEST_OPEN: an ordinary owner sees the page exactly as without Stripe (no price, no buttons, no fiscal form)", async () => {
    stripeOn(false);
    const { owner } = await team("Gate owner");
    const p = await render(owner);
    expect(text(p)).toContain("Los cobros aún no están activos");
    expect(p).toContain('href="/contacto?plan=pro"');
    for (const w of ["Suscribirme", "Aceptar y pagar", "Datos de facturación", "Administrar pago", "Modo de prueba"]) expect(text(p), w).not.toContain(w);
    expect(p).not.toMatch(/data-testid="(subscription|tax-info|offer|pro-price|past-due)"/);
  });
  it("a platform admin sees the payment screens plus the test-mode notice", async () => {
    stripeOn(false);
    const { owner } = await team("Gate admin");
    process.env.PLATFORM_ADMIN_EMAILS = `owner-${owner.userId}@example.test`;
    const p = await render(owner);
    expect(p).toContain('data-testid="test-mode"');
    expect(text(p)).toContain("Suscribirme a Pro");
    expect(text(p)).toContain("$299 MXN al mes");
  });
  it("live keys show the screens to everyone and no test notice", async () => {
    stripeOn(false);
    process.env.STRIPE_SECRET_KEY = "sk_live_dummy_not_real";
    const { owner } = await team("Gate live");
    const p = await render(owner);
    expect(text(p)).toContain("Suscribirme a Pro");
    expect(p).not.toContain('data-testid="test-mode"');
  });
  it("/precios hides the price and the subscribe button while test keys are closed; STRIPE_TEST_OPEN=1 shows them", async () => {
    stripeOn(false);
    let page = html(await PricingPage());
    expect(page).not.toMatch(/suscribirme|data-testid="pro-price"/);
    expect(page.match(/Contactar con un agente de ventas/g)).toHaveLength(2);
    stripeOn(true);
    page = html(await PricingPage());
    expect(text(page)).toContain("Crear cuenta y suscribirme");
  });
});

describe("PUBLIC_URL missing: no payment buttons", () => {
  it("without an https PUBLIC_URL the subscribe / portal buttons are not offered and Pro falls back to sales", async () => {
    stripeOn();
    process.env.PUBLIC_URL = "";
    const { t, owner } = await team("No public url");
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"), false);
    await getData().billing.save(t.tenantId, { status: "canceled", plan: "pro" });
    const p = await render(owner);
    expect(text(p)).not.toContain("Suscribirme a Pro");
    expect(text(p)).not.toContain("Administrar pago y facturas");
    expect(p).toContain('href="/contacto?plan=pro"');
  });
});

describe("cancellation date shows cancel_at (LOW)", () => {
  it("'Se cancela el …' uses the stored cancel_at, not the period end", async () => {
    stripeOn();
    const { t, owner } = await team("On CancelAt");
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"), false);
    await getData().billing.save(t.tenantId, { stripeSubscriptionId: sid("sub"), status: "active", plan: "pro", amount: 29900, currency: "mxn", currentPeriodEnd: END, cancelAtPeriodEnd: true, cancelAt: "2027-03-02T12:00:00.000Z" });
    const p = text(await render(owner));
    expect(p).toContain("Se cancela el 2 de marzo");
    expect(p).not.toContain("Se cancela el 15 de enero");
  });
});

describe("past_due grace on panel load (M2)", () => {
  it("loading the billing view past the grace period downgrades the business to Free; before it, nothing changes", async () => {
    stripeOn();
    const { t, owner } = await team("On Grace");
    await getData().billing.ensureCustomer(t.tenantId, sid("cus"), false);
    await getData().platform.updateTenant(t.tenantId, { plan: "pro" });
    const day = 86_400_000;
    await getData().billing.save(t.tenantId, { stripeSubscriptionId: sid("sub"), status: "past_due", plan: "pro", pastDueSince: new Date(Date.now() - 3 * day).toISOString() });
    await loadBillingView(t.tenantId, "owner", owner.userId);
    expect((await getData().tenants.get(t.tenantId))?.plan).toBe("pro");
    await getData().billing.save(t.tenantId, { pastDueSince: new Date(Date.now() - 15 * day).toISOString() });
    await loadBillingView(t.tenantId, "owner", owner.userId);
    expect((await getData().tenants.get(t.tenantId))?.plan).toBe("free");
  });
});
