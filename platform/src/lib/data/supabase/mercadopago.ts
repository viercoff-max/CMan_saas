// Mercado Pago billing state (public.mp_subscriptions, public.mp_pack_orders). Same behaviour as sqlite/mercadopago.ts.
// Every query goes through scoped(db, tenantId) except the two documented webhook-routing lookups by OUR ids
// (findSubscriptionTenant, findPackOrder), which select by a unique id and nothing else.
import { newId, nowIso } from "../../ids";
import { DataConflictError } from "../errors";
import { MP_ID_RE, isMpPlan, isMpStatus, validateMpPatch, validateMpSubscriptionInput, validatePackOrderInput } from "../rules";
import type { MercadoPagoRepo, MpPackOrder, MpSubscription } from "../types";
import { scoped, type Db } from "./client";
import { one, rows, run } from "./map";

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v == null ? null : String(v));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const mapSub = (r: Row): MpSubscription => ({
  preapprovalId: String(r.preapproval_id), tenantId: String(r.tenant_id), plan: isMpPlan(r.plan) ? r.plan : "basic",
  status: isMpStatus(r.status) ? r.status : "pending", amountCents: Number(r.amount_cents), currency: String(r.currency),
  nextPaymentDate: str(r.next_payment_date), endsAt: str(r.ends_at), livemode: r.livemode === true, createdAt: String(r.created_at), syncedAt: str(r.synced_at),
});
const mapOrder = (r: Row): MpPackOrder => ({
  id: String(r.id), tenantId: String(r.tenant_id), units: Number(r.units), amountCents: Number(r.amount_cents), currency: String(r.currency),
  status: r.status === "paid" ? "paid" : "pending", paymentId: str(r.payment_id), livemode: r.livemode === true,
  createdAt: String(r.created_at), paidAt: str(r.paid_at),
});

export function mercadopagoRepo(db: Db): MercadoPagoRepo {
  return {
    async subscriptions(tenantId) {
      const rs = await rows(scoped(db, tenantId).from("mp_subscriptions").select("*").order("created_at", { ascending: false }).order("preapproval_id").limit(20), "mp.subscriptions");
      return rs.map(mapSub);
    },
    async createSubscription(tenantId, input) {
      const s = validateMpSubscriptionInput(input);
      const at = nowIso();
      try {
        await run(scoped(db, tenantId).from("mp_subscriptions").insert({
          preapproval_id: s.preapprovalId, plan: s.plan, status: "pending", amount_cents: s.amountCents, currency: s.currency,
          livemode: s.livemode, created_by: s.createdBy, created_at: at,
        }), "mp.createSubscription");
      } catch (e) {
        if (e instanceof DataConflictError) throw new DataConflictError("preapproval_exists");
        throw e;
      }
      return { preapprovalId: s.preapprovalId, tenantId, plan: s.plan, status: "pending", amountCents: s.amountCents, currency: s.currency, nextPaymentDate: null, endsAt: null, livemode: s.livemode, createdAt: at, syncedAt: null };
    },
    // CROSS-TENANT by design (Mercado Pago webhook routing): which business owns this preapproval id.
    async findSubscriptionTenant(preapprovalId) {
      if (typeof preapprovalId !== "string" || !MP_ID_RE.test(preapprovalId)) return null;
      const r = await one(db.from("mp_subscriptions").select("tenant_id").eq("preapproval_id", preapprovalId).maybeSingle(), "mp.findSubscriptionTenant");
      return r ? String(r.tenant_id) : null;
    },
    async applySubscriptionSync(tenantId, preapprovalId, patch, syncedAt) {
      const p = validateMpPatch(patch);
      const row = { status: p.status, next_payment_date: p.nextPaymentDate, synced_at: syncedAt };
      const s = scoped(db, tenantId);
      // Compare-and-set in two statements (no OR in the query builder): never synced, then synced no later than this read.
      let rs = await rows(s.from("mp_subscriptions").update(row).eq("preapproval_id", preapprovalId).is("synced_at", null).select("preapproval_id"), "mp.applySubscriptionSync");
      if (!rs.length) rs = await rows(scoped(db, tenantId).from("mp_subscriptions").update(row).eq("preapproval_id", preapprovalId).lte("synced_at", syncedAt).select("preapproval_id"), "mp.applySubscriptionSync");
      return rs.length > 0;
    },
    async setEndsAt(tenantId, preapprovalId, endsAt) {
      const v = endsAt && Number.isFinite(Date.parse(endsAt)) ? new Date(endsAt).toISOString() : null;
      await run(scoped(db, tenantId).from("mp_subscriptions").update({ ends_at: v }).eq("preapproval_id", preapprovalId), "mp.setEndsAt");
    },
    async createPackOrder(tenantId, input) {
      const o = validatePackOrderInput(input);
      const id = newId(), at = nowIso();
      await run(scoped(db, tenantId).from("mp_pack_orders").insert({
        id, units: o.units, amount_cents: o.amountCents, currency: o.currency, status: "pending", livemode: o.livemode, created_by: o.createdBy, created_at: at,
      }), "mp.createPackOrder");
      return { id, tenantId, units: o.units, amountCents: o.amountCents, currency: o.currency, status: "pending", paymentId: null, livemode: o.livemode, createdAt: at, paidAt: null };
    },
    // CROSS-TENANT by design (Mercado Pago webhook routing): the order named by OUR external_reference.
    async findPackOrder(orderId) {
      if (typeof orderId !== "string" || !UUID_RE.test(orderId)) return null;
      const r = await one(db.from("mp_pack_orders").select("*").eq("id", orderId).maybeSingle(), "mp.findPackOrder");
      return r ? mapOrder(r) : null;
    },
    async markPackPaid(tenantId, orderId, paymentId, at = new Date()) {
      const rs = await rows(scoped(db, tenantId).from("mp_pack_orders")
        .update({ status: "paid", payment_id: String(paymentId), paid_at: at.toISOString() })
        .eq("id", orderId).eq("status", "pending").select("id"), "mp.markPackPaid");
      return rs.length > 0;
    },
    async packOrders(tenantId) {
      const rs = await rows(scoped(db, tenantId).from("mp_pack_orders").select("*").order("created_at", { ascending: false }).order("id").limit(20), "mp.packOrders");
      return rs.map(mapOrder);
    },
  };
}
