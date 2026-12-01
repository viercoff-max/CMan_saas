// Stripe billing state (SQLite). Same behaviour as supabase/billing.ts; see BillingRepo in ../types.ts.
// Tenant-owned tables (tenant_billing, billing_offers, tenant_tax_info) are always filtered by tenant_id; the only
// cross-tenant reads are findTenantByCustomer (webhook routing) and listSubscribed (platform console).
import { newId, nowIso } from "../../ids";
import { DataConflictError, DataValidationError } from "../errors";
import { CURRENCY_RE, STRIPE_EVENT_ID_RE, STRIPE_ID_RE, isBillingPlan, isSubscriptionStatus, validateBillingPatch, validateOfferAmount, validateTaxInfo } from "../rules";
import type { BillingOffer, BillingRepo, EventClaim, OfferStatus, TaxInfo, TenantBilling } from "../types";
import { db, type Row } from "./conn";

const str = (v: unknown): string | null => (v == null ? null : String(v));
const isUnique = (e: unknown) => e instanceof Error && /UNIQUE constraint failed/i.test(e.message);

function mapBilling(r: Row): TenantBilling {
  return {
    tenantId: String(r.tenant_id), stripeCustomerId: str(r.stripe_customer_id), stripeSubscriptionId: str(r.stripe_subscription_id),
    plan: isBillingPlan(r.plan) ? r.plan : null, status: isSubscriptionStatus(r.status) ? r.status : null, priceId: str(r.price_id),
    amount: r.amount == null ? null : Number(r.amount), currency: str(r.currency), currentPeriodEnd: str(r.current_period_end),
    cancelAtPeriodEnd: Number(r.cancel_at_period_end ?? 0) === 1, cancelAt: str(r.cancel_at), syncedAt: str(r.synced_at),
    livemode: r.livemode == null ? null : Number(r.livemode) === 1, pastDueSince: str(r.past_due_since), updatedAt: String(r.updated_at),
  };
}
const mapOffer = (r: Row): BillingOffer => ({
  id: String(r.id), tenantId: String(r.tenant_id), amount: Number(r.amount), currency: String(r.currency), stripePriceId: String(r.stripe_price_id),
  status: String(r.status) as OfferStatus, createdAt: String(r.created_at), createdBy: String(r.created_by ?? ""), updatedAt: String(r.updated_at),
});
const mapTax = (r: Row): TaxInfo => ({
  tenantId: String(r.tenant_id), rfc: String(r.rfc), legalName: String(r.legal_name), taxRegime: String(r.tax_regime),
  postalCode: String(r.postal_code), cfdiUse: String(r.cfdi_use), email: String(r.email), updatedAt: String(r.updated_at),
});

const COLUMNS: Record<string, string> = {
  stripeSubscriptionId: "stripe_subscription_id", plan: "plan", status: "status", priceId: "price_id", amount: "amount", currency: "currency",
  currentPeriodEnd: "current_period_end", cancelAtPeriodEnd: "cancel_at_period_end", syncedAt: "synced_at",
  cancelAt: "cancel_at", livemode: "livemode", pastDueSince: "past_due_since",
};

/** SET clause + args of a validated patch (booleans as 0/1). */
function setClause(patch: Parameters<BillingRepo["save"]>[1]): { sets: string[]; args: (string | number | null)[] } {
  const v = validateBillingPatch(patch);
  const sets: string[] = [], args: (string | number | null)[] = [];
  for (const [k, col] of Object.entries(COLUMNS)) {
    const val = (v as Record<string, unknown>)[k];
    if (val === undefined) continue;
    sets.push(`${col} = ?`);
    args.push(typeof val === "boolean" ? (val ? 1 : 0) : (val as string | number | null));
  }
  sets.push("updated_at = ?"); args.push(nowIso());
  return { sets, args };
}

export const billing: BillingRepo = {
  async get(tenantId) {
    const r = db().prepare("SELECT * FROM tenant_billing WHERE tenant_id = ?").get(tenantId) as Row | undefined;
    return r ? mapBilling(r) : null;
  },
  async ensureCustomer(tenantId, customerId, livemode) {
    if (typeof customerId !== "string" || !STRIPE_ID_RE.test(customerId)) throw new DataValidationError("stripeCustomerId");
    const d = db();
    const cur = d.prepare("SELECT stripe_customer_id FROM tenant_billing WHERE tenant_id = ?").get(tenantId) as Row | undefined;
    if (cur?.stripe_customer_id) return String(cur.stripe_customer_id);
    try {
      const lm = livemode === undefined ? null : livemode ? 1 : 0;
      if (cur) d.prepare("UPDATE tenant_billing SET stripe_customer_id = ?, livemode = ?, updated_at = ? WHERE tenant_id = ?").run(customerId, lm, nowIso(), tenantId);
      else d.prepare("INSERT INTO tenant_billing (tenant_id, stripe_customer_id, livemode, updated_at) VALUES (?,?,?,?)").run(tenantId, customerId, lm, nowIso());
    } catch (e) {
      if (isUnique(e)) throw new DataConflictError("customer_in_use");
      throw e;
    }
    return customerId;
  },
  async replaceCustomer(tenantId, oldId, newId, livemode) {
    if (typeof newId !== "string" || !STRIPE_ID_RE.test(newId)) throw new DataValidationError("stripeCustomerId");
    try {
      return Number(db().prepare("UPDATE tenant_billing SET stripe_customer_id = ?, livemode = ?, updated_at = ? WHERE tenant_id = ? AND stripe_customer_id = ?")
        .run(newId, livemode ? 1 : 0, nowIso(), tenantId, oldId).changes) === 1;
    } catch (e) {
      if (isUnique(e)) throw new DataConflictError("customer_in_use");
      throw e;
    }
  },
  async applySync(tenantId, patch, syncedAt) {
    const { sets, args } = setClause({ ...patch, syncedAt });
    const at = validateBillingPatch({ syncedAt }).syncedAt as string;
    try {
      const changed = db().prepare(`UPDATE tenant_billing SET ${sets.join(", ")} WHERE tenant_id = ? AND (synced_at IS NULL OR synced_at <= ?)`).run(...args, tenantId, at).changes;
      if (Number(changed)) return "applied";
    } catch (e) {
      if (isUnique(e)) throw new DataConflictError("subscription_in_use");
      throw e;
    }
    return (await billing.get(tenantId)) ? "stale" : "no_row";
  },
  // CROSS-TENANT by design (Stripe webhook routing).
  async findTenantByCustomer(customerId) {
    if (typeof customerId !== "string" || !STRIPE_ID_RE.test(customerId)) return null;
    const r = db().prepare("SELECT tenant_id FROM tenant_billing WHERE stripe_customer_id = ?").get(customerId) as Row | undefined;
    return r ? String(r.tenant_id) : null;
  },
  async save(tenantId, patch) {
    const { sets, args } = setClause(patch);
    try {
      const changed = db().prepare(`UPDATE tenant_billing SET ${sets.join(", ")} WHERE tenant_id = ?`).run(...args, tenantId).changes;
      if (!Number(changed)) return null;
    } catch (e) {
      if (isUnique(e)) throw new DataConflictError("subscription_in_use");
      throw e;
    }
    return billing.get(tenantId);
  },
  // CROSS-TENANT by design (platform console, after isPlatformAdmin).
  async listSubscribed() {
    return (db().prepare("SELECT * FROM tenant_billing WHERE status IS NOT NULL ORDER BY updated_at DESC, tenant_id LIMIT 1000").all() as Row[]).map(mapBilling);
  },
  async openOffer(tenantId) {
    const r = db().prepare("SELECT * FROM billing_offers WHERE tenant_id = ? AND status = 'open'").get(tenantId) as Row | undefined;
    return r ? mapOffer(r) : null;
  },
  async createOffer(tenantId, o) {
    const amount = validateOfferAmount(o.amount);
    if (typeof o.currency !== "string" || !CURRENCY_RE.test(o.currency)) throw new DataValidationError("currency");
    if (typeof o.stripePriceId !== "string" || !STRIPE_ID_RE.test(o.stripePriceId)) throw new DataValidationError("stripePriceId");
    const id = newId(), at = nowIso();
    try {
      db().prepare("INSERT INTO billing_offers (id, tenant_id, amount, currency, stripe_price_id, status, created_at, created_by, updated_at) VALUES (?,?,?,?,?, 'open', ?,?,?)")
        .run(id, tenantId, amount, o.currency, o.stripePriceId, at, String(o.createdBy ?? "").slice(0, 80), at);
    } catch (e) {
      if (isUnique(e)) throw new DataConflictError("offer_open");
      throw e;
    }
    return mapOffer(db().prepare("SELECT * FROM billing_offers WHERE id = ? AND tenant_id = ?").get(id, tenantId) as Row);
  },
  async cancelOffer(tenantId) {
    const open = await billing.openOffer(tenantId);
    if (!open) return null;
    db().prepare("UPDATE billing_offers SET status = 'canceled', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'open'").run(nowIso(), open.id, tenantId);
    return { ...open, status: "canceled" };
  },
  async acceptOffer(tenantId, stripePriceId) {
    return Number(db().prepare("UPDATE billing_offers SET status = 'accepted', updated_at = ? WHERE tenant_id = ? AND stripe_price_id = ? AND status = 'open'")
      .run(nowIso(), tenantId, stripePriceId).changes) === 1;
  },
  async hasOfferPrice(tenantId, stripePriceId) {
    return !!db().prepare("SELECT 1 FROM billing_offers WHERE tenant_id = ? AND stripe_price_id = ? AND status IN ('open', 'accepted')").get(tenantId, stripePriceId);
  },
  async getTaxInfo(tenantId) {
    const r = db().prepare("SELECT * FROM tenant_tax_info WHERE tenant_id = ?").get(tenantId) as Row | undefined;
    return r ? mapTax(r) : null;
  },
  async saveTaxInfo(tenantId, input) {
    const v = validateTaxInfo(input);
    db().prepare(`INSERT INTO tenant_tax_info (tenant_id, rfc, legal_name, tax_regime, postal_code, cfdi_use, email, updated_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id) DO UPDATE SET rfc = excluded.rfc, legal_name = excluded.legal_name, tax_regime = excluded.tax_regime,
        postal_code = excluded.postal_code, cfdi_use = excluded.cfdi_use, email = excluded.email, updated_at = excluded.updated_at`)
      .run(tenantId, v.rfc, v.legalName, v.taxRegime, v.postalCode, v.cfdiUse, v.email, nowIso());
    return mapTax(db().prepare("SELECT * FROM tenant_tax_info WHERE tenant_id = ?").get(tenantId) as Row);
  },
  async deleteTaxInfo(tenantId) {
    return Number(db().prepare("DELETE FROM tenant_tax_info WHERE tenant_id = ?").run(tenantId).changes) === 1;
  },
  async claimEvent(eventId, type, opts = {}): Promise<EventClaim> {
    if (typeof eventId !== "string" || !STRIPE_EVENT_ID_RE.test(eventId)) throw new DataValidationError("eventId");
    const now = opts.now ?? new Date();
    const d = db();
    if (Number(d.prepare("INSERT OR IGNORE INTO stripe_events (id, type, status, received_at) VALUES (?,?, 'processing', ?)").run(eventId, String(type).slice(0, 80), now.toISOString()).changes) === 1) return "claimed";
    // Already seen: done = duplicate; processing for too long = its owner crashed, take it over.
    const stale = new Date(now.getTime() - (opts.staleMs ?? 5 * 60_000)).toISOString();
    if (Number(d.prepare("UPDATE stripe_events SET received_at = ? WHERE id = ? AND status = 'processing' AND received_at < ?").run(now.toISOString(), eventId, stale).changes) === 1) return "claimed";
    const r = d.prepare("SELECT status FROM stripe_events WHERE id = ?").get(eventId) as Row | undefined;
    return r && String(r.status) === "processing" ? "processing" : "duplicate";
  },
  async completeEvent(eventId) {
    db().prepare("UPDATE stripe_events SET status = 'done' WHERE id = ?").run(eventId);
  },
  async releaseEvent(eventId) {
    db().prepare("DELETE FROM stripe_events WHERE id = ?").run(eventId);
  },
  async purgeEventsBefore(cutoffIso) {
    return Number(db().prepare("DELETE FROM stripe_events WHERE received_at < ?").run(cutoffIso).changes);
  },
};
