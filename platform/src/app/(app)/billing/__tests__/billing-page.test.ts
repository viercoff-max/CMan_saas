// "Plan y uso" (logged in) shows the same plans as the public /precios page: same names, same items and the same
// "Contactar con un agente de ventas" link (single source: lib/platform/content.ts `pricing`). No "Precio por definir".
import "@/e2e/setup";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());

import BillingPage from "../page";
import PricingPage from "@/app/(marketing)/precios/page";
import { asUser, newTenant } from "@/e2e/helpers";
import { getData } from "@/lib/data";
import { pricing } from "@/lib/platform/content";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&quot;/g, "'").replace(/\s+/g, " ");

describe("Plan y uso matches /precios", () => {
  it("same plans, same items and the sales link on the plans you are not on", async () => {
    const t = await newTenant("PlanesSA", { plan: "free" });
    asUser(t);
    const app = renderToStaticMarkup(await BillingPage());
    const pub = renderToStaticMarkup(await PricingPage());
    const appText = text(app);
    for (const p of pricing.es.plans) {
      expect(appText).toContain(p.name);
      expect(appText).toContain(p.for);
      for (const i of p.items) {
        expect(appText, i).toContain(i);
        expect(text(pub), i).toContain(i);
      }
    }
    expect(app).not.toMatch(/por definir/i);
    // A new business is on the free plan: "Plan actual" there, the sales link on Pro and Negocio.
    expect(appText).toContain("Plan actual");
    expect(app).toContain('href="/contacto?plan=basic"');
    expect(app).toContain('href="/contacto?plan=pro"');
    expect(app).toContain('href="/contacto?plan=business"');
    expect(app).not.toContain('href="/contacto?plan=free"');
    expect(appText).toContain("Contactar con un agente de ventas");
    // Same prices and UIA as /precios.
    expect(appText).toContain("$2,490 MXN al mes + IVA");
    expect(appText).toContain("12,000 UIA al mes");
    expect(appText).toContain("Sin IA");
    expect(appText).toContain("Tu plan no incluye IA");
    asUser(null);
  });
});

describe("Plan y uso counts AI units (UIA)", () => {
  it("monthly UIA, what is left including packs, and only the active business's numbers", async () => {
    const a = await newTenant("UiaA", { plan: "basic" });
    const b = await newTenant("UiaB", { plan: "basic" });
    const now = new Date();
    for (let i = 0; i < 3; i++) await getData().usage.record(a.tenantId, { inputTokens: 100, outputTokens: 50, requests: 1 }, now);
    await getData().usage.addUiaPack(a.tenantId, { units: 4_000, source: "grant", ref: `grant-${a.tenantId}` }, now);
    asUser(a);
    const ta = text(renderToStaticMarkup(await BillingPage()));
    expect(ta).toContain("3 de 4,000 UIA del mes usadas · te quedan 7,997 en total.");
    expect(ta).toContain("Paquetes: 4,000 UIA disponibles.");
    asUser(b); // cross-tenant: B sees none of A's usage or packs
    const tb = text(renderToStaticMarkup(await BillingPage()));
    expect(tb).toContain("0 de 4,000 UIA del mes usadas · te quedan 4,000 en total.");
    expect(tb).not.toContain("Paquetes:");
    asUser(null);
  });
});
