"use client";
import Link from "next/link";
import { useActionState, useId } from "react";
import { inputCls } from "@/components/ui";
import type { contactSales } from "@/lib/platform/content";
import { submitContact, type ContactState } from "./actions";

type Copy = (typeof contactSales)["es"];

export function ContactForm({ c, locale, plan }: { c: Copy; locale: "es" | "en"; plan: string }) {
  const [state, action, pending] = useActionState<ContactState, FormData>(submitContact, { status: "idle" });
  const id = useId();
  if (state.status === "done") {
    return <p role="status" className="rounded-2xl border-2 border-ink bg-surface p-6 text-lg font-semibold text-ink shadow-[6px_6px_0_var(--jade)]">{c.done}</p>;
  }
  const error = state.status === "invalid" ? c.errInvalid : state.status === "consent" ? c.errConsent : state.status === "rate" ? c.errRate : state.status === "unknown" ? c.errUnknown : "";
  const label = "mb-1 block text-sm font-medium text-ink";
  return (
    <form action={action} className="space-y-4 rounded-3xl border-2 border-ink bg-surface p-6 shadow-[6px_6px_0_var(--brand)]" noValidate={false}>
      <input type="hidden" name="locale" value={locale} />
      {/* Honeypot: hidden from people and assistive tech. */}
      <div aria-hidden="true" className="absolute -left-[10000px] h-px w-px overflow-hidden">
        <label htmlFor={`${id}-w`}>Website</label><input id={`${id}-w`} name="website" tabIndex={-1} autoComplete="off" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div><label htmlFor={`${id}-n`} className={label}>{c.name}</label><input id={`${id}-n`} name="name" required maxLength={120} autoComplete="name" className={`${inputCls} min-h-[44px]`} /></div>
        <div><label htmlFor={`${id}-c`} className={label}>{c.company}</label><input id={`${id}-c`} name="company" maxLength={160} autoComplete="organization" className={`${inputCls} min-h-[44px]`} /></div>
        <div><label htmlFor={`${id}-e`} className={label}>{c.email}</label><input id={`${id}-e`} name="email" type="email" required maxLength={254} autoComplete="email" className={`${inputCls} min-h-[44px]`} /></div>
        <div><label htmlFor={`${id}-p`} className={label}>{c.phone}</label><input id={`${id}-p`} name="phone" type="tel" maxLength={40} autoComplete="tel" className={`${inputCls} min-h-[44px]`} /></div>
        <div>
          <label htmlFor={`${id}-s`} className={label}>{c.size}</label>
          <select id={`${id}-s`} name="companySize" defaultValue="" className={`${inputCls} min-h-[44px]`}>
            {Object.entries(c.sizes).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-pl`} className={label}>{c.plan}</label>
          <select id={`${id}-pl`} name="plan" defaultValue={plan} className={`${inputCls} min-h-[44px]`}>
            {Object.entries(c.plans).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor={`${id}-m`} className={label}>{c.message}</label>
        <textarea id={`${id}-m`} name="message" rows={4} maxLength={2000} aria-describedby={`${id}-mh`} className={inputCls} />
        <span id={`${id}-mh`} className="mt-1 block text-xs text-muted">{c.messageHint}</span>
      </div>
      <label className="flex items-start gap-3 text-sm text-ink">
        <input type="checkbox" name="consent" required className="mt-1 h-5 w-5 accent-[var(--brand)]" />
        <span>{c.consent} <Link href="/privacidad" className="font-medium text-brand underline underline-offset-2">{c.privacy}</Link>.</span>
      </label>
      <div role="alert" aria-live="polite">{error && <p className="rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger">{error}</p>}</div>
      <button type="submit" disabled={pending}
        className="inline-flex min-h-12 items-center rounded-full border-2 border-ink bg-brand px-6 font-semibold text-on-brand shadow-[4px_4px_0_var(--ink)] transition hover:-translate-x-0.5 hover:-translate-y-0.5 disabled:opacity-60">
        {pending ? c.sending : c.submit}
      </button>
    </form>
  );
}
