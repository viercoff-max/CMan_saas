// The owner's dashboard cost equals the platform console's figure for the same business and month (one formula,
// lib/platform/ai-cost.ts), prices come from the price table, legacy tokens without a model are "estimated" at the
// default model's price, and another business's usage never leaks in. Real temp SQLite store.
import "@/lib/channels/__tests__/env-secrets";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getData } from "@/lib/data";
import { priceMonth, buildPriceBook } from "@/lib/platform/ai-cost";

vi.mock("@/lib/platform/admin", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform/admin")>()),
  requirePlatformAdmin: async () => ({ userId: "u-admin", name: "Admin", email: "a@example.test" }),
}));
import { loadTenantDetail } from "@/lib/platform/console";
import { loadOwnCost } from "../cost";

const newTenant = async (p: string) => getData().tenants.ensure(`${p}-${randomUUID()}`, p);

describe("owner dashboard cost = console cost", () => {
  let A: string, B: string;
  beforeEach(async () => { A = await newTenant("cost-a"); B = await newTenant("cost-b"); });

  it("same number for the same business and month, with cache, several models, a price-less model and legacy tokens", async () => {
    const d = getData();
    await d.usage.record(A, { inputTokens: 1_000_000, outputTokens: 200_000, model: "claude-sonnet-5-5", cacheReadTokens: 400_000, cacheWriteTokens: 100_000 });
    await d.usage.record(A, { inputTokens: 500_000, outputTokens: 50_000, model: "claude-haiku-5-5" });
    await d.usage.record(A, { inputTokens: 10_000, outputTokens: 1000, model: "some-new-model" }); // no price: estimated
    await d.usage.record(A, { inputTokens: 300_000, outputTokens: 30_000 }); // legacy: no model row
    const own = await loadOwnCost(A);
    const console_ = await loadTenantDetail(A, new Date());
    expect(console_?.costMonth).toBeGreaterThan(0);
    expect(own).toBeCloseTo(console_!.costMonth, 10);
    // hand-computed: sonnet (500k in, 100k cw, 400k cr, 200k out) + haiku + estimated rows at haiku's price
    const sonnet = (500_000 * 2 + 100_000 * 2.5 + 400_000 * 0.1 + 200_000 * 10) / 1e6;
    const haiku = (500_000 * 0.1 + 50_000 * 0.5) / 1e6;
    const extra = (10_000 * 0.1 + 1000 * 0.5 + 300_000 * 0.1 + 30_000 * 0.5) / 1e6;
    expect(own).toBeCloseTo(sonnet + haiku + extra, 10);
  });

  it("an edited price changes both figures the same way", async () => {
    const d = getData();
    await d.usage.record(A, { inputTokens: 1_000_000, outputTokens: 0, model: "claude-haiku-5-5" });
    const before = await loadOwnCost(A);
    await d.platform.setModelPrice({ model: "claude-haiku-5-5", label: "Claude Haiku 5.5", inputPerMtok: 0.2, cacheWritePerMtok: 0.25, cacheReadPerMtok: 0.02, outputPerMtok: 1 }, "u-admin");
    try {
      expect(await loadOwnCost(A)).toBeCloseTo(before * 2, 10);
      expect((await loadTenantDetail(A, new Date()))!.costMonth).toBeCloseTo(before * 2, 10);
    } finally {
      await d.platform.setModelPrice({ model: "claude-haiku-5-5", label: "Claude Haiku 5.5", inputPerMtok: 0.1, cacheWritePerMtok: 0.125, cacheReadPerMtok: 0.01, outputPerMtok: 0.5 }, "u-admin");
    }
  });

  it("cross-tenant negative: B's usage never counts for A (and A's never for B)", async () => {
    const d = getData();
    await d.usage.record(B, { inputTokens: 5_000_000, outputTokens: 1_000_000, model: "claude-opus-5-5" });
    expect(await loadOwnCost(A)).toBe(0);
    expect((await loadTenantDetail(A, new Date()))!.costMonth).toBe(0);
    await d.usage.record(A, { inputTokens: 1000, outputTokens: 10, model: "claude-haiku-5-5" });
    const priced = priceMonth({ period: "x", total: { requests: 1, inputTokens: 1000, outputTokens: 10 }, models: [{ model: "claude-haiku-5-5", requests: 1, inputTokens: 1000, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 10 }] }, buildPriceBook(await d.platform.modelPrices()));
    expect(await loadOwnCost(A)).toBeCloseTo(priced.cost, 12);
    expect(await loadOwnCost(B)).toBeGreaterThan(await loadOwnCost(A));
  });
});
