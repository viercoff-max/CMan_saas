// Subscription wording of the DRAFT legal pages: with online payment not yet available the terms must not claim a card
// checkout exists today, the price/tax wording is plain, and the privacy notice says exactly what goes to Stripe.
import { describe, expect, it } from "vitest";
import { privacy, terms } from "../content";
import { LEGAL_DRAFT } from "../brand";

const flat = (d: { sections: { h: string; p: string[] }[] }) => d.sections.map((s) => `${s.h} ${s.p.join(" ")}`).join(" ");

describe("terms: subscriptions", () => {
  it("does not claim online card payment exists today (es and en)", () => {
    expect(flat(terms.es)).toContain("Cuando el pago en línea esté disponible");
    expect(flat(terms.es)).toContain("Hoy ningún plan se cobra desde la plataforma");
    expect(flat(terms.en)).toContain("When online payment is available");
    expect(flat(terms.en)).toContain("Today no plan is charged from the platform");
    expect(flat(terms.es)).not.toMatch(/No se cobra nada hoy/);
  });
  it("states the tax wording plainly and keeps the cancellation / renewal / price-notice rules", () => {
    expect(flat(terms.es)).not.toContain("con y sin impuestos según corresponda");
    expect(flat(terms.en)).not.toContain("with or without taxes as applicable");
    expect(flat(terms.es)).toContain("indicando si ya incluye el IVA o si se agrega aparte");
    expect(flat(terms.es)).toMatch(/renuevan automáticamente cada mes/);
    expect(flat(terms.es)).toMatch(/30 días de anticipación/);
    expect(flat(terms.es)).toMatch(/final del periodo ya pagado/);
    expect(flat(terms.es)).toMatch(/CFDI/);
  });
  it("is still a draft", () => { expect(LEGAL_DRAFT).toBe(true); });
});

describe("privacy: what Stripe receives", () => {
  it("says the owner's e-mail, the business name, the billing address and the tax id go to Stripe, and that card data never touches us", () => {
    const es = flat(privacy.es), en = flat(privacy.en);
    for (const w of ["correo de la persona dueña", "nombre del negocio", "dirección de facturación", "RFC o identificación fiscal", "nunca vemos ni guardamos los datos de la tarjeta"]) expect(es, w).toContain(w);
    for (const w of ["owner's e-mail", "business name", "billing address", "tax ID", "we never see or store the card details"]) expect(en, w).toContain(w);
  });
  it("covers the fiscal data we keep and the 90-day event ids", () => {
    expect(flat(privacy.es)).toMatch(/Datos fiscales para facturar/);
    expect(flat(privacy.es)).toMatch(/90 días/);
    expect(flat(privacy.en)).toMatch(/Tax details for invoicing/);
  });
});
