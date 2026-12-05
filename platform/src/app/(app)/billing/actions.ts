"use server";
// "Plan y uso" actions. Subscribing and the payment portal are OWNER-only (requireRole("owner") answers 403 to anyone
// else); the fiscal data form is for owner and admin. The browser never sends a price or a tenant: both come from the
// server (session + our own stored offer). Nothing here logs amounts, e-mails or tax data.
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { getLocale } from "@/lib/i18n";
import { auditEvent } from "@/lib/audit-events";
import { billingVisibleTo } from "@/lib/billing/access";
import { openPortal, startCheckout, type BillingActor } from "@/lib/billing/flows";
import { cancelMpSubscriptions, startMpSubscription, startPackPurchase } from "@/lib/billing/mp-flows";
import { isMpPlan } from "@/lib/data/rules";
import { publicBaseUrl } from "@/lib/billing/stripe";
import { getData } from "@/lib/data";
import { DataValidationError } from "@/lib/data/errors";
import type { Session } from "@/lib/auth/session";
import { changePlan } from "@/lib/platform/console";

async function actor(s: Session): Promise<BillingActor> {
  return { tenantId: s.tenantId, userId: s.userId, email: s.email, role: s.role, locale: await getLocale() };
}

/** Starts Stripe Checkout for "pro" (STRIPE_PRO_PRICE_ID) or "business" (this business's own open quote). */
export async function subscribeAction(form: FormData): Promise<void> {
  const s = await requireRole("owner");
  const plan = form.get("plan") === "business" ? "business" : "pro";
  const r = await startCheckout(await actor(s), plan, publicBaseUrl()); // PUBLIC_URL only: never the Host header
  if (r.ok) redirect(r.url);
  redirect(`/billing?billing_error=${r.error}`);
}

/** Opens the Stripe Customer Portal (change card, receipts, cancel). */
export async function portalAction(): Promise<void> {
  const s = await requireRole("owner");
  const r = await openPortal(await actor(s), publicBaseUrl());
  if (r.ok) redirect(r.url);
  redirect(`/billing?billing_error=${r.error}`);
}

// ---------------------------------------------------------------- Mercado Pago (BILLING_PROVIDER=mercadopago)
/** Monthly subscription to Básico, Pro or Negocio. The price is the server's (PLAN_PRICE_MXN + IVA), never the form's. */
export async function mpSubscribeAction(form: FormData): Promise<void> {
  const s = await requireRole("owner");
  const plan = form.get("plan");
  if (!isMpPlan(plan)) redirect("/billing?mp_error=failed");
  const r = await startMpSubscription(await actor(s), plan, publicBaseUrl()); // PUBLIC_URL only: never the Host header
  if (r.ok) redirect(r.url);
  redirect(`/billing?mp_error=${r.error}`);
}

/** Cancels the subscription at Mercado Pago. The form must carry confirm=yes (the second step of the button). */
export async function mpCancelAction(form: FormData): Promise<void> {
  const s = await requireRole("owner");
  if (form.get("confirm") !== "yes") redirect("/billing");
  const r = await cancelMpSubscriptions(await actor(s), publicBaseUrl());
  revalidatePath("/billing");
  redirect(r.ok ? "/billing?mp=cancelled" : `/billing?mp_error=${r.error ?? "failed"}`);
}

/** One UIA pack (4,000 UIA). Credited by the webhook once Mercado Pago approves the payment. */
export async function mpBuyPackAction(): Promise<void> {
  const s = await requireRole("owner");
  const r = await startPackPurchase(await actor(s), publicBaseUrl());
  if (r.ok) redirect(r.url);
  redirect(`/billing?mp_error=${r.error}`);
}

// ---------------------------------------------------------------- platform admins: plan with no charge
/**
 * Demo and test businesses: a PLATFORM ADMIN moves the business they are signed in to to any plan, with no payment.
 * The same rule, rate limit and audit row ("platform.tenant.plan") as "Cambiar plan" in the console: changePlan checks
 * the platform admin again (404 for anyone else) and refuses a plan controlled by a live Stripe subscription.
 */
export async function adminPlanAction(form: FormData): Promise<void> {
  const s = await requireRole("agent");
  if ((await getData().platformAdmins.isPlatformAdmin(s.userId).catch(() => false)) !== true) redirect("/billing");
  const r = await changePlan(s.tenantId, String(form.get("plan") ?? ""), "courtesy");
  if (!r.ok) console.warn(`[billing] admin plan change refused: ${r.error}`); // a short code only
  revalidatePath("/billing");
  redirect(r.ok ? "/billing?plan_set=1" : "/billing?plan_set=0");
}

// ---------------------------------------------------------------- fiscal data (CFDI)
export type TaxState = { status: "idle" | "saved" | "deleted" | "invalid" | "failed"; field?: string };

const Tax = z.object({
  rfc: z.string().max(40), legalName: z.string().max(400), taxRegime: z.string().max(10),
  postalCode: z.string().max(10), cfdiUse: z.string().max(10), email: z.string().max(400),
});

export async function saveTaxInfoAction(_prev: TaxState, form: FormData): Promise<TaxState> {
  const s = await requireRole("admin");
  if (!(await billingVisibleTo(s.userId))) return { status: "failed" }; // billing off (or test mode closed): there is nothing to invoice
  const str = (k: string) => String(form.get(k) ?? "");
  const p = Tax.safeParse({ rfc: str("rfc"), legalName: str("legalName"), taxRegime: str("taxRegime"), postalCode: str("postalCode"), cfdiUse: str("cfdiUse"), email: str("email") });
  if (!p.success) return { status: "invalid" };
  try {
    await getData().billing.saveTaxInfo(s.tenantId, p.data);
  } catch (e) {
    if (e instanceof DataValidationError) return { status: "invalid", field: e.field };
    console.error("[billing] fiscal data not saved");
    return { status: "failed" };
  }
  await auditEvent(s.tenantId, s.userId, "billing.tax_info_saved", ""); // never the data itself
  revalidatePath("/billing");
  return { status: "saved" };
}

export async function deleteTaxInfoAction(): Promise<TaxState> {
  const s = await requireRole("admin");
  if (!(await billingVisibleTo(s.userId))) return { status: "failed" };
  let deleted = false;
  try {
    deleted = await getData().billing.deleteTaxInfo(s.tenantId);
  } catch {
    console.error("[billing] fiscal data not deleted");
    return { status: "failed" };
  }
  if (deleted) await auditEvent(s.tenantId, s.userId, "billing.tax_info_deleted", ""); // only when something was deleted
  revalidatePath("/billing");
  return { status: "deleted" };
}
