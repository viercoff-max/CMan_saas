// Audit log, AI usage, engine limiter and login/rate-limit counters (Supabase).
// The limiter API speaks epoch ms; engine_lookup_failures.at / engine_inbound_log.at / login_attempts.at are
// timestamptz (converted with msToIso). rate_limits.window_start is a bigint of epoch ms (as in SQLite).
// Counters that must be atomic use RPCs (usage_add, rate_limit_hit: migration 20261120100000_server_rpc_counters).
import { DataValidationError } from "../errors";
import { nonNeg, normalizeModel, splitInput, tokensRemaining, uiaRemaining, usagePeriod } from "../rules";
import { AUDIT_GLOBAL_TENANT, type AuditQuery, type AuditRepo, type LimiterRepo, type ModelUsageRow, type RateLimitsRepo, type UiaStatus, type UsageRepo } from "../types";
import { scoped, type Db, type Query, type Scoped } from "./client";
import { allRows, cap, count, isUniqueViolation, isoOr, mapUsage, msToIso, obj, one, rows, run } from "./map";

function auditFilter(q: Query, f: AuditQuery = {}): Query {
  if (f.actor !== undefined) q = q.eq("actor", f.actor);
  if (f.action !== undefined) q = q.eq("action", f.action);
  if (f.detail !== undefined) q = q.eq("detail", f.detail);
  return q;
}

export function auditRepo(db: Db): AuditRepo {
  return {
    async log(tenantId, actor, action, detail = "") {
      // Lengths capped to the CHECK constraints: an audit row must never make the business action fail.
      const row = { actor: cap(actor, 80), action: cap(action, 80), detail: cap(detail, 500) };
      // GLOBAL row (no tenant: failed sign-in of an unknown email, platform events): tenant_id NULL, service role only.
      if (tenantId === AUDIT_GLOBAL_TENANT) { await run(db.from("audit_log").insert({ ...row, tenant_id: null }), "audit.log"); return; }
      await run(scoped(db, tenantId).from("audit_log").insert(row), "audit.log");
    },
    async find(tenantId, q) {
      const rs = await rows(auditFilter(scoped(db, tenantId).from("audit_log").select("detail"), q).order("created_at").limit(1), "audit.find");
      return rs.length ? String(rs[0].detail ?? "") : null;
    },
    async list(tenantId, q) {
      const s = scoped(db, tenantId);
      return (await allRows(() => auditFilter(s.from("audit_log").select("actor, action, detail, created_at"), q).order("created_at").order("id"), "audit.list"))
        .map((r) => ({ actor: String(r.actor ?? ""), action: String(r.action ?? ""), detail: String(r.detail ?? ""), createdAt: isoOr(r.created_at) }));
    },
    async deleteByActor(tenantId, actor) {
      return count(scoped(db, tenantId).from("audit_log").delete({ count: "exact" }).eq("actor", actor), "audit.deleteByActor");
    },
  };
}

const readUsage = async (s: Scoped, period: string) =>
  mapUsage(s.tenantId, period, await one(s.from("ai_usage").select("requests, input_tokens, output_tokens").eq("period", period).maybeSingle(), "usage.get"));

/** ai_usage_models row -> ModelUsageRow. */
export const mapModelUsage = (r: Record<string, unknown>): ModelUsageRow => ({
  model: String(r.model ?? ""), requests: Number(r.requests ?? 0), inputTokens: Number(r.input_tokens ?? 0),
  cacheWriteTokens: Number(r.cache_write_tokens ?? 0), cacheReadTokens: Number(r.cache_read_tokens ?? 0), outputTokens: Number(r.output_tokens ?? 0),
});

export function usageRepo(db: Db): UsageRepo {
  return {
    async record(tenantId, v, at = new Date()) {
      const s = scoped(db, tenantId);
      const period = usagePeriod(at);
      const r = obj((await run(s.rpc("usage_add", {
        p_period: period, p_requests: nonNeg(v.requests ?? 1), p_input_tokens: nonNeg(v.inputTokens), p_output_tokens: nonNeg(v.outputTokens),
      }), "usage.record")).data);
      // Per model AFTER the total (the caps read the total). Offline / unknown calls have no model row.
      const model = normalizeModel(v.model);
      if (model) {
        const c = splitInput(v.inputTokens, v.cacheWriteTokens, v.cacheReadTokens);
        await run(s.rpc("usage_add_model", {
          p_period: period, p_model: model, p_requests: nonNeg(v.requests ?? 1), p_input: c.input, p_cache_write: c.cacheWrite,
          p_cache_read: c.cacheRead, p_output: nonNeg(v.outputTokens),
        }), "usage.recordModel");
      }
      // Answers past the month's UIA are paid with packs (atomic: pack_used = greatest(pack_used, requests - allowance)).
      await run(s.rpc("uia_mark_pack_used", { p_period: period }), "usage.packUsed");
      return mapUsage(s.tenantId, period, r);
    },
    async get(tenantId, period = usagePeriod()) { return readUsage(scoped(db, tenantId), period); },
    async byModel(tenantId, period = usagePeriod()) {
      const rs = await rows(scoped(db, tenantId).from("ai_usage_models")
        .select("model, requests, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens").eq("period", period).order("model"), "usage.byModel");
      return rs.map(mapModelUsage);
    },
    async remaining(tenantId, now = new Date()) {
      const s = scoped(db, tenantId);
      const t = await one(db.from("tenants").select("ai_monthly_token_cap, status").eq("id", s.tenantId).maybeSingle(), "usage.remaining");
      if (!t) return 0; // unknown tenant: no budget (fail closed)
      if (t.status !== "active") return 0; // L1: suspended / deleted tenants spend nothing
      if ((await uiaStatus(s, now)).remaining <= 0) return 0; // no AI units left (the cap customers see)
      const u = await readUsage(s, usagePeriod(now));
      return tokensRemaining(t.ai_monthly_token_cap, u.inputTokens, u.outputTokens);
    },
    async uia(tenantId, now = new Date()) { return uiaStatus(scoped(db, tenantId), now); },
    async addUiaPack(tenantId, p, at = new Date()) {
      const s = scoped(db, tenantId);
      const units = Number(p.units);
      if (!Number.isInteger(units) || units < 1 || units > 1_000_000 || (p.source !== "purchase" && p.source !== "grant")) throw new DataValidationError("pack");
      const ref = p.ref == null ? null : String(p.ref).slice(0, 120);
      if (ref !== null && !ref) throw new DataValidationError("ref");
      const r = await s.from("tenant_uia_packs").insert({ units, source: p.source, ref, created_by: p.createdBy ?? null, created_at: at.toISOString() });
      if (isUniqueViolation(r.error, "tenant_uia_packs_ref_key")) return { added: false };
      await run(Promise.resolve(r), "usage.addUiaPack");
      return { added: true };
    },
    async uiaPacks(tenantId) {
      const rs = await rows(scoped(db, tenantId).from("tenant_uia_packs").select("id, units, source, created_at")
        .order("created_at", { ascending: false }).limit(50), "usage.uiaPacks");
      return rs.map((r) => ({ id: String(r.id), units: Number(r.units ?? 0), source: r.source === "purchase" ? "purchase" as const : "grant" as const, createdAt: isoOr(r.created_at) }));
    },
  };
}

async function uiaStatus(s: Scoped, now: Date): Promise<UiaStatus> {
  const r = obj((await run(s.rpc("uia_status", { p_period: usagePeriod(now) }), "usage.uia")).data);
  const allowance = nonNeg(r.allowance), used = nonNeg(r.used);
  const packBalance = Math.max(0, nonNeg(r.packs_total) - nonNeg(r.packs_used));
  return { allowance, used, packBalance, remaining: uiaRemaining(allowance, used, packBalance) };
}

export function limiterRepo(db: Db): LimiterRepo {
  return {
    async countLookupFailures(tenantId, since, by = {}) {
      let q = scoped(db, tenantId).from("engine_lookup_failures").select("id", { count: "exact", head: true });
      if (by.orderHash) q = q.eq("order_hash", by.orderHash);
      else if (by.emailHash) q = q.eq("email_hash", by.emailHash);
      return count(q.gt("at", msToIso(since)), "limiter.countLookupFailures");
    },
    async recordLookupFailure(tenantId, orderHash, emailHash, at, pruneBefore) {
      const s = scoped(db, tenantId);
      await run(s.from("engine_lookup_failures").insert({ order_hash: orderHash, email_hash: emailHash, at: msToIso(at) }), "limiter.recordLookupFailure");
      await run(s.from("engine_lookup_failures").delete().lt("at", msToIso(pruneBefore)), "limiter.recordLookupFailure");
    },
    async recordInbound(tenantId, conversationId, at, pruneBefore, since) {
      const s = scoped(db, tenantId);
      await run(s.from("engine_inbound_log").insert({ conversation_id: conversationId, at: msToIso(at) }), "limiter.recordInbound");
      await run(s.from("engine_inbound_log").delete().eq("conversation_id", conversationId).lt("at", msToIso(pruneBefore)), "limiter.recordInbound");
      return count(s.from("engine_inbound_log").select("id", { count: "exact", head: true }).eq("conversation_id", conversationId).gt("at", msToIso(since)), "limiter.recordInbound");
    },
  };
}

/** Global counters (not tenant-owned): keys are HMAC hashes, never raw emails / IPs. */
export function rateLimitsRepo(db: Db): RateLimitsRepo {
  return {
    async hit(key, limit, windowMs, now) {
      const r = obj((await run(db.rpc("rate_limit_hit", { p_key: key, p_limit: limit, p_window_ms: windowMs, p_now: now }), "rateLimits.hit")).data);
      return { ok: r.ok === true, retryAfterS: Number(r.retryAfterS ?? 0) };
    },
    async recordLoginFailure(keys, now) {
      if (!keys.length) return;
      await run(db.from("login_attempts").insert(keys.map((key) => ({ key, at: msToIso(now) }))), "rateLimits.recordLoginFailure");
    },
    async countLoginFailures(key, since) {
      return count(db.from("login_attempts").select("id", { count: "exact", head: true }).eq("key", key).gt("at", msToIso(since)), "rateLimits.countLoginFailures");
    },
    async clearLoginFailures(key) {
      await run(db.from("login_attempts").delete().eq("key", key), "rateLimits.clearLoginFailures");
    },
    async purge(before) {
      const a = await count(db.from("login_attempts").delete({ count: "exact" }).lt("at", msToIso(before)), "rateLimits.purge");
      const b = await count(db.from("rate_limits").delete({ count: "exact" }).lt("window_start", before), "rateLimits.purge");
      return a + b;
    },
  };
}
