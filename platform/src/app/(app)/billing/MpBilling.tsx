// "Plan y uso" with Mercado Pago (BILLING_PROVIDER=mercadopago): notices, the live subscription (with a two-step
// cancel), the plan buttons and the UIA pack. Server components: plain forms posting to the server actions. Only the
// OWNER sees buttons; the price always comes from the server (PLAN_PRICE_MXN + IVA).
import { Badge, Button, Card } from "@/components/ui";
import { PLAN_PRICE_MXN, UIA_PACK, withIvaCents } from "@/lib/data/rules";
import type { MpPlan, MpSubscriptionStatus, TenantPlan } from "@/lib/data/types";
import { fmtDay, formatMoney } from "@/lib/billing/format";
import { mpBuyPackAction, mpCancelAction, mpSubscribeAction } from "./actions";
import type { MpView } from "./data";

type T = (k: string, v?: Record<string, string | number>) => string;
type Locale = "es" | "en";
const TONE: Record<MpSubscriptionStatus, "good" | "warn" | "neutral" | "info"> = { authorized: "good", paused: "warn", pending: "info", cancelled: "neutral" };
const MP_ERRORS = ["not_configured", "forbidden", "demo", "test_mode", "already", "no_email", "free_plan", "failed"];
const note = "mb-4 rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink";

export function MpNotices({ mp, back, error, t }: { mp: MpView; back: string; error: string; t: T }) {
  return (
    <>
      {mp.testMode && <p className={note} role="note" data-testid="mp-test-mode">{t("mp.testmode")}</p>}
      {(back === "subscription" || back === "pack") && <p className={note} role="status" data-testid="mp-back">{t(`mp.back.${back}`)}</p>}
      {back === "cancelled" && <p className={note} role="status" data-testid="mp-cancelled">{t("mp.cancelled")}</p>}
      {MP_ERRORS.includes(error) && <p className="mb-4 rounded-xl border border-danger/40 bg-surface px-4 py-3 text-sm text-danger" role="alert" data-testid="mp-error">{t(`mp.err.${error}`)}</p>}
    </>
  );
}

export function MpSubscriptionCard({ mp, owner, planName, locale, t }: { mp: MpView; owner: boolean; planName: (id: string) => string; locale: Locale; t: T }) {
  const s = mp.current;
  if (!s && !mp.pending) return null;
  return (
    <Card className="mb-6">
      <section aria-labelledby="mp-subscription" data-testid="mp-subscription">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="mp-subscription" className="text-base font-semibold text-ink">{t("mp.sub.title")}</h2>
          {s && <Badge tone={TONE[s.status]}>{t(`mp.sub.status.${s.status}`)}</Badge>}
        </div>
        {s && (
          <>
            <p className="mt-2 text-sm text-ink"><strong>{t("mp.sub.plan", { plan: planName(s.plan) })}</strong> · {t("mp.sub.amount", { amount: formatMoney(s.amountCents, s.currency, locale) })}</p>
            {s.status === "authorized" && s.nextPaymentDate && <p className="mt-1 text-sm text-muted">{t("mp.sub.next", { date: fmtDay(s.nextPaymentDate, locale) })}</p>}
            {s.status === "paused" && <p className="mt-1 text-sm text-ink">{t("mp.sub.paused")}</p>}
            {s.status === "cancelled" && s.endsAt && <p className="mt-1 text-sm text-ink" data-testid="mp-ends">{t("mp.sub.endsAt", { date: fmtDay(s.endsAt, locale) })}</p>}
            <p className="mt-1 text-xs text-muted">{t("mp.sub.manage")}</p>
            {owner && mp.canPay && s.status !== "cancelled" && (
              <details className="mt-4">
                <summary className="inline-flex min-h-11 cursor-pointer items-center text-sm font-medium text-danger underline underline-offset-2">{t("mp.cancel")}</summary>
                <form action={mpCancelAction} className="mt-2 rounded-xl border border-danger/40 p-3">
                  <input type="hidden" name="confirm" value="yes" />
                  <p className="text-sm text-ink">{t("mp.cancel.body")}</p>
                  <Button type="submit" variant="secondary" className="mt-3">{t("mp.cancel.confirm")}</Button>
                </form>
              </details>
            )}
          </>
        )}
        {mp.pending && <p className="mt-2 text-sm text-muted" data-testid="mp-pending">{t("mp.sub.pending")}</p>}
      </section>
    </Card>
  );
}

/** The button under a paid plan the business is NOT on. */
export function MpPlanAction({ id, mp, owner, currentPlan, planName, locale, t }: { id: string; mp: MpView; owner: boolean; currentPlan: TenantPlan; planName: (id: string) => string; locale: Locale; t: T }) {
  if (id === "free" || !(id in PLAN_PRICE_MXN)) return null;
  if (!owner) return <p className="rounded-xl border border-line px-4 py-2 text-center text-sm text-muted">{t("mp.askOwner")}</p>;
  if (!mp.canPay) return null;
  const plan = id as MpPlan;
  const amount = formatMoney(withIvaCents(PLAN_PRICE_MXN[plan]), "mxn", locale);
  const change = mp.current?.status === "authorized" && currentPlan !== "free";
  return (
    <form action={mpSubscribeAction} data-testid={`mp-subscribe-${plan}`}>
      <input type="hidden" name="plan" value={plan} />
      <Button type="submit" className="w-full">{t(change ? "mp.change" : "mp.subscribe", { plan: planName(plan) })}</Button>
      <p className="mt-2 text-xs text-muted">{t(change ? "mp.change.note" : "mp.subscribe.note", { amount })}</p>
    </form>
  );
}

export function MpPackCard({ mp, owner, plan, locale, t }: { mp: MpView; owner: boolean; plan: TenantPlan; locale: Locale; t: T }) {
  const num = (n: number) => new Intl.NumberFormat(locale === "en" ? "en-US" : "es-MX").format(n);
  return (
    <section className="mb-6 rounded-2xl border border-line bg-surface p-5" aria-labelledby="mp-pack" data-testid="mp-pack">
      <h2 id="mp-pack" className="text-base font-semibold text-ink">{t("mp.pack.title")}</h2>
      <p className="mt-1 text-sm text-ink">{t("mp.pack.body", {
        units: num(UIA_PACK.units), price: formatMoney(UIA_PACK.priceMxn * 100, "mxn", locale), total: formatMoney(withIvaCents(UIA_PACK.priceMxn), "mxn", locale),
      })}</p>
      {plan === "free" ? <p className="mt-3 text-sm text-muted">{t("mp.pack.free")}</p>
        : !owner ? <p className="mt-3 text-sm text-muted">{t("mp.pack.askOwner")}</p>
        : mp.canPay ? (
          <form action={mpBuyPackAction} className="mt-3">
            <Button type="submit">{t("mp.pack.buy")}</Button>
          </form>
        ) : null}
      {mp.packs.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-semibold text-ink">{t("mp.pack.history")}</h3>
          <ul className="mt-2 space-y-1 text-sm text-ink" data-testid="mp-pack-history">
            {mp.packs.slice(0, 5).map((o) => (
              <li key={o.id} className="flex flex-wrap justify-between gap-2">
                <span>{fmtDay(o.paidAt ?? o.createdAt, locale)} · {num(o.units)} UIA · {formatMoney(o.amountCents, o.currency, locale)}</span>
                <Badge tone={o.status === "paid" ? "good" : "neutral"}>{t(o.status === "paid" ? "mp.pack.paid" : "mp.pack.pending")}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
