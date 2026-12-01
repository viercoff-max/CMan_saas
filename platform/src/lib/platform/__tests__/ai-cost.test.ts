// Phase A cost module: pure formulas (cost with cache, unknown models, "without breakdown" tokens, forecast with
// 0/1/2/3/6 months, growth clamping, money formatting).
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_PRICES } from "@/lib/data/rules";
import type { AiUsageMonth } from "@/lib/data/types";
import { buildPriceBook, costOf, fallbackPrice, forecast, formatUsd, priceMonth, projectMonth } from "../ai-cost";

const book = (env: Record<string, string | undefined> = {}) => buildPriceBook([...DEFAULT_MODEL_PRICES], env);
const HAIKU = { inputPerMtok: 0.1, cacheWritePerMtok: 0.125, cacheReadPerMtok: 0.01, outputPerMtok: 0.5 };
const month = (period: string, total: AiUsageMonth["total"], models: AiUsageMonth["models"] = []): AiUsageMonth => ({ period, total, models });
const m = (model: string, requests: number, inputTokens: number, cacheWriteTokens: number, cacheReadTokens: number, outputTokens: number) =>
  ({ model, requests, inputTokens, cacheWriteTokens, cacheReadTokens, outputTokens });

describe("costOf", () => {
  it("prices input, cache write, cache read and output separately", () => {
    // 1M of each at Haiku 5.5 prices: 0.10 + 0.125 + 0.01 + 0.50
    expect(costOf({ input: 1e6, cacheWrite: 1e6, cacheRead: 1e6, output: 1e6 }, HAIKU)).toBeCloseTo(0.735, 10);
    expect(costOf({ input: 600, cacheWrite: 100, cacheRead: 300, output: 50 }, HAIKU)).toBeCloseTo((600 * 0.1 + 100 * 0.125 + 300 * 0.01 + 50 * 0.5) / 1e6, 12);
  });
  it("ignores negative / NaN counts", () => {
    expect(costOf({ input: -5, cacheWrite: Number.NaN, cacheRead: 0, output: 1e6 }, HAIKU)).toBeCloseTo(0.5, 10);
  });
  it("cache reads are cheaper than plain input (the point of caching)", () => {
    const p = DEFAULT_MODEL_PRICES.find((x) => x.model === "claude-sonnet-5-5")!;
    expect(costOf({ input: 0, cacheWrite: 0, cacheRead: 1e6, output: 0 }, p)).toBeLessThan(costOf({ input: 1e6, cacheWrite: 0, cacheRead: 0, output: 0 }, p));
  });
});

describe("price book", () => {
  it("default model = ANTHROPIC_MODEL (normalised) or the engine default; its table price wins over AI_PRICE_*", () => {
    expect(book().defaultModel).toBe("claude-haiku-5-5");
    expect(book({ ANTHROPIC_MODEL: "Claude-Sonnet-5-5-20261101" }).defaultModel).toBe("claude-sonnet-5-5");
    const b = book({ AI_PRICE_INPUT_PER_MTOK: "99", AI_PRICE_OUTPUT_PER_MTOK: "99" });
    expect(b.defaultPrice).toMatchObject(HAIKU);
    expect(b.defaultFromFallback).toBe(false);
  });
  it("AI_PRICE_* is only the fallback when the table lacks the default model", () => {
    const b = buildPriceBook([], { AI_PRICE_INPUT_PER_MTOK: "2", AI_PRICE_OUTPUT_PER_MTOK: "8" });
    expect(b.defaultFromFallback).toBe(true);
    expect(b.defaultPrice).toEqual({ inputPerMtok: 2, cacheWritePerMtok: 2.5, cacheReadPerMtok: 0.2, outputPerMtok: 8 });
    expect(fallbackPrice({})).toMatchObject({ inputPerMtok: 0.1, outputPerMtok: 0.5 });
    expect(fallbackPrice({ AI_PRICE_INPUT_PER_MTOK: "abc", AI_PRICE_OUTPUT_PER_MTOK: "-1" })).toMatchObject({ inputPerMtok: 0.1, outputPerMtok: 0.5 });
  });
});

describe("priceMonth", () => {
  it("one row per model with its own price", () => {
    const r = priceMonth(month("2026-11-01", { requests: 3, inputTokens: 1_000_000 + 500_000, outputTokens: 100_000 }, [
      m("claude-haiku-5-5", 2, 1_000_000, 0, 0, 100_000), m("claude-sonnet-5-5", 1, 0, 0, 500_000, 0),
    ]), book());
    expect(r.rows.map((x) => [x.model, x.label, x.estimated, x.unattributed])).toEqual([
      ["claude-haiku-5-5", "Claude Haiku 5.5", false, false], ["claude-sonnet-5-5", "Claude Sonnet 5.5", false, false],
    ]);
    expect(r.rows[0].cost).toBeCloseTo(0.1 + 0.05, 10);
    expect(r.rows[1].cost).toBeCloseTo(0.05, 10); // 0.5M cache read at 0.10
    expect(r.cost).toBeCloseTo(0.2, 10);
    expect(r.estimated).toBe(false);
    expect(r.requests).toBe(3);
    expect(r.tokens).toEqual({ input: 1_000_000, cacheWrite: 0, cacheRead: 500_000, output: 100_000 });
  });
  it("a model without a price uses the default model's price and is marked estimated", () => {
    const r = priceMonth(month("2026-11-01", { requests: 1, inputTokens: 1_000_000, outputTokens: 0 }, [m("gpt-4o-mini", 1, 1_000_000, 0, 0, 0)]), book());
    expect(r.rows[0]).toMatchObject({ model: "gpt-4o-mini", label: "gpt-4o-mini", estimated: true });
    expect(r.rows[0].cost).toBeCloseTo(0.1, 10);
    expect(r.estimated).toBe(true);
  });
  it("tokens in ai_usage but in no model row are 'without breakdown': default price, all input as plain input, estimated", () => {
    const r = priceMonth(month("2026-09-01", { requests: 10, inputTokens: 2_000_000, outputTokens: 400_000 }), book());
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ unattributed: true, estimated: true, requests: 10, input: 2_000_000, output: 400_000, cacheRead: 0, cacheWrite: 0 });
    expect(r.cost).toBeCloseTo(0.2 + 0.2, 10);
  });
  it("without breakdown = total - sum by model, never negative (cache counts as input of the total)", () => {
    const r = priceMonth(month("2026-11-01", { requests: 5, inputTokens: 1000, outputTokens: 100 }, [m("claude-haiku-5-5", 3, 400, 100, 300, 60)]), book());
    const rest = r.rows.find((x) => x.unattributed)!;
    expect(rest).toMatchObject({ requests: 2, input: 200, output: 40 });
    const over = priceMonth(month("2026-11-01", { requests: 1, inputTokens: 10, outputTokens: 1 }, [m("claude-haiku-5-5", 3, 400, 100, 300, 60)]), book());
    expect(over.rows.some((x) => x.unattributed)).toBe(false); // sums exceed the total: nothing left, never negative
  });
  it("an empty month has no rows and costs nothing", () => {
    expect(priceMonth(month("2026-10-01", { requests: 0, inputTokens: 0, outputTokens: 0 }), book())).toMatchObject({ rows: [], cost: 0, estimated: false });
  });
});

describe("projectMonth", () => {
  it("keeps the straight-line projection from the elapsed days (UTC)", () => {
    expect(projectMonth(10, new Date("2026-11-16T00:00:00Z"))).toBeCloseTo(20, 6); // 15 days of 30
    expect(projectMonth(7, new Date("2026-11-01T00:00:00Z"))).toBe(7);
  });
});

describe("forecast", () => {
  const NOW = new Date("2026-11-16T00:00:00Z"); // 15 of 30 days elapsed: close = 2 x current
  const mk = (...costs: number[]) => costs.map((cost, i) => ({ period: `2026-${String(11 - (costs.length - 1 - i)).padStart(2, "0")}-01`, cost }));

  it("0 months of history: flat at the estimated close, low-data notice", () => {
    const f = forecast(mk(5), NOW);
    expect(f).toMatchObject({ close: 10, lowData: true, basisMonths: 0 });
    expect(f.months.map((x) => [x.period, x.low, x.high])).toEqual([["2026-12-01", 10, 10], ["2027-01-01", 10, 10], ["2027-02-01", 10, 10]]);
    expect(forecast([], NOW)).toMatchObject({ close: 0, lowData: true });
  });
  it("1 and 2 completed months: still flat (never invents a trend)", () => {
    for (const costs of [mk(4, 5), mk(2, 4, 5)]) {
      const f = forecast(costs, NOW);
      expect(f.lowData).toBe(true);
      expect(f.months.every((x) => x.low === 10 && x.high === 10)).toBe(true);
    }
  });
  it("months before the first month with any cost do not count", () => {
    expect(forecast(mk(0, 0, 0, 0, 3, 5), NOW)).toMatchObject({ lowData: true, basisMonths: 1 });
  });
  it("3 completed months: low/high from the lowest/highest month-to-month growth, compounded", () => {
    // completed: 10 -> 12 (+20%) -> 18 (+50%); current 5 -> close 10
    const f = forecast(mk(10, 12, 18, 5), NOW);
    expect(f).toMatchObject({ lowData: false, basisMonths: 3, close: 10 });
    expect(f.months[0].low).toBeCloseTo(12, 10);
    expect(f.months[0].high).toBeCloseTo(15, 10);
    expect(f.months[1].low).toBeCloseTo(14.4, 10);
    expect(f.months[2].high).toBeCloseTo(10 * 1.5 ** 3, 10);
    for (const x of f.months) expect(x.low).toBeLessThanOrEqual(x.high);
  });
  it("6 months: uses only the last 3 transitions", () => {
    // completed: 1, 100, 100, 100, 100, 110 -> last 3 transitions: 0%, 0%, +10% (the 1->100 jump is ignored)
    const f = forecast(mk(1, 100, 100, 100, 100, 110, 5), NOW);
    expect(f.basisMonths).toBe(6);
    expect(f.months[0].low).toBeCloseTo(10, 10);
    expect(f.months[0].high).toBeCloseTo(11, 10);
  });
  it("growth is clamped to -50%..+100% per month", () => {
    const up = forecast(mk(1, 10, 100, 5), NOW); // +900%, +900%
    expect(up.months[0].high).toBeCloseTo(20, 10);
    const down = forecast(mk(100, 5, 1, 5), NOW); // -95%, -80%
    expect(down.months[0].low).toBeCloseTo(5, 10);
  });
  it("a zero month in the trend skips that transition; too few valid transitions fall back to flat", () => {
    expect(forecast(mk(5, 0, 5, 5), NOW)).toMatchObject({ lowData: true }); // transitions: 5->0 ok (-100% clamped), 0->5 skipped => 1 valid
    expect(forecast(mk(5, 6, 0, 5), NOW)).toMatchObject({ lowData: false });
  });
  it("periods roll over the year", () => {
    const f = forecast([{ period: "2026-11-01", cost: 1 }], NOW);
    expect(f.months.map((x) => x.period)).toEqual(["2026-12-01", "2027-01-01", "2027-02-01"]);
  });
});

describe("formatUsd", () => {
  it("formats by language and keeps tiny amounts readable", () => {
    expect(formatUsd(1234.5, "en-US")).toBe("$1,234.50");
    expect(formatUsd(1234.5, "es-MX")).toBe("$1,234.50");
    expect(formatUsd(0, "en-US")).toBe("$0.00");
    expect(formatUsd(0.0042, "en-US")).toBe("$0.0042");
    expect(formatUsd(Number.NaN, "en-US")).toBe("$0.00");
  });
});
