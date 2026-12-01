// Panel-wide notice when the last subscription payment failed (Stripe retries; the plan is kept meanwhile).
// Shown to every member; only the owner is told to act. Rendered only when billing is on and the status is past_due.
import Link from "next/link";
import { makeT } from "@/lib/i18n";
import { billingDict } from "./billing/dict";

export function BillingBanner({ owner, locale }: { owner: boolean; locale: "es" | "en" }) {
  const t = makeT(billingDict, locale);
  return (
    <div role="alert" data-testid="billing-banner" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-surface px-4 py-3 text-sm text-ink">
      <p className="min-w-0 flex-1 basis-64">{owner ? t("pastdue.owner") : t("pastdue.member")}</p>
      <Link href="/billing" className="inline-flex min-h-11 items-center font-semibold text-brand underline underline-offset-2">{t("title")}</Link>
    </div>
  );
}
