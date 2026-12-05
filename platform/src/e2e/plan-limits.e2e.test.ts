// Plan Gratis limits enforced on the server (1 channel, 2 people, 500 conversations a month, 30 days kept), each
// plan's retention window, and the platform admin's "Cambiar de plan sin cobro" on Plan y uso. Every check reads only
// the business's own rows: another business's channels, team or conversations never count (cross-tenant tests).
import "./setup";
import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./mocks")).headersMock());
vi.mock("next/cache", async () => (await import("./mocks")).cacheMock());
vi.mock("next/navigation", () => ({
  notFound: () => { throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }); },
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` }); },
  usePathname: () => "/billing",
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));

import { getDb } from "@/lib/db";
import { getData } from "@/lib/data";
import { handleInbound } from "@/lib/engine";
import type { LLM } from "@/lib/engine/llm";
import type { Menu } from "@/lib/menu/schema";
import { purgeOldData } from "@/lib/retention";
import { channelLimitReached, FREE_LIMITS, PLAN_RETENTION_DAYS, retentionDaysFor, teamLimitReached } from "@/lib/plans/limits";
import { connectTelegram } from "@/app/(app)/channels/actions";
import { adminPlanAction } from "@/app/(app)/billing/actions";
import BillingPage from "@/app/(app)/billing/page";
import { asUser, newTenant } from "./helpers";

const saved = process.env.PLATFORM_ADMIN_EMAILS;
afterAll(() => { if (saved === undefined) delete process.env.PLATFORM_ADMIN_EMAILS; else process.env.PLATFORM_ADMIN_EMAILS = saved; });
afterEach(() => { asUser(null); vi.unstubAllGlobals(); });

const connect = (tenantId: string, channel: "telegram" | "whatsapp" | "email", externalId: string) =>
  getData().channels.save(tenantId, channel, { status: "connected", publicInfo: { externalId, displayName: externalId } });
const addUser = (tenantId: string) => getDb().prepare("INSERT INTO users (id, tenant_id, email, name, password_hash) VALUES (?,?,?,?,?)")
  .run(randomUUID(), tenantId, `u-${randomUUID()}@example.test`, "U", "x");
const digest = (e: unknown) => String((e as { digest?: string })?.digest ?? e);

describe("Gratis: 1 channel", () => {
  it("a second channel is refused, reconnecting the same one is not; paid plans and other businesses are unaffected", async () => {
    const free = await newTenant("Lim canal", { plan: "free" }), pro = await newTenant("Lim canal pro", { plan: "pro" });
    const other = await newTenant("Lim canal otro", { plan: "free" });
    await connect(other.tenantId, "whatsapp", `wa-${randomUUID()}`);
    expect(await channelLimitReached(free.tenantId, "telegram")).toBe(false); // another business's channel never counts
    await connect(free.tenantId, "telegram", `tg-${randomUUID()}`);
    expect(await channelLimitReached(free.tenantId, "whatsapp")).toBe(true);
    expect(await channelLimitReached(free.tenantId, "telegram")).toBe(false);
    await connect(pro.tenantId, "telegram", `tg-${randomUUID()}`);
    expect(await channelLimitReached(pro.tenantId, "email")).toBe(false);
  });
  it("connectTelegram answers plan_limit before calling Telegram and stores nothing", async () => {
    const free = await newTenant("Lim tg", { plan: "free" });
    await connect(free.tenantId, "email", `soporte-${randomUUID()}@example.test`);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    asUser(free);
    const r = await connectTelegram({ botToken: `700000001:AAH${randomUUID().replace(/-/g, "")}` });
    expect(r).toEqual({ ok: false, error: "plan_limit" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await getData().channels.get(free.tenantId, "telegram")).status).not.toBe("connected");
    expect(await getData().secrets.get(free.tenantId, "channel", "telegram")).toBeNull();
  });
});

describe("Gratis: 2 people", () => {
  it("members + pending invitations fill the team; other businesses' members never count", async () => {
    const free = await newTenant("Lim equipo", { plan: "free" }), pro = await newTenant("Lim equipo pro", { plan: "pro" });
    const other = await newTenant("Lim equipo otro", { plan: "free" });
    for (let i = 0; i < 5; i++) addUser(other.tenantId);
    expect(await teamLimitReached(free.tenantId, 0)).toBe(false); // 1 member
    expect(await teamLimitReached(free.tenantId, 1)).toBe(true); // 1 member + 1 pending = 2
    addUser(free.tenantId);
    expect(await teamLimitReached(free.tenantId, 0)).toBe(true);
    for (let i = 0; i < 3; i++) addUser(pro.tenantId);
    expect(await teamLimitReached(pro.tenantId, 5)).toBe(false);
    expect(FREE_LIMITS.team).toBe(2);
  });
});

describe("Gratis: 500 conversations a month", () => {
  const MENU: Menu = { greeting: "Hola, elige:", handoffLabel: "Hablar con una persona", options: [{ id: "h", label: "Horario", answer: "9 a 18 h.", options: [] }] };
  const noAi: LLM = async () => { throw new Error("the AI must not be called on Gratis"); };
  let k = 0;
  const say = (tenantId: string, externalId: string, text: string) =>
    handleInbound({ tenantId, channel: "messenger", externalId, text, providerMessageId: `pl-${randomUUID()}-${++k}` }, { llm: noAi });
  function fill(tenantId: string, n: number) {
    const now = new Date().toISOString();
    const ins = getDb().prepare("INSERT INTO conversations (id, tenant_id, channel, external_id, customer_name, last_message_at, created_at) VALUES (?,?,?,?,?,?,?)");
    getDb().exec("BEGIN");
    for (let i = 0; i < n; i++) ins.run(randomUUID(), tenantId, "messenger", `fill-${randomUUID()}`, "Ana", now, now);
    getDb().exec("COMMIT");
  }

  it("past the limit a NEW conversation goes to the team; a conversation already counted keeps its menu; other businesses keep theirs", async () => {
    const free = await newTenant("Lim conv", { plan: "free" }), other = await newTenant("Lim conv otro", { plan: "free" });
    for (const t of [free, other]) await getData().menus.save(t.tenantId, MENU, null);
    const early = `early-${randomUUID()}`;
    expect((await say(free.tenantId, early, "hola")).escalated).toBe(false); // counted this month while under the limit
    fill(free.tenantId, FREE_LIMITS.conversationsPerMonth);
    const late = await say(free.tenantId, `late-${randomUUID()}`, "hola");
    expect(late.escalated).toBe(true);
    const lateConv = (await getData().conversations.list(free.tenantId, { limit: 5 })).find((c) => c.externalId.startsWith("late-"))!;
    expect(lateConv.status).toBe("needs_human");
    expect((await say(free.tenantId, early, "1")).text).toMatch(/^9 a 18 h\./);
    // The other business's count is its own.
    expect((await say(other.tenantId, `o-${randomUUID()}`, "hola")).escalated).toBe(false);
  });
});

describe("retention by plan", () => {
  it("windows match /precios; Gratis deletes after 30 days, Pro keeps 180; each business only its own", async () => {
    expect(PLAN_RETENTION_DAYS).toEqual({ free: 30, basic: 90, pro: 180, business: 365 });
    expect(retentionDaysFor("free", 90)).toBe(30);
    expect(retentionDaysFor(null, 90)).toBe(90);
    const free = await newTenant("Ret gratis", { plan: "free" }), pro = await newTenant("Ret pro", { plan: "pro" });
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const add = (t: string) => {
      const id = randomUUID();
      getDb().prepare("INSERT INTO conversations (id, tenant_id, channel, external_id, customer_name, last_message_at, created_at) VALUES (?,?,?,?,?,?,?)")
        .run(id, t, "messenger", `ret-${id}`, "Ana", old, old);
      getDb().prepare("INSERT INTO messages (id, conversation_id, tenant_id, direction, sender, body, created_at) VALUES (?,?,?,?,?,?,?)")
        .run(randomUUID(), id, t, "in", "customer", "hola", old);
      return id;
    };
    const f = add(free.tenantId), p = add(pro.tenantId);
    await purgeOldData(free.tenantId);
    await purgeOldData(pro.tenantId);
    expect(await getData().conversations.get(free.tenantId, f)).toBeNull();
    expect(await getData().conversations.get(pro.tenantId, p)).not.toBeNull();
  });
});

describe("Plan y uso: change plan with no charge (platform admins only)", () => {
  const render = async () => renderToStaticMarkup((await BillingPage({ searchParams: Promise.resolve({}) })) as ReactElement);

  it("a platform admin sees the card and moves THEIR business to any plan; the change is audited", async () => {
    const demo = await newTenant("Demo Store", { plan: "free" });
    process.env.PLATFORM_ADMIN_EMAILS = `admin-${demo.tenantId}@example.test`;
    asUser(demo);
    expect(await render()).toContain('data-testid="admin-plan"');
    const form = new FormData(); form.set("plan", "business");
    expect(digest(await adminPlanAction(form).catch((e) => e))).toContain("/billing?plan_set=1");
    const t = await getData().tenants.get(demo.tenantId);
    expect(t?.plan).toBe("business");
    expect(await getData().audit.find(demo.tenantId, { action: "platform.tenant.plan" })).not.toBeNull();
    form.set("plan", "free");
    await adminPlanAction(form).catch(() => undefined);
    expect((await getData().tenants.get(demo.tenantId))?.plan).toBe("free");
  });
  it("an owner who is not a platform admin sees no card and the action changes nothing", async () => {
    const owner = await newTenant("Lim no admin", { plan: "free" });
    process.env.PLATFORM_ADMIN_EMAILS = "someone-else@example.test";
    asUser(owner);
    expect(await render()).not.toContain('data-testid="admin-plan"');
    const form = new FormData(); form.set("plan", "business");
    expect(digest(await adminPlanAction(form).catch((e) => e))).toContain("NEXT_REDIRECT;replace;/billing");
    expect((await getData().tenants.get(owner.tenantId))?.plan).toBe("free");
  });
  it("an invalid plan is refused", async () => {
    const demo = await newTenant("Demo inválido", { plan: "pro" });
    process.env.PLATFORM_ADMIN_EMAILS = `admin-${demo.tenantId}@example.test`;
    asUser(demo);
    const form = new FormData(); form.set("plan", "enterprise");
    expect(digest(await adminPlanAction(form).catch((e) => e))).toContain("plan_set=0");
    expect((await getData().tenants.get(demo.tenantId))?.plan).toBe("pro");
  });
});
