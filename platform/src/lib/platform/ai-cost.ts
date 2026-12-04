// AI cost and forecast for the platform console (phase A). PURE: no data access, no env reads except through the
// `env` argument, so every number on screen comes from these few formulas (and is unit tested).
// Money is USD at Anthropic's public LIST prices (per million tokens): no taxes, no batch discounts. The cache write
// price is the 5-minute one (the engine uses cache_control "ephemeral" without a 1 h TTL, see engine/llm.ts).
import { DEFAULT_ANTHROPIC_MODEL } from "../engine/llm";
import { normalizeModel } from "../data/rules";
import type { AiUsageMonth, ModelPrice, ModelUsageRow, UsageRow } from "../data/types";

const DAY_MS = 86_400_000;
/** Newest `updatedAt` of the price table (ISO), or null. */
export function newestPriceDate(prices: ModelPrice[]): string | null {
  const ts = prices.map((p) => Date.parse(p.updatedAt ?? "")).filter((n) => !Number.isNaN(n));
  return ts.length ? new Date(Math.max(...ts)).toISOString() : null;
}
/** Forecast growth is limited to this range per month so one odd month cannot invent a trend. */
export const GROWTH_MIN = -0.5;
export const GROWTH_MAX = 1;
/** Completed months needed before a trend is shown. */
export const MIN_MONTHS_FOR_TREND = 3;
export const FORECAST_MONTHS = 3;

export interface TokenUsage { input: number; cacheWrite: number; cacheRead: number; output: number }
export interface Price { inputPerMtok: number; cacheWritePerMtok: number; cacheReadPerMtok: number; outputPerMtok: number }

const n0 = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };

/** (input*in + cacheWrite*cw + cacheRead*cr + output*out) / 1e6. `input` is the input WITHOUT cache. */
export function costOf(u: TokenUsage, p: Price): number {
  return (n0(u.input) * p.inputPerMtok + n0(u.cacheWrite) * p.cacheWritePerMtok + n0(u.cacheRead) * p.cacheReadPerMtok + n0(u.output) * p.outputPerMtok) / 1e6;
}

/** Straight-line projection of this month's cost from the days elapsed (UTC). */
export function projectMonth(cost: number, now: Date): number {
  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const elapsed = (now.getTime() - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) / DAY_MS;
  return elapsed > 0 ? (cost / elapsed) * days : cost;
}

// ---------------------------------------------------------------- price book

export interface PriceBook {
  prices: Map<string, ModelPrice>;
  /** Model whose price stands in for models without a price (ANTHROPIC_MODEL or the engine default). */
  defaultModel: string;
  /** Price of `defaultModel`: the table's, else the env / built-in fallback. */
  defaultPrice: Price;
  /** True when the default price comes from AI_PRICE_*_PER_MTOK or the built-in values (the table lacks the default model). */
  defaultFromFallback: boolean;
}

/** AI_PRICE_INPUT/OUTPUT_PER_MTOK are only a fallback now; cache prices follow Anthropic's multipliers (write 1.25x, read 0.1x). */
export function fallbackPrice(env: Record<string, string | undefined> = process.env): Price {
  const read = (v: string | undefined, d: number) => { const n = Number(v); return v && Number.isFinite(n) && n >= 0 ? n : d; };
  const input = read(env.AI_PRICE_INPUT_PER_MTOK, 0.1), output = read(env.AI_PRICE_OUTPUT_PER_MTOK, 0.5);
  return { inputPerMtok: input, cacheWritePerMtok: input * 1.25, cacheReadPerMtok: input * 0.1, outputPerMtok: output };
}

export function buildPriceBook(prices: ModelPrice[], env: Record<string, string | undefined> = process.env): PriceBook {
  const map = new Map(prices.map((p) => [p.model, p]));
  const defaultModel = (env.ALLOW_MODEL_OVERRIDE === "1" ? normalizeModel(env.ANTHROPIC_MODEL) : null) ?? DEFAULT_ANTHROPIC_MODEL;
  const own = map.get(defaultModel);
  return { prices: map, defaultModel, defaultPrice: own ?? fallbackPrice(env), defaultFromFallback: !own };
}

// ---------------------------------------------------------------- one month, priced

export interface CostRow extends TokenUsage {
  /** Model key, or "" for the "without breakdown" row. */
  model: string;
  label: string;
  requests: number;
  cost: number;
  /** Priced with the default model's price (no own price, or tokens from before the model was recorded). */
  estimated: boolean;
  unattributed: boolean;
}
export interface MonthCost {
  period: string;
  rows: CostRow[];
  requests: number;
  tokens: TokenUsage;
  cost: number;
  /** Any row estimated. */
  estimated: boolean;
}

const sumTokens = (rows: TokenUsage[]): TokenUsage => rows.reduce(
  (a, r) => ({ input: a.input + r.input, cacheWrite: a.cacheWrite + r.cacheWrite, cacheRead: a.cacheRead + r.cacheRead, output: a.output + r.output }),
  { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });

/**
 * Prices one month: a row per model (own price, else the default model's price, marked estimated) plus a
 * "without breakdown" row for what ai_usage counted but no model row explains (months before this phase, calls whose
 * model is unknown): total - sum by model, never negative, all input priced as normal input, estimated.
 */
export function priceMonth(m: AiUsageMonth, book: PriceBook): MonthCost {
  const rows: CostRow[] = m.models.map((x) => {
    const own = book.prices.get(x.model);
    const price = own ?? book.defaultPrice;
    const t: TokenUsage = { input: x.inputTokens, cacheWrite: x.cacheWriteTokens, cacheRead: x.cacheReadTokens, output: x.outputTokens };
    return { ...t, model: x.model, label: own?.label || x.model, requests: x.requests, cost: costOf(t, price), estimated: !own, unattributed: false };
  });
  const explainedInput = m.models.reduce((s, x) => s + x.inputTokens + x.cacheWriteTokens + x.cacheReadTokens, 0);
  const rest: TokenUsage = {
    input: Math.max(0, m.total.inputTokens - explainedInput), cacheWrite: 0, cacheRead: 0,
    output: Math.max(0, m.total.outputTokens - m.models.reduce((s, x) => s + x.outputTokens, 0)),
  };
  const restRequests = Math.max(0, m.total.requests - m.models.reduce((s, x) => s + x.requests, 0));
  if (rest.input > 0 || rest.output > 0 || restRequests > 0) {
    rows.push({ ...rest, model: "", label: "", requests: restRequests, cost: costOf(rest, book.defaultPrice), estimated: true, unattributed: true });
  }
  return {
    period: m.period, rows, requests: rows.reduce((s, r) => s + r.requests, 0), tokens: sumTokens(rows),
    cost: rows.reduce((s, r) => s + r.cost, 0), estimated: rows.some((r) => r.estimated),
  };
}

/**
 * One business's month cost from its own usage rows (tenant-scoped reads: usage.get + usage.byModel) and the price
 * table: the SAME formula the platform console uses for that business. prices null (table unreadable) = every token
 * at the default price, exactly like the console's fallback.
 */
export function tenantMonthCost(u: Pick<UsageRow, "period" | "requests" | "inputTokens" | "outputTokens">, models: ModelUsageRow[], prices: ModelPrice[] | null, env: Record<string, string | undefined> = process.env): MonthCost {
  const total = { requests: u.requests, inputTokens: u.inputTokens, outputTokens: u.outputTokens };
  if (!prices) return priceMonth({ period: u.period, total, models: [] }, buildPriceBook([], env));
  return priceMonth({ period: u.period, total, models }, buildPriceBook(prices, env));
}

// ---------------------------------------------------------------- forecast

export interface ForecastMonth { period: string; low: number; high: number }
export interface Forecast {
  /** Estimated cost of the current month when it ends (estimateClose: blended with last month in the first days). */
  close: number;
  months: ForecastMonth[];
  /** Fewer than MIN_MONTHS_FOR_TREND completed months with data: the next months are flat at `close`. */
  lowData: boolean;
  /** Completed months with data that fed the trend. */
  basisMonths: number;
}

const nextPeriod = (period: string, k: number): string => {
  const [y, mo] = period.split("-").map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + k, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
};
const clamp = (g: number) => Math.min(GROWTH_MAX, Math.max(GROWTH_MIN, g));

/** Days at the start of the month during which the straight-line projection is blended with last month's cost. */
export const BLEND_DAYS = 3;

/**
 * Estimated cost of the current month when it ends. A straight line from a few hours of data is wild (4 hours in:
 * 100x the real pace), so during the first BLEND_DAYS days (UTC) it is blended linearly with the last completed
 * month's cost: weight = elapsed / BLEND_DAYS on the straight line. After that, or with no completed month with
 * cost, it is the plain straight line. `lastCompleted` = cost of the previous month, null when there is none.
 */
export function estimateClose(cost: number, lastCompleted: number | null, now: Date): number {
  const straight = projectMonth(cost, now);
  if (lastCompleted === null) return straight;
  const elapsedDays = (now.getTime() - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) / DAY_MS;
  const w = Math.min(1, Math.max(0, elapsedDays / BLEND_DAYS));
  return w * straight + (1 - w) * lastCompleted;
}

/**
 * `months` = costs oldest first, the LAST one is the current (incomplete) month. The next 3 months start from the
 * estimated close of the current month and grow by the lowest / highest month-to-month growth of the last
 * (up to) 3 transitions between COMPLETED months, each clamped to -50%..+100%. Months before the first month with
 * any cost do not count. With fewer than 3 completed months with data nothing is invented: flat at the close.
 */
export function forecast(months: { period: string; cost: number }[], now: Date): Forecast {
  const current = months[months.length - 1];
  const period = current?.period ?? `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const completed = months.slice(0, -1);
  const first = completed.findIndex((m) => m.cost > 0);
  const basis = first < 0 ? [] : completed.slice(first);
  const close = current ? estimateClose(current.cost, basis.length ? basis[basis.length - 1].cost : null, now) : 0;
  const flat = (): Forecast => ({
    close, lowData: true, basisMonths: basis.length,
    months: Array.from({ length: FORECAST_MONTHS }, (_, i) => ({ period: nextPeriod(period, i + 1), low: close, high: close })),
  });
  if (basis.length < MIN_MONTHS_FOR_TREND) return flat();
  const growth: number[] = [];
  for (let i = Math.max(1, basis.length - 3); i < basis.length; i++) {
    const prev = basis[i - 1].cost;
    if (prev > 0) growth.push(clamp((basis[i].cost - prev) / prev));
  }
  if (growth.length < 2) return flat();
  const lo = Math.min(...growth), hi = Math.max(...growth);
  return {
    close, lowData: false, basisMonths: basis.length,
    months: Array.from({ length: FORECAST_MONTHS }, (_, i) => ({
      period: nextPeriod(period, i + 1), low: close * (1 + lo) ** (i + 1), high: close * (1 + hi) ** (i + 1),
    })),
  };
}

// ---------------------------------------------------------------- formatting

/** USD with the user's language: "$1,234.56" / "$1.234,56". Small amounts keep cents; tiny ones show more. */
export function formatUsd(n: number, intlLocale: string): string {
  const v = Number.isFinite(n) ? n : 0;
  const digits = v !== 0 && Math.abs(v) < 0.01 ? 4 : 2;
  return new Intl.NumberFormat(intlLocale, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v);
}
