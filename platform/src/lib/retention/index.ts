// Data lifecycle (LFPDPPP / Meta / Shopify): retention purge, per-customer deletion (ARCO cancelación) and export (ARCO acceso).
// Run the purge daily: `npm run purge` (see docs/RUNBOOK.md). Audit rows carry counts and hashes only, never PII.
// NOTE: relative imports only (no "@/"), so the CLI scripts in scripts/ can load this file with Node's type stripping.
import { getData } from "../data";
import { LEGAL_HOLD_REASONS, isLegalHoldReason } from "../data/rules";
import type { CustomerConversation } from "../data/types";
import { hashKey, purgeSecurityRows } from "../security/rate-limit";
import { deleteOutboxFor, outboxDirs, purgeOutboxBefore } from "../storage/outbox";
import { retentionDaysFor } from "../plans/limits";

export { outboxDirs };

const DAY_MS = 24 * 60 * 60 * 1000;
/** Escalation reasons that put a conversation on legal hold (product liability / PROFECO). Sticky: see data/rules.ts. */
export { LEGAL_HOLD_REASONS };
export const MASKED_BODY = "[contenido eliminado por política de retención]";

function intEnv(name: string, def: number, min: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.max(min, Math.floor(n)) : def;
}
/**
 * Days to keep ordinary conversations when a tenant's plan is unknown. Owner rule: at least 1 month. Default 90.
 * Each tenant's own window comes from its plan (lib/plans/limits.ts PLAN_RETENTION_DAYS: Gratis 30, Básico 90, Pro 180,
 * Negocio 365), the same numbers /precios and the privacy notice promise.
 */
export const retentionDays = () => intEnv("RETENTION_DAYS", 90, 30);
/** Legal-hold conversations are kept, but their message bodies are masked after this many days. */
export const legalHoldMaskDays = () => intEnv("LEGAL_HOLD_MASK_DAYS", 365, 30);
/** Handoff e-mail files in the outbox. */
export const outboxRetentionDays = () => intEnv("OUTBOX_RETENTION_DAYS", 30, 1);
/** Sales contact requests from the public site (name, e-mail, phone). Default 365 days. */
export const salesLeadRetentionDays = () => intEnv("SALES_LEAD_RETENTION_DAYS", 365, 30);
/** Stripe webhook idempotency ids (event id + type only). Stripe retries events for up to 3 days, so 90 is ample. */
export const STRIPE_EVENT_RETENTION_DAYS = 90;

export type PurgeResult = {
  tenants: number; messagesDeleted: number; conversationsDeleted: number; messagesMasked: number;
  outboxFilesDeleted: number; securityRowsDeleted: number; retentionDays: number; salesLeadsDeleted: number; stripeEventsDeleted: number;
};

/**
 * Delete messages/conversations older than RETENTION_DAYS (default 90), except legal-hold conversations
 * (escalated for safety or legal): those are kept, but message bodies older than LEGAL_HOLD_MASK_DAYS (365) are masked.
 * Also removes outbox files older than OUTBOX_RETENTION_DAYS (30) and expired login/rate-limit rows.
 * Without tenantId: every tenant + global folders/tables.
 */
export async function purgeOldData(tenantId?: string, now: Date = new Date()): Promise<PurgeResult> {
  const data = getData();
  const days = retentionDays();
  const cutoff = new Date(now.getTime() - days * DAY_MS).toISOString();
  const maskCutoff = new Date(now.getTime() - legalHoldMaskDays() * DAY_MS).toISOString();
  const res: PurgeResult = { tenants: 0, messagesDeleted: 0, conversationsDeleted: 0, messagesMasked: 0, outboxFilesDeleted: 0, securityRowsDeleted: 0, retentionDays: days, salesLeadsDeleted: 0, stripeEventsDeleted: 0 };

  const tenants = tenantId ? [tenantId] : await data.retention.tenantIds();
  for (const t of tenants) {
    res.tenants++;
    const plan = await data.tenants.get(t).then((x) => x?.plan ?? null, () => null);
    const tDays = retentionDaysFor(plan, days);
    const tCutoff = tDays === days ? cutoff : new Date(now.getTime() - tDays * DAY_MS).toISOString();
    const p = await data.retention.purgeTenant(t, { cutoff: tCutoff, maskCutoff, maskedBody: MASKED_BODY });
    const msgs = p.messagesDeleted, convs = p.conversationsDeleted, masked = p.messagesMasked;
    const files = await deleteOutboxFor(t, p.deletedConversationIds);
    // Customer records left without any conversation hold personal data (name, email, phone): delete them too.
    await data.customers.deleteOrphans(t).catch(() => console.error("[retention] orphan customers cleanup failed"));
    // Notices (phase 2) only matter for a few minutes; keep 30 days for the record.
    await data.push.purgeNotices(t, new Date(now.getTime() - 30 * DAY_MS).toISOString()).catch(() => console.error("[retention] notices cleanup failed"));
    res.messagesDeleted += msgs; res.conversationsDeleted += convs; res.messagesMasked += masked; res.outboxFilesDeleted += files;
    if (msgs || convs || masked || files)
      await data.audit.log(t, "system", "retention.purge", JSON.stringify({ days, messages: msgs, conversations: convs, masked, outbox: files }));
  }

  if (!tenantId) {
    // Local: every outbox folder (all tenants share it); Supabase: each tenant's "outbox/" in the tenant-files bucket.
    res.outboxFilesDeleted += await purgeOutboxBefore(tenants, now.getTime() - outboxRetentionDays() * DAY_MS);
    res.securityRowsDeleted = await purgeSecurityRows(now.getTime());
    res.salesLeadsDeleted = await data.salesLeads.purgeBefore(new Date(now.getTime() - salesLeadRetentionDays() * DAY_MS).toISOString())
      .catch(() => { console.error("[retention] sales leads cleanup failed"); return 0; });
    res.stripeEventsDeleted = await data.billing.purgeEventsBefore(new Date(now.getTime() - STRIPE_EVENT_RETENTION_DAYS * DAY_MS).toISOString())
      .catch(() => { console.error("[retention] stripe events cleanup failed"); return 0; });
  }
  return res;
}

// ---------- per-customer rights (ARCO / Meta / Shopify) ----------
// The data layer surfaces the sticky legal_hold column as state.legalHold (both backends), so a conversation that
// was resolved / returned to the bot after a safety or legal escalation is still held here.
const isHeld = (c: CustomerConversation) => {
  if (isLegalHoldReason(c.escalationReason)) return true;
  try { const h = JSON.parse(c.state || "{}").legalHold; return h === 1 || h === true; } catch { return false; }
};

export type DeleteResult = { conversations: number; messages: number; outboxFiles: number; heldConversations: number; ref: string };

/**
 * Delete everything stored about one customer identity (channel + external id: PSID / IG id / WhatsApp number).
 * Conversations on legal hold are NOT deleted unless `force` (report them as heldConversations so a person decides;
 * LFPDPPP allows keeping data needed for legal claims). Writes an audit row with a hashed reference only.
 */
export async function deleteCustomerData(tenantId: string, channel: string, externalId: string, opts: { force?: boolean; actor?: string } = {}): Promise<DeleteResult> {
  const data = getData();
  const ref = hashKey("customer", `${tenantId}|${channel}|${externalId}`);
  const convs = await data.retention.findCustomerConversations(tenantId, channel, externalId);
  const held = convs.filter((c) => !opts.force && isHeld(c));
  const del = convs.filter((c) => opts.force || !isHeld(c));
  const { messages, conversations } = await data.retention.deleteConversations(tenantId, del.map((c) => c.id));
  const outboxFiles = await deleteOutboxFor(tenantId, del.map((c) => c.id), del.length ? [externalId] : []);
  if (conversations) await data.customers.deleteOrphans(tenantId, 0).catch(() => console.error("[retention] orphan customers cleanup failed"));
  await data.audit.log(tenantId, opts.actor ?? "system", "privacy.customer_deleted",
    JSON.stringify({ ref, channel, conversations, messages, outbox: outboxFiles, held: held.length, forced: !!opts.force }));
  return { conversations, messages, outboxFiles, heldConversations: held.length, ref };
}

export type CustomerExport = {
  exportedAt: string; tenantId: string; channel: string; externalId: string;
  conversations: {
    id: string; customerName: string; status: string; escalationReason: string | null; createdAt: string; lastMessageAt: string;
    messages: { direction: string; sender: string; body: string; createdAt: string }[];
  }[];
};

/** Everything we hold about one customer identity, as plain JSON (ARCO acceso / Shopify customers/data_request). */
export async function exportCustomerData(tenantId: string, channel: string, externalId: string, opts: { actor?: string; now?: Date } = {}): Promise<CustomerExport> {
  const data = getData();
  const convs = await data.retention.findCustomerConversations(tenantId, channel, externalId);
  const out: CustomerExport = {
    exportedAt: (opts.now ?? new Date()).toISOString(), tenantId, channel, externalId,
    conversations: await Promise.all(convs.map(async (c) => ({
      id: c.id, customerName: c.customerName, status: c.status, escalationReason: c.escalationReason,
      createdAt: c.createdAt, lastMessageAt: c.lastMessageAt,
      messages: await data.retention.exportMessages(tenantId, c.id),
    }))),
  };
  await data.audit.log(tenantId, opts.actor ?? "system", "privacy.customer_exported",
    JSON.stringify({ ref: hashKey("customer", `${tenantId}|${channel}|${externalId}`), channel, conversations: convs.length }));
  return out;
}
