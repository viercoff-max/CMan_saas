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
import { pricing } from "@/lib/platform/content";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&quot;/g, "'").replace(/\s+/g, " ");

describe("Plan y uso matches /precios", () => {
  it("same plans, same items and the sales link on the plans you are not on", async () => {
    const t = await newTenant("PlanesSA");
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
    expect(app).toContain('href="/contacto?plan=pro"');
    expect(app).toContain('href="/contacto?plan=business"');
    expect(app).not.toContain('href="/contacto?plan=free"');
    expect(appText).toContain("Contactar con un agente de ventas");
    asUser(null);
  });
});
