// Audit log, AI usage, engine limiter and login/rate-limit counters (SQLite).
import { newId, nowIso } from "../../ids";
import { nonNeg, normalizeModel, splitInput, tokensRemaining, uiaRemaining, usagePeriod } from "../rules";
import type { AuditQuery, AuditRepo, LimiterRepo, ModelUsageRow, RateLimitsRepo, UiaStatus, UsageRepo, UsageRow } from "../types";
import { DataValidationError } from "../errors";
import { sqliteIso } from "./people";
import { db, type Row } from "./conn";

function auditWhere(tenantId: string, q: AuditQuery = {}): { sql: string; args: string[] } {
  const where = ["tenant_id = ?"]; const args = [tenantId];
  if (q.actor !== undefined) { where.push("actor = ?"); args.push(q.actor); }
  if (q.action !== undefined) { where.push("action = ?"); args.push(q.action); }
  if (q.detail !== undefined) { where.push("detail = ?"); args.push(q.detail); }
  return { sql: where.join(" AND "), args };
}

export const audit: AuditRepo = {
  async log(tenantId, actor, action, detail = "") {
    db().prepare("INSERT INTO audit_log (id, tenant_id, actor, action, detail) VALUES (?,?,?,?,?)").run(newId(), tenantId, actor, action, detail);
  },
  async find(tenantId, q) {
    const w = auditWhere(tenantId, q);
    const r = db().prepare(`SELECT detail FROM audit_log WHERE ${w.sql} LIMIT 1`).get(...w.args) as Row | undefined;
    return r ? String(r.detail ?? "") : null;
  },
  async list(tenantId, q) {
    const w = auditWhere(tenantId, q);
    return (db().prepare(`SELECT actor, action, detail, created_at FROM audit_log WHERE ${w.sql} ORDER BY created_at, rowid`).all(...w.args) as Row[])
      .map((r) => ({ actor: r.actor as string, action: r.action as string, detail: String(r.detail ?? ""), createdAt: r.created_at as string }));
  },
  async deleteByActor(tenantId, actor) {
    return Number(db().prepare("DELETE FROM audit_log WHERE tenant_id=? AND actor=?").run(tenantId, actor).changes);
  },
};


function readUsage(tenantId: string, period: string): UsageRow {
  const r = db().prepare("SELECT requests, input_tokens, output_tokens FROM ai_usage WHERE tenant_id=? AND period=?").get(tenantId, period) as Row | undefined;
  return { tenantId, period, requests: Number(r?.requests ?? 0), inputTokens: Number(r?.input_tokens ?? 0), outputTokens: Number(r?.output_tokens ?? 0) };
}

/** ai_usage_models row -> ModelUsageRow (also used by the platform console reads). */
export const mapModelUsage = (r: Row): ModelUsageRow => ({
  model: String(r.model), requests: Number(r.requests ?? 0), inputTokens: Number(r.input_tokens ?? 0),
  cacheWriteTokens: Number(r.cache_write_tokens ?? 0), cacheReadTokens: Number(r.cache_read_tokens ?? 0), outputTokens: Number(r.output_tokens ?? 0),
});

export const usage: UsageRepo = {
  async record(tenantId, v, at = new Date()) {
    const period = usagePeriod(at);
    db().prepare(
      `INSERT INTO ai_usage (tenant_id, period, requests, input_tokens, output_tokens, updated_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(tenant_id, period) DO UPDATE SET requests = requests + excluded.requests,
         input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
         updated_at = excluded.updated_at`
    ).run(tenantId, period, nonNeg(v.requests ?? 1), nonNeg(v.inputTokens), nonNeg(v.outputTokens), nowIso());
    // Per model AFTER the total (the caps read the total). Offline / unknown calls have no model row.
    const model = normalizeModel(v.model);
    if (model) {
      const c = splitInput(v.inputTokens, v.cacheWriteTokens, v.cacheReadTokens);
      db().prepare(
        `INSERT INTO ai_usage_models (tenant_id, period, model, requests, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(tenant_id, period, model) DO UPDATE SET requests = requests + excluded.requests,
           input_tokens = input_tokens + excluded.input_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, output_tokens = output_tokens + excluded.output_tokens,
           updated_at = excluded.updated_at`
      ).run(tenantId, period, model, nonNeg(v.requests ?? 1), c.input, c.cacheWrite, c.cacheRead, nonNeg(v.outputTokens), nowIso());
    }
    // Answers past the month's UIA are paid with packs: pack_used = max(pack_used, requests - allowance).
    db().prepare(`UPDATE ai_usage SET pack_used = MAX(pack_used, requests - COALESCE((SELECT ai_monthly_uia FROM tenants WHERE id = ?), 0))
      WHERE tenant_id = ? AND period = ?`).run(tenantId, tenantId, period);
    return readUsage(tenantId, period);
  },
  async get(tenantId, period = usagePeriod()) { return readUsage(tenantId, period); },
  async byModel(tenantId, period = usagePeriod()) {
    return (db().prepare(
      `SELECT model, requests, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens FROM ai_usage_models
       WHERE tenant_id=? AND period=? ORDER BY model`
    ).all(tenantId, period) as Row[]).map(mapModelUsage);
  },
  async remaining(tenantId, now = new Date()) {
    const t = db().prepare("SELECT ai_monthly_token_cap, status FROM tenants WHERE id = ?").get(tenantId) as Row | undefined;
    if (!t) return 0; // unknown tenant: no budget (fail closed)
    if (String(t.status ?? "active") !== "active") return 0; // L1: suspended / deleted tenants spend nothing
    if (uiaStatus(tenantId, now).remaining <= 0) return 0; // no AI units left (the cap customers see)
    const u = readUsage(tenantId, usagePeriod(now));
    return tokensRemaining(t.ai_monthly_token_cap, u.inputTokens, u.outputTokens);
  },
  async uia(tenantId, now = new Date()) { return uiaStatus(tenantId, now); },
  async addUiaPack(tenantId, p, at = new Date()) {
    const units = Number(p.units);
    if (!Number.isInteger(units) || units < 1 || units > 1_000_000 || (p.source !== "purchase" && p.source !== "grant")) throw new DataValidationError("pack");
    const ref = p.ref == null ? null : String(p.ref).slice(0, 120);
    if (ref !== null && !ref) throw new DataValidationError("ref");
    const r = db().prepare(`INSERT INTO tenant_uia_packs (id, tenant_id, units, source, ref, created_by, created_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(newId(), tenantId, units, p.source, ref, p.createdBy ?? null, at.toISOString());
    return { added: Number(r.changes) === 1 };
  },
  async uiaPacks(tenantId) {
    return (db().prepare("SELECT id, units, source, created_at FROM tenant_uia_packs WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50").all(tenantId) as Row[])
      .map((r) => ({ id: String(r.id), units: Number(r.units), source: r.source === "purchase" ? "purchase" as const : "grant" as const, createdAt: sqliteIso(r.created_at) }));
  },
};

function uiaStatus(tenantId: string, now: Date): UiaStatus {
  const d = db();
  const t = d.prepare("SELECT ai_monthly_uia FROM tenants WHERE id = ?").get(tenantId) as Row | undefined;
  const allowance = nonNeg(t?.ai_monthly_uia);
  const used = readUsage(tenantId, usagePeriod(now)).requests;
  const bought = Number((d.prepare("SELECT COALESCE(SUM(units), 0) n FROM tenant_uia_packs WHERE tenant_id = ?").get(tenantId) as Row).n);
  const spent = Number((d.prepare("SELECT COALESCE(SUM(pack_used), 0) n FROM ai_usage WHERE tenant_id = ?").get(tenantId) as Row).n);
  const packBalance = Math.max(0, bought - spent);
  return { allowance, used, packBalance, remaining: uiaRemaining(allowance, used, packBalance) };
}

const count = (sql: string, ...args: (string | number)[]) =>
  Number((db().prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0);

export const limiter: LimiterRepo = {
  async countLookupFailures(tenantId, since, by = {}) {
    if (by.orderHash) return count("SELECT COUNT(*) AS n FROM engine_lookup_failures WHERE tenant_id=? AND order_hash=? AND at>?", tenantId, by.orderHash, since);
    if (by.emailHash) return count("SELECT COUNT(*) AS n FROM engine_lookup_failures WHERE tenant_id=? AND email_hash=? AND at>?", tenantId, by.emailHash, since);
    return count("SELECT COUNT(*) AS n FROM engine_lookup_failures WHERE tenant_id=? AND at>?", tenantId, since);
  },
  async recordLookupFailure(tenantId, orderHash, emailHash, at, pruneBefore) {
    const d = db();
    d.prepare("INSERT INTO engine_lookup_failures (tenant_id, order_hash, email_hash, at) VALUES (?,?,?,?)").run(tenantId, orderHash, emailHash, at);
    d.prepare("DELETE FROM engine_lookup_failures WHERE tenant_id=? AND at<?").run(tenantId, pruneBefore);
  },
  async recordInbound(tenantId, conversationId, at, pruneBefore, since) {
    const d = db();
    d.prepare("INSERT INTO engine_inbound_log (tenant_id, conversation_id, at) VALUES (?,?,?)").run(tenantId, conversationId, at);
    d.prepare("DELETE FROM engine_inbound_log WHERE tenant_id=? AND conversation_id=? AND at<?").run(tenantId, conversationId, pruneBefore);
    return count("SELECT COUNT(*) AS n FROM engine_inbound_log WHERE tenant_id=? AND conversation_id=? AND at>?", tenantId, conversationId, since);
  },
};

export const rateLimits: RateLimitsRepo = {
  async hit(key, limit, windowMs, now) {
    const d = db();
    const row = d.prepare("SELECT window_start, count FROM rate_limits WHERE key = ?").get(key) as
      | { window_start: number; count: number } | undefined;
    if (!row || now - row.window_start >= windowMs) {
      d.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?,?,1) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start, count=1")
        .run(key, now);
      return { ok: true, retryAfterS: 0 };
    }
    d.prepare("UPDATE rate_limits SET count = count + 1 WHERE key = ?").run(key);
    const ok = row.count + 1 <= limit;
    return { ok, retryAfterS: ok ? 0 : Math.ceil((row.window_start + windowMs - now) / 1000) };
  },
  async recordLoginFailure(keys, now) {
    const ins = db().prepare("INSERT INTO login_attempts (key, at) VALUES (?, ?)");
    for (const k of keys) ins.run(k, now);
  },
  async countLoginFailures(key, since) {
    return count("SELECT COUNT(*) AS n FROM login_attempts WHERE key = ? AND at > ?", key, since);
  },
  async clearLoginFailures(key) {
    db().prepare("DELETE FROM login_attempts WHERE key = ?").run(key);
  },
  async purge(before) {
    const d = db();
    const a = Number(d.prepare("DELETE FROM login_attempts WHERE at < ?").run(before).changes);
    const b = Number(d.prepare("DELETE FROM rate_limits WHERE window_start < ?").run(before).changes);
    return a + b;
  },
};
