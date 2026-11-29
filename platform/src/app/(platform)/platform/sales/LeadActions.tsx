"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button, ConfirmDialog } from "@/components/ui";
import { useT } from "@/lib/i18n-client";
import { consoleDict } from "@/lib/platform/console-dict";
import type { LeadStatus } from "@/lib/data/types";
import { deleteLeadAction, leadStatusAction } from "../actions";

export function LeadActions({ id, status }: { id: string; status: LeadStatus }) {
  const t = useT(consoleDict);
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState(false);
  const run = (fn: () => Promise<{ ok: boolean }>) => start(async () => {
    setErr(false);
    const r = await fn().catch(() => ({ ok: false }));
    if (!r.ok) setErr(true);
    router.refresh();
  });
  const next: LeadStatus[] = status === "new" ? ["contacted", "closed"] : status === "contacted" ? ["closed", "new"] : ["new"];
  return (
    <div className="flex flex-col items-end gap-1.5">
      {next.map((s) => (
        <Button key={s} variant="secondary" className="min-h-[40px] whitespace-nowrap text-xs" disabled={pending}
          onClick={() => run(() => leadStatusAction({ id, status: s }))}>{t(`sl.mark.${s}`)}</Button>
      ))}
      <Button variant="ghost" className="min-h-[40px] text-xs" disabled={pending} onClick={() => setConfirm(true)}>{t("sl.delete")}</Button>
      {err && <p role="alert" className="text-xs text-danger">{t("sl.err")}</p>}
      <ConfirmDialog open={confirm} title={t("sl.delete")} body={t("sl.confirm")} confirmLabel={t("sl.delete")} cancelLabel={t("sl.cancel")}
        onConfirm={() => { setConfirm(false); run(() => deleteLeadAction({ id })); }} onCancel={() => setConfirm(false)} />
    </div>
  );
}
