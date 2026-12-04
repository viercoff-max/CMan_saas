// Plan Gratis: the options menu answers instead of the AI (no LLM call, no UIA spent); "talk to a person", safety
// signals, a missing menu and repeated misses go to the team. A paid plan keeps the AI. Tenant-scoped menus.
import "./setup";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./mocks")).headersMock());
vi.mock("next/cache", async () => (await import("./mocks")).cacheMock());

import { handleInbound } from "@/lib/engine";
import type { LLM } from "@/lib/engine/llm";
import { getData } from "@/lib/data";
import type { Menu } from "@/lib/menu/schema";
import { asUser, newTenant, seedContext, type TestTenant } from "./helpers";
import { getDb } from "@/lib/db";
import { sign } from "@/lib/crypto";
import { hashPassword } from "@/lib/auth";
import { saveMenuAction } from "@/app/(app)/menu/actions";
import MenuPage from "@/app/(app)/menu/page";

afterEach(() => asUser(null));

async function agentOf(tenantId: string): Promise<TestTenant> {
  const userId = randomUUID();
  getDb().prepare("INSERT INTO users (id, tenant_id, email, name, password_hash, role) VALUES (?,?,?,?,?,?)")
    .run(userId, tenantId, `agent-${userId}@example.test`, "agent", hashPassword("not-a-real-password"), "agent");
  const payload = `${userId}.${tenantId}.${Date.now() + 3_600_000}`;
  return { tenantId, userId, cookie: `${payload}.${sign(payload)}` };
}
const thrownStatus = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (err) => err);
  expect(e, "expected a thrown Response").toBeInstanceOf(Response);
  return (e as Response).status;
};
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&quot;/g, "'").replace(/\s+/g, " ");

const MENU: Menu = {
  greeting: "¡Hola! Soy Chef. Escribe el número de lo que necesitas:",
  handoffLabel: "Hablar con una persona",
  options: [
    { id: "horario", label: "Horario", answer: "Lunes a viernes de 9 a 18 h.", options: [] },
    { id: "envios", label: "Envíos", answer: "", options: [{ id: "cdmx", label: "CDMX", answer: "Entregamos en 24 h.", options: [] }] },
  ],
};

let k = 0;
function spyLLM() {
  const calls: unknown[] = [];
  const llm: LLM = async (req) => { calls.push(req); return { text: "respuesta de IA", model: "claude-haiku-5-5", usage: { inputTokens: 10, outputTokens: 5 } }; };
  return { llm, calls };
}
const say = (tenantId: string, externalId: string, text: string, llm: LLM) =>
  handleInbound({ tenantId, channel: "simulator", externalId, text, providerMessageId: `m-${++k}` }, { llm });

describe("plan Gratis answers with the options menu", () => {
  it("walks the tree without calling the AI or spending UIA", async () => {
    const t = await newTenant("MenuSA", { plan: "free" });
    await getData().menus.save(t.tenantId, MENU, null);
    const { llm, calls } = spyLLM();
    const ext = `c-${k}`;
    const r1 = await say(t.tenantId, ext, "Hola", llm);
    expect(r1).toMatchObject({ escalated: false });
    expect(r1.text).toBe("¡Hola! Soy Chef. Escribe el número de lo que necesitas:\n\n1. Horario\n2. Envíos\n3. Hablar con una persona");
    expect((await say(t.tenantId, ext, "1", llm)).text).toMatch(/^Lunes a viernes de 9 a 18 h\./);
    expect((await say(t.tenantId, ext, "2", llm)).text).toBe("Envíos\n\n1. CDMX\n2. Hablar con una persona\n0. Volver");
    expect((await say(t.tenantId, ext, "1", llm)).text).toMatch(/^Entregamos en 24 h\./);
    expect((await say(t.tenantId, ext, "0", llm)).text).toContain("1. Horario");
    expect(calls).toEqual([]);
    expect((await getData().usage.uia(t.tenantId)).used).toBe(0);
    const conv = (await getData().conversations.list(t.tenantId, { limit: 5 })).find((c) => c.externalId === ext)!;
    expect(conv.status).toBe("bot");
    expect(conv.state).toMatchObject({ menu: { path: [] } });
  });

  it("the last number hands off to the team; so do safety signals and 3 misses in a row", async () => {
    const t = await newTenant("MenuDos", { plan: "free" });
    await getData().menus.save(t.tenantId, MENU, null);
    const { llm, calls } = spyLLM();
    await say(t.tenantId, "p1", "hola", llm);
    const h = await say(t.tenantId, "p1", "3", llm);
    expect(h).toMatchObject({ escalated: true, reason: "human_request" });

    const s = await say(t.tenantId, "p2", "la freidora se incendió y me quemé", llm);
    expect(s).toMatchObject({ escalated: true, reason: "safety" });

    await say(t.tenantId, "p3", "hola", llm);
    expect(await say(t.tenantId, "p3", "¿tienen rojo?", llm)).toMatchObject({ escalated: false });
    expect(await say(t.tenantId, "p3", "9", llm)).toMatchObject({ escalated: false });
    expect(await say(t.tenantId, "p3", "???", llm)).toMatchObject({ escalated: true, reason: "no_answer" });
    expect(calls).toEqual([]);
  });

  it("no menu saved yet: the conversation goes to the team (never to the AI)", async () => {
    const t = await newTenant("SinMenu", { plan: "free" });
    const { llm, calls } = spyLLM();
    expect(await say(t.tenantId, "n1", "Hola, ¿qué horario tienen?", llm)).toMatchObject({ escalated: true, reason: "no_answer" });
    expect(calls).toEqual([]);
  });

  it("menus are per business: B (Gratis, no menu) never answers with A's menu", async () => {
    const a = await newTenant("MenuA", { plan: "free" });
    const b = await newTenant("MenuB", { plan: "free" });
    await getData().menus.save(a.tenantId, MENU, null);
    const { llm } = spyLLM();
    const rb = await say(b.tenantId, "x1", "hola", llm);
    expect(rb.escalated).toBe(true);
    expect(rb.text).not.toContain("Horario");
  });

  it("a paid plan keeps the AI even with a menu saved", async () => {
    const t = await newTenant("ConIA", { plan: "pro" });
    await seedContext(t.tenantId);
    await getData().menus.save(t.tenantId, MENU, null);
    const { llm, calls } = spyLLM();
    const r = await say(t.tenantId, "ai1", "¿Cuánto tiempo tiene de garantía la freidora?", llm);
    expect(r.text).not.toContain("1. Horario");
    expect(calls.length).toBe(1);
  });
});

describe("Menú de opciones screen and save action", () => {
  it("admin saves a valid menu of the ACTIVE business only (audited); invalid menus are refused", async () => {
    const a = await newTenant("EditA", { plan: "free" });
    const b = await newTenant("EditB", { plan: "free" });
    asUser(a);
    expect(await saveMenuAction({ ...MENU, options: [] })).toEqual({ ok: false, error: "invalid" });
    expect(await saveMenuAction({ ...MENU, tenantId: b.tenantId })).toMatchObject({ ok: true }); // a smuggled tenant id is ignored
    expect((await getData().menus.get(a.tenantId))?.menu).toEqual(MENU);
    expect(await getData().menus.get(b.tenantId)).toBeNull();
    expect((await getData().audit.list(a.tenantId)).map((x) => [x.action, x.detail])).toContainEqual(["menu.save", "options=3"]);
  });

  it("agents get 403 and anonymous visitors 401; nothing is stored", async () => {
    const t = await newTenant("EditRoles", { plan: "free" });
    asUser(await agentOf(t.tenantId));
    expect(await thrownStatus(saveMenuAction(MENU))).toBe(403);
    asUser(null);
    expect(await thrownStatus(saveMenuAction(MENU))).toBe(401);
    expect(await getData().menus.get(t.tenantId)).toBeNull();
  });

  it("the page starts from an example when nothing is saved, and says when the plan answers with AI", async () => {
    const f = await newTenant("PageFree", { plan: "free" });
    asUser(f);
    const page = text(renderToStaticMarkup(await MenuPage()));
    expect(page).toContain("Menú de opciones");
    expect(page).toContain("Todavía no tienes menú");
    expect(page).toContain("Horario de atención");
    expect(page).not.toContain("Tu plan contesta con el asistente con IA");
    const p = await newTenant("PagePro", { plan: "pro" });
    await getData().menus.save(p.tenantId, MENU, null);
    asUser(p);
    const pro = text(renderToStaticMarkup(await MenuPage()));
    expect(pro).toContain("Tu plan contesta con el asistente con IA");
    expect(pro).not.toContain("Todavía no tienes menú");
  });
});
