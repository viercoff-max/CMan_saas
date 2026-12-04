// Mercado Pago flows (SERVER ONLY): subscribe to a plan, cancel it, buy a UIA pack, and apply what Mercado Pago says.
// Safety rules (same spirit as the Stripe flows):
//  - Only the OWNER starts or cancels a payment. The price and the business come from the server, never the browser.
//  - Test credentials: refused for everyone but platform admins unless BILLING_TEST_OPEN=1 (access.ts). Demo
//    businesses cannot pay. Return URLs come from PUBLIC_URL, never from the request's Host header.
//  - The state is always READ from Mercado Pago with our token (never taken from a notification body) and applied only
//    to the business that owns OUR stored preapproval id / order id, after checking the reference, amount and currency
//    we set. A pack payment is credited once per payment id (tenant_uia_packs.ref is unique).
// Logs and audit rows carry short codes, plans and unit counts only: never e-mails, amounts or payer data.
import { getData } from "../data";
import { DataConflictError } from "../data/errors";
import { PLAN_PRICE_MXN, UIA_PACK, planPatch, withIvaCents } from "../data/rules";
import type { DataStore, MpPlan, TenantPlan } from "../data/types";
import { isDemoBusiness } from "../demo/business";
import { PLATFORM_BRAND } from "../platform/brand";
import { billingVisibleTo } from "./access";
import type { BillingActor } from "./flows";
import {
  createPackPreference, createPreapproval, getAuthorizedPayment, getPayment, getPreapproval, mpEnabled, mpErrorCode, mpGraceDays, mpMode,
  setPreapprovalStatus,
} from "./mercadopago";
import { lapsedPlan, matchesRow, planAmountCents, planFromSubscriptions, snapshotFromPreapproval, subscriptionRef } from "./mp-sync";
import { applyPlan } from "./webhook";

export const MP_AUDIT_ACTOR = "mercadopago";
export type MpStartError = "not_configured" | "forbidden" | "demo" | "test_mode" | "already" | "no_email" | "free_plan" | "failed";
export type MpStartResult = { ok: true; url: string } | { ok: false; error: MpStartError };
const fail = (error: MpStartError): MpStartResult => ({ ok: false, error });
export type MpOutcome = { applied: boolean; code: string };
const ignored = (code: string): MpOutcome => ({ applied: false, code });

const PLAN_NAME: Record<MpPlan, string> = { basic: "Básico", pro: "Pro", business: "Negocio" };
/** Only follow a checkout link on Mercado Pago's own sites. */
export function isMpCheckoutUrl(u: unknown): u is string {
  if (typeof u !== "string") return false;
  try {
    const x = new URL(u);
    return x.protocol === "https:" && /(^|\.)mercadopago\.com(\.[a-z]{2})?$/.test(x.hostname);
  } catch { return false; }
}

async function gate(a: BillingActor, baseUrl: string): Promise<MpStartResult | null> {
  if (!mpEnabled() || !baseUrl) return fail("not_configured");
  if (a.role !== "owner") return fail("forbidden");
  if (!(await billingVisibleTo(a.userId))) return fail("test_mode");
  if (await isDemoBusiness(a.tenantId).catch(() => false)) return fail("demo");
  return null;
}

/** Monthly subscription to `plan`: creates the preapproval and returns Mercado Pago's page where the owner pays. */
export async function startMpSubscription(a: BillingActor, plan: MpPlan, baseUrl: string): Promise<MpStartResult> {
  const g = await gate(a, baseUrl);
  if (g) return g;
  const data = getData();
  const subs = await data.mercadopago.subscriptions(a.tenantId);
  if (subs.some((s) => s.status === "authorized" && s.plan === plan)) return fail("already");
  if (!a.email) return fail("no_email");
  const amountCents = planAmountCents(plan);
  try {
    // One key per business, plan and 10-minute window: a double click does not create two subscriptions.
    const key = `sub-${a.tenantId}-${plan}-${Math.floor(Date.now() / 600_000)}`;
    const p = await createPreapproval({
      reason: `${PLATFORM_BRAND.name} · Plan ${PLAN_NAME[plan]}`, externalReference: subscriptionRef(a.tenantId, plan),
      payerEmail: a.email, amount: amountCents / 100, backUrl: `${baseUrl}/billing?mp=subscription`,
    }, key);
    const id = typeof p.id === "string" || typeof p.id === "number" ? String(p.id) : "";
    if (!id || !isMpCheckoutUrl(p.init_point)) return fail("failed");
    try {
      await data.mercadopago.createSubscription(a.tenantId, { preapprovalId: id, plan, amountCents, currency: "mxn", livemode: mpMode() === "live", createdBy: a.userId });
    } catch (e) {
      // Same idempotency key within the window: the row exists already, but only reuse it if it is OURS.
      if (!(e instanceof DataConflictError) || (await data.mercadopago.findSubscriptionTenant(id)) !== a.tenantId) throw e;
    }
    await data.audit.log(a.tenantId, a.userId, "billing.mp_subscription_started", `plan=${plan}`).catch(() => undefined);
    return { ok: true, url: p.init_point };
  } catch (e) {
    console.error(`[billing] mercadopago subscription not started: ${mpErrorCode(e)}`);
    return fail("failed");
  }
}

/**
 * Cancels the business's live subscriptions at Mercado Pago so nothing more is charged. The plan stays until the end of
 * the period already paid (its next payment date), then goes to Gratis (lazy check, enforceMpPlan). Data is kept.
 */
export async function cancelMpSubscriptions(a: BillingActor, baseUrl: string): Promise<{ ok: boolean; error?: MpStartError }> {
  const g = await gate(a, baseUrl);
  if (g && !g.ok) return { ok: false, error: g.error };
  const live = (await getData().mercadopago.subscriptions(a.tenantId)).filter((s) => s.status === "authorized" || s.status === "paused");
  try {
    const now = Date.now();
    for (const s of live) {
      const paidUntil = s.status === "authorized" && s.nextPaymentDate && Date.parse(s.nextPaymentDate) > now ? s.nextPaymentDate : null;
      await getData().mercadopago.setEndsAt(a.tenantId, s.preapprovalId, paidUntil);
      await setPreapprovalStatus(s.preapprovalId, "cancelled");
      await syncPreapproval(s.preapprovalId);
    }
  } catch (e) {
    console.error(`[billing] mercadopago cancel failed: ${mpErrorCode(e)}`);
    return { ok: false, error: "failed" };
  }
  await getData().audit.log(a.tenantId, a.userId, "billing.mp_subscription_cancelled", `count=${live.length}`).catch(() => undefined);
  return { ok: true };
}

/** One-time UIA pack (Checkout Pro). The pack is credited by the webhook when Mercado Pago approves the payment. */
export async function startPackPurchase(a: BillingActor, baseUrl: string): Promise<MpStartResult> {
  const g = await gate(a, baseUrl);
  if (g) return g;
  const data = getData();
  // Packs top up a paid plan's monthly UIA: the free plan has no AI, so there is nothing to top up.
  if ((await data.tenants.get(a.tenantId))?.plan === "free") return fail("free_plan");
  try {
    const order = await data.mercadopago.createPackOrder(a.tenantId, {
      units: UIA_PACK.units, amountCents: withIvaCents(UIA_PACK.priceMxn), currency: "mxn", livemode: mpMode() === "live", createdBy: a.userId,
    });
    const pref = await createPackPreference({
      orderId: order.id, title: `Paquete de ${UIA_PACK.units.toLocaleString("es-MX")} UIA`, amount: order.amountCents / 100,
      backUrl: `${baseUrl}/billing?mp=pack`, // source_news=webhooks: only signed Webhooks notifications (no unsigned IPN copies, which would be rejected).
      notificationUrl: `${baseUrl}/api/webhooks/mercadopago?source_news=webhooks`,
    });
    const url = isMpCheckoutUrl(pref.init_point) ? pref.init_point : isMpCheckoutUrl(pref.sandbox_init_point) ? pref.sandbox_init_point : null;
    if (!url) return fail("failed");
    await data.audit.log(a.tenantId, a.userId, "billing.mp_pack_started", `units=${order.units}`).catch(() => undefined);
    return { ok: true, url };
  } catch (e) {
    console.error(`[billing] mercadopago pack not started: ${mpErrorCode(e)}`);
    return fail("failed");
  }
}

// ---------------------------------------------------------------- applying Mercado Pago's state
/** Like applyPlan, but a change between two paid plans sets the new plan's exact UIA (a downgrade really lowers them). */
async function applyMpPlan(data: DataStore, tenantId: string, target: TenantPlan): Promise<string | null> {
  const t = await data.tenants.get(tenantId);
  if (!t || t.status === "deleted") return null;
  if (target !== "free" && t.plan !== "free" && t.plan !== target) {
    await data.platform.updateTenant(tenantId, planPatch(target, data.backend));
    return `${t.plan}>${target}`;
  }
  return applyPlan(data, tenantId, target);
}

async function applyPlanFromRows(data: DataStore, tenantId: string, now: Date): Promise<string | null> {
  const plan = planFromSubscriptions(await data.mercadopago.subscriptions(tenantId), now, mpGraceDays());
  return plan ? applyMpPlan(data, tenantId, plan) : null;
}

/** Reads the preapproval from Mercado Pago and applies it to the business that owns OUR stored id. */
export async function syncPreapproval(preapprovalId: string, now = new Date()): Promise<MpOutcome> {
  const data = getData();
  const tenantId = await data.mercadopago.findSubscriptionTenant(preapprovalId);
  if (!tenantId) return ignored("unknown_preapproval");
  const startedAt = new Date();
  const snap = snapshotFromPreapproval(await getPreapproval(preapprovalId));
  if (!snap || snap.id !== preapprovalId) return ignored("unusable_preapproval");
  const rows = await data.mercadopago.subscriptions(tenantId);
  const row = rows.find((r) => r.preapprovalId === preapprovalId);
  if (!row) return ignored("unknown_preapproval");
  if (!matchesRow(snap, row)) {
    console.warn(`[billing] mercadopago preapproval ignored: reference_or_amount_mismatch`);
    return ignored("mismatch");
  }
  const ok = await data.mercadopago.applySubscriptionSync(tenantId, preapprovalId, { status: snap.status, nextPaymentDate: snap.nextPaymentDate }, startedAt.toISOString());
  if (!ok) return ignored("stale_sync");
  // A new plan is live: the previous subscriptions stop (never two monthly charges for one business).
  if (snap.status === "authorized") {
    for (const old of rows.filter((r) => r.preapprovalId !== preapprovalId && (r.status === "authorized" || r.status === "paused"))) {
      try {
        await setPreapprovalStatus(old.preapprovalId, "cancelled");
        await data.mercadopago.applySubscriptionSync(tenantId, old.preapprovalId, { status: "cancelled", nextPaymentDate: null }, new Date().toISOString());
      } catch (e) {
        console.error(`[billing] mercadopago old subscription not cancelled: ${mpErrorCode(e)}`);
      }
    }
  }
  const change = await applyPlanFromRows(data, tenantId, now);
  if (change || row.status !== snap.status) {
    await data.audit.log(tenantId, MP_AUDIT_ACTOR, "billing.subscription", `mp;status=${snap.status}${change ? `;plan=${change}` : ""}`).catch(() => undefined);
  }
  return { applied: true, code: snap.status };
}

/** A payment: credits a UIA pack once when it is approved and matches OUR order (reference, amount, currency, mode). */
export async function handlePayment(paymentId: string, now = new Date()): Promise<MpOutcome> {
  const p = await getPayment(paymentId);
  const ref = typeof p.external_reference === "string" ? p.external_reference : "";
  if (!ref.startsWith("pack:")) return ignored("not_a_pack");
  const data = getData();
  const order = await data.mercadopago.findPackOrder(ref.slice(5));
  if (!order) return ignored("unknown_order");
  if (p.status !== "approved") return ignored(`payment_${typeof p.status === "string" && /^[a-z_]{1,30}$/.test(p.status) ? p.status : "unknown"}`);
  const amount = Math.round(Number(p.transaction_amount) * 100);
  const currency = typeof p.currency_id === "string" ? p.currency_id.toLowerCase() : "";
  if (amount !== order.amountCents || currency !== order.currency) {
    console.warn("[billing] mercadopago pack payment ignored: amount_mismatch");
    return ignored("mismatch");
  }
  if (typeof p.live_mode === "boolean" && p.live_mode !== order.livemode) return ignored("livemode_mismatch");
  const { added } = await data.usage.addUiaPack(order.tenantId, { units: order.units, source: "purchase", ref: `mp:${paymentId}`, createdBy: null }, now);
  await data.mercadopago.markPackPaid(order.tenantId, order.id, paymentId, now);
  if (added) await data.audit.log(order.tenantId, MP_AUDIT_ACTOR, "billing.uia_pack", `units=${order.units}`).catch(() => undefined);
  return { applied: added, code: added ? "pack_credited" : "duplicate" };
}

/** A subscription charge: re-reads its subscription (the charge itself is Mercado Pago's business). */
export async function handleAuthorizedPayment(id: string): Promise<MpOutcome> {
  const ap = await getAuthorizedPayment(id);
  const pre = typeof ap.preapproval_id === "string" ? ap.preapproval_id : "";
  return pre ? syncPreapproval(pre) : ignored("no_preapproval");
}

/**
 * Cheap check (no cron): the plan Mercado Pago gave has run out (unpaid past the grace days, paused, or the paid period
 * after a cancel is over) -> Gratis. Called from "Plan y uso", the app shell and the engine (cached there).
 */
export async function enforceMpPlan(tenantId: string, now = new Date()): Promise<boolean> {
  if (!mpEnabled()) return false;
  const data = getData();
  const t = await data.tenants.get(tenantId);
  if (!t || t.plan === "free") return false;
  const grace = mpGraceDays();
  let subs = await data.mercadopago.subscriptions(tenantId);
  if (!lapsedPlan(subs, t.plan, now, grace)) return false;
  // Overdue but still "authorized": a renewal notification may have been lost. Re-read those from Mercado Pago first
  // (syncPreapproval applies whatever is true there), so a business that did pay is never moved to Gratis by mistake.
  const overdueIds = subs.filter((s) => s.status === "authorized").map((s) => s.preapprovalId);
  if (overdueIds.length) {
    for (const id of overdueIds) await syncPreapproval(id, now).catch((e) => console.error(`[billing] mercadopago re-read failed: ${mpErrorCode(e)}`));
    const fresh = await data.tenants.get(tenantId);
    if (!fresh || fresh.plan === "free") return !!fresh && fresh.plan !== t.plan;
    subs = await data.mercadopago.subscriptions(tenantId);
    if (!lapsedPlan(subs, fresh.plan, now, grace)) return false;
  }
  const change = await applyPlan(data, tenantId, "free");
  if (change) await data.audit.log(tenantId, MP_AUDIT_ACTOR, "billing.subscription", `mp;status=lapsed;plan=${change}`).catch(() => undefined);
  return !!change;
}

const checked = new Map<string, number>();
/** enforceMpPlan at most every 10 minutes per business (the engine calls it on every paid-plan message). Never throws. */
export async function enforceMpPlanCached(tenantId: string, now = new Date()): Promise<void> {
  if (!mpEnabled()) return;
  const last = checked.get(tenantId) ?? 0;
  if (now.getTime() - last < 600_000) return;
  checked.set(tenantId, now.getTime());
  if (checked.size > 5_000) checked.clear();
  await enforceMpPlan(tenantId, now).catch(() => undefined);
}

/** Prices shown next to the buttons (MXN before IVA, from the same constants /precios uses). */
export const mpPriceBeforeIva = (plan: MpPlan) => PLAN_PRICE_MXN[plan];
