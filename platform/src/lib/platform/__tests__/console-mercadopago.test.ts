// Platform console with Mercado Pago: the business page lists THAT business's subscriptions, pack orders and fiscal
// data (never another business's), Mercado Pago off shows nothing, and Settings reports the provider as booleans.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());
vi.mock("next/navigation", () => ({
  notFound: () => { throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }); },
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` }); },
  usePathname: () => "/platform",
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));

import { asUser, newTenant, type TestTenant } from "@/e2e/helpers";
import { getData } from "@/lib/data";
import { integrationStatus, loadTenantDetail } from "../console";
import TenantPage from "@/app/(platform)/platform/tenants/[id]/page";

const ENV_KEYS = ["BILLING_PROVIDER", "MP_ACCESS_TOKEN", "MP_WEBHOOK_SECRET", "PUBLIC_URL", "STRIPE_SECRET_KEY", "PLATFORM_ADMIN_EMAILS"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const html = (el: unknown) => renderToStaticMarkup(el as ReactElement);
const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;|&quot;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const pre = () => `pre_${randomUUID().replace(/-/g, "")}`;
const TAX_A = { rfc: "XAXX010101000", legalName: "Razón de A", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "facturas-a@example.test" };
const TAX_B = { rfc: "GODE561231GR8", legalName: "Razón de B", taxRegime: "612", postalCode: "64000", cfdiUse: "G03", email: "facturas-b@example.test" };

let admin: TestTenant;
function mp(on: boolean) {
  for (const k of ENV_KEYS) if (k !== "PLATFORM_ADMIN_EMAILS") delete process.env[k];
  if (on) Object.assign(process.env, { BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-0000-not-a-real-token", MP_WEBHOOK_SECRET: "s", PUBLIC_URL: "https://inbox.test" });
}
beforeEach(async () => {
  mp(true);
  admin = await newTenant("Plataforma MP");
  process.env.PLATFORM_ADMIN_EMAILS = `admin-${admin.tenantId}@example.test`;
  asUser(admin);
});
afterEach(() => { asUser(null); vi.restoreAllMocks(); });

describe("console with Mercado Pago", () => {
  it("the business page shows its own subscriptions, packs and fiscal data only", async () => {
    const a = await newTenant("MP consola A", { plan: "pro" }), b = await newTenant("MP consola B", { plan: "basic" });
    const aSub = pre();
    await getData().mercadopago.createSubscription(a.tenantId, { preapprovalId: aSub, plan: "pro", amountCents: 288840, currency: "mxn", livemode: false, createdBy: "o" });
    await getData().mercadopago.applySubscriptionSync(a.tenantId, aSub, { status: "authorized", nextPaymentDate: "2027-01-04T00:00:00.000Z" }, new Date().toISOString());
    const order = await getData().mercadopago.createPackOrder(a.tenantId, { units: 4000, amountCents: 56840, currency: "mxn", livemode: false, createdBy: "o" });
    await getData().mercadopago.markPackPaid(a.tenantId, order.id, "424242");
    await getData().billing.saveTaxInfo(a.tenantId, TAX_A);
    await getData().mercadopago.createSubscription(b.tenantId, { preapprovalId: pre(), plan: "business", amountCents: 694840, currency: "mxn", livemode: false, createdBy: "o" });
    await getData().billing.saveTaxInfo(b.tenantId, TAX_B);

    const view = await loadTenantDetail(a.tenantId);
    expect(view?.mp?.subscriptions.map((s) => s.preapprovalId)).toEqual([aSub]);
    expect(view?.mp?.packOrders.map((o) => o.id)).toEqual([order.id]);
    expect(view?.billing).toBeNull(); // Stripe stays off

    const page = html(await TenantPage({ params: Promise.resolve({ id: a.tenantId }) }));
    expect(page).toContain('data-testid="mp-card"');
    const tx = text(page);
    for (const w of ["Cobros con Mercado Pago", "Pro", "$2,888.40", "Activa", "Paquetes de UIA", "4,000 UIA", "$568.40", "Pagado", "XAXX010101000", "Razón de A"]) expect(tx, w).toContain(w);
    expect(tx).not.toContain("GODE561231GR8");
    expect(tx).not.toContain("Razón de B");
    expect(tx).not.toContain("$6,948.40");
    expect(page.toLowerCase()).not.toContain("stripe");
  });
  it("Mercado Pago off: no card and nothing is read", async () => {
    mp(false);
    const a = await newTenant("MP consola off", { plan: "free" });
    await getData().mercadopago.createSubscription(a.tenantId, { preapprovalId: pre(), plan: "basic", amountCents: 114840, currency: "mxn", livemode: false, createdBy: "o" });
    expect((await loadTenantDetail(a.tenantId))?.mp).toBeNull();
    expect(html(await TenantPage({ params: Promise.resolve({ id: a.tenantId }) }))).not.toContain('data-testid="mp-card"');
  });
  it("a business owner who is not a platform admin gets a 404", async () => {
    const owner = await newTenant("MP consola intrusa", { plan: "free" });
    asUser(owner);
    const e = await TenantPage({ params: Promise.resolve({ id: owner.tenantId }) }).then(() => null, (x: { digest?: string }) => x);
    expect(e?.digest ?? String(e)).toMatch(/404|NEXT_REDIRECT/);
  });
  it("Settings: Mercado Pago state by provider; Stripe reads off unless chosen; never a value", () => {
    const st = (env: Record<string, string>) => Object.fromEntries(integrationStatus(env).map((i) => [i.key, i.state]));
    expect(st({}).mercadopago).toBe("missing");
    expect(st({ MP_ACCESS_TOKEN: "TEST-x" }).mercadopago).toBe("missing");
    expect(st({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-x" }).mercadopago).toBe("warn");
    expect(st({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-x", MP_WEBHOOK_SECRET: "w", PUBLIC_URL: "https://holaconversa.com" }).mercadopago).toBe("ok");
    expect(st({ BILLING_PROVIDER: "mercadopago", STRIPE_SECRET_KEY: "sk_live_x" }).stripe).toBe("missing");
    expect(JSON.stringify(integrationStatus({ BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-secretvalue" }))).not.toContain("secretvalue");
  });
});
