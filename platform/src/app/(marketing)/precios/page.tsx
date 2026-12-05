// Plans and prices (single source: lib/platform/content.ts `pricing`). Gratis answers with an options menu (no AI);
// Básico, Pro and Negocio include AI units (1 UIA = 1 answer from the assistant). Prices are monthly in MXN + IVA.
import type { Metadata } from "next";
import Link from "next/link";
import { getLocale } from "@/lib/i18n";
import { pricing, type PricingPlan } from "@/lib/platform/content";
import { publicMetadata } from "@/lib/platform/seo";

export async function generateMetadata(): Promise<Metadata> {
  const c = pricing[await getLocale()];
  return publicMetadata({ title: c.metaTitle, description: c.metaDescription });
}

const RECOMMENDED = "pro";
const cta = "flex min-h-12 w-full items-center justify-center rounded-full border-2 border-ink px-4 text-sm font-semibold transition hover:-translate-x-0.5 hover:-translate-y-0.5";

export default async function PricingPage() {
  const locale = await getLocale();
  const c = pricing[locale];
  const n = new Intl.NumberFormat(locale === "es" ? "es-MX" : "en-US");
  return (
    <div className="mx-auto max-w-7xl px-4 py-10 md:px-8 md:py-14">
      <h1 className="text-4xl font-extrabold tracking-tight text-ink md:text-5xl">{c.title}</h1>
      <p className="mt-4 max-w-2xl text-base leading-relaxed text-muted md:text-lg">{c.lead}</p>

      <ul className="mt-12 grid gap-6 md:grid-cols-2 xl:grid-cols-4">
        {c.plans.map((p: PricingPlan) => {
          const rec = p.id === RECOMMENDED;
          return (
            <li key={p.id} data-testid={`plan-${p.id}`}
              className={`relative flex flex-col rounded-2xl bg-surface p-6 ${rec ? "border-2 border-ink shadow-[6px_6px_0_var(--ink)]" : "border border-line"}`}>
              {rec && <span className="absolute -top-3 left-6 rounded-full border-2 border-ink bg-brand px-3 py-0.5 text-xs font-semibold text-on-brand">{c.recommended}</span>}
              <h2 className="text-2xl font-extrabold text-ink">{p.name}</h2>
              <p className="mt-1 text-sm text-muted xl:min-h-10">{p.for}</p>

              <p className="mt-5 flex items-baseline gap-1.5">
                <span className="text-4xl font-extrabold tracking-tight text-ink [font-family:var(--heading-font)]">{p.price === 0 ? c.freePrice : `$${n.format(p.price)}`}</span>
                <span className="text-sm text-muted">{c.perMonth}</span>
              </p>
              <p className="text-xs text-muted">{p.price === 0 ? c.freeTax : c.plusTax}</p>

              <div className="mt-5 rounded-xl bg-brand-soft px-4 py-3 xl:min-h-20">
                {p.uia === null
                  ? <p className="font-mono text-lg font-medium text-ink">{c.noAi}</p>
                  : <p className="font-mono text-lg font-medium text-ink">{n.format(p.uia)} <span className="font-sans text-sm font-normal text-muted">{c.uiaUnit}</span></p>}
                <p className="mt-0.5 text-xs text-muted">{p.volume}</p>
              </div>

              <Link href={`/signup?plan=${p.id}`}
                className={`${cta} mt-5 ${rec ? "bg-brand text-on-brand shadow-[3px_3px_0_var(--ink)] hover:shadow-[5px_5px_0_var(--ink)]" : "bg-surface text-ink"}`}>{p.cta}</Link>

              <ul className="mt-5 flex-1 space-y-2.5 text-sm text-ink">
                {p.items.map((i) => (
                  <li key={i} className="flex gap-2"><span aria-hidden="true" className="font-bold text-brand">✓</span>{i}</li>
                ))}
                {p.missing.map((i) => (
                  <li key={i} className="flex gap-2 text-muted"><span aria-hidden="true">—</span><span><span className="sr-only">{locale === "es" ? "No incluye: " : "Not included: "}</span>{i}</span></li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>

      <div className="mt-8 grid gap-6 md:grid-cols-2">
        <section className="rounded-2xl border border-line bg-surface p-6">
          <h2 className="text-lg font-extrabold text-ink">{c.uiaTitle}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted">{c.uiaBody}</p>
        </section>
        <section className="rounded-2xl border border-line bg-surface p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-extrabold text-ink">{c.packTitle}</h2>
            <span className="rounded-full border border-line bg-canvas px-3 py-1 font-mono text-xs text-ink">{c.packChip}</span>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted">{c.packBody}</p>
        </section>
      </div>

      <p className="mt-8 text-sm leading-relaxed text-muted">{c.whatsappNote}</p>
      <p className="mt-3 text-sm leading-relaxed text-muted">{c.note}</p>
    </div>
  );
}
