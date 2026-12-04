// /platform/tenants/[id]: one business for the platform admin (404 for anyone else, and for unknown ids).
// Counts and configuration only; the owner's contact is the platform's own customer record.
import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge, Card } from "@/components/ui";
import { getLocale, makeT } from "@/lib/i18n";
import { compactNumber } from "@/lib/platform/admin";
import { CHANGE_REASONS, loadTenantDetail, SUSPEND_REASONS } from "@/lib/platform/console";
import { consoleDict } from "@/lib/platform/console-dict";
import { formatUsd } from "@/lib/platform/ai-cost";
import { actorLabel, ago, describeEvent, intlLocale, shortDate } from "@/lib/platform/format";
import { ModelCostTable } from "../../ai-costs";
import { DayBars, Kpi, Privacy, UsageBar } from "../../parts";
import { formatMoney } from "@/lib/billing/format";
import { OfferPanel } from "./OfferPanel";
import { TenantActions } from "./TenantActions";

export const dynamic = "force-dynamic";

const STATUS_TONE = { active: "good", suspended: "bad", deleted: "neutral" } as const;
const CH_TONE = { connected: "good", error: "bad", disconnected: "neutral" } as const;
const MP_TONE = { authorized: "good", paused: "warn", pending: "info", cancelled: "neutral" } as const;
const SUB_TONE = { active: "good", trialing: "info", past_due: "warn", canceled: "neutral", unpaid: "bad", incomplete: "warn", incomplete_expired: "bad", paused: "neutral" } as const;

export default async function PlatformTenantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const now = new Date();
  const v = await loadTenantDetail(decodeURIComponent(id), now);
  if (!v) notFound();
  const locale = await getLocale();
  const t = makeT(consoleDict, locale);
  const nf = new Intl.NumberFormat(intlLocale(locale));
  const x = v.tenant;
  const owner = v.members.find((m) => m.role === "owner");
  const count = (r: string) => v.members.filter((m) => m.role === r).length;
  const sub = v.billing?.subscription ?? null;
  const initials = x.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";

  return (
    <>
      <nav aria-label="breadcrumb" className="mb-3 text-sm text-muted">
        <Link href="/platform/tenants" className="underline underline-offset-2 hover:text-ink">{t("td.back")}</Link> <span aria-hidden="true">›</span> {x.name}
      </nav>

      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-4">
          <span aria-hidden="true" className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-brand text-xl font-extrabold text-on-brand">{initials}</span>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-ink md:text-3xl">{x.name}</h1>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
              <Badge tone={STATUS_TONE[x.status] ?? "neutral"}>{t(`st.${x.status}`)}</Badge>
              {x.demo && <Badge tone="info">{t("tn.demo")}</Badge>}
              <span>{t(`plan.${x.plan}`)} · {t("td.since", { date: shortDate(x.createdAt, locale) })} · {t("td.address")}: <code className="font-mono text-ink">{x.slug}</code></span>
            </p>
          </div>
        </div>
        <TenantActions tenantId={x.id} name={x.name} slug={x.slug} status={x.status} plan={x.plan} cap={x.aiMonthlyTokenCap} aiPct={x.aiPct} demo={x.demo} uiaLeft={v.uia?.remaining ?? null}
          suspendReasons={SUSPEND_REASONS} changeReasons={CHANGE_REASONS} planLocked={v.planLocked} />
      </div>

      {x.status === "suspended" && <p role="status" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">{t("td.suspended")}</p>}

      <section className="mb-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi label={t("td.kpiConv")} value={nf.format(x.conversationsThisMonth)} hint={t("td.kpiConvHint")} />
        <Kpi label={t("td.kpiAi")} value={`${x.aiPct}%`} tone={x.aiPct >= 80 ? "warn" : undefined}
          hint={t("td.kpiAiHint", { used: compactNumber(x.aiTokensThisMonth), cap: compactNumber(x.aiMonthlyTokenCap), cost: formatUsd(v.costMonth, intlLocale(locale)) })}>
          <UsageBar pct={x.aiPct} label={t("td.kpiAi")} />
        </Kpi>
        <Kpi label={t("td.kpiWaiting")} value={nf.format(v.stats.waiting)} tone={v.stats.urgent > 0 ? "bad" : undefined} hint={t("td.kpiWaitingHint", { n: v.stats.urgent })} />
        <Kpi label={t("td.kpiHolds")} value={nf.format(v.stats.legalHolds)} hint={t("td.kpiHoldsHint")} />
      </section>

      <section className="mb-4 grid gap-4 lg:grid-cols-[1.6fr_1fr]">
        <Card>
          <h2 className="text-base font-semibold text-ink">{t("td.chart")}</h2>
          <DayBars days={v.stats.byDay} t={t} label={t("td.chart")} />
        </Card>
        <Card>
          <h2 className="mb-3 text-base font-semibold text-ink">{t("td.data")}</h2>
          <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted">{t("td.owner")}</dt>
            <dd className="min-w-0 break-words text-ink">{owner ? <>{owner.name || t("none")}{owner.email && <> · <span className="font-mono text-xs">{owner.email}</span></>}</> : t("none")}</dd>
            <dt className="text-muted">{t("td.team")}</dt>
            <dd className="text-ink">{t("td.teamValue", { n: v.members.length, owners: count("owner"), admins: count("admin"), agents: count("agent") })}</dd>
            <dt className="text-muted">{t("td.channels")}</dt>
            <dd className="flex flex-wrap gap-1">
              {v.channels.length ? v.channels.map((c) => <Badge key={c.channel} tone={CH_TONE[c.status as keyof typeof CH_TONE] ?? "neutral"}>{t(`ch.${c.channel}`)} · {t(`chs.${c.status}`)}</Badge>) : <span className="text-muted">{t("ov.channelsNone")}</span>}
            </dd>
            <dt className="text-muted">{t("td.plan")}</dt><dd className="text-ink">{t(`plan.${x.plan}`)}</dd>
            <dt className="text-muted">{t("td.uia")}</dt>
            <dd className="text-ink" data-testid="td-uia">{v.uia ? t("td.uiaValue", { used: nf.format(v.uia.used), allowance: nf.format(v.uia.allowance), packs: nf.format(v.uia.packBalance), left: nf.format(v.uia.remaining) }) : "—"}</dd>
            {v.packs.length > 0 && <>
              <dt className="text-muted">{t("td.packs")}</dt>
              <dd className="text-ink" data-testid="td-packs">
                <ul className="space-y-0.5">
                  {v.packs.slice(0, 5).map((k) => <li key={k.id}>{nf.format(k.units)} · {t(k.source === "grant" ? "td.packGrant" : "td.packPurchase")} · {shortDate(k.createdAt, locale)}</li>)}
                </ul>
              </dd>
            </>}
            <dt className="text-muted">{t("td.cap")}</dt><dd className="text-ink">{t("td.capValue", { cap: nf.format(x.aiMonthlyTokenCap) })}</dd>
            <dt className="text-muted">{t("td.last")}</dt><dd className="text-ink">{x.lastActivityAt ? ago(x.lastActivityAt, now, t) : t("tn.lastNever")}</dd>
          </dl>
        </Card>
      </section>

      {v.billing && (
        <Card className="mb-4">
          <section aria-labelledby="td-billing" data-testid="billing-card">
            <h2 id="td-billing" className="text-base font-semibold text-ink">{t("bl.title")}</h2>
            {sub?.status ? (
              <dl className="mt-3 grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-2 text-sm">
                <dt className="text-muted">{t("bl.status")}</dt>
                <dd><Badge tone={SUB_TONE[sub.status]}>{t(`sub.st.${sub.status}`)}</Badge></dd>
                {sub.plan && <><dt className="text-muted">{t("bl.plan")}</dt><dd className="text-ink">{t(`plan.${sub.plan}`)}</dd></>}
                {sub.amount != null && sub.currency && <><dt className="text-muted">{t("bl.amount")}</dt><dd className="text-ink">{formatMoney(sub.amount, sub.currency, locale)}</dd></>}
                {sub.currentPeriodEnd && (
                  <><dt className="text-muted">{t("bl.next")}</dt>
                  <dd className="text-ink">{sub.cancelAtPeriodEnd ? t("bl.cancels", { date: shortDate(sub.cancelAt ?? sub.currentPeriodEnd, locale) }) : shortDate(sub.currentPeriodEnd, locale)}</dd></>
                )}
              </dl>
            ) : <p className="mt-2 text-sm text-muted">{t("bl.none")}</p>}
            {v.billing.stripeUrl && (
              <p className="mt-3 text-sm"><a href={v.billing.stripeUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center font-medium text-brand underline underline-offset-2">{t("bl.stripe")}</a></p>
            )}
            <div className="mt-4 border-t border-line pt-4">
              <OfferPanel tenantId={x.id} name={x.name} canQuote={v.billing.canQuote} liveOnPro={v.billing.liveOnPro}
                openOfferText={v.billing.offer ? t("bl.offerOpen", { amount: formatMoney(v.billing.offer.amount, v.billing.offer.currency, locale) }) : null} />
            </div>
            <div className="mt-4 border-t border-line pt-4">
              <h3 className="text-sm font-semibold text-ink">{t("bl.tax")}</h3>
              {v.billing.tax ? (
                <dl className="mt-2 grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted">{t("bl.rfc")}</dt><dd className="break-all font-mono text-xs text-ink">{v.billing.tax.rfc}</dd>
                  <dt className="text-muted">{t("bl.legalName")}</dt><dd className="break-words text-ink">{v.billing.tax.legalName}</dd>
                  <dt className="text-muted">{t("bl.taxRegime")}</dt><dd className="text-ink">{v.billing.tax.taxRegime}</dd>
                  <dt className="text-muted">{t("bl.postalCode")}</dt><dd className="text-ink">{v.billing.tax.postalCode}</dd>
                  <dt className="text-muted">{t("bl.cfdiUse")}</dt><dd className="text-ink">{v.billing.tax.cfdiUse}</dd>
                  <dt className="text-muted">{t("bl.email")}</dt><dd className="break-all text-ink">{v.billing.tax.email}</dd>
                </dl>
              ) : <p className="mt-2 text-sm text-muted">{t("bl.taxNone")}</p>}
              <p className="mt-2 text-xs text-muted">{t("bl.taxPrivate")}</p>
            </div>
          </section>
        </Card>
      )}

      {v.mp && (
        <Card className="mb-4">
          <section aria-labelledby="td-mp" data-testid="mp-card">
            <h2 id="td-mp" className="text-base font-semibold text-ink">{t("mp.title")}</h2>
            {v.mp.subscriptions.length === 0 ? <p className="mt-2 text-sm text-muted">{t("mp.none")}</p> : (
              <ul className="mt-2 divide-y divide-line text-sm" data-testid="mp-subs">
                {v.mp.subscriptions.map((s) => (
                  <li key={s.preapprovalId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="text-ink">{t(`plan.${s.plan}`)} · {formatMoney(s.amountCents, s.currency, locale)} · {shortDate(s.createdAt, locale)}</span>
                    <span className="flex items-center gap-2">
                      {s.status === "authorized" && s.nextPaymentDate && <span className="text-xs text-muted">{t("bl.next")}: {shortDate(s.nextPaymentDate, locale)}</span>}
                      {s.status === "cancelled" && s.endsAt && <span className="text-xs text-muted">{t("mp.until", { date: shortDate(s.endsAt, locale) })}</span>}
                      <Badge tone={MP_TONE[s.status]}>{t(`mp.st.${s.status}`)}</Badge>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {v.mp.packOrders.length > 0 && (
              <div className="mt-4 border-t border-line pt-4">
                <h3 className="text-sm font-semibold text-ink">{t("mp.packs")}</h3>
                <ul className="mt-2 space-y-1 text-sm text-ink" data-testid="mp-packs">
                  {v.mp.packOrders.map((o) => (
                    <li key={o.id} className="flex flex-wrap justify-between gap-2">
                      <span>{shortDate(o.paidAt ?? o.createdAt, locale)} · {nf.format(o.units)} UIA · {formatMoney(o.amountCents, o.currency, locale)}</span>
                      <Badge tone={o.status === "paid" ? "good" : "neutral"}>{t(o.status === "paid" ? "mp.paid" : "mp.unpaid")}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-4 border-t border-line pt-4">
              <h3 className="text-sm font-semibold text-ink">{t("bl.tax")}</h3>
              {v.mp.tax ? (
                <dl className="mt-2 grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted">{t("bl.rfc")}</dt><dd className="break-all font-mono text-xs text-ink">{v.mp.tax.rfc}</dd>
                  <dt className="text-muted">{t("bl.legalName")}</dt><dd className="break-words text-ink">{v.mp.tax.legalName}</dd>
                  <dt className="text-muted">{t("bl.taxRegime")}</dt><dd className="text-ink">{v.mp.tax.taxRegime}</dd>
                  <dt className="text-muted">{t("bl.postalCode")}</dt><dd className="text-ink">{v.mp.tax.postalCode}</dd>
                  <dt className="text-muted">{t("bl.cfdiUse")}</dt><dd className="text-ink">{v.mp.tax.cfdiUse}</dd>
                  <dt className="text-muted">{t("bl.email")}</dt><dd className="break-all text-ink">{v.mp.tax.email}</dd>
                </dl>
              ) : <p className="mt-2 text-sm text-muted">{t("bl.taxNone")}</p>}
              <p className="mt-2 text-xs text-muted">{t("mp.cfdi")}</p>
            </div>
          </section>
        </Card>
      )}

      <Card className="mb-4">
        <h2 className="text-base font-semibold text-ink">{t("ai.detail")}</h2>
        {v.ai
          ? <ModelCostTable month={v.ai.current} locale={locale} t={t} caption={t("ai.detail")} />
          : <p role="status" className="mt-3 text-sm text-muted">{t("ai.unavailable")}</p>}
        {v.ai?.current.estimated && <p className="mt-3 text-xs text-muted">{t("ai.estimatedNote", { model: v.ai.defaultModel })}</p>}
      </Card>

      <Card>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold text-ink">{t("td.log")}</h2>
          <span className="text-xs text-muted">{t("td.logHint")}</span>
        </div>
        {v.log.length === 0 ? <p className="mt-3 text-sm text-muted">{t("td.logEmpty")}</p> : (
          <ul className="mt-2 divide-y divide-line">
            {v.log.map((r, i) => (
              <li key={`${r.createdAt}-${i}`} className="flex flex-wrap gap-x-4 gap-y-1 py-2.5 text-sm">
                <time dateTime={r.createdAt} className="min-w-32 text-xs text-muted">{shortDate(r.createdAt, locale, true)}</time>
                <span className="text-ink"><b className="font-semibold">{actorLabel(r.actor, r.action, v.admin.userId, t)}</b> · {describeEvent(r.action, r.detail, t)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Privacy t={t} />
    </>
  );
}
