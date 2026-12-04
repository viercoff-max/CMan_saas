// The ONE data-access contract of the app. Every backend (SQLite today, Supabase next) implements DataStore.
// Rules (AGENTS.md):
//   * Every method that touches tenant-owned data takes `tenantId` explicitly and never reads/writes other tenants.
//     The few cross-tenant lookups (webhook routing, Meta deletion callback, retention job, login) are named as such.
//   * Secrets (channel / add-on tokens) are only reachable through `secrets`. Nothing else returns them, so UI code
//     that reads addons/channels can never leak a token.
//   * Every method is async so a network backend can implement it without touching callers.
// NOTE: relative, type-only imports here (the CLI scripts load src/lib with Node's type stripping).
import type { Menu } from "../menu/schema";
import type {
  AddonKey, Addon, AgentSettings, Channel, ChannelAccount, Chunk, ContextSection, ContextSectionKey, Conversation,
  ConversationEvent, ConversationEventKind, ConversationNote, ConversationStatus, Customer, Message, Sender, Source,
  SourceKind, SourceStatus,
} from "../types";

export type DataBackend = "sqlite" | "supabase";

/**
 * Pseudo tenant id for audit rows that belong to no tenant (failed sign-in of an unknown email, platform events).
 * SQLite stores it as the tenant_id text; Supabase stores tenant_id NULL (only the service role can read those rows).
 */
export const AUDIT_GLOBAL_TENANT = "system";

// ---------------- tenants / members / users ----------------
export type TenantPlan = "free" | "basic" | "pro" | "business";
export type TenantStatus = "active" | "suspended" | "deleted";
/** Public tenant record (Supabase: public.tenants; SQLite: tenants, where slug falls back to the id). */
export interface TenantInfo {
  id: string; name: string; slug: string; plan: TenantPlan; status: TenantStatus;
  /** Monthly AI token budget (input + output tokens): a hidden abuse guard; customers see UIA. */
  aiMonthlyTokenCap: number;
  /** AI units (UIA) included per month: 1 UIA = 1 answer from the assistant (rules.ts PLAN_UIA). */
  aiMonthlyUia: number;
  createdAt: string;
}
/** One row of the platform-admin tenant list: the tenant plus this month's counts. */
export interface TenantOverview extends TenantInfo {
  members: number;
  /** Real-customer conversations (simulator excluded) with a message since the first day of the month (UTC). */
  conversationsThisMonth: number;
  connectedChannels: number;
  /** input + output tokens of the month (ai_usage). */
  aiTokensThisMonth: number;
}
export interface TenantListQuery {
  /** Page size, clamped to 1..200 (default 50). */
  limit?: number;
  /** Rows to skip (default 0). */
  offset?: number;
  /** Case-insensitive substring of the name or slug (LIKE wildcards are literal). Max 100 chars. */
  search?: string;
  /** Picks the month of the counts (default: now). */
  now?: Date;
}
export interface TenantListPage {
  items: TenantOverview[];
  /** Tenants matching `search` (all pages). */
  total: number;
  /** "YYYY-MM-01" of the counted month. */
  period: string;
}
export interface TenantsRepo {
  get(tenantId: string): Promise<TenantInfo | null>;
  /**
   * L1 (REVIEW-security-2): false for suspended / deleted tenants. Webhook routing, the AI budget and session
   * resolution use it so a suspended tenant gets no bot replies, no AI spend and no app access.
   * Supabase: false for unknown / malformed ids (fail closed). SQLite (on-prem): a tenant without a tenants row
   * (single-tenant databases from older builds) counts as active.
   */
  isActive(tenantId: string): Promise<boolean>;
  /**
   * CROSS-TENANT by design (platform-admin screen only). The CALLER must first check
   * `platformAdmins.isPlatformAdmin(session.userId)`; this method does not know who is asking.
   * Newest tenants first. Supabase: one RPC (platform_tenant_overview, service_role only); SQLite: one query.
   */
  listAll(q?: TenantListQuery): Promise<TenantListPage>;
  /**
   * Bootstrap only (first-run seed, local demo, tests). Creates the tenant when missing and returns ITS id:
   * SQLite uses `tenantIdOrSlug` as the (text) id; Supabase treats it as the tenant slug (or an existing uuid) and
   * returns the uuid. Callers must use the returned id. Real Supabase sign-ups use the create_tenant RPC instead.
   */
  ensure(tenantIdOrSlug: string, name: string): Promise<string>;
  /**
   * Deletes the tenant row; every tenant table cascades (members, settings, conversations, messages, sources, ...).
   * Stored files are NOT removed here (callers clean the FileStore first). Only used for demo businesses, after the
   * caller checked owner role + demo flag. Supabase only; SQLite (single-tenant on-prem) throws DataValidationError.
   */
  remove(tenantId: string): Promise<boolean>;
}
export type MemberRole = "owner" | "admin" | "agent";
export interface Member { userId: string; tenantId: string; name: string; email: string; role: MemberRole }
/** Read-only for now (stage 3 adds invitations / role changes with Supabase Auth). Supabase: tenant_members + auth users. */
export interface MembersRepo {
  list(tenantId: string): Promise<Member[]>;
}
/**
 * Local credential store used by lib/auth.ts until Supabase Auth replaces it (stage 3). Server-only: the password
 * hash is returned only by `findLoginByEmail` and must never reach UI code.
 */
export interface UserLogin { id: string; tenantId: string; passwordHash: string }
export interface UserProfile { id: string; tenantId: string; name: string; email: string }
export interface UsersRepo {
  count(): Promise<number>;
  findLoginByEmail(email: string): Promise<UserLogin | null>;
  get(userId: string): Promise<UserProfile | null>;
  create(u: { id?: string; tenantId: string; email: string; name: string; passwordHash: string; role?: MemberRole }): Promise<string>;
  setPasswordHash(userId: string, passwordHash: string): Promise<boolean>;
}

/**
 * Platform operators (not tenant members). Supabase: public.platform_admins (rows added by the owner in SQL).
 * SQLite: no table; the comma-separated env PLATFORM_ADMIN_EMAILS is matched against the local user's email.
 */
export interface PlatformAdminsRepo {
  /** CROSS-TENANT (global role). False for unknown / malformed ids. */
  isPlatformAdmin(userId: string): Promise<boolean>;
  /**
   * CROSS-TENANT (global role; console Configuración, only after isPlatformAdmin): the platform admins, oldest first,
   * max 50. SQLite: local users whose email is in PLATFORM_ADMIN_EMAILS (since = the user's creation).
   */
  list(): Promise<PlatformAdminRow[]>;
}
export interface PlatformAdminRow { userId: string; name: string; email: string; since: string | null }

// ---------------- platform console (owner of the platform only) ----------------
/** Counts only: never message text, customer names or contact data. */
export interface PlatformStats {
  tenants: { total: number; active: number; suspended: number; deleted: number; free: number; basic: number; pro: number; business: number };
  /** Non-simulator conversations CREATED per UTC day, oldest first, zero-filled, `days` entries ending today. */
  byDay: { day: string; count: number }[];
  /** Conversations waiting for a person (status needs_human); urgent = safety / legal escalations among them. */
  waiting: number; urgent: number; urgentTenants: number; oldestUrgentAt: string | null;
  /** channel_accounts grouped by (channel, status). */
  channels: { channel: string; status: string; count: number }[];
  /** Channels in status "error" (max 100), for the alerts. */
  channelErrors: { tenantId: string; channel: string }[];
  /** ai_usage of the month of `now`. */
  aiInputTokens: number; aiOutputTokens: number;
  legalHolds: number; legalHoldTenants: number;
  /** Last real-customer message per tenant (only tenants that have one). */
  activity: { tenantId: string; lastMessageAt: string }[];
}
export interface PlatformStatsQuery { now?: Date; days?: number; /** One tenant only (tenant detail page). */ tenantId?: string }
export interface PlatformTenantPatch { status?: "active" | "suspended"; plan?: TenantPlan; aiMonthlyTokenCap?: number; aiMonthlyUia?: number }
export interface LegalHoldRow { tenantId: string; conversationId: string; channel: string; reason: string | null; createdAt: string }
export interface PlatformAuditRow { tenantId: string | null; actor: string; action: string; detail: string; createdAt: string }
export interface PlatformAuditQuery {
  /** Action prefixes, e.g. ["platform.", "privacy."] (1..5, each ending in "."). */
  prefixes: string[];
  tenantId?: string;
  /** 1..200, default 50. Newest first. */
  limit?: number;
}
/**
 * CROSS-TENANT by design: the platform console. The CALLER must first check
 * `platformAdmins.isPlatformAdmin(userId)` (lib/platform/admin.ts requirePlatformAdmin); these methods do not know
 * who is asking. Writes are limited to tenant status / plan / AI cap and lifting a legal hold.
 */
export interface PlatformRepo {
  stats(q?: PlatformStatsQuery): Promise<PlatformStats>;
  /** Tenant ids marked as demo businesses (audit action "demo.business"). */
  demoTenantIds(): Promise<string[]>;
  /** Returns the updated tenant, or null when it does not exist. Never sets "deleted". */
  updateTenant(tenantId: string, patch: PlatformTenantPatch): Promise<TenantInfo | null>;
  /** Conversations on legal hold (metadata only), oldest first, max 200. */
  legalHolds(q?: { tenantId?: string }): Promise<LegalHoldRow[]>;
  /**
   * Lifts ONE conversation's sticky legal hold (clears legal_hold, a safety/legal escalation_reason and
   * state.legalHold) and writes the audit row "platform.legal_hold.lifted" atomically. False when not on hold.
   */
  liftLegalHold(tenantId: string, conversationId: string, actor: string, reason: string): Promise<boolean>;
  /** Audit rows whose action starts with one of the prefixes, across tenants (or one tenant). Newest first. */
  audit(q: PlatformAuditQuery): Promise<PlatformAuditRow[]>;
  /** Upper bound of the AI tokens reserved today by every tenant (engine/spend.ts shared day counter). */
  aiReservedToday(now?: Date): Promise<number>;
  /** AI usage per month (the last `months` 1..12, oldest first, current month included) of all tenants or one. */
  aiUsage(q?: AiUsageQuery): Promise<AiUsageMonth[]>;
  /** The platform's model price list (USD per million tokens), sorted by model. */
  modelPrices(): Promise<ModelPrice[]>;
  /** Adds or replaces one model's prices (validated by validateModelPrice; throws DataValidationError). */
  setModelPrice(p: ModelPrice, updatedBy: string): Promise<void>;
}
export interface AiUsageQuery { now?: Date; months?: number; tenantId?: string }
export interface AiUsageMonth {
  /** "YYYY-MM-01". */
  period: string;
  /** ai_usage of the month: input = ALL input (cache included). */
  total: { requests: number; inputTokens: number; outputTokens: number };
  models: ModelUsageRow[];
}
/** USD per million tokens. Cache write = the 5-minute price. */
/** `updatedAt` is filled when reading (ISO); ignored when writing. */
export interface ModelPrice { updatedAt?: string; model: string; label: string; inputPerMtok: number; cacheWritePerMtok: number; cacheReadPerMtok: number; outputPerMtok: number }
export const LEGAL_HOLD_LIFT_REASONS = ["resolved", "no_risk", "authority_release", "error"] as const;
export const PLATFORM_AUDIT_PREFIXES = /^[a-z_]+\.$/;

// ---------------- settings / brand ----------------
export type SettingsPatch = Partial<Omit<AgentSettings, "tenantId">>;
export interface SettingsRepo {
  /** Creates the default row on first read. */
  get(tenantId: string): Promise<AgentSettings>;
  /** Clamps toneLevel 1..5 and crossSellLevel 0..3. Returns the stored row. */
  save(tenantId: string, patch: SettingsPatch): Promise<AgentSettings>;
  /** True once the Tone screen was saved at least once. */
  isToneSaved(tenantId: string): Promise<boolean>;
  /** Records that the Tone screen was saved (SQLite: the "settings.save"/"tone" audit marker; Supabase: tone_saved_at). */
  markToneSaved(tenantId: string, actor: string): Promise<void>;
}
export interface BrandSettings {
  tenantId: string; displayName: string; logoPath: string | null;
  primaryColor: string; accentColor: string; menuBgColor: string; headingFont: string; updatedAt: string | null;
}
export type BrandPatch = Partial<Omit<BrandSettings, "tenantId" | "updatedAt">>;
export interface BrandRepo {
  /** Defaults (same as the Supabase column defaults) when nothing was saved yet. */
  get(tenantId: string): Promise<BrandSettings>;
  /** Validates like the Supabase CHECK constraints (hex colours, font name, lengths); throws DataValidationError. */
  save(tenantId: string, patch: BrandPatch): Promise<BrandSettings>;
}

// ---------------- knowledge ----------------
export type SectionMode = "text" | "file";
export interface SectionRow { key: ContextSectionKey; content: string; mode: SectionMode; fileSourceId: string | null; updatedAt: string }
export interface SectionsRepo {
  /** Every section key, with "" / text mode for sections never saved. */
  list(tenantId: string): Promise<ContextSection[]>;
  /** Content + mode + file of every section key. */
  listRows(tenantId: string): Promise<SectionRow[]>;
  getRow(tenantId: string, key: ContextSectionKey): Promise<SectionRow | null>;
  saveContent(tenantId: string, key: ContextSectionKey, content: string): Promise<void>;
  setMode(tenantId: string, key: ContextSectionKey, mode: SectionMode): Promise<void>;
  setFile(tenantId: string, key: ContextSectionKey, sourceId: string | null): Promise<void>;
  /** Linked Data sources (only links whose source still exists), oldest first. */
  listLinks(tenantId: string): Promise<{ sectionKey: ContextSectionKey; sourceId: string }[]>;
  /** False when the source is not this tenant's (cross-tenant ids are refused). */
  link(tenantId: string, key: ContextSectionKey, sourceId: string): Promise<boolean>;
  unlink(tenantId: string, key: ContextSectionKey, sourceId: string): Promise<void>;
  /** Sections that use the source as linked source or as their file. */
  sectionsForSource(tenantId: string, sourceId: string): Promise<ContextSectionKey[]>;
  /** Drops every link to the source and clears it as section file (mode back to text). Returns the sections touched. */
  removeSourceReferences(tenantId: string, sourceId: string): Promise<ContextSectionKey[]>;
}
export interface SourceText {
  id: string; kind: SourceKind; title: string; url: string | null; filePath: string | null;
  status: SourceStatus; error: string | null; text: string;
}
export interface SourcesRepo {
  list(tenantId: string): Promise<Source[]>;
  get(tenantId: string, id: string): Promise<Source | null>;
  /** The source plus its extracted text (content_text). */
  getText(tenantId: string, id: string): Promise<SourceText | null>;
  exists(tenantId: string, id: string): Promise<boolean>;
  create(tenantId: string, s: { kind: SourceKind; title: string; url?: string; filePath?: string }): Promise<Source>;
  /** `contentText` undefined keeps the stored text. */
  updateStatus(tenantId: string, id: string, status: SourceStatus, error?: string, contentText?: string): Promise<void>;
  /** Deletes the row and its chunks. */
  delete(tenantId: string, id: string): Promise<void>;
}
export interface ChunkInput { title?: string; text: string }
export interface SectionChunkInput { sourceId: string | null; title: string; text: string }
export interface ChunksRepo {
  list(tenantId: string): Promise<Chunk[]>;
  /** Replace all chunks of a source (sourceId) or of a context section (sectionKey). */
  replace(tenantId: string, owner: { sourceId?: string; sectionKey?: string }, chunks: ChunkInput[]): Promise<void>;
  /** Replace every chunk tagged with the section (own text/file + linked sources, each with its sourceId). */
  replaceSection(tenantId: string, key: ContextSectionKey, chunks: SectionChunkInput[]): Promise<void>;
  /** Drop the general (section-less) chunks of a source. */
  deleteGeneralForSource(tenantId: string, sourceId: string): Promise<void>;
}

// ---------------- inbox ----------------
/** `assignedTo`: a user id, or "none" for unassigned. `customerId`: the conversations of one customer. */
export interface ConversationFilter { channel?: Channel; status?: ConversationStatus; search?: string; limit?: number; assignedTo?: string; customerId?: string }
export interface ConversationsRepo {
  getOrCreate(tenantId: string, channel: Channel, externalId: string, customerName?: string): Promise<Conversation>;
  get(tenantId: string, id: string): Promise<Conversation | null>;
  list(tenantId: string, f?: ConversationFilter): Promise<Conversation[]>;
  /** `reason` null/undefined keeps the stored escalation reason. */
  setStatus(tenantId: string, id: string, status: ConversationStatus, reason?: string | null): Promise<void>;
  setState(tenantId: string, id: string, state: Record<string, unknown>): Promise<void>;
  markRead(tenantId: string, id: string): Promise<void>;
  /** Real customers only (simulator excluded). */
  countByStatus(tenantId: string): Promise<Record<ConversationStatus, number>>;
  /**
   * "Return to bot" / "resolve": clears escalation_reason and resets the engine's per-episode counters
   * (offer, misses, botTurns, capOffered). The order lock in state is kept on purpose.
   */
  resetForBot(tenantId: string, id: string): Promise<void>;
  /** Deletes the conversation and its messages. Returns the number of messages deleted (0 when not found). */
  delete(tenantId: string, id: string): Promise<{ conversations: number; messages: number }>;
  findIdByExternal(tenantId: string, channel: Channel, externalId: string): Promise<string | null>;
  listIdsByExternalPrefix(tenantId: string, prefix: string): Promise<string[]>;
  /** Backfill timestamps/unread (demo seed). */
  setTimestamps(tenantId: string, id: string, v: { unread?: number; createdAt?: string; lastMessageAt?: string }): Promise<void>;
  /**
   * Assign to a team member (null = unassign). The CALLER checks the user is a member of this tenant; Supabase also
   * refuses a non-member in the database (trigger). False when the conversation is not this tenant's.
   */
  assign(tenantId: string, id: string, userId: string | null): Promise<boolean>;
  /** Point the conversation at a customer of THIS tenant (null = unlink). False when either is not this tenant's. */
  setCustomer(tenantId: string, id: string, customerId: string | null): Promise<boolean>;
  /**
   * Uncapped count of conversations under legal hold that are REAL (not the simulator, external id not starting with
   * `excludePrefix`, e.g. the demo "demo-" transcripts). Used before deleting a demo business.
   */
  countLegalHolds(tenantId: string, excludePrefix: string): Promise<number>;
}

export interface CustomerListItem extends Customer { conversations: number; channels: Channel[]; lastMessageAt: string | null }
export type CustomerPatch = Partial<Pick<Customer, "name" | "email" | "phone" | "tags" | "notes">>;
export interface CustomersRepo {
  /** Latest activity first; `search` matches name, email or phone (literal, case-insensitive). */
  list(tenantId: string, q?: { search?: string; limit?: number }): Promise<CustomerListItem[]>;
  get(tenantId: string, id: string): Promise<Customer | null>;
  create(tenantId: string, c: { name?: string }): Promise<Customer>;
  /** Validated like the DB checks (lengths, at most 20 tags); throws DataValidationError. Null when not this tenant's. */
  update(tenantId: string, id: string, patch: CustomerPatch): Promise<Customer | null>;
  /** Moves every conversation of `fromId` to `intoId` (both this tenant's), merges tags/notes, deletes `fromId`. */
  merge(tenantId: string, fromId: string, intoId: string): Promise<boolean>;
  /**
   * Customers with no conversation left (after a purge or a customer deletion) are deleted. Returns how many.
   * Only records created more than `minAgeMs` ago (default 10 min), so a record being linked right now is never lost.
   */
  deleteOrphans(tenantId: string, minAgeMs?: number): Promise<number>;
}
export interface NotesRepo {
  list(tenantId: string, conversationId: string): Promise<ConversationNote[]>;
  /** Null when the conversation is not this tenant's. */
  add(tenantId: string, conversationId: string, n: { authorUserId: string | null; body: string }): Promise<ConversationNote | null>;
  /** Only the author may delete their note, and only through the conversation it belongs to. */
  remove(tenantId: string, conversationId: string, noteId: string, authorUserId: string): Promise<boolean>;
}
export interface EventsRepo {
  add(tenantId: string, conversationId: string, e: { actorUserId: string | null; kind: ConversationEventKind; detail?: Record<string, unknown> }): Promise<void>;
  /** Oldest first. */
  list(tenantId: string, conversationId: string): Promise<ConversationEvent[]>;
  /** Every event of the tenant since sinceIso (dashboard metrics), oldest first, capped by limit. */
  listSince(tenantId: string, sinceIso: string, limit?: number): Promise<ConversationEvent[]>;
}
export type NoticeKind = "waiting" | "urgent" | "assigned" | "test";
export interface NotificationPrefs { waiting: boolean; urgent: boolean; assigned: boolean }
export interface PushSubscriptionRow { id: string; tenantId: string; userId: string; endpoint: string; userAgent: string; createdAt: string }
export interface NoticeRow { id: string; tenantId: string; userId: string; kind: NoticeKind; title: string; body: string; url: string; createdAt: string }
/** Phase 2 notifications. Rows are per person AND per business; nothing here reads another tenant's rows except the
 *  two documented cross-tenant helpers used by the push pipeline itself. */
export interface PushRepo {
  getPrefs(tenantId: string, userId: string): Promise<NotificationPrefs>;
  savePrefs(tenantId: string, userId: string, p: NotificationPrefs): Promise<void>;
  /** Saves (or moves to this person/business) the device's subscription. */
  subscribe(tenantId: string, userId: string, endpoint: string, userAgent: string): Promise<void>;
  unsubscribe(tenantId: string, userId: string, endpoint: string): Promise<boolean>;
  listDevices(tenantId: string, userId: string): Promise<PushSubscriptionRow[]>;
  /** Devices of these members of THIS tenant. */
  devicesFor(tenantId: string, userIds: string[]): Promise<PushSubscriptionRow[]>;
  /** CROSS-TENANT by design: a push service said the endpoint is gone (404/410). */
  removeEndpoint(endpoint: string): Promise<void>;
  addNotice(tenantId: string, userId: string, n: { kind: NoticeKind; title: string; body: string; url: string }): Promise<void>;
  /** CROSS-TENANT by design (the person's own notices on any of their businesses): newest first since `sinceIso`. */
  latestNotices(userId: string, sinceIso: string, limit?: number): Promise<NoticeRow[]>;
  /** Retention: notices older than `beforeIso` are deleted. */
  purgeNotices(tenantId: string, beforeIso: string): Promise<number>;
}
/** Per person, per business: which dashboard cards to show, in order. */
export interface DashboardPrefsRepo {
  /** Null when the person never customised the dashboard. */
  get(tenantId: string, userId: string): Promise<string[] | null>;
  save(tenantId: string, userId: string, cards: string[]): Promise<void>;
}
export interface NewMessage {
  direction: "in" | "out"; sender: Sender; body: string; meta?: Record<string, unknown>;
  /** Channel message id used for inbound dedupe (Supabase column provider_message_id; SQLite meta.providerMessageId). */
  providerMessageId?: string;
}
export interface RecentMessage { sender: string; body: string; intent: string | null }
export interface MessagesRepo {
  /** Stores the message and bumps the conversation's last_message_at (+ unread for inbound). */
  add(tenantId: string, conversationId: string, m: NewMessage): Promise<Message>;
  /** Oldest first. */
  list(tenantId: string, conversationId: string, limit?: number): Promise<Message[]>;
  /** Last `n` messages, oldest first. */
  recent(tenantId: string, conversationId: string, n: number): Promise<RecentMessage[]>;
  /** Latest message (body + sender) of each conversation, for the inbox list. */
  latest(tenantId: string, conversationIds: string[]): Promise<Map<string, { body: string; sender: string }>>;
  lastInboundAt(tenantId: string, conversationId: string): Promise<string | null>;
  /** Inbound dedupe: an inbound message with this provider id is already stored in the conversation. */
  hasProviderMessage(tenantId: string, conversationId: string, providerMessageId: string): Promise<boolean>;
  setCreatedAt(tenantId: string, messageId: string, at: string): Promise<void>;
  /** Messages of the tenant created at or after sinceIso (dashboard metrics), oldest first, capped by limit. */
  listSince(tenantId: string, sinceIso: string, limit?: number): Promise<Message[]>;
}

// ---------------- add-ons, channels, secrets ----------------
export interface AddonsRepo {
  get(tenantId: string, key: AddonKey): Promise<Addon>;
  /** Upsert status + publicInfo (connectedAt = now when connected). Disconnecting ALSO wipes the add-on's secrets. */
  save(tenantId: string, key: AddonKey, v: { status: Addon["status"]; publicInfo?: Record<string, unknown> }): Promise<void>;
}
export type ChannelAccountKey = ChannelAccount["channel"];
export interface ChannelsRepo {
  get(tenantId: string, channel: ChannelAccountKey): Promise<ChannelAccount>;
  /**
   * Upsert status + publicInfo. Secrets are untouched (use `secrets`). Throws DataConflictError when another tenant
   * already has the same external id CONNECTED (one Page / number / bot belongs to one tenant).
   */
  save(tenantId: string, channel: ChannelAccountKey, v: { status: ChannelAccount["status"]; publicInfo?: Record<string, unknown> }): Promise<void>;
  /** CROSS-TENANT by design (webhook routing): which ACTIVE tenant has this external id connected (L1: null otherwise). */
  findTenantByExternalId(channel: ChannelAccountKey, externalId: string): Promise<string | null>;
  /**
   * CROSS-TENANT by design (Telegram webhook routing: /api/webhooks/telegram/<webhookId>). The webhookId is the
   * public random id of the channel row (`ChannelAccount.webhookId`, a uuid). Only CONNECTED accounts of ACTIVE
   * tenants match; anything else (unknown, malformed, other channel, disconnected, suspended tenant) is null. It is NOT a secret: the route must
   * still check the Telegram secret header against the encrypted secret (lib/channels/telegram-secret.ts).
   */
  findByWebhookId(channel: ChannelAccountKey, webhookId: string): Promise<{ tenantId: string; channel: ChannelAccountKey } | null>;
}
export type SecretKind = "channel" | "addon";
export interface SecretsRepo {
  /** Decrypted secrets, or null when none are stored. Server-only. */
  get<T = Record<string, unknown>>(tenantId: string, kind: SecretKind, key: string): Promise<T | null>;
  /** Encrypts (lib/crypto.ts AES-GCM) and stores, replacing what was there. Never touches status/connected_at. */
  set(tenantId: string, kind: SecretKind, key: string, value: unknown): Promise<void>;
  clear(tenantId: string, kind: SecretKind, key: string): Promise<void>;
}

// ---------------- audit / usage ----------------
export interface AuditQuery { actor?: string; action?: string; detail?: string }
export interface AuditRepo {
  /**
   * Never put PII (emails, message text, tokens) in detail: counts, hashes and ids only.
   * `tenantId` may be AUDIT_GLOBAL_TENANT ("system") for events that belong to no tenant.
   */
  log(tenantId: string, actor: string, action: string, detail?: string): Promise<void>;
  /** First matching row's detail in this tenant, or null. */
  find(tenantId: string, q: AuditQuery): Promise<string | null>;
  list(tenantId: string, q?: AuditQuery): Promise<{ actor: string; action: string; detail: string; createdAt: string }[]>;
  deleteByActor(tenantId: string, actor: string): Promise<number>;
}
export interface UsageRow { tenantId: string; period: string; requests: number; inputTokens: number; outputTokens: number }
/**
 * One month x model counters (ai_usage_models). `inputTokens` is the input WITHOUT cache: the cache has its own
 * columns, so the total input of the rows = inputTokens + cacheWriteTokens + cacheReadTokens.
 */
export interface ModelUsageRow { model: string; requests: number; inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number; outputTokens: number }
export interface UsageRepo {
  /**
   * Adds to the month of `at` (period = first day of that month, UTC, "YYYY-MM-01").
   * `inputTokens` is the TOTAL input (uncached + cache writes + cache reads): what the monthly cap counts. When `model`
   * is a real model (not "offline" / "unknown") the call is also added to the per-model counters, splitting the cache:
   * uncached = inputTokens - cacheWriteTokens - cacheReadTokens (never negative). The total is written FIRST (the caps
   * read it); if the per-model write fails the error is thrown after the total is already stored.
   */
  record(tenantId: string, v: { requests?: number; inputTokens?: number; outputTokens?: number; model?: string; cacheReadTokens?: number; cacheWriteTokens?: number }, at?: Date): Promise<UsageRow>;
  get(tenantId: string, period?: string): Promise<UsageRow>;
  /** This tenant's usage of a month split by model (period "YYYY-MM-01", default current), sorted by model. */
  byModel(tenantId: string, period?: string): Promise<ModelUsageRow[]>;
  /**
   * Tokens left this month: tenants.aiMonthlyTokenCap - (inputTokens + outputTokens) of the month of `now`,
   * never negative. 0 when the tenant does not exist or is not active (fail closed; L1).
   */
  remaining(tenantId: string, now?: Date): Promise<number>;
  /**
   * AI units (UIA) of the month of `now`: allowance = tenants.aiMonthlyUia, used = ai_usage.requests, packs = units bought or
   * granted (tenant_uia_packs) minus the answers already paid with them (sum of ai_usage.pack_used). `remaining` is
   * max(0, allowance - used) + max(0, packBalance). remaining() above returns 0 when this is 0 (the cap customers see).
   */
  uia(tenantId: string, now?: Date): Promise<UiaStatus>;
  /** Adds a pack. `ref` (payment id) is unique across tenants: a second add with the same ref returns {added: false}. */
  addUiaPack(tenantId: string, p: { units: number; source: "purchase" | "grant"; ref?: string | null; createdBy?: string | null }, at?: Date): Promise<{ added: boolean }>;
  /** This tenant's packs, newest first (max 50). */
  uiaPacks(tenantId: string): Promise<UiaPack[]>;
}
export interface UiaStatus { allowance: number; used: number; packBalance: number; remaining: number }
export interface UiaPack { id: string; units: number; source: "purchase" | "grant"; createdAt: string }

// ---------------- abuse limits ----------------
/** Engine lookup / inbound limiter storage. Times are epoch ms. Hashes only (never raw order numbers or emails). */
export interface LimiterRepo {
  countLookupFailures(tenantId: string, since: number, by?: { orderHash?: string; emailHash?: string }): Promise<number>;
  /** Records one failure and prunes this tenant's rows older than `pruneBefore`. */
  recordLookupFailure(tenantId: string, orderHash: string, emailHash: string, at: number, pruneBefore: number): Promise<void>;
  /** Logs one inbound message, prunes older than `pruneBefore`, returns the count after `since` (including this one). */
  recordInbound(tenantId: string, conversationId: string, at: number, pruneBefore: number, since: number): Promise<number>;
}
/** Global (not tenant-owned) counters keyed by HMAC-hashed keys. */
export interface RateLimitsRepo {
  /** Fixed-window counter. */
  hit(key: string, limit: number, windowMs: number, now: number): Promise<{ ok: boolean; retryAfterS: number }>;
  recordLoginFailure(keys: string[], now: number): Promise<void>;
  countLoginFailures(key: string, since: number): Promise<number>;
  clearLoginFailures(key: string): Promise<void>;
  /** Drops login rows and rate-limit windows older than `before`. Returns rows deleted. */
  purge(before: number): Promise<number>;
}

// ---------------- retention / privacy ----------------
export interface PurgeCutoffs { cutoff: string; maskCutoff: string; maskedBody: string }
export interface TenantPurge { messagesDeleted: number; conversationsDeleted: number; messagesMasked: number; deletedConversationIds: string[] }
export interface CustomerConversation {
  id: string; channel: string; externalId: string; customerName: string; status: string;
  escalationReason: string | null; state: string; createdAt: string; lastMessageAt: string;
}
export interface RetentionRepo {
  /** CROSS-TENANT (retention job): every tenant id that may hold data. */
  tenantIds(): Promise<string[]>;
  /**
   * One tenant, atomically: delete messages older than `cutoff` outside legal hold, delete conversations idle since
   * before `cutoff` (not on hold), mask bodies of legal-hold messages older than `maskCutoff`.
   */
  purgeTenant(tenantId: string, c: PurgeCutoffs): Promise<TenantPurge>;
  findCustomerConversations(tenantId: string, channel: string, externalId: string): Promise<CustomerConversation[]>;
  /** Atomically deletes the conversations and their messages. */
  deleteConversations(tenantId: string, ids: string[]): Promise<{ conversations: number; messages: number }>;
  /** Every message of a conversation, oldest first (ARCO export: no limit). */
  exportMessages(tenantId: string, conversationId: string): Promise<{ direction: string; sender: string; body: string; createdAt: string }[]>;
  /** CROSS-TENANT (Meta data-deletion callback): tenants/channels holding Messenger/Instagram data for this id. */
  findMetaDeletionTargets(externalId: string): Promise<{ tenantId: string; channel: string }[]>;
  /** CROSS-TENANT: was a Meta deletion request with this confirmation code audited? */
  metaDeletionReceived(code: string): Promise<boolean>;
}

// ---------------- sales contact requests (platform-level) ----------------
export type LeadCompanySize = "" | "small" | "mid" | "large";
export type LeadPlan = "" | "free" | "basic" | "pro" | "business";
export type LeadStatus = "new" | "contacted" | "closed";
export interface SalesLeadInput {
  name: string; company: string; email: string; phone: string; companySize: LeadCompanySize; plan: LeadPlan; message: string; locale: "es" | "en";
}
export interface SalesLead extends SalesLeadInput { id: string; status: LeadStatus; createdAt: string; updatedAt: string }
/**
 * PLATFORM-level by design (no tenant): requests from the public "contact sales" form. `create` is called by the
 * public server action (rate-limited); every other method only by the platform console after
 * `platformAdmins.isPlatformAdmin(userId)`. Personal data: never logged; deleted by the retention job (purgeBefore).
 */
export interface SalesLeadsRepo {
  /** Validates like the CHECK constraints of public.sales_leads; throws DataValidationError. */
  create(input: SalesLeadInput): Promise<SalesLead>;
  /** Newest first, max 200. */
  list(q?: { status?: LeadStatus; plan?: LeadPlan; limit?: number }): Promise<SalesLead[]>;
  setStatus(id: string, status: LeadStatus): Promise<boolean>;
  delete(id: string): Promise<boolean>;
  countNew(): Promise<number>;
  /** Deletes requests created before `cutoffIso`; returns how many. */
  purgeBefore(cutoffIso: string): Promise<number>;
}

// ---------------- billing (Mercado Pago: monthly subscriptions + one-time UIA packs) ----------------
export const MP_SUBSCRIPTION_STATUSES = ["pending", "authorized", "paused", "cancelled"] as const;
export type MpSubscriptionStatus = (typeof MP_SUBSCRIPTION_STATUSES)[number];
/** Paid plans sold with Mercado Pago (self-serve). */
export type MpPlan = "basic" | "pro" | "business";
/**
 * One Mercado Pago subscription ("preapproval") started from this app. The preapproval id is OUR mapping: a webhook
 * is applied only to the business that owns the id here. Amounts in centavos, IVA included. No card or payer data.
 */
export interface MpSubscription {
  preapprovalId: string;
  tenantId: string;
  plan: MpPlan;
  status: MpSubscriptionStatus;
  amountCents: number;
  currency: string;
  nextPaymentDate: string | null;
  /** Set when the owner cancels: the plan is kept until this date (the period already paid). */
  endsAt: string | null;
  livemode: boolean;
  createdAt: string;
  syncedAt: string | null;
}
export interface MpSubscriptionInput { preapprovalId: string; plan: MpPlan; amountCents: number; currency: string; livemode: boolean; createdBy: string }
export interface MpSubscriptionPatch { status: MpSubscriptionStatus; nextPaymentDate: string | null }
/** One-time purchase of a UIA pack (Checkout Pro). Its id is the payment's external_reference ("pack:<id>"). */
export interface MpPackOrder {
  id: string;
  tenantId: string;
  units: number;
  amountCents: number;
  currency: string;
  status: "pending" | "paid";
  paymentId: string | null;
  livemode: boolean;
  createdAt: string;
  paidAt: string | null;
}
export interface MpPackOrderInput { units: number; amountCents: number; currency: string; livemode: boolean; createdBy: string }
export interface MercadoPagoRepo {
  /** This business's subscriptions, newest first (max 20). */
  subscriptions(tenantId: string): Promise<MpSubscription[]>;
  /** DataConflictError when the preapproval id already exists (any tenant). */
  createSubscription(tenantId: string, s: MpSubscriptionInput): Promise<MpSubscription>;
  /** CROSS-TENANT by design (webhook routing): the business that owns this preapproval id, else null. */
  findSubscriptionTenant(preapprovalId: string): Promise<string | null>;
  /** Compare-and-set: applied only when no state from a later read (syncedAt) is stored. false = stale / not found. */
  applySubscriptionSync(tenantId: string, preapprovalId: string, patch: MpSubscriptionPatch, syncedAt: string): Promise<boolean>;
  /** The owner cancelled: keep the plan until `endsAt` (ISO) or null. */
  setEndsAt(tenantId: string, preapprovalId: string, endsAt: string | null): Promise<void>;
  createPackOrder(tenantId: string, o: MpPackOrderInput): Promise<MpPackOrder>;
  /** CROSS-TENANT by design (webhook routing): the order with this id, else null. */
  findPackOrder(orderId: string): Promise<MpPackOrder | null>;
  /** pending -> paid with the first approved payment id; false when it was already paid. */
  markPackPaid(tenantId: string, orderId: string, paymentId: string, at?: Date): Promise<boolean>;
  /** This business's pack orders, newest first (max 20). */
  packOrders(tenantId: string): Promise<MpPackOrder[]>;
}

// ---------------- billing (Stripe subscriptions) ----------------
export const SUBSCRIPTION_STATUSES = ["incomplete", "trialing", "active", "past_due", "canceled", "unpaid", "incomplete_expired", "paused"] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
/** Paid plans a subscription can map to (the free plan has no subscription). */
export type BillingPlan = "pro" | "business";
/**
 * One row per business that has a Stripe customer. The customer id is OUR mapping: a Stripe event is applied only to
 * the business that owns its customer id here, never to a tenant id found in the event metadata. No card data.
 */
export interface TenantBilling {
  tenantId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  plan: BillingPlan | null;
  status: SubscriptionStatus | null;
  priceId: string | null;
  /** Smallest currency unit (centavos). */
  amount: number | null;
  /** Lower case ISO code ("mxn"). */
  currency: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** When Stripe says the subscription ends (cancel_at, or the period end when it cancels at the period end). */
  cancelAt: string | null;
  /** Start time of the Stripe retrieval that produced this state: a retrieval that started earlier never overwrites it. */
  syncedAt: string | null;
  /** Stripe mode of the customer (true = live). null = unknown (row created before this was recorded). */
  livemode: boolean | null;
  /** When we first saw the subscription as past_due (null otherwise): the grace period counts from here. */
  pastDueSince: string | null;
  updatedAt: string;
}
/** Subscription fields a webhook may write. `undefined` = leave as is, `null` = clear. */
export interface BillingPatch {
  stripeSubscriptionId?: string | null; plan?: BillingPlan | null; status?: SubscriptionStatus | null; priceId?: string | null;
  amount?: number | null; currency?: string | null; currentPeriodEnd?: string | null; cancelAtPeriodEnd?: boolean; syncedAt?: string | null;
  cancelAt?: string | null; livemode?: boolean | null; pastDueSince?: string | null;
}
export type SyncResult = "applied" | "stale" | "no_row";
/** claimEvent: "claimed" = this request owns the event; "duplicate" = already processed; "processing" = another request is on it. */
export type EventClaim = "claimed" | "duplicate" | "processing";
export type OfferStatus = "open" | "accepted" | "canceled";
/** A "Negocio" quote made by a platform admin: one monthly Stripe price for one business. At most one is open. */
export interface BillingOffer {
  id: string; tenantId: string; amount: number; currency: string; stripePriceId: string; status: OfferStatus;
  createdAt: string; createdBy: string; updatedAt: string;
}
export interface BillingOfferInput { amount: number; currency: string; stripePriceId: string; createdBy: string }
/** Fiscal data to issue a CFDI by hand. Personal data: deleted with the business, never logged. */
export interface TaxInfo { tenantId: string; rfc: string; legalName: string; taxRegime: string; postalCode: string; cfdiUse: string; email: string; updatedAt: string }
export type TaxInfoInput = Omit<TaxInfo, "tenantId" | "updatedAt">;
export interface BillingRepo {
  /** Tenant-scoped. null when the business has no Stripe customer yet. */
  get(tenantId: string): Promise<TenantBilling | null>;
  /**
   * Stores this tenant's Stripe customer id when it has none (idempotent) and returns the id that is stored (an
   * existing id is never replaced). DataConflictError when another tenant already owns `customerId`.
   */
  ensureCustomer(tenantId: string, customerId: string, livemode?: boolean): Promise<string>;
  /** The business's Stripe customer no longer exists at Stripe: point the row at a new one (only when it still holds `oldId`). */
  replaceCustomer(tenantId: string, oldId: string, newId: string, livemode: boolean): Promise<boolean>;
  /**
   * Compare-and-set write of a subscription state read from Stripe at `syncedAt` (ISO, the START of the retrieval):
   * applied only when no state from a later retrieval is stored, so a slower, older read can never win.
   */
  applySync(tenantId: string, patch: BillingPatch, syncedAt: string): Promise<SyncResult>;
  /** CROSS-TENANT by design (Stripe webhook routing): the business that owns this Stripe customer, else null. */
  findTenantByCustomer(customerId: string): Promise<string | null>;
  /** Updates the subscription fields of an existing row; null when the business has no billing row. DataConflictError when the subscription id belongs to another tenant. */
  save(tenantId: string, patch: BillingPatch): Promise<TenantBilling | null>;
  /** CROSS-TENANT by design (platform console, after isPlatformAdmin): rows that have a subscription status, newest first, max 1000. */
  listSubscribed(): Promise<TenantBilling[]>;
  /** The open "Negocio" offer of this business, or null. */
  openOffer(tenantId: string): Promise<BillingOffer | null>;
  /** Throws DataConflictError("offer_open") when the business already has an open offer, DataValidationError on a bad amount. */
  createOffer(tenantId: string, o: BillingOfferInput): Promise<BillingOffer>;
  /** Open -> canceled. Returns the canceled offer or null when none was open. */
  cancelOffer(tenantId: string): Promise<BillingOffer | null>;
  /** Open -> accepted when the open offer has this Stripe price. */
  acceptOffer(tenantId: string, stripePriceId: string): Promise<boolean>;
  /** Does this business own an offer (any status) with this Stripe price? Lets the sync recognise its own price. */
  hasOfferPrice(tenantId: string, stripePriceId: string): Promise<boolean>;
  getTaxInfo(tenantId: string): Promise<TaxInfo | null>;
  /** Validates (DataValidationError) and replaces the business's fiscal data. */
  saveTaxInfo(tenantId: string, v: TaxInfoInput): Promise<TaxInfo>;
  deleteTaxInfo(tenantId: string): Promise<boolean>;
  /**
   * Two-phase idempotency of the Stripe webhook (platform-level, ids only). The first request claims the id as
   * "processing"; a duplicate that arrives meanwhile gets "processing" (answer 409, Stripe retries); once completed it is
   * "duplicate". A "processing" claim older than `staleMs` (default 5 minutes: the owner crashed) can be claimed again.
   */
  claimEvent(eventId: string, type: string, opts?: { now?: Date; staleMs?: number }): Promise<EventClaim>;
  /** Marks a claimed event as done. */
  completeEvent(eventId: string): Promise<void>;
  /** Forgets a claimed event (its processing failed, so Stripe's retry must run it again). */
  releaseEvent(eventId: string): Promise<void>;
  /** Deletes event ids received before `cutoffIso`; returns how many. */
  purgeEventsBefore(cutoffIso: string): Promise<number>;
}

/** Options menu of the Gratis plan (lib/menu/schema.ts). Validated on save; an invalid stored value reads as null. */
export interface MenusRepo {
  get(tenantId: string): Promise<{ menu: Menu; updatedAt: string } | null>;
  /** Throws DataValidationError when `menu` is not a valid menu (parseMenu). */
  save(tenantId: string, menu: unknown, by: string | null): Promise<{ menu: Menu; updatedAt: string }>;
  remove(tenantId: string): Promise<void>;
}

export interface DataStore {
  readonly backend: DataBackend;
  salesLeads: SalesLeadsRepo;
  tenants: TenantsRepo;
  platformAdmins: PlatformAdminsRepo;
  platform: PlatformRepo;
  members: MembersRepo;
  users: UsersRepo;
  settings: SettingsRepo;
  brand: BrandRepo;
  menus: MenusRepo;
  sections: SectionsRepo;
  sources: SourcesRepo;
  chunks: ChunksRepo;
  conversations: ConversationsRepo;
  messages: MessagesRepo;
  customers: CustomersRepo;
  notes: NotesRepo;
  events: EventsRepo;
  dashboardPrefs: DashboardPrefsRepo;
  push: PushRepo;
  addons: AddonsRepo;
  channels: ChannelsRepo;
  secrets: SecretsRepo;
  audit: AuditRepo;
  usage: UsageRepo;
  limiter: LimiterRepo;
  rateLimits: RateLimitsRepo;
  retention: RetentionRepo;
  billing: BillingRepo;
  mercadopago: MercadoPagoRepo;
}
