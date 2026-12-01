"use client";
// Fiscal data form ("Datos de facturación (CFDI)"). Owner / admin only (the page decides; the actions re-check).
// The values are never logged. The delete button asks the browser to confirm first.
import { useActionState, useId } from "react";
import { Button, inputCls } from "@/components/ui";
import { useT } from "@/lib/i18n-client";
import { deleteTaxInfoAction, saveTaxInfoAction, type TaxState } from "./actions";
import { billingDict } from "./dict";
import { CFDI_USES, TAX_REGIMES, withCurrent } from "./fiscal";

export interface TaxValues { rfc: string; legalName: string; taxRegime: string; postalCode: string; cfdiUse: string; email: string }

export function TaxInfoForm({ initial, defaultEmail }: { initial: TaxValues | null; defaultEmail: string }) {
  const t = useT(billingDict);
  const id = useId();
  const [state, save, saving] = useActionState<TaxState, FormData>(saveTaxInfoAction, { status: "idle" });
  const [del, remove, deleting] = useActionState<TaxState, FormData>(deleteTaxInfoAction, { status: "idle" });
  const v = initial ?? { rfc: "", legalName: "", taxRegime: "", postalCode: "", cfdiUse: "G03", email: defaultEmail };
  const last = del.status !== "idle" ? del : state;
  const bad = (f: string) => state.status === "invalid" && state.field === f;
  const label = "mb-1 block text-sm font-medium text-ink";
  const err = (f: string) => (bad(f) ? <span id={`${id}-${f}-e`} className="mt-1 block text-xs text-danger">{t(`tax.err.${f}`)}</span> : null);
  const aria = (f: string) => (bad(f) ? { "aria-invalid": true as const, "aria-describedby": `${id}-${f}-e` } : {});
  const message = last.status === "saved" ? t("tax.saved") : last.status === "deleted" ? t("tax.deleted") : last.status === "failed" ? t("tax.failed") : last.status === "invalid" ? t("tax.invalid") : "";

  return (
    <div>
      <form action={save} className="grid gap-4 sm:grid-cols-2" key={initial ? "saved" : "new"}>
        <div>
          <label htmlFor={`${id}-rfc`} className={label}>{t("tax.rfc")}</label>
          <input id={`${id}-rfc`} name="rfc" required minLength={12} maxLength={13} defaultValue={v.rfc} autoComplete="off" autoCapitalize="characters" spellCheck={false} className={`${inputCls} min-h-11 uppercase`} {...aria("rfc")} />
          {err("rfc")}
        </div>
        <div>
          <label htmlFor={`${id}-legalName`} className={label}>{t("tax.legalName")}</label>
          <input id={`${id}-legalName`} name="legalName" required maxLength={254} defaultValue={v.legalName} autoComplete="organization" className={`${inputCls} min-h-11`} {...aria("legalName")} />
          {err("legalName")}
        </div>
        <div>
          <label htmlFor={`${id}-taxRegime`} className={label}>{t("tax.taxRegime")}</label>
          <select id={`${id}-taxRegime`} name="taxRegime" required defaultValue={v.taxRegime} className={`${inputCls} min-h-11`} {...aria("taxRegime")}>
            <option value="">{t("tax.choose")}</option>
            {withCurrent(TAX_REGIMES, v.taxRegime).map(([k, name]) => <option key={k} value={k}>{k === name ? k : `${k} · ${name}`}</option>)}
          </select>
          {err("taxRegime")}
        </div>
        <div>
          <label htmlFor={`${id}-postalCode`} className={label}>{t("tax.postalCode")}</label>
          <input id={`${id}-postalCode`} name="postalCode" required inputMode="numeric" pattern="[0-9]{5}" maxLength={5} defaultValue={v.postalCode} autoComplete="postal-code" className={`${inputCls} min-h-11`} {...aria("postalCode")} />
          {err("postalCode")}
        </div>
        <div>
          <label htmlFor={`${id}-cfdiUse`} className={label}>{t("tax.cfdiUse")}</label>
          <select id={`${id}-cfdiUse`} name="cfdiUse" required defaultValue={v.cfdiUse} className={`${inputCls} min-h-11`} {...aria("cfdiUse")}>
            <option value="">{t("tax.choose")}</option>
            {withCurrent(CFDI_USES, v.cfdiUse).map(([k, name]) => <option key={k} value={k}>{k === name ? k : `${k} · ${name}`}</option>)}
          </select>
          {err("cfdiUse")}
        </div>
        <div>
          <label htmlFor={`${id}-email`} className={label}>{t("tax.email")}</label>
          <input id={`${id}-email`} name="email" type="email" required maxLength={254} defaultValue={v.email} autoComplete="email" className={`${inputCls} min-h-11`} aria-describedby={`${id}-email-h`} {...aria("email")} />
          <span id={`${id}-email-h`} className="mt-1 block text-xs text-muted">{t("tax.hint")}</span>
          {err("email")}
        </div>
        <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
          <Button type="submit" disabled={saving}>{saving ? t("tax.saving") : t("tax.save")}</Button>
          <p role="status" aria-live="polite" className={`min-h-5 text-sm ${last.status === "saved" || last.status === "deleted" ? "text-ok" : "text-danger"}`}>{message}</p>
        </div>
      </form>
      {initial && (
        <form action={remove} className="mt-2" onSubmit={(e) => { if (!window.confirm(t("tax.delete") + "?")) e.preventDefault(); }}>
          <Button type="submit" variant="ghost" disabled={deleting}>{t("tax.delete")}</Button>
        </form>
      )}
      <p className="mt-3 text-xs text-muted">{t("tax.private")}</p>
    </div>
  );
}
