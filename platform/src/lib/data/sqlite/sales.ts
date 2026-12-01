// Sales contact requests (SQLite). PLATFORM-level by design (no tenant): see SalesLeadsRepo in ../types.ts.
import { newId, nowIso } from "../../ids";
import { isLeadStatus, validateSalesLead } from "../rules";
import type { LeadCompanySize, LeadPlan, LeadStatus, SalesLead, SalesLeadsRepo } from "../types";
import { db, type Row } from "./conn";

const map = (r: Row): SalesLead => ({
  id: String(r.id), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
  name: String(r.name), company: String(r.company ?? ""), email: String(r.email), phone: String(r.phone ?? ""),
  companySize: String(r.company_size ?? "") as LeadCompanySize, plan: String(r.plan ?? "") as LeadPlan,
  message: String(r.message ?? ""), locale: r.locale === "en" ? "en" : "es", status: (isLeadStatus(r.status) ? r.status : "new") as LeadStatus,
});

export const salesLeads: SalesLeadsRepo = {
  async create(input) {
    const v = validateSalesLead(input);
    const id = newId(), at = nowIso();
    db().prepare(`INSERT INTO sales_leads (id, created_at, updated_at, name, company, email, phone, company_size, plan, message, locale, status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?, 'new')`).run(id, at, at, v.name, v.company, v.email, v.phone, v.companySize, v.plan, v.message, v.locale);
    return map(db().prepare("SELECT * FROM sales_leads WHERE id = ?").get(id) as Row);
  },
  async list(q = {}) {
    const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 200)), 200);
    // Filters run in SQL, BEFORE the row cap. plan "" = no plan of interest.
    const rows = db().prepare(
      "SELECT * FROM sales_leads WHERE (? IS NULL OR status = ?) AND (? IS NULL OR plan = ?) ORDER BY created_at DESC, id DESC LIMIT ?",
    ).all(q.status ?? null, q.status ?? null, q.plan ?? null, q.plan ?? null, limit) as Row[];
    return rows.map(map);
  },
  async setStatus(id, status) {
    if (!isLeadStatus(status)) return false;
    return Number(db().prepare("UPDATE sales_leads SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), id).changes) === 1;
  },
  async delete(id) {
    return Number(db().prepare("DELETE FROM sales_leads WHERE id = ?").run(id).changes) === 1;
  },
  async countNew() {
    return Number((db().prepare("SELECT COUNT(*) n FROM sales_leads WHERE status = 'new'").get() as Row).n ?? 0);
  },
  async purgeBefore(cutoffIso) {
    return Number(db().prepare("DELETE FROM sales_leads WHERE created_at < ?").run(cutoffIso).changes);
  },
};
