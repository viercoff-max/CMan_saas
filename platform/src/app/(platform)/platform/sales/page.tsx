// /platform/sales: requests from the public "contact sales" form. Platform admins only (loadSales -> 404 otherwise).
// These are the platform's own prospects; their contact data is shown here to answer them and nowhere else.
import Link from "next/link";
import { Badge, Card } from "@/components/ui";
import { getLocale, makeT } from "@/lib/i18n";
import { loadSales } from "@/lib/platform/console";
import { consoleDict } from "@/lib/platform/console-dict";
import { shortDate } from "@/lib/platform/format";
import { Privacy } from "../parts";
import { LeadActions } from "./LeadActions";

export const dynamic = "force-dynamic";

const FILTERS = ["all", "new", "contacted", "closed"] as const;
const TONE = { new: "warn", contacted: "info", closed: "neutral" } as const;

export default async function PlatformSalesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).status;
  const status = typeof raw === "string" ? raw : "all";
  const v = await loadSales(status);
  const locale = await getLocale();
  const t = makeT(consoleDict, locale);

  return (
    <>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-ink">{t("sl.title")}</h1>
          <p className="mt-1 max-w-2xl text-sm text-muted">{t("sl.subtitle")}</p>
        </div>
        {v.newCount > 0 && <Badge tone="warn">{t("sl.new", { n: v.newCount })}</Badge>}
      </div>
      <nav aria-label={t("sl.title")} className="mb-4 flex flex-wrap gap-2 text-sm">
        {FILTERS.map((f) => (
          <Link key={f} href={f === "all" ? "/platform/sales" : `/platform/sales?status=${f}`} aria-current={(status === f || (f === "all" && !FILTERS.includes(status as never))) ? "page" : undefined}
            className="inline-flex min-h-11 items-center rounded-full border border-line bg-surface px-4 font-medium text-ink aria-[current=page]:border-ink aria-[current=page]:bg-ink aria-[current=page]:text-white">
            {t(`sl.f.${f}`)}
          </Link>
        ))}
      </nav>
      <Card className="p-0">
        {v.leads.length === 0 ? <p role="status" className="p-6 text-sm text-muted">{t("sl.empty")}</p> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[56rem] text-left text-sm">
              <caption className="sr-only">{t("sl.title")}</caption>
              <thead className="bg-canvas text-xs uppercase tracking-wide text-muted">
                <tr>
                  {["date", "who", "contact", "need", "status"].map((k) => <th key={k} scope="col" className="px-4 py-3 font-semibold">{t(`sl.col.${k}`)}</th>)}
                  <th scope="col" className="px-4 py-3"><span className="sr-only">{t("sl.col.status")}</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {v.leads.map((l) => (
                  <tr key={l.id} className="align-top">
                    <td className="whitespace-nowrap px-4 py-3 text-muted">{shortDate(l.createdAt, locale, true)}</td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-ink">{l.name}</p>
                      {l.company && <p className="text-muted">{l.company}</p>}
                      <p className="text-xs text-muted">
                        {[l.companySize && t(`sl.size.${l.companySize}`), l.plan && t(`sl.plan.${l.plan}`)].filter(Boolean).join(" · ")}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <a href={`mailto:${l.email}`} className="break-all text-brand underline underline-offset-2">{l.email}</a>
                      {l.phone && <p><a href={`tel:${l.phone.replace(/[^\d+]/g, "")}`} className="text-ink">{l.phone}</a></p>}
                    </td>
                    <td className="max-w-md px-4 py-3 text-ink"><p className="whitespace-pre-line">{l.message || "—"}</p></td>
                    <td className="px-4 py-3"><Badge tone={TONE[l.status]}>{t(`sl.st.${l.status}`)}</Badge></td>
                    <td className="px-4 py-3"><LeadActions id={l.id} status={l.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <p className="mt-4 text-xs text-muted">{t("sl.retention", { n: v.retentionDays })}</p>
      <Privacy t={t} />
    </>
  );
}
