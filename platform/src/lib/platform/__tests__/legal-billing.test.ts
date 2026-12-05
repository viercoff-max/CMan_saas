// Subscription wording of the DRAFT legal pages (Mercado Pago since 2026-12-04): every paid plan has a monthly price
// + IVA, UIA and packs are explained, cancelling keeps the plan to the end of the paid period, and the privacy notice
// says exactly what goes to Mercado Pago. Stripe is no longer named anywhere.
import { describe, expect, it } from "vitest";
import { privacy, terms } from "../content";
import { LEGAL_DRAFT } from "../brand";

const flat = (d: { sections: { h: string; p: string[] }[] }) => d.sections.map((s) => `${s.h} ${s.p.join(" ")}`).join(" ");

describe("terms: subscriptions", () => {
  it("paid plans are monthly subscriptions charged by Mercado Pago with IVA (es and en); no sales-only quote, no Stripe", () => {
    const es = flat(terms.es), en = flat(terms.en);
    expect(es).toContain("Los planes Básico, Pro y Negocio tienen un precio mensual fijo");
    expect(es).toContain("Los pagos los procesa Mercado Pago");
    expect(en).toContain("Payments are processed by Mercado Pago");
    expect(es).not.toContain("se cotiza con un agente de ventas");
    expect(es).not.toContain("Hoy ningún plan se cobra desde la plataforma");
    for (const d of [es, en]) expect(d).not.toMatch(/Stripe/);
  });
  it("explains UIA and packs, and keeps the cancellation / renewal / price-notice / CFDI rules", () => {
    const es = flat(terms.es);
    expect(es).toContain("1 UIA es 1 respuesta del asistente");
    expect(es).toContain("paquete de UIA (pago único, no vence)");
    expect(es).toMatch(/renuevan automáticamente cada mes/);
    expect(es).toMatch(/30 días de anticipación/);
    expect(es).toMatch(/final del periodo ya pagado/);
    expect(es).toContain("«Cancelar suscripción»");
    expect(es).toMatch(/Mercado Pago lo reintentará/);
    expect(es).toMatch(/CFDI/);
    expect(flat(terms.en)).toContain("1 unit is 1 answer from the assistant");
  });
  it("is still a draft", () => { expect(LEGAL_DRAFT).toBe(true); });
});

describe("privacy: what Mercado Pago receives", () => {
  it("says the owner's e-mail, the plan and the amount go to Mercado Pago, and that card data never touches us", () => {
    const es = flat(privacy.es), en = flat(privacy.en);
    for (const w of ["Mercado Pago", "correo de la persona dueña", "el plan y el monto", "nunca vemos ni guardamos los datos de la tarjeta"]) expect(es, w).toContain(w);
    for (const w of ["Mercado Pago", "owner's e-mail", "the plan and the amount", "we never see or store the card details"]) expect(en, w).toContain(w);
    for (const d of [es, en]) expect(d).not.toMatch(/Stripe/);
  });
  it("covers the fiscal data and the payment ids we keep", () => {
    expect(flat(privacy.es)).toMatch(/Datos fiscales para facturar/);
    expect(flat(privacy.es)).toContain("Guardamos los identificadores de tus suscripciones y pagos de Mercado Pago");
    expect(flat(privacy.en)).toMatch(/Tax details for invoicing/);
  });
});
