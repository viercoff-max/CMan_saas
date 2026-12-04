// Mercado Pago billing state (SQLite). Same behaviour as supabase/mercadopago.ts; see MercadoPagoRepo in ../types.ts.
// Every read and write is filtered by tenant_id, except the two documented webhook-routing lookups by OUR ids.
import { newId, nowIso } from "../../ids";
import { DataConflictError } from "../errors";
import { isMpPlan, isMpStatus, validateMpPatch, validateMpSubscriptionInput, validatePackOrderInput } from "../rules";
import type { MercadoPagoRepo, MpPackOrder, MpSubscription } from "../types";
import { db, type Row } from "./conn";

const str = (v: unknown): string | null => (v == null ? null : String(v));
const isUnique = (e: unknown) => e instanceof Error && /UNIQUE constraint failed/i.test(e.message);

const mapSub = (r: Row): MpSubscription => ({
  preapprovalId: String(r.preapproval_id), tenantId: String(r.tenant_id), plan: isMpPlan(r.plan) ? r.plan : "basic",
  status: isMpStatus(r.status) ? r.status : "pending", amountCents: Number(r.amount_cents), currency: String(r.currency),
  nextPaymentDate: str(r.next_payment_date), endsAt: str(r.ends_at), livemode: Number(r.livemode) === 1, createdAt: String(r.created_at), syncedAt: str(r.synced_at),
});
const mapOrder = (r: Row): MpPackOrder => ({
  id: String(r.id), tenantId: String(r.tenant_id), units: Number(r.units), amountCents: Number(r.amount_cents), currency: String(r.currency),
  status: r.status === "paid" ? "paid" : "pending", paymentId: str(r.payment_id), livemode: Number(r.livemode) === 1,
  createdAt: String(r.created_at), paidAt: str(r.paid_at),
});

export const mercadopago: MercadoPagoRepo = {
  async subscriptions(tenantId) {
    return (db().prepare("SELECT * FROM mp_subscriptions WHERE tenant_id = ? ORDER BY created_at DESC, preapproval_id LIMIT 20").all(tenantId) as Row[]).map(mapSub);
  },
  async createSubscription(tenantId, input) {
    const s = validateMpSubscriptionInput(input);
    const at = nowIso();
    try {
      db().prepare(`INSERT INTO mp_subscriptions (preapproval_id, tenant_id, plan, status, amount_cents, currency, livemode, created_by, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(s.preapprovalId, tenantId, s.plan, "pending", s.amountCents, s.currency, s.livemode ? 1 : 0, s.createdBy, at);
    } catch (e) {
      if (isUnique(e)) throw new DataConflictError("preapproval_exists");
      throw e;
    }
    return { preapprovalId: s.preapprovalId, tenantId, plan: s.plan, status: "pending", amountCents: s.amountCents, currency: s.currency, nextPaymentDate: null, endsAt: null, livemode: s.livemode, createdAt: at, syncedAt: null };
  },
  async findSubscriptionTenant(preapprovalId) {
    const r = db().prepare("SELECT tenant_id FROM mp_subscriptions WHERE preapproval_id = ?").get(String(preapprovalId)) as Row | undefined;
    return r ? String(r.tenant_id) : null;
  },
  async applySubscriptionSync(tenantId, preapprovalId, patch, syncedAt) {
    const p = validateMpPatch(patch);
    const r = db().prepare(`UPDATE mp_subscriptions SET status = ?, next_payment_date = ?, synced_at = ?
      WHERE tenant_id = ? AND preapproval_id = ? AND (synced_at IS NULL OR synced_at <= ?)`)
      .run(p.status, p.nextPaymentDate, syncedAt, tenantId, preapprovalId, syncedAt);
    return Number(r.changes) > 0;
  },
  async setEndsAt(tenantId, preapprovalId, endsAt) {
    const v = endsAt && Number.isFinite(Date.parse(endsAt)) ? new Date(endsAt).toISOString() : null;
    db().prepare("UPDATE mp_subscriptions SET ends_at = ? WHERE tenant_id = ? AND preapproval_id = ?").run(v, tenantId, preapprovalId);
  },
  async createPackOrder(tenantId, input) {
    const o = validatePackOrderInput(input);
    const id = newId(), at = nowIso();
    db().prepare(`INSERT INTO mp_pack_orders (id, tenant_id, units, amount_cents, currency, livemode, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, tenantId, o.units, o.amountCents, o.currency, o.livemode ? 1 : 0, o.createdBy, at);
    return { id, tenantId, units: o.units, amountCents: o.amountCents, currency: o.currency, status: "pending", paymentId: null, livemode: o.livemode, createdAt: at, paidAt: null };
  },
  async findPackOrder(orderId) {
    const r = db().prepare("SELECT * FROM mp_pack_orders WHERE id = ?").get(String(orderId)) as Row | undefined;
    return r ? mapOrder(r) : null;
  },
  async markPackPaid(tenantId, orderId, paymentId, at = new Date()) {
    const r = db().prepare("UPDATE mp_pack_orders SET status = 'paid', payment_id = ?, paid_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending'")
      .run(String(paymentId), at.toISOString(), tenantId, orderId);
    return Number(r.changes) > 0;
  },
  async packOrders(tenantId) {
    return (db().prepare("SELECT * FROM mp_pack_orders WHERE tenant_id = ? ORDER BY created_at DESC, id LIMIT 20").all(tenantId) as Row[]).map(mapOrder);
  },
};
