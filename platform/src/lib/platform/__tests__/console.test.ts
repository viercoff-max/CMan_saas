// Platform console, offline. Auth and data are mocked:
//  - every loader and every action is a 404 for tenant owners/admins/agents (cross-tenant negative) and never
//    touches the cross-tenant repo (data.platform / tenants.listAll) before the platform-admin check;
//  - actions validate input, need the typed short address for destructive steps, are rate limited and write an
//    audit row with codes only;
//  - pages render counts only (no end-customer data) and the pure helpers behave.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import type { AuthState } from "@/lib/auth/session";
import type { AiUsageMonth, ModelPrice, PlatformStats, PlatformTenantPatch, SalesLead, TenantOverview } from "@/lib/data/types";
import { DEFAULT_MODEL_PRICES } from "@/lib/data/rules";
import { usageMonths } from "@/lib/data/platform-rules";

const h = vi.hoisted(() => ({
  auth: { status: "anonymous" } as unknown,
  admins: new Set<string>(),
  calls: [] as string[],
  audit: [] as { tenantId: string; actor: string; action: string; detail: string }[],
  updates: [] as { id: string; patch: unknown }[],
  lifts: [] as unknown[][],
  windows: new Map<string, number>(),
  demo: new Set<string>(),
  deleted: [] as string[],
  tenantList: null as TenantOverview[] | null,
  aiArgs: [] as { tenantId?: string; months?: number }[],
  priceWrites: [] as { price: ModelPrice; by: string }[],
  aiFails: false,
  leadQueries: [] as unknown[],
  packs: [] as { tenantId: string; units: number; source: string; createdBy?: string | null }[],
}));

vi.mock("next/navigation", () => ({
  notFound: () => { throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }); },
  redirect: (url: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url}` }); },
  usePathname: () => "/platform",
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
  headers: async () => new Headers(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock("@/lib/auth", () => ({ getAuthState: async () => h.auth, logout: async () => {} }));
vi.mock("@/lib/security/rate-limit", () => ({
  hashKey: (p: string, v: string) => `${p}:${v}`,
  hit: async (key: string, limit: number, windowMs: number, now: number) => {
    const k = `${key}@${Math.floor(now / windowMs)}`;
    const n = (h.windows.get(k) ?? 0) + 1;
    h.windows.set(k, n);
    return { ok: n <= limit, retryAfterS: 0 };
  },
}));
vi.mock("@/lib/retention", () => ({ retentionDays: () => 90, legalHoldMaskDays: () => 365, outboxRetentionDays: () => 30, salesLeadRetentionDays: () => 365 }));
vi.mock("@/lib/demo/business", () => ({
  deleteDemoBusiness: async (id: string) => {
    if (!h.demo.has(id)) return { ok: false, error: "not_demo" };
    h.deleted.push(id);
    return { ok: true };
  },
}));

const NOW = new Date("2026-11-23T12:00:00Z");
const base = { members: 2, connectedChannels: 1, aiMonthlyTokenCap: 100_000, aiMonthlyUia: 0, createdAt: "2026-09-01T00:00:00Z" } as const;
const TENANTS: TenantOverview[] = [
  { ...base, id: "t-a", name: "Panadería Uno", slug: "panaderia-uno", plan: "pro", status: "active", conversationsThisMonth: 12, aiTokensThisMonth: 42_000 },
  { ...base, id: "t-b", name: "Taller Dos", slug: "taller-dos", plan: "free", status: "suspended", conversationsThisMonth: 0, aiTokensThisMonth: 0 },
  { ...base, id: "t-c", name: "Café Lleno", slug: "cafe-lleno", plan: "free", status: "active", conversationsThisMonth: 4, aiTokensThisMonth: 100_000 },
  { ...base, id: "t-d", name: "Demo Moda", slug: "demo-abc", plan: "free", status: "active", conversationsThisMonth: 1, aiTokensThisMonth: 85_000, createdAt: "2026-11-22T00:00:00Z" },
];
const STATS: PlatformStats = {
  tenants: { total: 4, active: 3, suspended: 1, deleted: 0, free: 3, basic: 0, pro: 1, business: 0 },
  byDay: [{ day: "2026-11-22", count: 3 }, { day: "2026-11-23", count: 5 }],
  waiting: 4, urgent: 1, urgentTenants: 1, oldestUrgentAt: "2026-11-23T11:35:00Z",
  channels: [{ channel: "telegram", status: "connected", count: 3 }, { channel: "whatsapp", status: "error", count: 1 }],
  channelErrors: [{ tenantId: "t-a", channel: "whatsapp" }],
  aiInputTokens: 2_000_000, aiOutputTokens: 400_000, legalHolds: 1, legalHoldTenants: 1,
  activity: [{ tenantId: "t-a", lastMessageAt: "2026-11-23T11:57:00Z" }, { tenantId: "t-c", lastMessageAt: "2026-10-01T00:00:00Z" }],
};

const MODEL_ROW = (model: string, requests: number, inputTokens: number, cacheWriteTokens: number, cacheReadTokens: number, outputTokens: number) =>
  ({ model, requests, inputTokens, cacheWriteTokens, cacheReadTokens, outputTokens });
/** Usage of the current month (NOW): t-a has its own rows; the platform-wide read adds a second business's. */
function usageFor(months: number, tenantId?: string): AiUsageMonth[] {
  const periods = usageMonths(new Date("2026-11-23T12:00:00Z"), months);
  return periods.map((period, i): AiUsageMonth => {
    const last = i === periods.length - 1;
    if (tenantId && tenantId !== "t-a") return { period, total: { requests: 0, inputTokens: 0, outputTokens: 0 }, models: [] }; // other businesses: nothing
    if (!last) return { period, total: { requests: 10, inputTokens: 1_000_000, outputTokens: 200_000 }, models: [] }; // before the model was recorded
    const mine = [MODEL_ROW("claude-haiku-5-5", 20, 600_000, 100_000, 300_000, 100_000)];
    const all = [...mine, MODEL_ROW("claude-sonnet-5-5", 5, 100_000, 0, 50_000, 20_000), MODEL_ROW("gpt-4o-mini", 1, 1000, 0, 0, 100)];
    const models = tenantId ? mine : all;
    const sum = (k: "requests" | "inputTokens" | "cacheWriteTokens" | "cacheReadTokens" | "outputTokens") => models.reduce((n, m) => n + m[k], 0);
    // total input counts the cache too; 10 extra requests / 1000 tokens are "without breakdown".
    return { period, total: { requests: sum("requests") + 10, inputTokens: sum("inputTokens") + sum("cacheWriteTokens") + sum("cacheReadTokens") + 1000, outputTokens: sum("outputTokens") + 500 }, models };
  });
}
const LEADS: SalesLead[] = [
  { id: "l-1", name: "Ana Pérez", company: "Ferretería Norte", email: "ana@example.test", phone: "+52 55 1234 5678", companySize: "mid", plan: "pro", message: "WhatsApp y correo", locale: "es", status: "new", createdAt: "2026-11-28T10:00:00Z", updatedAt: "2026-11-28T10:00:00Z" },
  { id: "l-2", name: "Beto Ruiz", company: "", email: "beto@example.test", phone: "", companySize: "", plan: "", message: "Solo pregunto", locale: "es", status: "contacted", createdAt: "2026-11-27T10:00:00Z", updatedAt: "2026-11-27T10:00:00Z" },
  { id: "l-3", name: "Cleo Sol", company: "Sol SA", email: "cleo@example.test", phone: "", companySize: "large", plan: "business", message: "Equipo grande", locale: "es", status: "new", createdAt: "2026-11-26T10:00:00Z", updatedAt: "2026-11-26T10:00:00Z" },
];

vi.mock("@/lib/data", () => ({
  getData: () => ({
    backend: "supabase",
    platformAdmins: {
      isPlatformAdmin: async (u: string) => { h.calls.push(`isPlatformAdmin:${u}`); return h.admins.has(u); },
      list: async () => { h.calls.push("platform.admins"); return [
        { userId: "u-platform", name: "Carla", email: "carla@example.test", since: "2026-11-19T00:00:00Z" },
        { userId: "u-other", name: "Otro", email: "otro@example.test", since: null },
      ]; },
    },
    tenants: {
      listAll: async () => { h.calls.push("listAll"); const list = h.tenantList ?? TENANTS; return { items: list, total: list.length, period: "2026-11-01" }; },
      get: async (id: string) => { const t = TENANTS.find((x) => x.id === id); return t ? { ...t } : null; },
    },
    members: {
      list: async () => [
        { userId: "o", tenantId: "t-a", role: "owner", name: "Dueña", email: "duena@example.test" },
        { userId: "g", tenantId: "t-a", role: "agent", name: "Agente", email: "agente-secreto@example.test" },
      ],
    },
    platform: {
      stats: async () => { h.calls.push("platform.stats"); return STATS; },
      demoTenantIds: async () => { h.calls.push("platform.demo"); return [...h.demo]; },
      aiReservedToday: async () => { h.calls.push("platform.ai"); return 2_050_000; },
      legalHolds: async () => { h.calls.push("platform.holds"); return [{ tenantId: "t-a", conversationId: "c-1", channel: "whatsapp", reason: "safety", createdAt: "2026-10-13T00:00:00Z" }]; },
      audit: async () => { h.calls.push("platform.audit"); return [
        { tenantId: "t-a", actor: "u-platform", action: "platform.tenant.ai_cap", detail: "2000000>3000000 season", createdAt: "2026-11-20T18:02:00Z" },
        { tenantId: "t-a", actor: "meta-deletion", action: "privacy.meta_deletion_request", detail: "code", createdAt: "2026-11-22T10:00:00Z" },
        { tenantId: null, actor: "u-platform", action: "platform.view", detail: "", createdAt: "2026-11-22T09:00:00Z" },
      ]; },
      updateTenant: async (id: string, patch: PlatformTenantPatch) => {
        h.calls.push("platform.update");
        const t = TENANTS.find((x) => x.id === id);
        if (!t) return null;
        h.updates.push({ id, patch });
        return { ...t, ...patch };
      },
      liftLegalHold: async (...a: unknown[]) => { h.calls.push("platform.lift"); h.lifts.push(a); return a[1] === "c-1"; },
      aiUsage: async (q: { tenantId?: string; months?: number } = {}) => {
        h.calls.push("platform.aiUsage"); h.aiArgs.push({ tenantId: q.tenantId, months: q.months });
        if (h.aiFails) throw new Error("relation does not exist");
        return usageFor(q.months ?? 6, q.tenantId);
      },
      modelPrices: async () => { h.calls.push("platform.modelPrices"); if (h.aiFails) throw new Error("relation does not exist"); return DEFAULT_MODEL_PRICES.map((p) => ({ ...p, updatedAt: "2026-11-30T12:00:00Z" })); },
      setModelPrice: async (price: ModelPrice, by: string) => { h.calls.push("platform.setModelPrice"); h.priceWrites.push({ price, by }); },
    },
    audit: { log: async (tenantId: string, actor: string, action: string, detail = "") => { h.audit.push({ tenantId, actor, action, detail }); } },
    usage: {
      uia: async (tenantId: string) => {
        h.calls.push(`usage.uia:${tenantId}`);
        const packBalance = h.packs.filter((k) => k.tenantId === tenantId).reduce((n, k) => n + k.units, 0);
        return { allowance: 12_000, used: 9_000, packBalance, remaining: 3_000 + packBalance };
      },
      uiaPacks: async (tenantId: string) => h.packs.filter((k) => k.tenantId === tenantId).map((k, i) => ({ id: `k${i}`, units: k.units, source: k.source, createdAt: "2026-11-23T10:00:00Z" })),
      addUiaPack: async (tenantId: string, p: { units: number; source: string; createdBy?: string | null }) => { h.calls.push("usage.addUiaPack"); h.packs.push({ tenantId, ...p }); return { added: true }; },
    },
    billing: { get: async () => null, listSubscribed: async () => [] },
    salesLeads: {
      list: async (q: { status?: string; plan?: string } = {}) => { h.calls.push("platform.leads"); h.leadQueries.push(q); return LEADS.filter((l) => (!q.status || l.status === q.status) && (q.plan === undefined || l.plan === q.plan)); },
      countNew: async () => { h.calls.push("platform.leads.count"); return 1; },
      setStatus: async (id: string, status: string) => { h.calls.push(`platform.leads.status:${id}:${status}`); return id === "l-1"; },
      delete: async (id: string) => { h.calls.push(`platform.leads.delete:${id}`); return id === "l-1"; },
    },
  }),
}));

import {
  buildAlerts, changePlan, deleteDemoTenant, integrationStatus, isInactive, liftLegalHold, loadAuditLog, loadCompliance,
  grantUia, loadOverview, loadSales, loadSettings, loadTenantDetail, loadTenants, matchesFilter, parseFilter, parsePlan, projectMonth, reactivateTenant, setAiCap, setModelPrice,
  suspendTenant, setLeadStatus, deleteLead, type TenantRow,
} from "@/lib/platform/console";
import { actorLabel, describeEvent } from "@/lib/platform/format";
import { makeT } from "@/lib/i18n";
import { consoleDict } from "@/lib/platform/console-dict";
import OverviewPage from "@/app/(platform)/platform/page";
import TenantPage from "@/app/(platform)/platform/tenants/[id]/page";
import CompliancePage from "@/app/(platform)/platform/compliance/page";
import AuditPage from "@/app/(platform)/platform/audit/page";
import SettingsPage from "@/app/(platform)/platform/settings/page";
import SalesPage from "@/app/(platform)/platform/sales/page";
import TenantsPage from "@/app/(platform)/platform/tenants/page";
import { grantUiaAction, setModelPriceAction } from "@/app/(platform)/platform/actions";

const session = (userId: string, role: "owner" | "admin" | "agent"): AuthState => ({
  status: "ok", session: { userId, tenantId: "t-a", role, name: "Persona", email: `${userId}@example.test`, tenants: [{ id: "t-a", name: "Panadería Uno", role }] },
});
const html = (el: unknown) => renderToStaticMarkup(el as ReactElement);
const rejection = async (p: Promise<unknown>) => p.then(() => { throw new Error("expected a rejection"); }, (e: { digest?: string }) => e.digest);
const t = makeT(consoleDict, "es");

beforeEach(() => {
  h.auth = { status: "anonymous" };
  h.admins = new Set(["u-platform"]);
  h.calls = []; h.audit = []; h.updates = []; h.lifts = []; h.windows = new Map(); h.demo = new Set(["t-d"]); h.deleted = [];
  h.tenantList = null; h.aiArgs = []; h.priceWrites = []; h.aiFails = false; h.leadQueries = []; h.packs = [];
});

describe("access (cross-tenant negative)", () => {
  const everything = () => [
    loadOverview({}, NOW), loadTenants({}, NOW), loadTenantDetail("t-a", NOW), loadCompliance(NOW), loadAuditLog(NOW), loadSettings(NOW, {}),
    suspendTenant("t-a", "payment", "panaderia-uno"), reactivateTenant("t-b"), changePlan("t-a", "business", "upgrade"),
    setAiCap("t-a", 5, "season"), grantUia("t-a", 4000, "courtesy"), deleteDemoTenant("t-d", "demo-abc"), liftLegalHold("t-a", "c-1", "resolved"),
    loadSales(), loadSales("new", "pro"), setLeadStatus("l-1", "contacted"), deleteLead("l-1"),
    setModelPrice({ model: "claude-haiku-5-5", label: "x", input: 1, cacheWrite: 1, cacheRead: 1, output: 1 }),
    loadTenants({ plan: "pro" }, NOW), setModelPriceAction({ model: "claude-haiku-5-5", label: "x", input: 1, cacheWrite: 1, cacheRead: 1, output: 1 }),
  ];
  for (const role of ["owner", "admin", "agent"] as const) {
    it(`a tenant ${role} gets a 404 everywhere and nothing cross-tenant runs`, async () => {
      h.auth = session(`u-${role}`, role);
      for (const p of everything()) expect(await rejection(p)).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
      expect(h.calls.filter((c) => c.startsWith("platform.") || c === "listAll")).toEqual([]);
      expect(h.audit).toEqual([]);
      expect(h.updates).toEqual([]);
      expect(h.priceWrites).toEqual([]);
      expect(h.packs).toEqual([]); // no UIA granted
      expect(h.aiArgs).toEqual([]); // no AI usage read (cross-tenant) before the admin check
    });
  }
  it("anonymous visitors too", async () => {
    for (const p of everything()) expect(await rejection(p)).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(h.calls.filter((c) => c.startsWith("platform."))).toEqual([]);
  });
});

describe("actions (platform admin)", () => {
  beforeEach(() => { h.auth = session("u-platform", "agent"); });

  it("suspend needs a known reason and the typed short address; audited with the code only", async () => {
    expect(await suspendTenant("t-a", "because I said", "panaderia-uno")).toEqual({ ok: false, error: "invalid" });
    expect(await suspendTenant("t-a", "payment", "panaderia")).toEqual({ ok: false, error: "confirm" });
    expect(h.updates).toEqual([]);
    expect(await suspendTenant("t-a", "payment", "  PANADERIA-UNO ")).toMatchObject({ ok: true });
    expect(h.updates).toEqual([{ id: "t-a", patch: { status: "suspended" } }]);
    expect(h.audit).toEqual([{ tenantId: "t-a", actor: "u-platform", action: "platform.tenant.suspended", detail: "payment" }]);
    expect(await suspendTenant("nope", "payment", "x")).toEqual({ ok: false, error: "not_found" });
  });

  it("reactivate, plan and AI cap are audited as codes (before>after reason)", async () => {
    expect(await reactivateTenant("t-b")).toMatchObject({ ok: true });
    expect(await changePlan("t-a", "gold", "upgrade")).toEqual({ ok: false, error: "invalid" });
    expect(await changePlan("t-a", "business", "upgrade")).toMatchObject({ ok: true });
    expect(await setAiCap("t-a", -5, "season")).toEqual({ ok: false, error: "invalid" });
    expect(await setAiCap("t-a", 3_000_000, "season")).toMatchObject({ ok: true });
    expect(h.audit.map((a) => [a.action, a.detail])).toEqual([
      ["platform.tenant.reactivated", ""], ["platform.tenant.plan", "pro>business upgrade"], ["platform.tenant.ai_cap", "100000>3000000 season"],
    ]);
  });

  it("gift UIA: whole units 1..40,000 and a known reason, only to an existing business; a pack of THAT business, audited as codes", async () => {
    for (const bad of [0, -1, 1.5, 40_001, Number.NaN]) expect(await grantUia("t-a", bad, "courtesy"), String(bad)).toEqual({ ok: false, error: "invalid" });
    expect(await grantUia("t-a", 4000, "because")).toEqual({ ok: false, error: "invalid" });
    expect(await grantUia("nope", 4000, "courtesy")).toEqual({ ok: false, error: "not_found" });
    expect(h.packs).toEqual([]);
    expect(await grantUia("t-a", 4000, "courtesy")).toEqual({ ok: true });
    expect(h.packs).toEqual([{ tenantId: "t-a", units: 4000, source: "grant", createdBy: "u-platform" }]);
    expect(h.audit).toEqual([{ tenantId: "t-a", actor: "u-platform", action: "platform.tenant.uia_grant", detail: "4000 courtesy" }]);
    const t = makeT(consoleDict, "es");
    expect(describeEvent("platform.tenant.uia_grant", "4000 courtesy", t)).toMatch(/^Regaló UIA · 4(\.0)?\s?k UIA · /);
    expect(await grantUiaAction({ tenantId: "t-b", units: "4000", reason: "courtesy" })).toEqual({ ok: false, error: "invalid" }); // zod: a number
    expect(await grantUiaAction({ tenantId: "t-b", units: 100, reason: "season" })).toEqual({ ok: true });
    expect(h.packs.map((k) => k.tenantId)).toEqual(["t-a", "t-b"]);
  });

  it("delete demo: only demos, with the typed address", async () => {
    expect(await deleteDemoTenant("t-d", "wrong")).toEqual({ ok: false, error: "confirm" });
    expect(await deleteDemoTenant("t-a", "panaderia-uno")).toEqual({ ok: false, error: "not_demo" });
    expect(await deleteDemoTenant("t-d", "demo-abc")).toEqual({ ok: true });
    expect(h.deleted).toEqual(["t-d"]);
  });

  it("lifting a legal hold needs a reason code and passes the admin as actor", async () => {
    expect(await liftLegalHold("t-a", "c-1", "whatever")).toEqual({ ok: false, error: "invalid" });
    expect(await liftLegalHold("t-a", "c-1", "resolved")).toEqual({ ok: true });
    expect(h.lifts).toEqual([["t-a", "c-1", "u-platform", "resolved"]]);
    expect(await liftLegalHold("t-a", "c-9", "resolved")).toEqual({ ok: false, error: "not_found" });
  });

  it("model prices: validated, audited with the model code only, rate limited like the other actions", async () => {
    const ok = { model: "claude-haiku-5-5", label: "Claude Haiku 5.5", input: 0.12, cacheWrite: 0.15, cacheRead: 0.012, output: 0.6 };
    expect(await setModelPrice({ ...ok, model: "Bad Model" })).toEqual({ ok: false, error: "invalid" });
    expect(await setModelPrice({ ...ok, input: -1 })).toEqual({ ok: false, error: "invalid" });
    expect(await setModelPrice({ ...ok, output: 1000.5 })).toEqual({ ok: false, error: "invalid" });
    expect(await setModelPrice({ ...ok, cacheRead: 0.00001 })).toEqual({ ok: false, error: "invalid" });
    expect(await setModelPrice({ ...ok, input: Number.NaN })).toEqual({ ok: false, error: "invalid" });
    expect(h.priceWrites).toEqual([]);
    expect(h.audit).toEqual([]);
    expect(await setModelPrice(ok)).toEqual({ ok: true });
    expect(h.priceWrites).toEqual([{ price: { model: "claude-haiku-5-5", label: "Claude Haiku 5.5", inputPerMtok: 0.12, cacheWritePerMtok: 0.15, cacheReadPerMtok: 0.012, outputPerMtok: 0.6 }, by: "u-platform" }]);
    expect(h.audit).toEqual([{ tenantId: "system", actor: "u-platform", action: "platform.price.updated",
      detail: "model=claude-haiku-5-5;input=0.1->0.12;cache_write=0.125->0.15;cache_read=0.01->0.012;output=0.5->0.6" }]);
    expect(JSON.stringify(h.audit)).not.toMatch(/Claude Haiku 5\.5/); // codes and numbers only: never the label
    // only changed fields: same prices again (label edited) -> just the model
    h.audit = [];
    expect(await setModelPrice({ ...ok, input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5, label: "Otro nombre" })).toEqual({ ok: true });
    expect(h.audit.map((a) => a.detail)).toEqual(["model=claude-haiku-5-5"]);
    expect(await setModelPrice({ ...ok, model: "claude-sonnet-5-5", input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 12 })).toEqual({ ok: true });
    expect(await setModelPrice({ ...ok, model: "brand-new-model", input: 1, cacheWrite: 2, cacheRead: 3, output: 4 })).toEqual({ ok: true });
    expect(h.audit.map((a) => a.detail).slice(1)).toEqual(["model=claude-sonnet-5-5;output=10->12", "model=brand-new-model;new;input=1;cache_write=2;cache_read=3;output=4"]);
    h.audit = []; h.priceWrites = [];
    expect(await setModelPrice({ ...ok })).toEqual({ ok: true }); // restore the state the next lines expect
    // The server action validates with zod before anything runs and answers without leaking the record.
    expect(await setModelPriceAction({ ...ok, model: "NOPE" })).toEqual({ ok: false, error: "invalid" });
    expect(await setModelPriceAction({ ...ok, input: 5000 })).toEqual({ ok: false, error: "invalid" });
    expect(await setModelPriceAction({ ...ok, extra: 1, input: "x" })).toEqual({ ok: false, error: "invalid" });
    expect(await setModelPriceAction({ ...ok, model: "claude-opus-5-5", label: "Opus" })).toEqual({ ok: true });
    expect(h.priceWrites.map((w) => w.price.model)).toEqual(["claude-haiku-5-5", "claude-opus-5-5"]);
  });

  it("is rate limited per admin (60 per hour)", async () => {
    for (let i = 0; i < 60; i++) await reactivateTenant("t-b");
    expect(await reactivateTenant("t-b")).toEqual({ ok: false, error: "rate_limited" });
  });
});

describe("loaders and pages (platform admin)", () => {
  beforeEach(() => { h.auth = session("u-platform", "owner"); });

  it("overview: KPIs, alerts and cost; counts only", async () => {
    const v = await loadOverview({ days: "30" }, NOW);
    expect(v.days).toBe(30);
    expect(v.activeTenants).toBe(2); // the demo and the suspended one do not count
    expect(v.demoTenants).toBe(1);
    expect(v.conversations).toBe(8);
    expect(v.aiTodayTokens).toBe(2_050_000);
    // haiku 600k in + 100k cache write + 300k cache read + 100k out; sonnet 100k in + 50k cache read + 20k out; gpt-4o-mini
    // (no price: haiku's, estimated) 1k in + 100 out; "without breakdown": 1000 in + 500 out at haiku's price.
    const haiku = (600_000 * 0.1 + 100_000 * 0.125 + 300_000 * 0.01 + 100_000 * 0.5) / 1e6;
    const sonnet = (100_000 * 2 + 50_000 * 0.1 + 20_000 * 10) / 1e6;
    const gpt = (1000 * 0.1 + 100 * 0.5) / 1e6;
    const rest = (1000 * 0.1 + 500 * 0.5) / 1e6;
    expect(v.costMonth).toBeCloseTo(haiku + sonnet + gpt + rest, 8);
    expect(v.ai?.current.rows.map((r) => [r.model, r.estimated, r.unattributed])).toEqual([
      ["claude-haiku-5-5", false, false], ["claude-sonnet-5-5", false, false], ["gpt-4o-mini", true, false], ["", true, true],
    ]);
    expect(v.ai?.months).toHaveLength(6);
    expect(v.ai?.forecast.lowData).toBe(false); // 5 completed months with data
    expect(v.costProjection).toBeCloseTo(v.ai!.forecast.close, 10);
    expect(h.aiArgs).toEqual([{ tenantId: undefined, months: 6 }]);
    expect(v.alerts.map((a) => [a.kind, a.tenantId])).toEqual([["channel_error", "t-a"], ["cap_reached", "t-c"], ["near_cap", "t-d"], ["inactive", "t-c"]]);
    const page = html(await OverviewPage({ searchParams: Promise.resolve({}) }));
    expect(page).toContain("Resumen de la plataforma");
    expect(page).toContain("WhatsApp con error");
    expect(page).toContain("Llegó a su tope de IA (100%)");
    expect(page).toContain('href="/platform/tenants/t-a"');
    expect(page).toContain("Por privacidad");
    // AI and costs section: per model, 6 months, forecast, fixed note; accessible tables (caption + header scopes).
    expect(page).toContain("IA y costos");
    expect(page).toContain("Claude Haiku 5.5");
    expect(page).toContain("Claude Sonnet 5.5");
    expect(page).toContain("Sin desglose por modelo");
    expect(page).toContain("estimado");
    expect(page).toContain("Cierre estimado de este mes");
    expect(page).toContain("Precios de lista de Anthropic");
    expect(page).toContain("“Estimado” significa"); // some rows are estimated here
    expect(page).toContain("30 nov 2026"); // newest updated_at of the price table, not a hard-coded date
    expect(page).toContain("Junio de 2026"); // month names: first letter only, no "De"
    expect(page).not.toContain("De 2026");
    expect(page).not.toContain("capitalize");
    expect(page).toContain("<caption");
    expect(page).toContain('scope="col"');
    expect(page).toContain('scope="row"');
    // Money is formatted as USD; no message text or customer data anywhere.
    expect(page).toMatch(/\$\d/);
    expect(page).not.toMatch(/@example\.test/);
  });

  it("overview with no per-model data (migration not applied yet): the section says so and the cost still shows", async () => {
    h.aiFails = true;
    const v = await loadOverview({}, NOW);
    expect(v.ai).toBeNull();
    expect(v.costMonth).toBeCloseTo(0.4, 5); // fallback: every token at the default price (2M in x 0.10 + 0.4M out x 0.50)
    const page = html(await OverviewPage({ searchParams: Promise.resolve({}) }));
    expect(page).toContain("No se pudieron leer los datos de IA por modelo");
  });

  it("overview forecast with few months says so instead of inventing a trend", async () => {
    const f = (await loadOverview({}, NOW)).ai!.forecast;
    expect(f.months).toHaveLength(3);
    // 1 completed month only: flat at the estimated close.
    const { forecast } = await import("@/lib/platform/ai-cost");
    const flat = forecast([{ period: "2026-10-01", cost: 3 }, { period: "2026-11-01", cost: 1 }], NOW);
    expect(flat.lowData).toBe(true);
    expect(flat.months.every((m) => m.low === flat.close && m.high === flat.close)).toBe(true);
  });

  it("the 'estimated' footnote shows only when some figure is estimated", async () => {
    const { AiCostsSection } = await import("@/app/(platform)/platform/ai-costs");
    const { buildPriceBook, priceMonth, forecast } = await import("@/lib/platform/ai-cost");
    const book = buildPriceBook([...DEFAULT_MODEL_PRICES], {});
    const mk = (models: AiUsageMonth["models"], total: AiUsageMonth["total"]) => {
      const months = ["2026-10-01", "2026-11-01"].map((period) => priceMonth({ period, total, models }, book));
      return { months, current: months[1], forecast: forecast(months.map((m) => ({ period: m.period, cost: m.cost })), NOW), defaultModel: "claude-haiku-5-5", defaultFromFallback: false, pricesUpdatedAt: "2026-11-30T12:00:00Z" };
    };
    const exact = html(AiCostsSection({ ai: mk([MODEL_ROW("claude-haiku-5-5", 2, 100, 0, 0, 10)], { requests: 2, inputTokens: 100, outputTokens: 10 }), locale: "es", t }));
    expect(exact).not.toContain("Estimado” significa");
    expect(exact).toContain("Precios de lista de Anthropic");
    const est = html(AiCostsSection({ ai: mk([], { requests: 2, inputTokens: 100, outputTokens: 10 }), locale: "es", t }));
    expect(est).toContain("Estimado” significa");
  });

  it("tenant filters", async () => {
    expect((await loadTenants({ filter: "suspended" }, NOW)).items.map((x) => x.id)).toEqual(["t-b"]);
    expect((await loadTenants({ filter: "demo" }, NOW)).items.map((x) => x.id)).toEqual(["t-d"]);
    expect((await loadTenants({ filter: "near_cap" }, NOW)).items.map((x) => x.id)).toEqual(["t-c", "t-d"]);
    expect((await loadTenants({ filter: "inactive" }, NOW)).items.map((x) => x.id)).toEqual(["t-c"]);
    const all = await loadTenants({ filter: "bogus" }, NOW);
    expect(all.filter).toBe("all");
    expect(all.counts).toMatchObject({ all: 4, active: 2, suspended: 1, demo: 1, inactive: 1, near_cap: 2 });
  });

  it("plan filter: valid plans only (anything else = all), combinable with status and search, with counts per plan", async () => {
    expect(parsePlan("pro")).toBe("pro");
    expect(parsePlan("gold")).toBe("all");
    expect(parsePlan(["free"])).toBe("all");
    expect(parsePlan(undefined)).toBe("all");
    expect((await loadTenants({ plan: "free" }, NOW)).items.map((x) => x.id)).toEqual(["t-b", "t-c", "t-d"]);
    expect((await loadTenants({ plan: "pro" }, NOW)).items.map((x) => x.id)).toEqual(["t-a"]);
    expect((await loadTenants({ plan: "business" }, NOW)).total).toBe(0);
    expect((await loadTenants({ plan: "<script>" }, NOW)).plan).toBe("all");
    // plan + status
    expect((await loadTenants({ plan: "free", filter: "active" }, NOW)).items.map((x) => x.id)).toEqual(["t-c"]);
    expect((await loadTenants({ plan: "free", filter: "suspended" }, NOW)).items.map((x) => x.id)).toEqual(["t-b"]);
    // plan + search
    expect((await loadTenants({ plan: "free", q: "taller" }, NOW)).items.map((x) => x.id)).toEqual(["t-b"]);
    expect((await loadTenants({ plan: "pro", q: "taller" }, NOW)).items).toEqual([]);
    // counts per plan honour the status filter and the search; status counts honour the plan
    const v = await loadTenants({ filter: "suspended" }, NOW);
    expect(v.planCounts).toEqual({ all: 1, free: 1, basic: 0, pro: 0, business: 0 });
    expect((await loadTenants({}, NOW)).planCounts).toEqual({ all: 4, free: 3, basic: 0, pro: 1, business: 0 });
    expect((await loadTenants({ plan: "pro" }, NOW)).counts).toMatchObject({ all: 1, suspended: 0 });
  });

  it("plan filter survives search, status filter and pagination in the page links", async () => {
    h.tenantList = Array.from({ length: 30 }, (_, i) => ({ ...TENANTS[2], id: `f-${i}`, name: `Libre ${String(i).padStart(2, "0")}`, slug: `libre-${i}`, plan: "free" as const, aiTokensThisMonth: 0 }));
    const v = await loadTenants({ plan: "free", filter: "active", q: "libre", page: "1" }, NOW);
    expect(v.pages).toBe(2);
    const page = html(await TenantsPage({ searchParams: Promise.resolve({ plan: "free", filter: "active", q: "libre" }) }));
    expect(page).toContain("/platform/tenants?q=libre&amp;filter=active&amp;plan=free&amp;page=2"); // next page keeps all three
    expect(page).toContain('name="plan" value="free"'); // the search form keeps the plan
    expect(page).toContain('aria-label="Plan"');
    const plain = html(await TenantsPage({ searchParams: Promise.resolve({ plan: "nope" }) }));
    expect(plain).toContain("Todos los planes");
    expect(plain).not.toContain('name="plan"');
  });

  it("tenant detail: owner contact only, no other member's email; unknown id is a 404", async () => {
    const page = html(await TenantPage({ params: Promise.resolve({ id: "t-a" }) }));
    expect(page).toContain("Panadería Uno");
    expect(page).toContain("duena@example.test");
    expect(page).not.toContain("agente-secreto@example.test");
    expect(page).toContain("Cambió el tope de IA · 2M → 3M · Temporada alta");
    expect(page).toContain("Suspender");
    expect(page).toContain("Regalar UIA");
    expect(page).toContain("9,000 de 12,000 del plan · paquetes 0 · quedan 3,000");
    expect(h.calls).toContain("usage.uia:t-a");
    expect(h.calls.filter((c) => c.startsWith("usage.uia:") && c !== "usage.uia:t-a")).toEqual([]); // only this business
    // This business's own AI by model: only t-a's rows were read (never the platform-wide ones).
    expect(h.aiArgs).toEqual([{ tenantId: "t-a", months: 1 }]);
    expect(page).toContain("IA de este mes por modelo");
    expect(page).toContain("Claude Haiku 5.5");
    expect(page).not.toContain("Claude Sonnet 5.5"); // belongs to another business in the platform-wide totals
    expect(page).not.toContain("gpt-4o-mini");
    expect(await rejection(TenantPage({ params: Promise.resolve({ id: "nope" }) }))).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("sales contacts: listed for the platform admin; status and delete are audited with codes only", async () => {
    const page = html(await SalesPage({ searchParams: Promise.resolve({}) }));
    expect(page).toContain("Contactos de ventas");
    expect(page).toContain("Ana Pérez");
    expect(page).toContain('href="mailto:ana@example.test"');
    expect(page).toContain("1 sin atender");
    expect(await setLeadStatus("l-1", "contacted")).toEqual({ ok: true });
    expect(await setLeadStatus("l-1", "lost")).toEqual({ ok: false, error: "invalid" });
    expect(await deleteLead("nope")).toEqual({ ok: false, error: "not_found" });
    expect(await deleteLead("l-1")).toEqual({ ok: true });
    const rows = h.audit.filter((a) => a.action.startsWith("platform.lead."));
    expect(rows.map((a) => [a.action, a.detail])).toEqual([["platform.lead.status", "contacted"], ["platform.lead.deleted", ""]]);
    expect(JSON.stringify(rows)).not.toMatch(/Ana|ana@|1234/); // no personal data in the log
  });

  it("tenant detail of another business never shows t-a's usage (cross-tenant negative)", async () => {
    const page = html(await TenantPage({ params: Promise.resolve({ id: "t-c" }) }));
    expect(h.aiArgs).toEqual([{ tenantId: "t-c", months: 1 }]);
    expect(page).toContain("Todavía no hay uso de IA este mes.");
    expect(page).not.toContain("Claude Haiku 5.5");
    const v = await loadTenantDetail("t-c", NOW);
    expect(v?.ai?.current.rows).toEqual([]);
    expect(v?.costMonth).toBe(0);
  });

  it("sales: plan of interest in its own column; filters by status and plan combine; unknown values mean all", async () => {
    const all = await loadSales();
    expect(all.leads.map((l) => l.id)).toEqual(["l-1", "l-2", "l-3"]);
    expect((await loadSales(undefined, "pro")).leads.map((l) => l.id)).toEqual(["l-1"]);
    expect(h.leadQueries.at(-1)).toEqual({ plan: "pro" }); // pushed into the query (before the 200-row cap), not filtered afterwards
    expect((await loadSales(undefined, "none")).leads.map((l) => l.id)).toEqual(["l-2"]); // no plan of interest
    expect(h.leadQueries.at(-1)).toEqual({ plan: "" });
    expect((await loadSales("new", "pro")).leads.map((l) => l.id)).toEqual(["l-1"]);
    expect(h.leadQueries.at(-1)).toEqual({ status: "new", plan: "pro" });
    expect((await loadSales("new", "business")).leads.map((l) => l.id)).toEqual(["l-3"]);
    expect((await loadSales("contacted", "pro")).leads).toEqual([]);
    expect((await loadSales("new")).leads.map((l) => l.id)).toEqual(["l-1", "l-3"]);
    expect((await loadSales("bogus", "gold")).leads).toHaveLength(3);
    const page = html(await SalesPage({ searchParams: Promise.resolve({}) }));
    expect(page).toContain("Plan de interés");
    expect(page).toContain("Sin definir"); // Beto asked no plan
    expect(page).toContain("Pro");
    expect(page).toContain("Mediana"); // company size stays in the person's cell
    expect(page).toContain('href="/platform/sales?plan=pro"');
    expect(page).toContain('href="/platform/sales?status=new"'); // status links keep no plan when none is chosen
    expect(page).toContain('href="/platform/sales?plan=none"');
    const empty = html(await SalesPage({ searchParams: Promise.resolve({ status: "closed", plan: "pro" }) }));
    expect(empty).toContain("No hay solicitudes con este filtro.");
    expect(empty).not.toContain("Todavía no hay solicitudes");
    const none = html(await SalesPage({ searchParams: Promise.resolve({ plan: "none" }) }));
    expect(none).toContain("Beto Ruiz");
    expect(none).not.toContain("Ana Pérez");
    const both = html(await SalesPage({ searchParams: Promise.resolve({ status: "new", plan: "business" }) }));
    expect(both).toContain("Cleo Sol");
    expect(both).not.toContain("Ana Pérez");
    expect(both).not.toContain("Beto Ruiz");
    expect(both).toContain('href="/platform/sales?status=contacted&amp;plan=business"'); // each filter keeps the other
    expect(both).toContain('href="/platform/sales?status=new"'); // "all plans" keeps the status
  });

  it("compliance and log pages", async () => {
    const c = html(await CompliancePage());
    expect(c).toContain("Solicitud de borrado desde Meta");
    expect(c).toMatch(/WhatsApp · seguridad · desde hace \d+ día\(s\)/); // days counted from the real date
    expect(c).toContain("Levantar…");
    const a = html(await AuditPage());
    expect(a).toContain("Cambió el tope de IA");
    expect(a).not.toContain("Entró a la consola"); // platform.view is hidden
  });

  it("settings: admins, AI, retention and integrations; never a secret value", async () => {
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-SECRET-123", META_APP_SECRET: "meta-SECRET-456", META_VERIFY_TOKEN: "verify-SECRET-789",
      PUBLIC_URL: "https://conversa.example", PLATFORM_DAILY_TOKEN_CAP: "4000000", AI_PRICE_INPUT_PER_MTOK: "0.2",
    };
    const v = await loadSettings(NOW, env);
    expect(v.admins.map((a) => a.userId)).toEqual(["u-platform", "u-other"]);
    expect(v.ai).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5", dailyCap: 4_000_000, reservedToday: 2_050_000, newTenantCap: 300_000, customPrices: true });
    expect(v.ai.prices).toEqual(DEFAULT_MODEL_PRICES.map((p) => ({ ...p, updatedAt: "2026-11-30T12:00:00Z" })));
    expect(v.ai.pricesUpdatedAt).toBe("2026-11-30T12:00:00.000Z");
    expect(v.ai).toMatchObject({ defaultModel: "claude-haiku-5-5", defaultFromFallback: false });
    expect(v.retention).toEqual({ conversations: 90, legalHoldMask: 365, outbox: 30 });
    expect(JSON.stringify(v)).not.toMatch(/SECRET/);
    for (const [k, val] of Object.entries(env)) vi.stubEnv(k, val);
    let page: string;
    try { page = html(await SettingsPage()); } finally { vi.unstubAllEnvs(); }
    expect(page).toContain("Anthropic (Claude)");
    expect(page).toContain("Precios de los modelos de IA");
    expect(page).toContain("Los costos de todos los meses se recalculan con los precios actuales.");
    expect(page).toContain("Los precios de los modelos de IA se editan aquí");
    expect(page).not.toContain("Solo lectura: los valores");
    expect(page).toContain("30 nov 2026");
    expect(page).toContain("claude-sonnet-5-5");
    expect(page).toContain("platform.claude.com/docs/en/about-claude/pricing");
    expect(page).toContain('<form');
    expect(page).toContain("Administradores de la plataforma");
    expect(page).toContain("carla@example.test");
    expect(page).toContain("(tú)");
    expect(page).toContain("insert into public.platform_admins");
    expect(page).toContain("Retención de datos");
    expect(page).toContain("Integraciones");
    for (const secret of [env.ANTHROPIC_API_KEY, env.META_APP_SECRET, env.META_VERIFY_TOKEN, "sk-ant"]) expect(page).not.toContain(secret);
  });
});

describe("pure helpers", () => {
  it("integration status: booleans only, unsigned webhooks and plain-http URLs are flagged", () => {
    const st = (env: Record<string, string>) => Object.fromEntries(integrationStatus(env).map((i) => [i.key, i.state]));
    expect(st({})).toMatchObject({ ai: "missing", meta: "missing", shopify: "missing", publicUrl: "missing", unsigned: "ok" });
    expect(st({ OPENAI_API_KEY: "x", META_APP_SECRET: "x", PUBLIC_URL: "http://x", ALLOW_UNSIGNED_WEBHOOKS: "1" }))
      .toMatchObject({ ai: "ok", meta: "missing", publicUrl: "warn", unsigned: "warn" });
    expect(st({ SHOPIFY_API_KEY: "k", SHOPIFY_API_SECRET: "s", META_APP_SECRET: "a", META_VERIFY_TOKEN: "b", PUBLIC_URL: "https://x" }))
      .toMatchObject({ shopify: "ok", meta: "ok", publicUrl: "ok" });
    expect(JSON.stringify(integrationStatus({ ANTHROPIC_API_KEY: "sk-ant-zzz" }))).not.toContain("zzz");
  });

  const row = (p: Partial<TenantRow>): TenantRow => ({ ...TENANTS[0], demo: false, lastActivityAt: null, aiPct: 0, ...p });
  it("inactive: 30 days without customer messages, or never and older than 30 days", () => {
    expect(isInactive(row({ lastActivityAt: "2026-10-20T00:00:00Z" }), NOW)).toBe(true);
    expect(isInactive(row({ lastActivityAt: "2026-11-01T00:00:00Z" }), NOW)).toBe(false);
    expect(isInactive(row({ createdAt: "2026-11-10T00:00:00Z" }), NOW)).toBe(false);
    expect(isInactive(row({ createdAt: "2026-09-10T00:00:00Z" }), NOW)).toBe(true);
  });
  it("filters and alerts", () => {
    expect(parseFilter("demo")).toBe("demo");
    expect(parseFilter("<script>")).toBe("all");
    expect(matchesFilter(row({ status: "deleted" }), "all", NOW)).toBe(false);
    expect(matchesFilter(row({ demo: true }), "active", NOW)).toBe(false);
    const alerts = buildAlerts([row({ id: "x", status: "suspended", aiPct: 100 })], { channelErrors: [{ tenantId: "x", channel: "telegram" }] }, NOW);
    expect(alerts.map((a) => a.kind)).toEqual(["channel_error"]); // a suspended business gets no cap alert
  });
  it("projection (the cost formulas themselves are tested in ai-cost.test.ts)", () => {
    expect(projectMonth(1, new Date("2026-11-16T00:00:00Z"))).toBeCloseTo(2, 5); // 15 of 30 days
  });
  it("audit lines are codes turned into words; actors have no names", () => {
    expect(describeEvent("platform.tenant.plan", "free>pro upgrade", t)).toBe("Cambió el plan · Gratis → Pro · Subió de plan");
    expect(describeEvent("platform.tenant.suspended", "payment", t)).toBe("Suspendió el negocio · Falta de pago");
    expect(describeEvent("platform.legal_hold.lifted", "c-1 no_risk", t)).toBe("Levantó una retención legal · No había riesgo real");
    expect(describeEvent("custom.thing", "", t)).toBe("custom.thing");
    expect(actorLabel("u-1", "platform.tenant.plan", "u-1", t)).toBe("Tú");
    expect(actorLabel("u-2", "platform.tenant.plan", "u-1", t)).toBe("Administrador");
    expect(actorLabel("u-3", "privacy.customer_deleted", "u-1", t)).toBe("Equipo del negocio");
    expect(actorLabel("meta-deletion", "privacy.meta_deletion_request", "u-1", t)).toBe("Meta");
  });
  it("every channel (and the simulator) has a name", () => {
    for (const ch of ["telegram", "whatsapp", "instagram", "messenger", "manychat", "simulator"]) expect(t(`ch.${ch}`)).not.toBe(`ch.${ch}`);
  });
  it("audit line of a price change is readable (old -> new) and never renders anything but codes and numbers", () => {
    expect(describeEvent("platform.price.updated", "claude-haiku-5-5", t)).toBe("Cambió los precios del modelo claude-haiku-5-5"); // legacy detail
    expect(describeEvent("platform.price.updated", "model=claude-sonnet-5-5;output=10->12", t)).toBe("Cambió los precios del modelo claude-sonnet-5-5 · salida 10 → 12");
    expect(describeEvent("platform.price.updated", "model=claude-sonnet-5-5;input=2->3;cache_read=0.1->0.2", makeT(consoleDict, "en")))
      .toBe("Changed the prices of model claude-sonnet-5-5 · input 2 → 3 · cache read 0.1 → 0.2");
    expect(describeEvent("platform.price.updated", "model=x-y;new;output=4", t)).toBe("Cambió los precios del modelo x-y · modelo nuevo · salida 4");
    expect(describeEvent("platform.price.updated", "model=x-y;output=<b>1</b>->2;evil=1->2", t)).toBe("Cambió los precios del modelo x-y");
    expect(describeEvent("platform.price.updated", "claude-haiku-5-5", makeT(consoleDict, "en"))).toBe("Changed the prices of model claude-haiku-5-5");
  });
  it("every Spanish key has an English one", () => {
    expect(Object.keys(consoleDict.en).sort()).toEqual(Object.keys(consoleDict.es).sort());
  });
});
