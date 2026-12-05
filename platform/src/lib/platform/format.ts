// Pure formatting for the platform console (server pages and client parts). No data access.
import type { Locale } from "../i18n-shared";
import { formatMoney } from "../billing/format";
import { compactNumber } from "./admin";

export type T = (key: string, vars?: Record<string, string | number>) => string;
export const intlLocale = (l: Locale) => (l === "en" ? "en-US" : "es-MX");

export function ago(iso: string | null, now: Date, t: T): string {
  if (!iso) return t("never");
  const ms = now.getTime() - Date.parse(iso);
  if (Number.isNaN(ms)) return t("never");
  const min = Math.floor(ms / 60_000);
  if (min < 1) return t("ago.now");
  if (min < 60) return t("ago.min", { n: min });
  const h = Math.floor(min / 60);
  if (h < 24) return t("ago.h", { n: h });
  return t("ago.d", { n: Math.floor(h / 24) });
}

export function shortDate(iso: string, locale: Locale, withTime = false): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(intlLocale(locale), {
    day: "2-digit", month: "short", ...(withTime ? { hour: "2-digit", minute: "2-digit" } : { year: "numeric" }), timeZone: "UTC",
  }).format(d);
}

export const usd = (n: number) => (n < 10 ? n.toFixed(2) : n.toFixed(0));

/**
 * `model=<id>;output=10->12` (or legacy: just the id) -> "<id> · salida 10 → 12". Only whitelisted codes and plain
 * numbers are rendered; anything else is dropped.
 */
export function describePriceChange(detail: string, t: T): string {
  const NUM = /^\d+(\.\d+)?$/;
  const parts = detail.split(";");
  const model = (parts[0] ?? "").replace(/^model=/, "").match(/^[a-z0-9][a-z0-9.-]{0,63}$/)?.[0] ?? "";
  const out = [model];
  for (const p of parts.slice(1)) {
    if (p === "new") { out.push(t("pr.f.new")); continue; }
    const [code, val = ""] = p.split("=");
    if (!["input", "cache_write", "cache_read", "output"].includes(code)) continue;
    const [from, to] = val.split("->");
    if (to !== undefined && NUM.test(from) && NUM.test(to)) out.push(`${t(`pr.f.${code}`)} ${from} → ${to}`);
    else if (to === undefined && NUM.test(from)) out.push(`${t(`pr.f.${code}`)} ${from}`);
  }
  return out.filter(Boolean).join(" · ");
}

/** Audit row -> one human line. Details are codes written by lib/platform/console.ts (never personal data). */
export function describeEvent(action: string, detail: string, t: T): string {
  const has = (k: string) => t(k) !== k;
  const [a = "", b = ""] = detail.split(" ");
  let d = "";
  switch (action) {
    case "platform.tenant.suspended": d = t(`rs.${a}`); break;
    case "platform.tenant.plan": {
      const [from, to] = a.split(">");
      d = `${t(`plan.${from}`)} → ${t(`plan.${to}`)}${b ? ` · ${t(`rc.${b}`)}` : ""}`;
      break;
    }
    case "platform.tenant.ai_cap": {
      const [from, to] = a.split(">").map(Number);
      d = `${compactNumber(from || 0)} → ${compactNumber(to || 0)}${b ? ` · ${t(`rc.${b}`)}` : ""}`;
      break;
    }
    case "platform.tenant.uia_grant": d = `${compactNumber(Number(a) || 0)} UIA${b ? ` · ${t(`rc.${b}`)}` : ""}`; break;
    case "platform.legal_hold.lifted": d = t(`lr.${b}`); break;
    case "platform.price.updated": d = describePriceChange(detail, t); break;
    case "platform.billing.offer_created": {
      // detail: amount=<centavos>;currency=<iso>. Anything else is dropped.
      const m = /^amount=(\d{1,9});currency=([a-z]{3})$/.exec(detail);
      d = m ? formatMoney(Number(m[1]), m[2], "es") /* es-MX and en-US group and decimals alike */ : "";
      break;
    }
  }
  return has(`ev.${action}`) ? t(`ev.${action}`, { d }) : t("ev.other", { a: action });
}

/** Who did it, without names: you, another platform admin, the business's team, Meta or the system. */
export function actorLabel(actor: string, action: string, me: string, t: T): string {
  if (actor === me) return t("au.you");
  if (actor === "meta-deletion") return t("origin.meta");
  if (actor === "system" || actor === "demo" || actor === "anonymous" || !actor) return t("au.system");
  return action.startsWith("platform.") ? t("au.admin") : t("origin.team");
}
