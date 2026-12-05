// Plan y uso (every member can view): plan, this month's AI units (UIA) and pack balance, conversations, team size and
// the plans table. The plans (names, descriptions, what they include, "Contactar con un agente de ventas") come from
// the SAME source as the public /precios page (lib/platform/content.ts `pricing`), so both always say the same thing.
// BILLING_PROVIDER=mercadopago: every paid plan has "Contratar" (owner only, Mercado Pago subscription), the live
// subscription can be cancelled, and paid plans can buy a UIA pack (MpBilling.tsx).
// BILLING_PROVIDER=stripe (off since 2026-12-04, code kept): Pro shows its Stripe
// price and "Suscribirme a Pro" (owner only), Negocio shows the business's own open proposal, a subscribed business sees
// its status and the Stripe portal, and owner/admin can leave their fiscal data for the CFDI.
// The plan itself is only ever changed by the provider's webhook, never by the ?checkout= / ?mp= parameters of this page.
import { Badge, Button, Card, LinkButton, Meter, PageHeader } from "@/components/ui";
import { requireMemberPage } from "@/components/guards";
import { getLocale, makeT } from "@/lib/i18n";
import { getData } from "@/lib/data";
import { hasLiveSubscription } from "@/lib/data/rules";
import type { SubscriptionStatus, TaxInfo, TenantPlan } from "@/lib/data/types";
import { fmtDay, formatMoney, priceLine } from "@/lib/billing/format";
import { hasRole } from "@/lib/auth/roles";
import { loadBillingView, loadMpView, loadUsageSummary } from "./data";
import { MpNotices, MpPackCard, MpPlanAction, MpSubscriptionCard } from "./MpBilling";
import { adminPlanAction, portalAction, subscribeAction } from "./actions";
import { billingDict } from "./dict";
import { TaxInfoForm } from "./TaxInfoForm";
import { fmtDate, fmtMonth, fmtNum } from "./usage";
import { pricing } from "@/lib/platform/content";

export const dynamic = "force-dynamic";

const STATUS_TONE: Record<SubscriptionStatus, "good" | "warn" | "bad" | "info" | "neutral"> = {
  active: "good", trialing: "info", past_due: "warn", canceled: "neutral", unpaid: "bad", incomplete: "warn", incomplete_expired: "bad", paused: "neutral",
};
const ERRORS = ["not_configured", "forbidden", "no_offer", "no_customer", "demo", "test_mode", "failed"];

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function BillingPage({ searchParams }: { searchParams?: Promise<SP> } = {}) {
  const s = await requireMemberPage();
  const locale = await getLocale();
  const t = makeT(billingDict, locale);
  const pc = pricing[locale];
  const now = new Date();
  const sp: SP = (await searchParams) ?? {};
  const [view, mp] = await Promise.all([loadBillingView(s.tenantId, s.role, s.userId), loadMpView(s.tenantId, s.role, s.userId, now)]);
  // After the Mercado Pago checks (an overdue subscription may have moved the plan), so the usage shows the current plan.
  const [u, members, platformAdmin] = await Promise.all([
    loadUsageSummary(s.tenantId, now), getData().members.list(s.tenantId),
    getData().platformAdmins.isPlatformAdmin(s.userId).then((v) => v === true, () => false),
  ]);
  const planSet = one(sp.plan_set);
  const planName = (id: string) => pc.plans.find((p) => p.id === id)?.name ?? id;
  const renews = fmtDate(u.renewsAt, locale);
  const num = (v: number) => fmtNum(v, locale);
  const aiText = u.ai.noCap ? t("ai.none") : t("ai.value", { p: u.ai.percent });

  const owner = s.role === "owner";
  const sub = view.billing;
  const live = hasLiveSubscription(sub?.status);
  const checkout = one(sp.checkout);
  // Just back from a successful payment: the webhook has not necessarily landed yet. Do not offer to pay again.
  const confirming = view.enabled && checkout === "success" && !live;
  const canPay = view.enabled && view.canPay && !confirming;
  const error = one(sp.billing_error);
  const note = "mb-4 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink";

  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />
      {!view.enabled && !mp.enabled && <p className={note} role="note">💳 {t("notice")}</p>}
      {mp.enabled && <MpNotices mp={mp} back={one(sp.mp)} error={one(sp.mp_error)} t={t} />}
      {view.enabled && view.testMode && <p className={note} role="note" data-testid="test-mode">{t("testmode")}</p>}
      {view.enabled && checkout === "success" && <p className={note} role="status" data-testid="checkout-success">{t("checkout.success")}</p>}
      {view.enabled && checkout === "canceled" && <p className={note} role="status" data-testid="checkout-canceled">{t("checkout.canceled")}</p>}
      {view.enabled && ERRORS.includes(error) && <p className="mb-4 rounded-xl border border-danger/40 bg-surface px-4 py-3 text-sm text-danger" role="alert" data-testid="billing-error">{t(`err.${error}`)}</p>}
      {view.enabled && sub?.status === "past_due" && (
        <p className="mb-4 rounded-xl border border-amber-300 bg-surface px-4 py-3 text-sm text-ink" role="alert" data-testid="past-due">{owner ? t("pastdue.owner") : t("pastdue.member")}</p>
      )}

      <Card className="mb-6">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold text-ink">{t("usage.title", { month: fmtMonth(now, locale) })}</h2>
          <span className="text-sm text-muted">{t("usage.renews", { date: renews })}</span>
        </div>
        <div className="grid gap-6 md:grid-cols-3">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-ink">{t("conv")}</span>
              <span className="text-sm font-semibold text-ink">{u.conversationsCapped ? t("conv.capped", { n: num(u.conversations) }) : num(u.conversations)}</span>
            </div>
            <p className="mt-2 text-xs text-muted">{t("conv.hint")}</p>
          </div>
          <div>
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <span className="font-medium text-ink">{t("ai")}</span>
              <span className="text-sm text-ink"><strong>{u.ai.noCap ? "—" : `${u.ai.percent}%`}</strong></span>
            </div>
            <Meter percent={u.ai.percent} label={t("ai.meter")} valueText={aiText} tone={u.ai.overCap || u.ai.noCap ? "bad" : "brand"} />
            {!u.ai.noCap && (
              <p className="mt-2 text-xs text-muted" data-testid="uia-detail">{t("ai.detail", { used: num(Math.min(u.ai.used, u.ai.cap)), cap: num(u.ai.cap), remaining: num(u.ai.remaining) })}</p>
            )}
            {u.ai.packBalance > 0 && <p className="mt-1 text-xs text-ink" data-testid="uia-packs">{t("ai.pack", { n: num(u.ai.packBalance) })}</p>}
            <p className={`mt-1 text-xs ${u.ai.overCap || u.ai.noCap ? "text-danger" : "text-muted"}`} role={u.ai.overCap ? "status" : undefined}>
              {u.ai.noCap ? t("ai.none") : u.ai.overCap ? t("ai.over", { date: renews }) : t("ai.hint")}
            </p>
          </div>
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-ink">{t("team")}</span>
              <span className="text-sm font-semibold text-ink">{num(members.length)}</span>
            </div>
            <p className="mt-2 text-xs text-muted">{t("team.hint")}</p>
          </div>
        </div>
      </Card>

      {view.enabled && sub?.status && (
        <Card className="mb-6">
          <section aria-labelledby="subscription" data-testid="subscription">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="subscription" className="text-base font-semibold text-ink">{t("sub.title")}</h2>
              <Badge tone={STATUS_TONE[sub.status]}>{t(`sub.status.${sub.status}`)}</Badge>
            </div>
            <p className="mt-2 text-sm text-ink">
              {sub.plan && <strong>{t("sub.plan", { plan: pc.plans.find((p) => p.id === sub.plan)?.name ?? sub.plan })}</strong>}
              {sub.amount != null && sub.currency && <> · {priceLine({ amount: sub.amount, currency: sub.currency, taxBehavior: "unspecified" }, locale)}</>}
            </p>
            {sub.currentPeriodEnd && live && (
              <p className="mt-1 text-sm text-muted">
                {sub.cancelAtPeriodEnd && (sub.cancelAt ?? sub.currentPeriodEnd) ? t("sub.cancels", { date: fmtDay((sub.cancelAt ?? sub.currentPeriodEnd)!, locale) }) : t("sub.renews", { date: fmtDay(sub.currentPeriodEnd, locale) })}
              </p>
            )}
            {sub.stripeCustomerId && view.canPay && (
              owner ? (
                <form action={portalAction} className="mt-4">
                  <Button type="submit" variant="secondary">{t("sub.manage")}</Button>
                  <p className="mt-2 text-xs text-muted">{t("sub.manageHint")}</p>
                </form>
              ) : <p className="mt-3 text-xs text-muted">{t("sub.ownerOnly")}</p>
            )}
          </section>
        </Card>
      )}

      {platformAdmin && (
        <section className="mb-6 rounded-2xl border border-dashed border-brand/50 bg-surface p-5" aria-labelledby="admin-plan" data-testid="admin-plan">
          <h2 id="admin-plan" className="text-base font-semibold text-ink">{t("admin.title")}</h2>
          <p className="mt-1 text-sm text-muted">{t("admin.body")}</p>
          {planSet === "1" && <p className="mt-3 text-sm text-ink" role="status" data-testid="admin-plan-done">{t("admin.done", { plan: planName(u.plan) })}</p>}
          {planSet === "0" && <p className="mt-3 text-sm text-danger" role="alert">{t("admin.failed")}</p>}
          <div className="mt-4 flex flex-wrap gap-2">
            {pc.plans.map((p) => p.id === u.plan ? (
              <span key={p.id} className="inline-flex min-h-11 items-center rounded-full border-2 border-brand px-4 text-sm font-semibold text-ink" aria-current="true">
                {p.name} · {t("plan.yours")}
              </span>
            ) : (
              <form key={p.id} action={adminPlanAction}>
                <input type="hidden" name="plan" value={p.id} />
                <Button type="submit" variant="secondary">{p.name}</Button>
              </form>
            ))}
          </div>
        </section>
      )}

      {mp.enabled && <MpSubscriptionCard mp={mp} owner={owner} planName={planName} locale={locale} t={t} />}
      {mp.enabled && <MpPackCard mp={mp} owner={owner} plan={u.plan} locale={locale} t={t} />}

      <h2 className="mb-3 text-base font-semibold text-ink">{t("plans")}</h2>
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {pc.plans.map((p) => {
          const mine = (p.id as TenantPlan) === u.plan;
          const showProPrice = view.enabled && p.id === "pro" && !!view.proPrice;
          const showOffer = view.enabled && p.id === "business" && !mine && !live && !!view.offer;
          return (
            <li key={p.id} className={`flex flex-col rounded-2xl border bg-surface p-5 shadow-sm ${mine ? "border-2 border-brand" : "border-line"}`} aria-current={mine ? "true" : undefined}>
              <div className="flex items-start justify-between gap-2">
                <h3 className="text-xl font-semibold text-ink [font-family:var(--heading-font)]">{p.name}</h3>
                {mine && <Badge tone="info">{t("plan.yours")}</Badge>}
              </div>
              <p className="mt-1 text-sm text-muted">{p.for}</p>
              <p className="mt-3 text-sm text-ink" data-testid={`plan-price-${p.id}`}>
                <strong className="text-lg">{p.price === 0 ? pc.freePrice : `$${num(p.price)}`}</strong> {pc.perMonth}{p.price > 0 && <> {pc.plusTax}</>}
              </p>
              <p className="mt-1 font-mono text-sm text-ink">{p.uia === null ? pc.noAi : `${num(p.uia)} ${pc.uiaUnit}`}</p>
              {showProPrice && view.proPrice && <p className="mt-2 text-base font-semibold text-ink" data-testid="pro-price">{priceLine(view.proPrice, locale)}</p>}
              <ul className="mt-4 flex-1 space-y-2 text-sm text-ink">
                {p.items.map((i) => <li key={i} className="flex gap-2"><span aria-hidden className="text-brand">✓</span>{i}</li>)}
              </ul>
              {showOffer && view.offer && (
                <div className="mt-4 rounded-xl border border-brand/40 bg-canvas p-3" data-testid="offer">
                  <p className="text-sm font-semibold text-ink">{t("biz.offerTitle")}</p>
                  <p className="mt-1 text-sm text-ink">{t("biz.offerBody", { amount: formatMoney(view.offer.amount, view.offer.currency, locale) })}</p>
                  {!owner ? <p className="mt-2 text-xs text-muted">{t("biz.askOwner")}</p>
                    : confirming ? <p className="mt-2 text-xs text-muted">{t("checkout.confirming")}</p>
                    : canPay ? (
                      <form action={subscribeAction} className="mt-3">
                        <input type="hidden" name="plan" value="business" />
                        <Button type="submit">{t("biz.accept")}</Button>
                        <p className="mt-2 text-xs text-muted">{t("biz.offerNote")}</p>
                      </form>
                    ) : <p className="mt-2 text-xs text-muted">{t("pro.noPrice")}</p>}
                </div>
              )}
              <div className="mt-5">
                {mine
                  ? <p className="rounded-full border border-line px-4 py-2 text-center text-sm text-muted">{t("plan.current")}</p>
                  : mp.enabled ? <MpPlanAction id={p.id} mp={mp} owner={owner} currentPlan={u.plan} planName={planName} locale={locale} t={t} />
                  : <PlanAction id={p.id} salesCta={pc.salesCta} enabled={view.enabled} live={live} showProPrice={showProPrice} showOffer={showOffer} owner={owner} canPay={canPay} confirming={confirming} t={t} />}
              </div>
            </li>
          );
        })}
      </ul>
      <p className="mt-4 text-sm text-muted">{t("plan.change")} <a className="font-medium text-brand underline underline-offset-2" href="/contacto">{pc.salesCta}</a></p>

      {(view.enabled || mp.enabled) && hasRole(s.role, "admin") && (
        <section className="mt-8 rounded-2xl border border-line bg-surface p-5" aria-labelledby="tax-info" data-testid="tax-info">
          <h2 id="tax-info" className="text-base font-semibold text-ink">{t("tax.title")}</h2>
          <p className="mb-4 mt-1 text-sm text-muted">{t(mp.enabled ? "tax.body.mp" : "tax.body")}</p>
          <TaxInfoForm
            initial={taxOf(view.tax ?? mp.tax)}
            defaultEmail={s.email} />
        </section>
      )}

      <section className="mt-8 rounded-2xl border border-dashed border-line bg-surface p-5" aria-labelledby="assisted-setup" data-testid="assisted-setup">
        <h2 id="assisted-setup" className="text-base font-semibold text-ink">{t("assist.title")}</h2>
        <p className="mt-1 text-sm text-muted">{t("assist.body")}</p>
        <ul className="mt-3 space-y-1 text-sm text-ink">
          {[1, 2, 3].map((i) => <li key={i} className="flex gap-2"><span aria-hidden className="text-brand">✓</span>{t(`assist.i${i}`)}</li>)}
        </ul>
        <div className="mt-4"><LinkButton href="/contacto" variant="secondary">{pc.salesCta}</LinkButton></div>
      </section>
    </>
  );
}

function taxOf(x: TaxInfo | null) {
  return x ? { rfc: x.rfc, legalName: x.legalName, taxRegime: x.taxRegime, postalCode: x.postalCode, cfdiUse: x.cfdiUse, email: x.email } : null;
}

/** The button under a plan you are NOT on. Free never has one; Pro / Negocio go to sales unless Stripe offers a way to pay. */
function PlanAction({ id, salesCta, enabled, live, showProPrice, showOffer, owner, canPay, confirming, t }: {
  id: string; salesCta: string; enabled: boolean; live: boolean; showProPrice: boolean; showOffer: boolean; owner: boolean; canPay: boolean; confirming: boolean; t: (k: string) => string;
}) {
  if (id === "free") return null;
  if (!enabled) return <LinkButton href={`/contacto?plan=${id}`}>{salesCta}</LinkButton>;
  if (id === "pro") {
    if (live) return null; // changes of an active subscription go through the Stripe portal
    if (!showProPrice || (!canPay && !confirming)) return <LinkButton href="/contacto?plan=pro">{salesCta}</LinkButton>;
    if (confirming) return <p className="rounded-xl border border-line px-4 py-2 text-center text-sm text-muted" data-testid="confirming">{t("checkout.confirming")}</p>;
    return owner ? (
      <form action={subscribeAction}>
        <input type="hidden" name="plan" value="pro" />
        <Button type="submit" className="w-full">{t("pro.subscribe")}</Button>
      </form>
    ) : <p className="rounded-xl border border-line px-4 py-2 text-center text-sm text-muted">{t("pro.askOwner")}</p>;
  }
  return showOffer ? null : <LinkButton href={`/contacto?plan=${id}`}>{salesCta}</LinkButton>;
}
