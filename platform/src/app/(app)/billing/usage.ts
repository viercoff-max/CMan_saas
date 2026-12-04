// Pure math for "Plan y uso" and the dashboard "Uso de IA del mes" KPI (tested in __tests__/usage.test.ts).
// Measured in UIA (1 UIA = 1 answer from the assistant), the same numbers usage.uia() returns in the data layer.
import { isDemoConversation } from "../inbox/kinds";

export interface UsageMeter {
  /** UIA (answers) used this month. */
  used: number;
  /** The plan's monthly UIA. */
  cap: number;
  /** 0..100 of the monthly UIA, rounded down (never overstates headroom). 100 when there are none or they ran out. */
  percent: number;
  /** Unused monthly UIA + pack balance, never negative. */
  remaining: number;
  overCap: boolean;
  /** No monthly AI budget at all (cap 0). */
  noCap: boolean;
  /** UIA left in purchased or gifted packs (they do not expire). */
  packBalance: number;
}

const n = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));

/**
 * UIA meter: the bar is the plan's monthly UIA; `remaining` also counts pack UIA, which are spent only after the
 * monthly ones run out. noCap = no monthly UIA and no pack (Gratis); overCap = nothing left at all.
 */
export function uiaMeter(s: { allowance: unknown; used: unknown; packBalance: unknown }): UsageMeter {
  const cap = n(s.allowance), used = n(s.used), packBalance = n(s.packBalance);
  const remaining = Math.max(0, cap - used) + packBalance;
  if (cap === 0 && packBalance === 0) return { used, cap: 0, percent: 100, remaining: 0, overCap: used > 0, noCap: true, packBalance: 0 };
  const percent = cap === 0 ? 100 : Math.min(100, Math.floor((Math.min(used, cap) / cap) * 100));
  return { used, cap, percent, remaining, overCap: remaining === 0, noCap: false, packBalance };
}

/** The monthly budget renews on the 1st of next month, 00:00 UTC. */
export function renewalDate(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}
/** First instant of the current UTC month. */
export function monthStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Real-customer conversations (simulator and seeded demo conversations excluded) with a message in the current UTC month. */
export function countConversationsThisMonth(rows: { channel: string; lastMessageAt: string; externalId?: string; state?: Record<string, unknown> }[], now: Date = new Date()): number {
  const start = monthStart(now).getTime(), end = renewalDate(now).getTime();
  return rows.filter((r) => {
    if (r.channel === "simulator") return false;
    if (isDemoConversation({ externalId: r.externalId ?? "", state: r.state ?? {} })) return false; // P2-24
    const t = Date.parse(r.lastMessageAt);
    return Number.isFinite(t) && t >= start && t < end;
  }).length;
}

export const fmtDate = (d: Date, locale: "es" | "en", opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "long" }) =>
  new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es-MX", { ...opts, timeZone: "UTC" }).format(d);
export const fmtMonth = (d: Date, locale: "es" | "en") =>
  new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es-MX", { month: "long", timeZone: "UTC" }).format(d);
export const fmtNum = (v: number, locale: "es" | "en") => new Intl.NumberFormat(locale === "en" ? "en-US" : "es-MX").format(v);
