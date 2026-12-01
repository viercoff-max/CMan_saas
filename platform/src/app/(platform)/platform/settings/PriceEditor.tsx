"use client";
// Model price list (USD per million tokens) with an add / edit form. The server action re-checks the platform admin,
// validates with zod and the data rules, is rate limited and writes an audit row with the model code only.
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button, Field, inputCls } from "@/components/ui";
import { useT } from "@/lib/i18n-client";
import type { ModelPrice } from "@/lib/data/types";
import { consoleDict } from "@/lib/platform/console-dict";
import { setModelPriceAction } from "../actions";

const EMPTY = { model: "", label: "", input: "", cacheWrite: "", cacheRead: "", output: "" };
type Form = typeof EMPTY;
const fromPrice = (p: ModelPrice): Form => ({
  model: p.model, label: p.label, input: String(p.inputPerMtok), cacheWrite: String(p.cacheWritePerMtok), cacheRead: String(p.cacheReadPerMtok), output: String(p.outputPerMtok),
});
// Accepts "0.5" and "0,5"; empty or garbage becomes NaN, which the server rejects.
const num = (v: string) => (v.trim() === "" ? Number.NaN : Number(v.trim().replace(",", ".")));

export function PriceEditor({ prices }: { prices: ModelPrice[] }) {
  const t = useT(consoleDict);
  const router = useRouter();
  const [form, setForm] = useState<Form>(EMPTY);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  function save(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    start(async () => {
      const r = await setModelPriceAction({
        model: form.model.trim(), label: form.label, input: num(form.input), cacheWrite: num(form.cacheWrite), cacheRead: num(form.cacheRead), output: num(form.output),
      }).catch(() => ({ ok: false as const, error: "failed" as const }));
      if (r.ok) { setMsg({ ok: true, text: t("pr.saved") }); setForm(EMPTY); router.refresh(); }
      else setMsg({ ok: false, text: r.error === "invalid" ? t("pr.err") : t(`err.${r.error}`) });
    });
  }

  const price = (k: keyof Form, label: string) => (
    <Field label={label}>
      <input type="text" inputMode="decimal" required value={form[k]} onChange={set(k)} className={inputCls} autoComplete="off" />
    </Field>
  );

  return (
    <>
      <div role="region" aria-label={t("pr.caption")} tabIndex={0} className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[40rem] text-left text-sm">
          <caption className="sr-only">{t("pr.caption")}</caption>
          <thead className="bg-canvas text-xs uppercase tracking-wide text-muted">
            <tr>
              <th scope="col" className="px-3 py-2 font-semibold">{t("pr.col.model")}</th>
              {(["input", "cacheWrite", "cacheRead", "output"] as const).map((c) => <th key={c} scope="col" className="px-3 py-2 text-right font-semibold">{t(`pr.col.${c}`)}</th>)}
              <th scope="col" className="px-3 py-2"><span className="sr-only">{t("pr.edit")}</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {prices.map((p) => (
              <tr key={p.model}>
                <th scope="row" className="px-3 py-2 font-normal">
                  <span className="font-semibold text-ink">{p.label || p.model}</span>
                  <span className="block font-mono text-xs text-muted">{p.model}</span>
                </th>
                <td className="px-3 py-2 text-right tabular-nums text-ink">{p.inputPerMtok}</td>
                <td className="px-3 py-2 text-right tabular-nums text-ink">{p.cacheWritePerMtok}</td>
                <td className="px-3 py-2 text-right tabular-nums text-ink">{p.cacheReadPerMtok}</td>
                <td className="px-3 py-2 text-right tabular-nums text-ink">{p.outputPerMtok}</td>
                <td className="px-3 py-2 text-right">
                  <Button variant="ghost" className="min-h-11 text-sm" onClick={() => { setForm(fromPrice(p)); setMsg(null); }}>
                    {t("pr.edit")}<span className="sr-only"> {p.model}</span>
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <form onSubmit={save} className="mt-4 border-t border-line pt-4" aria-labelledby="pr-form-title">
        <h3 id="pr-form-title" className="text-sm font-semibold text-ink">{t("pr.formTitle")}</h3>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Field label={t("pr.model")} hint={t("pr.modelHint")}>
            <input type="text" required maxLength={64} value={form.model} onChange={set("model")} className={`${inputCls} font-mono`} autoComplete="off" spellCheck={false} />
          </Field>
          <Field label={t("pr.label")}>
            <input type="text" maxLength={80} value={form.label} onChange={set("label")} className={inputCls} autoComplete="off" />
          </Field>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {price("input", t("pr.col.input"))}
          {price("cacheWrite", t("pr.col.cacheWrite"))}
          {price("cacheRead", t("pr.col.cacheRead"))}
          {price("output", t("pr.col.output"))}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={pending}>{t("pr.save")}</Button>
          {msg && <p role={msg.ok ? "status" : "alert"} className={`text-sm ${msg.ok ? "text-ink" : "text-danger"}`}>{msg.text}</p>}
        </div>
      </form>
    </>
  );
}
