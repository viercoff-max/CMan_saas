// "Plan y uso" with Mercado Pago (BILLING_PROVIDER=mercadopago): plan buttons with the server's price + IVA for the
// OWNER only, the live subscription with its two-step cancel and paid-through date, the UIA pack (never on Gratis),
// test mode, and Stripe staying off. The page never changes the plan from ?mp=. Nothing touches the network.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());

import BillingPage from "../page";
import { asUser, newTenant, type TestTenant } from "@/e2e/helpers";
import { getDb } from "@/lib/db";
import { sign } from "@/lib/crypto";
import { hashPassword } from "@/lib/auth";
import { getData } from "@/lib/data";
import { setMpFetchForTests } from "@/lib/billing/mercadopago";
import type { TenantPlan } from "@/lib/data/types";

const ENV_KEYS = ["BILLING_PROVIDER", "MP_ACCESS_TOKEN", "MP_WEBHOOK_SECRET", "BILLING_TEST_OPEN", "MP_LIVE", "PUBLIC_URL", "PLATFORM_ADMIN_EMAILS", "STRIPE_SECRET_KEY", "STRIPE_PRO_PRICE_ID"] as const;
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&quot;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const html = (el: unknown) => renderToStaticMarkup(el as ReactElement);
let fetched = 0;
function mpOn(open = true) {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { BILLING_PROVIDER: "mercadopago", MP_ACCESS_TOKEN: "TEST-0000-not-a-real-token", MP_WEBHOOK_SECRET: "s", PUBLIC_URL: "https://inbox.test" });
  if (open) process.env.BILLING_TEST_OPEN = "1";
}
beforeEach(() => { mpOn(); fetched = 0; setMpFetchForTests((async () => { fetched++; return new Response("{}", { status: 500 }); }) as typeof fetch); });
afterEach(() => { asUser(null); setMpFetchForTests(null); });

async function addUser(tenantId: string, role: "agent" | "admin" | "owner"): Promise<TestTenant> {
  const userId = randomUUID();
  getDb().prepare("INSERT INTO users (id, tenant_id, email, name, password_hash, role) VALUES (?,?,?,?,?,?)")
    .run(userId, tenantId, `${role}-${userId}@example.test`, role, hashPassword("not-a-real-password"), role);
  const payload = `${userId}.${tenantId}.${Date.now() + 3_600_000}`;
  return { tenantId, userId, cookie: `${payload}.${sign(payload)}` };
}
async function team(name: string, plan: TenantPlan = "free") {
  const t = await newTenant(name, { plan });
  return { t, owner: await addUser(t.tenantId, "owner"), admin: await addUser(t.tenantId, "admin") };
}
const render = async (u: TestTenant, sp: Record<string, string> = {}) => { asUser(u); return html(await BillingPage({ searchParams: Promise.resolve(sp) })); };
const DAY = 86_400_000;
async function liveSub(tenantId: string, plan: "basic" | "pro" | "business", status: "authorized" | "cancelled", o: { next?: number; endsAt?: number } = {}) {
  const id = `pre_${randomUUID().replace(/-/g, "")}`;
  await getData().mercadopago.createSubscription(tenantId, { preapprovalId: id, plan, amountCents: 288840, currency: "mxn", livemode: false, createdBy: "owner" });
  await getData().mercadopago.applySubscriptionSync(tenantId, id, { status, nextPaymentDate: o.next ? new Date(Date.now() + o.next * DAY).toISOString() : null }, new Date().toISOString());
  if (o.endsAt) await getData().mercadopago.setEndsAt(tenantId, id, new Date(Date.now() + o.endsAt * DAY).toISOString());
  return id;
}

describe("Plan y uso with Mercado Pago", () => {
  it("owner on Gratis: a button per paid plan with its price + IVA, the pack is not offered, no Stripe, no sales-only notice", async () => {
    const { owner } = await team("MP page free");
    const page = await render(owner);
    for (const p of ["basic", "pro", "business"]) expect(page).toContain(`data-testid="mp-subscribe-${p}"`);
    const tx = text(page);
    expect(tx).toContain("Contratar Básico");
    expect(tx).toContain("$1,148.40"); // 990 + 16% IVA
    expect(tx).toContain("$2,888.40");
    expect(tx).toContain("$6,948.40");
    expect(tx).toContain("Los paquetes son para los planes con IA");
    expect(page).not.toContain("Comprar paquete");
    expect(page).toContain('data-testid="mp-test-mode"');
    expect(page.toLowerCase()).not.toContain("stripe");
    expect(fetched).toBe(0); // rendering never calls Mercado Pago
  });
  it("an admin sees no payment buttons, only 'ask the owner'", async () => {
    const { admin } = await team("MP page admin", "basic");
    const page = await render(admin);
    expect(page).not.toContain('data-testid="mp-subscribe-');
    expect(text(page)).toContain("Solo el dueño del negocio puede contratar un plan.");
    expect(text(page)).toContain("Solo el dueño del negocio puede comprar paquetes.");
    expect(page).not.toContain("Cancelar suscripción");
  });
  it("paying owner: the subscription card with the next charge and the two-step cancel; other plans say 'Cambiar a'; the pack can be bought", async () => {
    const { t, owner } = await team("MP page pro", "pro");
    await liveSub(t.tenantId, "pro", "authorized", { next: 20 });
    const page = await render(owner);
    expect(page).toContain('data-testid="mp-subscription"');
    const tx = text(page);
    expect(tx).toContain("Plan Pro");
    expect(tx).toContain("Próximo cobro");
    expect(tx).toContain("Cancelar suscripción");
    expect(page).toContain('name="confirm" value="yes"');
    expect(tx).toContain("Cambiar a Negocio");
    expect(page).not.toContain('data-testid="mp-subscribe-pro"'); // the current plan has no button
    expect(tx).toContain("Comprar paquete");
    expect(tx).toContain("4,000 UIA por $490");
    expect(tx).toContain("$568.40");
  });
  it("cancelled inside the paid period: the end date, no cancel button; ?mp=cancelled shows a notice but never changes the plan", async () => {
    const { t, owner } = await team("MP page cancelled", "basic");
    await liveSub(t.tenantId, "basic", "cancelled", { endsAt: 10 });
    const page = await render(owner, { mp: "cancelled" });
    expect(page).toContain('data-testid="mp-ends"');
    expect(page).toContain('data-testid="mp-cancelled"');
    expect(page).not.toContain("Sí, cancelar mi suscripción");
    expect((await getData().tenants.get(t.tenantId))?.plan).toBe("basic");
    await render(owner, { mp: "subscription" });
    expect((await getData().tenants.get(t.tenantId))?.plan).toBe("basic");
  });
  it("test credentials without BILLING_TEST_OPEN: real owners see no payment buttons; an unknown ?mp_error= shows nothing", async () => {
    mpOn(false);
    const { owner } = await team("MP page closed");
    const page = await render(owner, { mp_error: "<script>" });
    expect(page).not.toContain('data-testid="mp-subscribe-');
    expect(page).not.toContain('data-testid="mp-error"');
    expect(page).not.toContain("<script>");
  });
  it("an APP_USR- token without MP_LIVE=1 is test mode: real owners see no payment buttons; with MP_LIVE=1 they do", async () => {
    mpOn(false);
    process.env.MP_ACCESS_TOKEN = "APP_USR-0000-not-a-real-token";
    const { owner } = await team("MP page app_usr");
    expect(await render(owner)).not.toContain('data-testid="mp-subscribe-');
    process.env.MP_LIVE = "1";
    const live = await render(owner);
    expect(live).toContain('data-testid="mp-subscribe-');
    expect(live).not.toContain('data-testid="mp-test-mode"');
  });
  it("a known ?mp_error= shows its message", async () => {
    const { owner } = await team("MP page error");
    expect(text(await render(owner, { mp_error: "failed" }))).toContain("No pudimos abrir Mercado Pago");
  });
  it("Stripe keys with BILLING_PROVIDER=mercadopago do not bring Stripe back", async () => {
    Object.assign(process.env, { STRIPE_SECRET_KEY: "sk_test_dummy_not_real", STRIPE_PRO_PRICE_ID: "price_x" });
    const { owner } = await team("MP page no stripe");
    const page = await render(owner);
    expect(page.toLowerCase()).not.toContain("stripe");
    expect(page).toContain('data-testid="mp-subscribe-basic"');
  });
});
