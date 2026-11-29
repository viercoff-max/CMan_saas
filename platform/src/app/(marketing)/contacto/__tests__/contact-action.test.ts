// Public "contact sales" form: stored for the platform console, honeypot, consent, validation and the per-IP limit.
import "@/e2e/setup";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());

import { submitContact } from "../actions";
import { getData } from "@/lib/data";

const form = (over: Record<string, string> = {}) => {
  const f = new FormData();
  const base: Record<string, string> = {
    name: "Ana Pérez", company: "Ferretería Norte", email: "ana@example.test", phone: "+52 55 1234 5678",
    companySize: "mid", plan: "pro", message: "Queremos WhatsApp y correo", locale: "es", consent: "on", ...over,
  };
  for (const [k, v] of Object.entries(base)) if (v !== "") f.set(k, v);
  return f;
};
const idle = { status: "idle" as const };

describe("contact sales form", () => {
  it("stores a valid request as 'new' for the platform console", async () => {
    const before = await getData().salesLeads.countNew();
    expect(await submitContact(idle, form({ email: `ana-${Date.now()}@example.test` }))).toEqual({ status: "done" });
    expect(await getData().salesLeads.countNew()).toBe(before + 1);
    const [last] = await getData().salesLeads.list({ status: "new", limit: 1 });
    expect(last).toMatchObject({ name: "Ana Pérez", company: "Ferretería Norte", companySize: "mid", plan: "pro" });
  });

  it("asks for consent, rejects invalid data and pretends success to bots (honeypot) without storing", async () => {
    const before = (await getData().salesLeads.list()).length;
    expect(await submitContact(idle, form({ consent: "" }))).toEqual({ status: "consent" });
    expect(await submitContact(idle, form({ name: "" }))).toEqual({ status: "invalid" });
    expect(await submitContact(idle, form({ email: "no-es-correo" }))).toEqual({ status: "invalid" });
    expect(await submitContact(idle, form({ website: "http://spam.example" }))).toEqual({ status: "done" });
    expect((await getData().salesLeads.list()).length).toBe(before);
  });

  it("limits each connection to 5 requests per hour", async () => {
    // The previous tests already used this test client's IP ("unknown" behind no proxy): fill the rest of the window.
    let last = { status: "idle" } as Awaited<ReturnType<typeof submitContact>>;
    for (let i = 0; i < 6; i++) last = await submitContact(idle, form({ email: `n${i}-${Date.now()}@example.test` }));
    expect(last).toEqual({ status: "rate" });
  });
});
