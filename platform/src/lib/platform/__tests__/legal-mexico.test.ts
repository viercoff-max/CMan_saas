// The DRAFT legal pages under Mexican law: the privacy notice follows the 2025 LFPDPPP (data, purposes, transfers,
// ARCO procedure and deadlines, the new authority), the retention it promises is the one the purge applies, the terms
// protect the platform (liability cap, indemnity, governing law) and the data processing agreement exists and is linked.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());

import { dataAgreement, privacy, terms } from "../content";
import { PLAN_RETENTION_DAYS } from "@/lib/plans/limits";
import DataAgreementPage, { generateMetadata } from "@/app/(marketing)/acuerdo-de-datos/page";

const flat = (d: { intro: string; sections: { h: string; p: string[] }[] }) => [d.intro, ...d.sections.map((s) => `${s.h} ${s.p.join(" ")}`)].join(" ");

describe("privacy notice (LFPDPPP 2025)", () => {
  const es = flat(privacy.es), en = flat(privacy.en);
  it("names the 2025 law, the new authority and no longer the INAI", () => {
    expect(es).toContain("20 de marzo de 2025");
    expect(es).toContain("Secretaría Anticorrupción y Buen Gobierno");
    expect(en).toContain("Secretaría Anticorrupción y Buen Gobierno");
    expect(es).not.toMatch(/INAI/);
  });
  it("lists data, sensitive data, primary and secondary purposes, transfers and the ARCO procedure with deadlines", () => {
    for (const w of ["Datos que tratamos", "Datos sensibles", "Primarias", "Secundarias", "Transferencias", "20 días hábiles", "15 días hábiles", "revocar tu consentimiento", "limitar el uso o divulgación", "Google"]) expect(es, w).toContain(w);
  });
  it("promises exactly the retention the purge applies per plan", () => {
    const d = PLAN_RETENTION_DAYS;
    expect(es).toContain(`Gratis ${d.free} días, Básico ${d.basic} días, Pro ${d.pro} días y Negocio ${d.business} días`);
    expect(en).toContain(`Free ${d.free} days, Basic ${d.basic} days, Pro ${d.pro} days and Business ${d.business} days`);
  });
  it("the first section still carries the owner-fillable controller fields", () => {
    for (const tok of ["{entity}", "{address}", "{contact}"]) expect(privacy.es.sections[0].p[0]).toContain(tok);
  });
});

describe("terms protect the platform under Mexican law", () => {
  const es = flat(terms.es), en = flat(terms.en);
  it("liability cap that never covers fraud or gross negligence, indemnity, IP, governing law and electronic consent", () => {
    for (const w of ["12 meses anteriores", "dolo o culpa grave", "sacará en paz y a salvo", "Propiedad intelectual", "leyes federales de los Estados Unidos Mexicanos", "Código de Comercio", "Acuerdo de tratamiento de datos", "Ley Federal de Protección al Consumidor"]) expect(es, w).toContain(w);
    for (const w of ["12 months before", "fraud or gross negligence", "hold {entity}", "Spanish version prevails"]) expect(en, w).toContain(w);
  });
  it("states the free plan limits the server enforces", () => {
    expect(es).toContain("1 canal, 2 personas en el equipo, hasta 500 conversaciones al mes y conserva las conversaciones 30 días");
  });
});

describe("data processing agreement", () => {
  const es = flat(dataAgreement.es), en = flat(dataAgreement.en);
  it("makes the business the controller and keeps it accountable; breach notice, sub-processors, deletion", () => {
    for (const w of ["el Cliente es el responsable", "es el encargado", "declara y garantiza", "72 horas", "Subencargados", "único recurso", "Estados Unidos", "una vez al año"]) expect(es, w).toContain(w);
    expect(en).toContain("the Customer is the controller");
  });
  it("is published at /acuerdo-de-datos as a draft (noindex)", async () => {
    expect((await generateMetadata()).robots).toMatchObject({ index: false });
    const html = renderToStaticMarkup(await DataAgreementPage());
    expect(html).toContain("Acuerdo de tratamiento de datos");
  });
});
