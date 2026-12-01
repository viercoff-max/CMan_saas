// Sales contact requests (Supabase, service role). PLATFORM-level by design (no tenant): public.sales_leads has RLS
// with no policies and no browser grants (20261129120000_email_channel_sales_leads.sql). See SalesLeadsRepo.
import { isLeadStatus, validateSalesLead } from "../rules";
import type { LeadCompanySize, LeadPlan, LeadStatus, SalesLead, SalesLeadsRepo } from "../types";
import { isUuid, type Db, type Row } from "./client";
import { count, isoOr, one, rows } from "./map";

const map = (r: Row): SalesLead => ({
  id: String(r.id), createdAt: isoOr(r.created_at), updatedAt: isoOr(r.updated_at),
  name: String(r.name), company: String(r.company ?? ""), email: String(r.email), phone: String(r.phone ?? ""),
  companySize: String(r.company_size ?? "") as LeadCompanySize, plan: String(r.plan ?? "") as LeadPlan,
  message: String(r.message ?? ""), locale: r.locale === "en" ? "en" : "es", status: (isLeadStatus(r.status) ? r.status : "new") as LeadStatus,
});

export function salesLeadsRepo(db: Db): SalesLeadsRepo {
  return {
    async create(input) {
      const v = validateSalesLead(input);
      const r = await one(db.from("sales_leads").insert({
        name: v.name, company: v.company, email: v.email, phone: v.phone, company_size: v.companySize, plan: v.plan, message: v.message, locale: v.locale,
      }).select("*").maybeSingle(), "salesLeads.create");
      if (!r) throw new Error("salesLeads.create: no row");
      return map(r);
    },
    async list(q = {}) {
      const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 200)), 200);
      let query = db.from("sales_leads").select("*");
      if (q.status) query = query.eq("status", q.status);
      if (q.plan !== undefined) query = query.eq("plan", q.plan); // "" = no plan of interest; filtered before the cap
      return (await rows(query.order("created_at", { ascending: false }).limit(limit), "salesLeads.list")).map(map);
    },
    async setStatus(id, status) {
      if (!isUuid(id) || !isLeadStatus(status)) return false;
      const r = await rows(db.from("sales_leads").update({ status, updated_at: new Date().toISOString() }).eq("id", id).select("id"), "salesLeads.setStatus");
      return r.length === 1;
    },
    async delete(id) {
      if (!isUuid(id)) return false;
      return (await count(db.from("sales_leads").delete({ count: "exact" }).eq("id", id), "salesLeads.delete")) === 1;
    },
    async countNew() {
      return count(db.from("sales_leads").select("id", { count: "exact", head: true }).eq("status", "new"), "salesLeads.countNew");
    },
    async purgeBefore(cutoffIso) {
      return count(db.from("sales_leads").delete({ count: "exact" }).lt("created_at", cutoffIso), "salesLeads.purgeBefore");
    },
  };
}
