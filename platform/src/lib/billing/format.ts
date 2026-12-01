// Money and date text for the billing screens (pure, safe for server and client components).
import type { TaxBehavior } from "./stripe";

type Locale = "es" | "en";

/** 29900 + "mxn" -> "$299 MXN" (cents shown only when not whole). Currencies other than MXN / USD get no "$". */
export function formatMoney(cents: number, currency: string, locale: Locale): string {
  const whole = cents % 100 === 0;
  const n = new Intl.NumberFormat(locale === "en" ? "en-US" : "es-MX", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 }).format(cents / 100);
  const cur = currency.toUpperCase();
  return `${cur === "MXN" || cur === "USD" ? "$" : ""}${n} ${cur}`;
}

/** "IVA incluido" / "+ IVA" / "" from the Stripe price's tax_behavior. */
export function taxNote(tb: TaxBehavior, locale: Locale): string {
  if (tb === "inclusive") return locale === "en" ? "VAT included" : "IVA incluido";
  if (tb === "exclusive") return locale === "en" ? "+ VAT" : "+ IVA";
  return "";
}

/** "$299 MXN al mes, IVA incluido". */
export function priceLine(p: { amount: number; currency: string; taxBehavior: TaxBehavior }, locale: Locale): string {
  const note = taxNote(p.taxBehavior, locale);
  return `${formatMoney(p.amount, p.currency, locale)} ${locale === "en" ? "per month" : "al mes"}${note ? `, ${note}` : ""}`;
}

/** "5 de enero" / "January 5" in UTC (the same convention as the rest of "Plan y uso"). */
export function fmtDay(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es-MX", { day: "numeric", month: "long", timeZone: "UTC" }).format(d);
}
