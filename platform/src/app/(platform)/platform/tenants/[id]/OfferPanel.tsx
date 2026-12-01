"use client";
// "Negocio" quote of one business: create (monthly MXN price, VAT included) or cancel the open one. The server action
// re-checks the platform admin, validates the amount, creates the Stripe price and writes the audit row.
import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { inputCls } from "@/components/ui";
import { useT } from "@/lib/i18n-client";
import { consoleDict } from "@/lib/platform/console-dict";
import type { ActionResult } from "@/lib/platform/console";
import { cancelOfferAction, createOfferAction } from "../../actions";

export function OfferPanel({ tenantId, name, openOfferText, canQuote, liveOnPro }: { tenantId: string; name: string; openOfferText: string | null; canQuote: boolean; liveOnPro: boolean }) {
  const t = useT(consoleDict);
  const router = useRouter();
  const id = useId();
  const [pesos, setPesos] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  function run(job: () => Promise<ActionResult>, okText: string) {
    setMsg(null);
    start(async () => {
      let r: ActionResult;
      try { r = await job(); } catch { r = { ok: false, error: "failed" }; }
      if (r.ok) { setMsg({ ok: true, text: okText }); setPesos(""); router.refresh(); }
      else setMsg({ ok: false, text: t(`err.${r.error}`) });
    });
  }

  return (
    <div>
      <h3 className="text-sm font-semibold text-ink">{t("bl.offer")}</h3>
      {liveOnPro && <p role="note" data-testid="live-pro-note" className="mt-2 rounded-xl border border-amber-300 px-3 py-2 text-sm text-ink">{t("bl.offerLivePro")}</p>}
      {openOfferText ? (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 basis-64 text-sm text-ink">{openOfferText}</p>
          <button type="button" disabled={pending}
            onClick={() => { if (window.confirm(`${t("bl.offerCancelTitle", { name })}\n${t("bl.offerCancelBody")}`)) run(() => cancelOfferAction({ tenantId }), t("bl.offerCanceled")); }}
            className="inline-flex min-h-11 items-center rounded-xl border border-red-300 bg-surface px-4 text-sm font-medium text-danger hover:bg-red-50 disabled:opacity-50">{t("bl.offerCancel")}</button>
        </div>
      ) : canQuote ? (
        <form className="mt-2 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); if (pesos.trim()) run(() => createOfferAction({ tenantId, pesos: pesos.trim() }), t("bl.offerCreated")); }}>
          <div className="min-w-0 flex-1 basis-56">
            <label htmlFor={`${id}-a`} className="mb-1 block text-sm font-medium text-ink">{t("bl.offerAmount")}</label>
            <input id={`${id}-a`} inputMode="decimal" value={pesos} onChange={(e) => setPesos(e.target.value)} required maxLength={14} placeholder="1499"
              aria-describedby={`${id}-h`} className={`${inputCls} min-h-11`} />
            <span id={`${id}-h`} className="mt-1 block text-xs text-muted">{t("bl.offerAmountHint")}</span>
          </div>
          <button type="submit" disabled={pending || !pesos.trim()}
            className="inline-flex min-h-11 items-center rounded-xl border border-brand bg-brand px-4 text-sm font-medium text-on-brand hover:bg-brand-dark disabled:opacity-50">{t("bl.offerCreate")}</button>
        </form>
      ) : <p className="mt-2 text-sm text-muted">{t("bl.noProduct")}</p>}
      {!openOfferText && canQuote && <p className="mt-2 text-sm text-muted">{t("bl.offerNone")}</p>}
      <p role="status" aria-live="polite" className={`mt-2 min-h-5 text-sm ${msg?.ok ? "text-ok" : "text-danger"}`}>{msg?.text}</p>
    </div>
  );
}
