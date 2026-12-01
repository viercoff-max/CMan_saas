// Stripe billing state (Supabase, service role). Same behaviour as sqlite/billing.ts; see BillingRepo in ../types.ts.
// public.tenant_billing / billing_offers / tenant_tax_info are tenant-owned: every query goes through
// scoped(db, tenantId). stripe_events is platform-level (event ids only). RLS has no policies on these tables, so
// only the service role reads them (20261201120000_billing.sql).
import { DataConflictError, DataValidationError } from "../errors";
import {
  CURRENCY_RE, STRIPE_EVENT_ID_RE, STRIPE_ID_RE, isBillingPlan, isSubscriptionStatus, validateBillingPatch, validateOfferAmount, validateTaxInfo,
} from "../rules";
import { SUBSCRIPTION_STATUSES, type BillingOffer, type BillingRepo, type EventClaim, type OfferStatus, type SyncResult, type TaxInfo, type TenantBilling } from "../types";
import { scoped, type Db } from "./client";
import { iso, isoOr, isUniqueViolation, one, rows, run } from "./map";

const str = (v: unknown): string | null => (v == null ? null : String(v));

function mapBilling(r: Record<string, unknown>): TenantBilling {
  return {
    tenantId: String(r.tenant_id), stripeCustomerId: str(r.stripe_customer_id), stripeSubscriptionId: str(r.stripe_subscription_id),
    plan: isBillingPlan(r.plan) ? r.plan : null, status: isSubscriptionStatus(r.status) ? r.status : null, priceId: str(r.price_id),
    amount: r.amount == null ? null : Number(r.amount), currency: str(r.currency), currentPeriodEnd: iso(r.current_period_end),
    cancelAtPeriodEnd: r.cancel_at_period_end === true, cancelAt: iso(r.cancel_at), syncedAt: iso(r.synced_at),
    livemode: typeof r.livemode === "boolean" ? r.livemode : null, pastDueSince: iso(r.past_due_since), updatedAt: isoOr(r.updated_at),
  };
}
const mapOffer = (r: Record<string, unknown>): BillingOffer => ({
  id: String(r.id), tenantId: String(r.tenant_id), amount: Number(r.amount), currency: String(r.currency), stripePriceId: String(r.stripe_price_id),
  status: String(r.status) as OfferStatus, createdAt: isoOr(r.created_at), createdBy: String(r.created_by ?? ""), updatedAt: isoOr(r.updated_at),
});
const mapTax = (r: Record<string, unknown>): TaxInfo => ({
  tenantId: String(r.tenant_id), rfc: String(r.rfc), legalName: String(r.legal_name), taxRegime: String(r.tax_regime),
  postalCode: String(r.postal_code), cfdiUse: String(r.cfdi_use), email: String(r.email), updatedAt: isoOr(r.updated_at),
});

const COLUMNS: Record<string, string> = {
  stripeSubscriptionId: "stripe_subscription_id", plan: "plan", status: "status", priceId: "price_id", amount: "amount", currency: "currency",
  currentPeriodEnd: "current_period_end", cancelAtPeriodEnd: "cancel_at_period_end", syncedAt: "synced_at",
  cancelAt: "cancel_at", livemode: "livemode", pastDueSince: "past_due_since",
};
const rowOf = (patch: Parameters<BillingRepo["save"]>[1]): Record<string, unknown> => {
  const v = validateBillingPatch(patch) as Record<string, unknown>;
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
  for (const [k, col] of Object.entries(COLUMNS)) if (v[k] !== undefined) row[col] = v[k];
  return row;
};

export function billingRepo(db: Db): BillingRepo {
  const get = async (tenantId: string): Promise<TenantBilling | null> => {
    const r = await one(scoped(db, tenantId).from("tenant_billing").select("*").maybeSingle(), "billing.get");
    return r ? mapBilling(r) : null;
  };
  const openOffer = async (tenantId: string): Promise<BillingOffer | null> => {
    const r = await one(scoped(db, tenantId).from("billing_offers").select("*").eq("status", "open").maybeSingle(), "billing.openOffer");
    return r ? mapOffer(r) : null;
  };
  return {
    get,
    async ensureCustomer(tenantId, customerId, livemode) {
      if (typeof customerId !== "string" || !STRIPE_ID_RE.test(customerId)) throw new DataValidationError("stripeCustomerId");
      const s = scoped(db, tenantId);
      const cur = await get(tenantId);
      if (cur?.stripeCustomerId) return cur.stripeCustomerId;
      try {
        const at = new Date().toISOString();
        const lm = livemode === undefined ? null : livemode;
        if (cur) await run(s.from("tenant_billing").update({ stripe_customer_id: customerId, livemode: lm, updated_at: at }).is("stripe_customer_id", null), "billing.ensureCustomer");
        else await run(s.from("tenant_billing").insert({ stripe_customer_id: customerId, livemode: lm, updated_at: at }), "billing.ensureCustomer");
      } catch (e) {
        if (e instanceof DataConflictError) throw new DataConflictError("customer_in_use");
        throw e;
      }
      // A concurrent request may have stored its own customer first: the stored one wins.
      return (await get(tenantId))?.stripeCustomerId ?? customerId;
    },
    async replaceCustomer(tenantId, oldId, newId, livemode) {
      if (typeof newId !== "string" || !STRIPE_ID_RE.test(newId)) throw new DataValidationError("stripeCustomerId");
      try {
        const rs = await rows(scoped(db, tenantId).from("tenant_billing").update({ stripe_customer_id: newId, livemode, updated_at: new Date().toISOString() })
          .eq("stripe_customer_id", oldId).select("tenant_id"), "billing.replaceCustomer");
        return rs.length === 1;
      } catch (e) {
        if (e instanceof DataConflictError) throw new DataConflictError("customer_in_use");
        throw e;
      }
    },
    async applySync(tenantId, patch, syncedAt): Promise<SyncResult> {
      const at = validateBillingPatch({ syncedAt }).syncedAt as string;
      const row = rowOf({ ...patch, syncedAt: at });
      const s = scoped(db, tenantId);
      try {
        // Compare-and-set in two statements (no OR in the query builder): first a row that was never synced, then one synced no later than this read.
        let rs = await rows(s.from("tenant_billing").update(row).is("synced_at", null).select("tenant_id"), "billing.applySync");
        if (!rs.length) rs = await rows(s.from("tenant_billing").update(row).lte("synced_at", at).select("tenant_id"), "billing.applySync");
        if (rs.length) return "applied";
      } catch (e) {
        if (e instanceof DataConflictError) throw new DataConflictError("subscription_in_use");
        throw e;
      }
      return (await get(tenantId)) ? "stale" : "no_row";
    },
    // CROSS-TENANT by design (Stripe webhook routing): which business owns this Stripe customer.
    async findTenantByCustomer(customerId) {
      if (typeof customerId !== "string" || !STRIPE_ID_RE.test(customerId)) return null;
      const r = await one(db.from("tenant_billing").select("tenant_id").eq("stripe_customer_id", customerId).maybeSingle(), "billing.findTenantByCustomer");
      return r ? String(r.tenant_id) : null;
    },
    async save(tenantId, patch) {
      const row = rowOf(patch);
      try {
        const rs = await rows(scoped(db, tenantId).from("tenant_billing").update(row).select("tenant_id"), "billing.save");
        if (!rs.length) return null;
      } catch (e) {
        if (e instanceof DataConflictError) throw new DataConflictError("subscription_in_use");
        throw e;
      }
      return get(tenantId);
    },
    // CROSS-TENANT by design (platform console, after isPlatformAdmin).
    async listSubscribed() {
      const rs = await rows(db.from("tenant_billing").select("*").in("status", SUBSCRIPTION_STATUSES).order("updated_at", { ascending: false }).order("tenant_id").limit(1000), "billing.listSubscribed");
      return rs.map(mapBilling);
    },
    openOffer,
    async createOffer(tenantId, o) {
      const amount = validateOfferAmount(o.amount);
      if (typeof o.currency !== "string" || !CURRENCY_RE.test(o.currency)) throw new DataValidationError("currency");
      if (typeof o.stripePriceId !== "string" || !STRIPE_ID_RE.test(o.stripePriceId)) throw new DataValidationError("stripePriceId");
      const at = new Date().toISOString();
      try {
        const r = await one(scoped(db, tenantId).from("billing_offers").insert({
          amount, currency: o.currency, stripe_price_id: o.stripePriceId, status: "open", created_by: String(o.createdBy ?? "").slice(0, 80), created_at: at, updated_at: at,
        }).select("*").maybeSingle(), "billing.createOffer");
        if (!r) throw new Error("billing.createOffer: no row");
        return mapOffer(r);
      } catch (e) {
        if (e instanceof DataConflictError) throw new DataConflictError("offer_open");
        throw e;
      }
    },
    async cancelOffer(tenantId) {
      const open = await openOffer(tenantId);
      if (!open) return null;
      await run(scoped(db, tenantId).from("billing_offers").update({ status: "canceled", updated_at: new Date().toISOString() }).eq("id", open.id).eq("status", "open"), "billing.cancelOffer");
      return { ...open, status: "canceled" };
    },
    async acceptOffer(tenantId, stripePriceId) {
      if (typeof stripePriceId !== "string" || !STRIPE_ID_RE.test(stripePriceId)) return false;
      const rs = await rows(scoped(db, tenantId).from("billing_offers").update({ status: "accepted", updated_at: new Date().toISOString() })
        .eq("stripe_price_id", stripePriceId).eq("status", "open").select("id"), "billing.acceptOffer");
      return rs.length === 1;
    },
    async hasOfferPrice(tenantId, stripePriceId) {
      if (typeof stripePriceId !== "string" || !STRIPE_ID_RE.test(stripePriceId)) return false;
      const rs = await rows(scoped(db, tenantId).from("billing_offers").select("id").eq("stripe_price_id", stripePriceId).in("status", ["open", "accepted"]).limit(1), "billing.hasOfferPrice");
      return rs.length > 0;
    },
    async getTaxInfo(tenantId) {
      const r = await one(scoped(db, tenantId).from("tenant_tax_info").select("*").maybeSingle(), "billing.getTaxInfo");
      return r ? mapTax(r) : null;
    },
    async saveTaxInfo(tenantId, input) {
      const v = validateTaxInfo(input);
      const r = await one(scoped(db, tenantId).from("tenant_tax_info").upsert({
        rfc: v.rfc, legal_name: v.legalName, tax_regime: v.taxRegime, postal_code: v.postalCode, cfdi_use: v.cfdiUse, email: v.email, updated_at: new Date().toISOString(),
      }, { onConflict: "tenant_id" }).select("*").maybeSingle(), "billing.saveTaxInfo");
      if (!r) throw new Error("billing.saveTaxInfo: no row");
      return mapTax(r);
    },
    async deleteTaxInfo(tenantId) {
      const rs = await rows(scoped(db, tenantId).from("tenant_tax_info").delete().select("tenant_id"), "billing.deleteTaxInfo");
      return rs.length === 1;
    },
    // Platform-level idempotency table (event ids only): the primary key makes the claim atomic.
    async claimEvent(eventId, type, opts = {}): Promise<EventClaim> {
      if (typeof eventId !== "string" || !STRIPE_EVENT_ID_RE.test(eventId)) throw new DataValidationError("eventId");
      const now = opts.now ?? new Date();
      const { error } = await db.from("stripe_events").insert({ id: eventId, type: String(type).slice(0, 80), status: "processing", received_at: now.toISOString() });
      if (!error) return "claimed";
      if (!isUniqueViolation(error)) throw new Error(`Supabase billing.claimEvent failed (code ${error.code ?? "unknown"}).`);
      // Already seen: done = duplicate; processing for too long = its owner crashed, take it over (atomic: only one request wins).
      const stale = new Date(now.getTime() - (opts.staleMs ?? 5 * 60_000)).toISOString();
      const took = await rows(db.from("stripe_events").update({ received_at: now.toISOString() }).eq("id", eventId).eq("status", "processing").lt("received_at", stale).select("id"), "billing.claimEvent");
      if (took.length) return "claimed";
      const r = await one(db.from("stripe_events").select("status").eq("id", eventId).maybeSingle(), "billing.claimEvent");
      return r?.status === "processing" ? "processing" : "duplicate";
    },
    async completeEvent(eventId) {
      await run(db.from("stripe_events").update({ status: "done" }).eq("id", eventId), "billing.completeEvent");
    },
    async releaseEvent(eventId) {
      await run(db.from("stripe_events").delete().eq("id", eventId), "billing.releaseEvent");
    },
    async purgeEventsBefore(cutoffIso) {
      const rs = await rows(db.from("stripe_events").delete().lt("received_at", cutoffIso).select("id"), "billing.purgeEventsBefore");
      return rs.length;
    },
  };
}
