// Server-safe AI usage and cost blocks of the platform console (no hooks). Totals and prices only: never message
// text or customer data. Every table has a caption and column/row headers; the bars are decorative (aria-hidden).
import { Badge, Card } from "@/components/ui";
import type { Locale } from "@/lib/i18n-shared";
import { formatUsd, type Forecast, type MonthCost } from "@/lib/platform/ai-cost";
import type { AiView } from "@/lib/platform/console";
import { intlLocale, shortDate, type T } from "@/lib/platform/format";

/** "Julio de 2026": the language's own spelling, only the first letter capitalised (no CSS capitalize: it breaks "de"). */
const monthLabel = (period: string, locale: Locale) => {
  const s = new Intl.DateTimeFormat(intlLocale(locale), { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${period}T00:00:00Z`));
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** One month split by model, with a total row. Used in the overview (all businesses) and in a business's page. */
export function ModelCostTable({ month, locale, t, caption }: { month: MonthCost; locale: Locale; t: T; caption: string }) {
  const nf = new Intl.NumberFormat(intlLocale(locale));
  const usd = (n: number) => formatUsd(n, intlLocale(locale));
  if (month.rows.length === 0) return <p role="status" className="mt-3 text-sm text-muted">{t("ai.noUsage")}</p>;
  const cols = ["calls", "input", "cacheWrite", "cacheRead", "output", "cost"] as const;
  return (
    <div role="region" aria-label={caption} tabIndex={0} className="mt-3 overflow-x-auto">
      <table className="w-full min-w-[44rem] text-left text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-canvas text-xs uppercase tracking-wide text-muted">
          <tr>
            <th scope="col" className="px-3 py-2 font-semibold">{t("ai.col.model")}</th>
            {cols.map((c) => <th key={c} scope="col" className="px-3 py-2 text-right font-semibold">{t(`ai.col.${c}`)}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {month.rows.map((r) => (
            <tr key={r.unattributed ? "~rest" : r.model}>
              <th scope="row" className="px-3 py-2 font-normal">
                <span className="font-semibold text-ink">{r.unattributed ? t("ai.unattributed") : r.label}</span>
                {!r.unattributed && r.label !== r.model && <span className="block font-mono text-xs text-muted">{r.model}</span>}
                {r.estimated && <span className="ml-2 align-middle"><Badge tone="warn">{t("ai.estimated")}</Badge></span>}
              </th>
              <td className="px-3 py-2 text-right tabular-nums text-ink">{nf.format(r.requests)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-ink">{nf.format(r.input)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-ink">{nf.format(r.cacheWrite)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-ink">{nf.format(r.cacheRead)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-ink">{nf.format(r.output)}</td>
              <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">{usd(r.cost)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t-2 border-line">
          <tr>
            <th scope="row" className="px-3 py-2 text-left font-semibold text-ink">{t("ai.total")}</th>
            <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">{nf.format(month.requests)}</td>
            <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">{nf.format(month.tokens.input)}</td>
            <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">{nf.format(month.tokens.cacheWrite)}</td>
            <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">{nf.format(month.tokens.cacheRead)}</td>
            <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">{nf.format(month.tokens.output)}</td>
            <td className="px-3 py-2 text-right font-semibold tabular-nums text-ink">{usd(month.cost)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function History({ months, locale, t }: { months: MonthCost[]; locale: Locale; t: T }) {
  const usd = (n: number) => formatUsd(n, intlLocale(locale));
  const max = Math.max(0.0001, ...months.map((m) => m.cost));
  return (
    <div className="overflow-x-auto">
      <table className="mt-3 w-full text-left text-sm">
        <caption className="sr-only">{t("ai.historyCaption")}</caption>
        <thead className="text-xs uppercase tracking-wide text-muted">
          <tr>
            <th scope="col" className="py-1.5 pr-3 font-semibold">{t("ai.col.month")}</th>
            <th scope="col" className="py-1.5 pr-3 text-right font-semibold">{t("ai.col.cost")}</th>
            <th scope="col" className="w-1/2 py-1.5 font-semibold"><span className="sr-only">{t("ai.historyCaption")}</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {months.map((m, i) => (
            <tr key={m.period}>
              <th scope="row" className="whitespace-nowrap py-2 pr-3 font-normal text-ink">
                {monthLabel(m.period, locale)}
                {i === months.length - 1 && <span className="ml-1 text-xs text-muted">({t("ai.current")})</span>}
              </th>
              <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums text-ink">
                {usd(m.cost)}{m.estimated && m.cost > 0 && <span className="ml-1 text-xs text-muted">({t("ai.estimated")})</span>}
              </td>
              <td className="py-2">
                <div aria-hidden="true" className="h-2.5 overflow-hidden rounded-full bg-canvas ring-1 ring-line">
                  <div className="h-full rounded-full bg-brand" style={{ width: `${m.cost > 0 ? Math.max(2, (m.cost / max) * 100) : 0}%` }} />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ForecastBlock({ f, locale, t }: { f: Forecast; locale: Locale; t: T }) {
  const usd = (n: number) => formatUsd(n, intlLocale(locale));
  return (
    <div>
      <p className="mt-3 text-sm font-semibold text-ink">{t("ai.close", { cost: usd(f.close) })}</p>
      <div className="overflow-x-auto">
        <table className="mt-2 w-full text-left text-sm">
          <caption className="sr-only">{t("ai.forecastCaption")}</caption>
          <thead className="text-xs uppercase tracking-wide text-muted">
            <tr>
              <th scope="col" className="py-1.5 pr-3 font-semibold">{t("ai.col.month")}</th>
              <th scope="col" className="py-1.5 pr-3 text-right font-semibold">{t("ai.col.low")}</th>
              <th scope="col" className="py-1.5 text-right font-semibold">{t("ai.col.high")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {f.months.map((m) => (
              <tr key={m.period}>
                <th scope="row" className="whitespace-nowrap py-2 pr-3 font-normal text-ink">{monthLabel(m.period, locale)}</th>
                <td className="py-2 pr-3 text-right tabular-nums text-ink">{usd(m.low)}</td>
                <td className="py-2 text-right tabular-nums text-ink">{usd(m.high)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p role="status" className="mt-2 text-xs text-muted">{f.lowData ? t("ai.lowData") : t("ai.trendBasis", { n: f.basisMonths })}</p>
    </div>
  );
}

/** "IA y costos" section of the overview. `ai` null = the per-model data could not be read. */
export function AiCostsSection({ ai, locale, t }: { ai: AiView | null; locale: Locale; t: T }) {
  return (
    <section aria-labelledby="ai-costs-title" className="mb-4">
      <div className="mb-3">
        <h2 id="ai-costs-title" className="text-xl font-bold tracking-tight text-ink">{t("ai.title")}</h2>
        <p className="mt-0.5 text-sm text-muted">{t("ai.subtitle")}</p>
      </div>
      {!ai ? (
        <Card><p role="status" className="text-sm text-muted">{t("ai.unavailable")}</p></Card>
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
          <Card className="min-w-0">
            <h3 className="text-base font-semibold text-ink">{t("ai.month")}</h3>
            <ModelCostTable month={ai.current} locale={locale} t={t} caption={t("ai.monthCaption")} />
          </Card>
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-2">
            <Card className="min-w-0">
              <h3 className="text-base font-semibold text-ink">{t("ai.history")}</h3>
              <History months={ai.months} locale={locale} t={t} />
            </Card>
            <Card className="min-w-0">
              <h3 className="text-base font-semibold text-ink">{t("ai.forecast")}</h3>
              <ForecastBlock f={ai.forecast} locale={locale} t={t} />
            </Card>
          </div>
          <div className="text-xs text-muted">
            <p>{t("ai.note", { date: ai.pricesUpdatedAt ? shortDate(ai.pricesUpdatedAt, locale) : "—" })}</p>
            {ai.months.some((m) => m.estimated) && <p className="mt-1">{t("ai.estimatedNote", { model: ai.defaultModel })}</p>}
          </div>
        </div>
      )}
    </section>
  );
}
