// What each plan allows, enforced on the server (the same numbers /precios and "Plan y uso" show).
//  - Gratis: 1 channel, 2 people on the team (members + pending invitations), 500 conversations a month answered by the
//    options menu (from the 501st NEW conversation of the month, the menu stops and the team takes it), 30 days kept.
//  - Every plan: conversations are kept PLAN_RETENTION_DAYS (purge job, lib/retention).
// Paid-plan channel / team / document limits are shown on /precios but not enforced yet (docs/NEXT-STEPS.md).
// Every read here is tenant-scoped. Fails OPEN on read errors (a database hiccup must never block a paying customer's
// work); the checks are product limits, not security boundaries.
import { getData } from "../data";
import type { ChannelAccountKey } from "../data/types";
import type { TenantPlan } from "../data/types";

export const FREE_LIMITS = { channels: 1, team: 2, conversationsPerMonth: 500 } as const;
/** Days ordinary conversations are kept per plan (legal-hold conversations follow their own rule). */
export const PLAN_RETENTION_DAYS = { free: 30, basic: 90, pro: 180, business: 365 } as const satisfies Record<TenantPlan, number>;

const ACCOUNT_CHANNELS: readonly ChannelAccountKey[] = ["whatsapp", "instagram", "messenger", "telegram", "manychat", "email"];
const DEMO_EXTERNAL_PREFIX = "demo-"; // same as app/(app)/inbox/kinds.ts and lib/demo/content.ts

async function planOf(tenantId: string): Promise<TenantPlan | null> {
  try { return (await getData().tenants.get(tenantId))?.plan ?? null; } catch { return null; }
}

/** Gratis and another channel is already connected: connecting `channel` would go over the limit. */
export async function channelLimitReached(tenantId: string, channel: ChannelAccountKey): Promise<boolean> {
  if ((await planOf(tenantId)) !== "free") return false;
  try {
    const others = await Promise.all(ACCOUNT_CHANNELS.filter((c) => c !== channel).map((c) => getData().channels.get(tenantId, c)));
    return others.filter((a) => a.status === "connected").length >= FREE_LIMITS.channels;
  } catch { return false; }
}

/** Gratis and members + pending invitations already fill the team. `pending` comes from the caller's own (RLS) read. */
export async function teamLimitReached(tenantId: string, pending: number): Promise<boolean> {
  if ((await planOf(tenantId)) !== "free") return false;
  try { return (await getData().members.list(tenantId)).length + pending >= FREE_LIMITS.team; } catch { return false; }
}

const monthStart = (now: Date) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
export const monthKey = (now: Date) => `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

/** Real-customer conversations (no simulator, no seeded demo) with a message this UTC month. Scans the newest 1,000. */
export async function conversationsThisMonth(tenantId: string, now: Date, excludeId?: string): Promise<number> {
  const start = monthStart(now);
  const rows = await getData().conversations.list(tenantId, { limit: 1000 });
  return rows.filter((r) => r.id !== excludeId && r.channel !== "simulator" && !r.externalId.startsWith(DEMO_EXTERNAL_PREFIX) && r.state?.demo !== true
    && Date.parse(r.lastMessageAt) >= start).length;
}

/**
 * Gratis, the engine's options-menu path: true when THIS conversation is the first of its month to go past the monthly
 * conversation limit. A conversation already counted this month (state.monthKey) keeps its menu. The count leaves the
 * current conversation out, so it does not matter whether its inbound message was stored yet.
 */
export async function freeConversationOverLimit(tenantId: string, convId: string, state: { monthKey?: string }, now: Date): Promise<boolean> {
  const key = monthKey(now);
  if (state.monthKey === key) return false;
  let n = 0;
  try { n = await conversationsThisMonth(tenantId, now, convId); } catch { return false; }
  if (n >= FREE_LIMITS.conversationsPerMonth) return true;
  state.monthKey = key;
  return false;
}

/** Days to keep this tenant's ordinary conversations. Unknown plan: the RETENTION_DAYS fallback the caller passes. */
export function retentionDaysFor(plan: string | null | undefined, fallback: number): number {
  return plan && plan in PLAN_RETENTION_DAYS ? PLAN_RETENTION_DAYS[plan as TenantPlan] : fallback;
}
