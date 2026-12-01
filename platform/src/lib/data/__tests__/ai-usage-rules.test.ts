// Phase A pure rules: model key normalisation, cache split, price validation, month list, and the parity between the
// seeded price list in code (SQLite + fake) and the one in the Supabase migration.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DataValidationError } from "../errors";
import { usageMonths } from "../platform-rules";
import { DEFAULT_MODEL_PRICES, MODEL_RE, normalizeModel, splitInput, validateModelPrice } from "../rules";

describe("normalizeModel", () => {
  it("lower-cases and strips a -YYYYMMDD date suffix", () => {
    expect(normalizeModel("claude-haiku-5-5")).toBe("claude-haiku-5-5");
    expect(normalizeModel("Claude-Sonnet-5-5-20261101")).toBe("claude-sonnet-5-5");
    expect(normalizeModel("  gpt-4o-mini ")).toBe("gpt-4o-mini");
    expect(normalizeModel("gpt-4o-mini-2024-07-18")).toBe("gpt-4o-mini-2024-07-18"); // not an 8-digit suffix
  });
  it("offline / unknown / empty / non-strings are not metered per model", () => {
    for (const v of ["offline", "unknown", "", "  ", undefined, null, 5]) expect(normalizeModel(v)).toBeNull();
  });
  it("anything that does not look like a model id becomes 'other'", () => {
    for (const v of ["Weird Model!", "-bad", "a".repeat(65), "modelo/ñ", "x_y"]) expect(normalizeModel(v)).toBe("other");
    expect(MODEL_RE.test("other")).toBe(true);
  });
});

describe("splitInput", () => {
  it("uncached = total - cache write - cache read, never negative", () => {
    expect(splitInput(1000, 100, 300)).toEqual({ input: 600, cacheWrite: 100, cacheRead: 300 });
    expect(splitInput(5, 0, 50)).toEqual({ input: 0, cacheWrite: 0, cacheRead: 50 });
    expect(splitInput(-1, undefined, "x")).toEqual({ input: 0, cacheWrite: 0, cacheRead: 0 });
  });
});

describe("validateModelPrice", () => {
  const ok = { model: "claude-haiku-5-5", label: " Haiku ", inputPerMtok: 0.1, cacheWritePerMtok: 0.125, cacheReadPerMtok: 0.01, outputPerMtok: 0.5 };
  it("accepts 0..1000 with up to 4 decimals and trims the label", () => {
    expect(validateModelPrice(ok).label).toBe("Haiku");
    expect(validateModelPrice({ ...ok, inputPerMtok: 0, outputPerMtok: 1000, cacheReadPerMtok: 0.0001 })).toBeTruthy();
  });
  it("rejects bad ids, prices out of range, more than 4 decimals and non-numbers", () => {
    for (const bad of [{ model: "Bad" }, { inputPerMtok: -0.1 }, { outputPerMtok: 1000.01 }, { cacheReadPerMtok: 0.00005 }, { cacheWritePerMtok: Infinity }, { inputPerMtok: "1" }])
      expect(() => validateModelPrice({ ...ok, ...bad } as never)).toThrow(DataValidationError);
  });
});

describe("usageMonths", () => {
  it("ends at the month of now (UTC), oldest first, crossing years, clamped to 1..12 (default 6)", () => {
    expect(usageMonths(new Date("2026-02-15T00:00:00Z"), 4)).toEqual(["2025-11-01", "2025-12-01", "2026-01-01", "2026-02-01"]);
    expect(usageMonths(new Date("2026-11-30T23:59:59Z"), undefined)).toHaveLength(6);
    expect(usageMonths(new Date("2026-11-30T23:59:59Z"), 0)).toEqual(["2026-11-01"]);
    expect(usageMonths(new Date("2026-11-30T23:59:59Z"), 50)).toHaveLength(12);
    expect(usageMonths(new Date("2026-12-01T00:00:00Z"), 1)).toEqual(["2026-12-01"]);
  });
});

describe("price list parity: code seed = migration seed", () => {
  const sql = fs.readFileSync(path.join(process.cwd(), "supabase", "migrations", "20261130120000_ai_usage_models.sql"), "utf8");
  it("the migration seeds exactly the same four models and prices", () => {
    const block = sql.slice(sql.indexOf("insert into public.ai_model_prices"));
    const rows = [...block.matchAll(/\('([a-z0-9.-]+)',\s*'([^']+)',\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)\)/g)]
      .map((m) => ({ model: m[1], label: m[2], inputPerMtok: Number(m[3]), cacheWritePerMtok: Number(m[4]), cacheReadPerMtok: Number(m[5]), outputPerMtok: Number(m[6]) }));
    expect(rows).toEqual([...DEFAULT_MODEL_PRICES]);
  });
  it("the plan's price table (docs) lists the same numbers", () => {
    expect(DEFAULT_MODEL_PRICES.map((p) => [p.model, p.inputPerMtok, p.cacheWritePerMtok, p.cacheReadPerMtok, p.outputPerMtok])).toEqual([
      ["claude-haiku-5-5", 0.1, 0.125, 0.01, 0.5], ["claude-sonnet-5-5", 2, 2.5, 0.1, 10], ["claude-opus-5-5", 4, 5, 0.2, 20], ["claude-fable-5-2", 8, 10, 0.2, 40],
    ]);
  });
  it("the migration table, RPCs and grants exist and lock the browser roles out", () => {
    for (const needle of ["create table if not exists public.ai_usage_models", "create table if not exists public.ai_model_prices", "create or replace function public.usage_add_model", "create or replace function public.platform_ai_usage"])
      expect(sql).toContain(needle);
    expect(sql).toContain("alter table public.ai_usage_models enable row level security");
    expect(sql).toContain("alter table public.ai_model_prices enable row level security");
    expect(sql).not.toMatch(/create policy/i);
    expect(sql.match(/security definer set search_path = ''/g)).toHaveLength(2);
    expect(sql).toMatch(/revoke all on public\.ai_usage_models from public, anon, authenticated/);
    expect(sql).toMatch(/revoke all on public\.ai_model_prices from public, anon, authenticated/);
    expect(sql).toMatch(/grant execute on function public\.usage_add_model\([^)]*\) to service_role/);
    expect(sql).toMatch(/grant execute on function public\.platform_ai_usage\([^)]*\) to service_role/);
    expect(sql).not.toMatch(/\bai_usage\b[^\n]*\bdrop\b|alter table public\.ai_usage\b/i);
  });
});
