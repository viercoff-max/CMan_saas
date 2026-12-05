// "Plan y uso" math: the UIA meter (no UIA, ran out, packs, remaining never negative), the renewal date (1st of next
// month, UTC), the monthly conversation count, and the loader on the temp SQLite store (tenant-scoped).
import "@/lib/channels/__tests__/env-secrets";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getData } from "@/lib/data";
import { loadUsageSummary } from "../data";
import { countConversationsThisMonth, monthStart, renewalDate, uiaMeter } from "../usage";

describe("uiaMeter", () => {
  it("normal usage of the monthly UIA", () => {
    expect(uiaMeter({ allowance: 4000, used: 1000, packBalance: 0 })).toEqual({ used: 1000, cap: 4000, percent: 25, remaining: 3000, overCap: false, noCap: false, packBalance: 0 });
    expect(uiaMeter({ allowance: 3, used: 1, packBalance: 0 }).percent).toBe(33); // rounded down
  });
  it("Gratis (no UIA, no pack): no budget, 100%, remaining 0", () => {
    expect(uiaMeter({ allowance: 0, used: 0, packBalance: 0 })).toEqual({ used: 0, cap: 0, percent: 100, remaining: 0, overCap: false, noCap: true, packBalance: 0 });
  });
  it("monthly UIA used up: the pack keeps the assistant on; with no pack it is over", () => {
    expect(uiaMeter({ allowance: 4000, used: 4500, packBalance: 3500 })).toEqual({ used: 4500, cap: 4000, percent: 100, remaining: 3500, overCap: false, noCap: false, packBalance: 3500 });
    expect(uiaMeter({ allowance: 4000, used: 4000, packBalance: 0 })).toMatchObject({ percent: 100, remaining: 0, overCap: true });
    expect(uiaMeter({ allowance: 0, used: 0, packBalance: 200 })).toMatchObject({ noCap: false, remaining: 200, overCap: false });
  });
  it("garbage in -> safe numbers", () => {
    expect(uiaMeter({ allowance: -5, used: -1, packBalance: Number.NaN })).toMatchObject({ cap: 0, used: 0, remaining: 0, noCap: true });
    expect(uiaMeter({ allowance: "2000", used: "10", packBalance: null })).toMatchObject({ cap: 2000, used: 10, remaining: 1990 });
  });
});

describe("dates", () => {
  it("renews on the 1st of next month (UTC), also across the year end", () => {
    expect(renewalDate(new Date("2026-11-19T12:00:00Z")).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(renewalDate(new Date("2026-12-31T23:59:59Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    // 30 Nov 20:00 in Mexico City is already 1 Dec UTC: the UTC month decides.
    expect(renewalDate(new Date("2026-12-01T02:00:00Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(monthStart(new Date("2026-11-19T12:00:00Z")).toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });
  it("counts real-customer conversations of this UTC month only", () => {
    const now = new Date("2026-11-19T12:00:00Z");
    expect(countConversationsThisMonth([
      { channel: "telegram", lastMessageAt: "2026-11-01T00:00:00Z" },
      { channel: "whatsapp", lastMessageAt: "2026-11-30T23:59:59Z" },
      { channel: "simulator", lastMessageAt: "2026-11-10T00:00:00Z" },
      { channel: "telegram", lastMessageAt: "2026-10-31T23:59:59Z" },
      { channel: "telegram", lastMessageAt: "2026-12-01T00:00:00Z" },
      { channel: "telegram", lastMessageAt: "not a date" },
    ], now)).toBe(2);
  });
  it("seeded demo conversations do not count as real customers (P2-24)", () => {
    const now = new Date("2026-11-19T12:00:00Z");
    expect(countConversationsThisMonth([
      { channel: "telegram", externalId: "demo-andrea", lastMessageAt: "2026-11-10T00:00:00Z" },
      { channel: "telegram", externalId: "123", state: { demo: true }, lastMessageAt: "2026-11-10T00:00:00Z" },
      { channel: "telegram", externalId: "5215512345678", lastMessageAt: "2026-11-10T00:00:00Z" },
    ], now)).toBe(1);
  });
});

describe("loadUsageSummary (SQLite)", () => {
  it("reads the active tenant's plan, UIA and conversations only", async () => {
    const data = getData();
    const A = await data.tenants.ensure(`usa-${randomUUID()}`, "A"), B = await data.tenants.ensure(`usb-${randomUUID()}`, "B");
    await data.platform.updateTenant(A, { plan: "basic", aiMonthlyUia: 4000 });
    await data.platform.updateTenant(B, { plan: "basic", aiMonthlyUia: 4000 });
    const now = new Date();
    await data.usage.record(A, { inputTokens: 1000, outputTokens: 500, requests: 2 }, now);
    for (let i = 0; i < 5; i++) await data.usage.record(B, { inputTokens: 10, outputTokens: 0, requests: 1 }, now);
    await data.usage.addUiaPack(B, { units: 4000, source: "grant", ref: `g-${B}` }, now);
    await data.conversations.getOrCreate(A, "telegram", `a-${randomUUID()}`, "Cliente");
    await data.conversations.getOrCreate(A, "simulator", `sim-${randomUUID()}`, "Prueba");
    await data.conversations.getOrCreate(B, "telegram", `b-${randomUUID()}`, "Otro");

    const a = await loadUsageSummary(A, now);
    expect(a.plan).toBe("basic");
    expect(a.ai).toMatchObject({ used: 2, cap: 4000, remaining: 3998, packBalance: 0 });
    expect(a.conversations).toBe(1);
    expect(a.conversationsCapped).toBe(false);
    expect(a.renewsAt.getTime()).toBe(renewalDate(now).getTime());
    const b = await loadUsageSummary(B, now);
    expect(b.ai).toMatchObject({ used: 5, remaining: 3995 + 4000, packBalance: 4000 });
  });
  it("unknown tenant fails closed (cap 0)", async () => {
    const r = await loadUsageSummary(`nope-${randomUUID()}`);
    expect(r.ai).toMatchObject({ cap: 0, remaining: 0, noCap: true, packBalance: 0 });
  });
});
