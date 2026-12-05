// Conversation engine: one entry point for webhooks and the simulator.
// Pipeline: dedupe -> store inbound -> silence checks -> language -> deterministic escalation -> pending offer
//           -> order flow (templates only) -> knowledge (retrieval + LLM + validator) -> cross-sell -> store reply.
// Plan Gratis (no AI): after the deterministic escalation, the business's options menu answers (lib/menu).
import { HUMAN_OWNED_STATUSES, type AgentSettings, type Conversation, type EngineReply, type InboundEvent, type OrdersConnector } from "../types";
import { getData } from "../data";
import { ALWAYS_ON_SECTIONS, getEffectiveSectionContent } from "../context/section-repo";
import { getOrdersConnector as defaultGetOrdersConnector } from "../connectors/registry";
import { notifyHandoff as defaultNotifyHandoff } from "../channels/handoff";
import { notifyHandoff as pushHandoff } from "../push/notify";
import { detectActionRequest, detectEscalation, formatBusinessHours, isOpenNow, parseBusinessHours, type EscalationReason } from "./escalate";
import { detectLanguage, type Lang } from "./lang";
import { defaultLLM, estimateCallTokens, normalizeLLMResult, offlineLLM, totalInputTokens, type LLM, type LLMRequest, type LLMResult } from "./llm";
import { releaseReservation, reserveSpend, type Reservation } from "./spend";
import { runOrderFlow, type LookupLimiter, type OrderState } from "./orders";
import { buildSystemPromptParts, buildUserMessage, HANDOFF_TOKEN } from "./prompt";
import { AI_CAP_REASON, dataUsageMeter, noteCapReached, notePlatformCapReached, readBudget, recordUsage, type UsageMeter } from "./usage";
import { isProductChunk, retrieve, type Retrieved } from "./retrieve";
import * as T from "./templates";
import * as C from "./copy";
import { attachmentReceived, parseMediaText, type MediaKind } from "./media";
import { INBOUND_WINDOW_MS, isLookupBlocked, MAX_INBOUND_PER_WINDOW, recordInbound, recordLookupFailure, recordSimulatorMessage } from "./limiter";
import { isAffirmative, isComplaint, isGreetingOnly, isNegative, looksLikeInjection, maskEmailsInText, redactForLLM, redactPII } from "./text";
import { validateReply } from "./validate";
import { isLegacyDefault } from "../context/settings";
import { menuStep } from "../menu/step";
import { enforceMpPlanCached } from "../billing/mp-flows";
import { freeConversationOverLimit } from "../plans/limits";

// Re-export pure helpers (handy for tests and other modules).
export { detectActionRequest, detectEscalation } from "./escalate";
export { mediaText, parseMediaText, MEDIA_LABEL, type MediaKind } from "./media";
export { detectLanguage } from "./lang";
export { extractEmail, extractOrderNumber, maskEmail, detectOrderIntent } from "./orders";
export { validateReply } from "./validate";
export { retrieve, tokenize } from "./retrieve";

export const MAX_BOT_TURNS = 20;
export const MAX_MISSES = 2;
const MAX_INBOUND_CHARS = 2000;

export interface EngineDeps {
  llm?: LLM;
  now?: () => Date;
  getOrdersConnector?: (tenantId: string) => OrdersConnector | null | Promise<OrdersConnector | null>;
  notifyHandoff?: (tenantId: string, conversationId: string, reason: string) => Promise<void>;
  /** Per-tenant AI metering + monthly cap (default: getData().usage / audit). */
  usage?: UsageMeter;
}

/** Everything the engine remembers per conversation (conversation.state). Contains no PII except a transient email. */
export interface EngineState {
  lang?: Lang;
  greeted?: boolean;
  botTurns?: number;
  misses?: number;
  order?: OrderState;
  noConnectorTold?: boolean;
  /** Pending "¿te comunico con una persona?" offer; `kind` picks the handoff wording when accepted. */
  offer?: { reason: EscalationReason; kind?: T.HandoffKind };
  crossSellSent?: boolean;
  capOffered?: boolean;
  /** When the inbound throttle message was sent (ms epoch); the bot stays silent until the window clears. */
  throttledAt?: number;
  /** Plan Gratis: where the customer is in the options menu (ids of the opened sub-menus). */
  menu?: { path: string[] };
  /** Plan Gratis: the UTC month (YYYY-MM) this conversation was counted in (monthly conversation limit). */
  monthKey?: string;
}

/** InboundEvent plus optional engine-only fields (types.ts is shared; channels may pass `media`). */
export type EngineInboundEvent = InboundEvent & { media?: MediaKind };

interface Ctx {
  tenantId: string; conv: Conversation; settings: AgentSettings; tone: T.Tone; lang: Lang;
  state: EngineState; text: string; now: Date; deps: Required<EngineDeps>;
  media: { kind: MediaKind; caption: string } | null;
}

export async function handleInbound(ev: EngineInboundEvent, deps: EngineDeps = {}): Promise<EngineReply> {
  const d: Required<EngineDeps> = {
    llm: deps.llm ?? defaultLLM(),
    now: deps.now ?? (() => new Date()),
    getOrdersConnector: deps.getOrdersConnector ?? defaultGetOrdersConnector,
    notifyHandoff: deps.notifyHandoff ?? defaultNotifyHandoff,
    usage: deps.usage ?? dataUsageMeter,
  };
  const tenantId = ev.tenantId;
  const text = String(ev.text ?? "").slice(0, MAX_INBOUND_CHARS);
  const data = getData();
  const conv = await data.conversations.getOrCreate(tenantId, ev.channel, ev.externalId, ev.customerName ?? "");

  // 1. Dedupe + persist inbound
  if (ev.providerMessageId && await data.messages.hasProviderMessage(tenantId, conv.id, ev.providerMessageId)) {
    return { text: "", escalated: false, reason: "duplicate" };
  }
  // PII: the stored body has emails masked (j***@gmail.com); the order flow below still parses the original `text`.
  const parsedMedia = parseMediaText(text);
  const media = ev.media ? { kind: ev.media, caption: parsedMedia?.caption ?? "" } : parsedMedia;
  await data.messages.add(tenantId, conv.id, {
    direction: "in", sender: "customer", body: maskEmailsInText(text),
    meta: clean({ media: media?.kind }), providerMessageId: ev.providerMessageId || undefined,
  });

  const settings = await data.settings.get(tenantId);
  // Human-owned conversations (needs_human, human, pending, waiting_customer): the bot stays silent. The customer
  // answered what the team asked ("waiting_customer"): it is the team's turn again.
  if (HUMAN_OWNED_STATUSES.has(conv.status)) {
    if (conv.status === "waiting_customer") {
      await data.conversations.setStatus(tenantId, conv.id, "human");
      await data.events.add(tenantId, conv.id, { actorUserId: null, kind: "status", detail: { from: "waiting_customer", to: "human" } }).catch(() => undefined);
    }
    return { text: "", escalated: false };
  }
  if (!settings.botEnabled) {
    // Put it in the human queue once so nobody is left unanswered; the bot stays silent.
    await data.conversations.setStatus(tenantId, conv.id, "needs_human", "bot_disabled");
    await safeNotify(d, tenantId, conv.id, "bot_disabled");
    await pushHandoff(tenantId, conv.id, conv.channel, "bot_disabled");
    return { text: "", escalated: false };
  }
  if (conv.status === "resolved") await data.conversations.setStatus(tenantId, conv.id, "bot");

  const state = { ...(conv.state as EngineState) };
  if (conv.status === "resolved") { state.misses = 0; state.botTurns = 0; delete state.offer; state.capOffered = false; delete state.menu; }
  // Media placeholders ("[Foto] ...") carry no language signal of their own: detect on the caption only.
  const langText = media ? media.caption : text;
  const lang = langText ? detectLanguage(langText, state.lang ?? settings.languageDefault ?? "es") : (state.lang ?? settings.languageDefault ?? "es");
  state.lang = lang;
  const ctx: Ctx = { tenantId, conv, settings, tone: T.clampTone(settings.toneLevel), lang, state, text, now: d.now(), deps: d, media };

  // Per-conversation inbound throttle (caps LLM cost / queue flooding): one calm message, then silence.
  // Simulator: also per (tenant, user) and per tenant, keyed outside the conversation so a restart does not reset it.
  try {
    const nowMs = ctx.now.getTime();
    const recent = await recordInbound(tenantId, conv.id, nowMs);
    const simOk = ev.channel !== "simulator" || await recordSimulatorMessage(tenantId, ev.externalId, nowMs);
    if (recent > MAX_INBOUND_PER_WINDOW || !simOk) {
      if (state.throttledAt && nowMs - state.throttledAt < INBOUND_WINDOW_MS) return { text: "", escalated: false, reason: "throttled" };
      state.throttledAt = nowMs;
      const body = C.throttled(lang, ctx.tone);
      await data.conversations.setState(tenantId, conv.id, state as Record<string, unknown>);
      await data.messages.add(tenantId, conv.id, { direction: "out", sender: "bot", body, meta: { intent: "throttled", lang, escalated: false } });
      return { text: body, escalated: false, reason: "throttled" };
    }
  } catch (e) {
    console.error("[engine] throttle check failed:", e instanceof Error ? e.message : "error");
  }

  try {
    return await pipeline(ctx);
  } catch (e) {
    console.error("[engine] pipeline error:", e instanceof Error ? e.message : "error");
    return escalate(ctx, "no_answer", "no_answer", { intent: "engine_error" });
  }
}

async function pipeline(ctx: Ctx): Promise<EngineReply> {
  const { text, state } = ctx;
  const injection = looksLikeInjection(text);

  // Non-text message (photo, voice note, sticker, location, file): never goes to retrieval or the LLM.
  // A caption with a safety/legal signal keeps that (urgent) reason; otherwise a person reviews the attachment.
  if (ctx.media) {
    const capEsc = ctx.media.caption ? detectEscalation(ctx.media.caption) : null;
    if (capEsc === "safety" || capEsc === "legal") return escalate(ctx, capEsc, capEsc, { intent: `escalation_${capEsc}`, media: ctx.media.kind });
    return escalate(ctx, "human_request", "human_request", { intent: "attachment", media: ctx.media.kind }, {
      intro: attachmentReceived(ctx.lang, ctx.tone, ctx.media.kind),
    });
  }

  // 2. Deterministic escalation rules, before any LLM.
  const esc = detectEscalation(text);
  if (esc) return escalate(ctx, esc, esc, { intent: `escalation_${esc}` });

  // Refund / cancellation / address change: read-only assistant, a person handles it.
  if (detectActionRequest(text)) {
    return escalate(ctx, "human_request", "human_request", { intent: "action_request" }, { intro: C.actionRequestIntro(ctx.lang, ctx.tone) });
  }

  // Plan Gratis: no AI and no order lookups; the options menu answers and everything else goes to the team.
  if (await planOf(ctx.tenantId) === "free") return menuAnswer(ctx);

  // Pending offer ("¿quieres que te comunique con una persona?")
  if (state.offer) {
    const offer = state.offer;
    delete state.offer;
    if (isAffirmative(text)) return escalate(ctx, offer.reason, offer.kind ?? offer.reason, { intent: "offer_accepted" });
    if (isNegative(text) && text.trim().split(/\s+/).length <= 3) return finish(ctx, T.offerDeclined(ctx.lang, ctx.tone), { intent: "offer_declined" });
  }

  // Greeting-only message
  if (isGreetingOnly(text)) {
    const custom = customText(ctx.settings.greeting, "greeting");
    const g = custom && ctx.lang === ctx.settings.languageDefault ? custom : T.greeting(ctx.lang, ctx.tone, ctx.settings.agentName);
    return finish(ctx, g, { intent: "greeting" }, { noHello: true });
  }

  // 3. Order status flow (templates only; email never reaches the LLM)
  const flow = await runOrderFlow({
    tenantId: ctx.tenantId, text, lang: ctx.lang, tone: ctx.tone, state: state.order ?? {},
    connector: await ctx.deps.getOrdersConnector(ctx.tenantId), noConnectorTold: !!state.noConnectorTold,
    limiter: lookupLimiter(ctx), now: ctx.now,
  });
  state.order = flow.state;
  if (flow.kind === "escalate") return escalate(ctx, flow.reason, flow.handoff, { intent: flow.intent });
  if (flow.kind === "offer") {
    if (flow.intent === "order_no_connector") state.noConnectorTold = true;
    state.offer = flow.offerKind ? { reason: flow.offerReason, kind: flow.offerKind } : { reason: flow.offerReason };
    return finish(ctx, flow.text, { intent: flow.intent, ...(flow.meta ?? {}) });
  }
  if (flow.kind === "reply") {
    let reply = flow.text;
    let crossSellSent = false;
    if (flow.resolved) {
      const cs = await crossSellFor(ctx, "order_status", []);
      if (cs) { reply += `\n\n${cs}`; crossSellSent = true; }
    }
    return finish(ctx, reply, { intent: flow.intent, crossSell: crossSellSent || undefined });
  }

  // 4. Knowledge answer (RAG-lite)
  return knowledgeAnswer(ctx, injection);
}

/** The tenant's plan; null when it cannot be read (no tenants row, e.g. engine unit tests): the AI path decides then. */
async function planOf(tenantId: string): Promise<string | null> {
  // Mercado Pago: a plan whose paid period ran out goes back to Gratis first (cached, no-op without Mercado Pago).
  await enforceMpPlanCached(tenantId);
  try { return (await getData().tenants.get(tenantId))?.plan ?? null; } catch { return null; }
}

/** Plan Gratis: one step through the business's options menu. No menu yet, "talk to a person" or 3 misses in a row -> team. */
async function menuAnswer(ctx: Ctx): Promise<EngineReply> {
  const { state } = ctx;
  let saved: Awaited<ReturnType<ReturnType<typeof getData>["menus"]["get"]>> = null;
  try { saved = await getData().menus.get(ctx.tenantId); } catch (e) { console.error("[engine] menu read failed:", e instanceof Error ? e.message : "error"); }
  if (!saved) return escalate(ctx, "no_answer", "no_answer", { intent: "menu_missing" });
  // Monthly limit of the free plan: a NEW conversation past it goes straight to the team (nothing is lost).
  if (ctx.conv.channel !== "simulator" && await freeConversationOverLimit(ctx.tenantId, ctx.conv.id, state, ctx.now)) {
    delete state.menu;
    return escalate(ctx, "no_answer", "no_answer", { intent: "plan_limit" });
  }
  const path = !state.menu || isGreetingOnly(ctx.text) ? null : state.menu.path;
  const step = menuStep(saved.menu, path, ctx.text, ctx.lang === "en" ? "en" : "es");
  if (step.kind === "handoff") {
    delete state.menu;
    return escalate(ctx, "human_request", "human_request", { intent: "menu_handoff" });
  }
  if (step.intent === "menu_retry") {
    state.misses = (state.misses ?? 0) + 1;
    if (state.misses > MAX_MISSES) { delete state.menu; return escalate(ctx, "no_answer", "no_answer", { intent: "menu_no_match" }); }
  } else state.misses = 0;
  state.menu = { path: step.path };
  return finish(ctx, step.text, { intent: step.intent }, { plain: true });
}

/** DB-backed cross-conversation limiter bound to this tenant and clock. Fails open on DB errors (logged). */
function lookupLimiter(ctx: Ctx): LookupLimiter {
  const now = () => ctx.now.getTime();
  return {
    isBlocked: async (n, e) => {
      try { return await isLookupBlocked(ctx.tenantId, n, e, now()); }
      catch (err) { console.error("[engine] limiter check failed:", err instanceof Error ? err.message : "error"); return false; }
    },
    recordFailure: async (n, e) => {
      try { await recordLookupFailure(ctx.tenantId, n, e, now()); }
      catch (err) { console.error("[engine] limiter record failed:", err instanceof Error ? err.message : "error"); }
    },
  };
}

const ALWAYS_ON = ALWAYS_ON_SECTIONS;

/** A Data source linked to several sections has one chunk copy per section: keep one so top-k is not all duplicates. */
function dedupeChunks<C extends { sourceId: string | null; text: string }>(chunks: C[]): C[] {
  const seen = new Set<string>();
  return chunks.filter((c) => {
    if (!c.sourceId) return true;
    const k = `${c.sourceId}\u0000${c.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function knowledgeAnswer(ctx: Ctx, injection: boolean): Promise<EngineReply> {
  const { tenantId, text, state } = ctx;
  const data = getData();
  const chunks = dedupeChunks(await data.chunks.list(tenantId));
  const exclude = (c: { sectionKey: string | null }) => !!c.sectionKey && ALWAYS_ON.has(c.sectionKey);
  let hits = retrieve(text, chunks, { k: 4, exclude });
  const history = (await data.messages.recent(tenantId, ctx.conv.id, 7)).slice(0, -1); // without the current inbound
  if (!hits.length) {
    // Short follow-ups ("¿y cuánto tarda?") borrow context from the previous customer message.
    const prev = [...history].reverse().find((m) => m.sender === "customer")?.body;
    if (prev) hits = retrieve(`${prev} ${text}`, chunks, { k: 4, exclude });
  }

  if (!hits.length) {
    state.misses = (state.misses ?? 0) + 1;
    if (state.misses >= MAX_MISSES) return escalate(ctx, "no_answer", "no_answer", { intent: "no_answer", injection: injection || undefined });
    return finish(ctx, T.clarify(ctx.lang, ctx.tone), { intent: "clarify", injection: injection || undefined });
  }

  // Always-on rules: file text when "Usar un archivo" is on (typed text if the file failed) + linked sources, capped.
  const sec = async (k: "dos_donts" | "escalation") => (await getEffectiveSectionContent(tenantId, k)).text;
  const sources = hits.map((h) => h.chunk);
  const parts = buildSystemPromptParts({
    agentName: ctx.settings.agentName, tone: ctx.tone, lang: ctx.lang,
    dosDonts: await sec("dos_donts"), escalationRules: await sec("escalation"), chunks: sources,
  });
  // History for the LLM: no order-flow bot replies (status, carrier, tracking), and
  // emails (raw or masked), phones and order/tracking-like numbers stripped from the rest.
  const hist = history
    .filter((m) => !(m.sender !== "customer" && (m.intent ?? "").startsWith("order_")))
    .slice(-4)
    .map((m) => ({ role: (m.sender === "customer" ? "customer" : "assistant") as "customer" | "assistant", text: redactForLLM(m.body).slice(0, 400) }));
  const question = redactPII(text);
  const user = buildUserMessage(question, hist);
  const req: LLMRequest = {
    system: `${parts.stable}\n${parts.sources}`, systemParts: { stable: parts.stable, dynamic: parts.sources },
    user, question, sources, lang: ctx.lang,
  };
  // Monthly AI cap (per tenant, simulator included) + platform daily breaker (spend.ts): the call's upper-bound
  // estimate is reserved BEFORE the call. Without budget the paid LLM is NOT called; the free deterministic fallback
  // answers, or the conversation goes to a person ("ai_cap_reached" for the tenant cap, "no_answer" for the platform).
  const budget = await readBudget(ctx.deps.usage, tenantId, ctx.now);
  const paid = ctx.deps.llm !== offlineLLM;
  let block: "tenant" | "platform" | "error" | null = budget.error ? "error" : budget.remaining <= 0 ? "tenant" : null;
  let reservation: Reservation | null = null;
  if (!block && paid) {
    const need = estimateCallTokens(req, (ctx.deps.llm as { model?: string }).model);
    const r = await reserveSpend(tenantId, need, budget.remaining, ctx.now);
    if (r.ok) reservation = r.reservation;
    else block = r.reason === "tenant_cap" ? "tenant" : r.reason === "platform_cap" ? "platform" : "error";
  }
  let out: LLMResult;
  if (!block) {
    let used = 0;
    try {
      out = normalizeLLMResult(await ctx.deps.llm(req));
      used = totalInputTokens(out.usage) + (out.usage.outputTokens || 0);
    } finally {
      if (reservation) releaseReservation(reservation, used); // a throw releases it as unused; the pipeline hands off
    }
    await recordUsage(ctx.deps.usage, tenantId, out, ctx.now);
  } else {
    if (block === "tenant") await noteCapReached(ctx.deps.usage, tenantId, ctx.now);
    if (block === "platform") notePlatformCapReached(ctx.now);
    out = await offlineLLM(req);
  }
  const capped = block !== null;
  const raw = out.text;
  const meta = { sources: sources.map((c) => c.id), injection: injection || undefined, aiCap: capped || undefined };

  if (!raw || raw.includes(HANDOFF_TOKEN)) {
    if (block === "platform") return escalate(ctx, "no_answer", "no_answer", { intent: "ai_platform_cap", ...meta });
    return capped
      ? escalate(ctx, AI_CAP_REASON, "no_answer", { intent: "ai_cap_reached", ...meta })
      : escalate(ctx, "no_answer", "no_answer", { intent: "llm_handoff", ...meta });
  }

  const v = validateReply(raw, { sources: sources.map((c) => `${c.title}\n${c.text}`) });
  if (!v.ok) return escalate(ctx, "no_answer", "blocked", { intent: "blocked", blocked: v.violations, ...meta });

  state.misses = 0;
  const intent = isProductChunk(sources[0]) ? "product_question" : "knowledge";
  let reply = v.text;
  let crossSellSent = false;
  if (intent === "product_question") {
    const cs = await crossSellFor(ctx, intent, hits);
    if (cs) { reply += `\n\n${cs}`; crossSellSent = true; }
  }
  return finish(ctx, reply, { intent, crossSell: crossSellSent || undefined, ...meta });
}

// ---------------- cross-sell ----------------
async function crossSellFor(ctx: Ctx, intent: "order_status" | "product_question", hits: Retrieved[]): Promise<string | null> {
  const level = ctx.settings.crossSellLevel;
  if (!level || level <= 0 || ctx.state.crossSellSent || isComplaint(ctx.text)) return null;
  let candidates: Retrieved[];
  if (intent === "product_question") {
    const main = hits[0]?.chunk;
    candidates = hits.slice(1).filter((h) => isProductChunk(h.chunk) && h.chunk.id !== main?.id && (h.chunk.title || "") !== (main?.title || ""));
  } else {
    // After an order status: retrieve product chunks related to what the customer talked about (redacted).
    const data = getData();
    const recent = (await data.messages.recent(ctx.tenantId, ctx.conv.id, 10)).filter((m) => m.sender === "customer").map((m) => redactPII(m.body)).join(" ");
    candidates = retrieve(recent, (await data.chunks.list(ctx.tenantId)).filter(isProductChunk), { k: 1, minCoverage: 0.1 });
  }
  const pick = candidates[0]?.chunk;
  if (!pick) return null;
  const item = (pick.title?.trim() || pick.text.split(/(?<=[.!?])\s+|\n/)[0] || "").trim().replace(/[.:;]+$/, "").slice(0, 80);
  if (!item) return null;
  ctx.state.crossSellSent = true;
  return T.crossSell(ctx.lang, ctx.tone, level as 1 | 2 | 3, item);
}

// ---------------- reply / escalation ----------------
/** `plain`: the menu's own text as is (no extra hello, no "¿te comunico con una persona?" after many turns). */
async function finish(ctx: Ctx, body: string, meta: Record<string, unknown>, opts: { noHello?: boolean; plain?: boolean } = {}): Promise<EngineReply> {
  const { state } = ctx;
  let text = body;
  if (!state.greeted && !opts.noHello && !opts.plain) {
    const custom = customText(ctx.settings.greeting, "greeting");
    const hello = custom && ctx.lang === ctx.settings.languageDefault
      ? (custom.split(/(?<=[.!])\s+/)[0] ?? custom)
      : T.shortHello(ctx.lang, ctx.tone, ctx.settings.agentName);
    // One opener only: "¡Hola! Soy Chef. Para revisar tu pedido #1001, ..." (never "¡Hola! Soy Chef. ¡Perfecto! ...").
    text = `${hello} ${T.stripOpener(text)}`;
  }
  state.greeted = true;
  state.botTurns = (state.botTurns ?? 0) + 1;
  if (!opts.plain && state.botTurns >= MAX_BOT_TURNS && !state.capOffered && !state.offer) {
    text += `\n\n${T.capOffer(ctx.lang, ctx.tone)}`;
    state.capOffered = true;
    state.offer = { reason: "human_request" };
    meta = { ...meta, capOffered: true };
  }
  const data = getData();
  await data.conversations.setState(ctx.tenantId, ctx.conv.id, state as Record<string, unknown>);
  await data.messages.add(ctx.tenantId, ctx.conv.id, { direction: "out", sender: "bot", body: text, meta: clean({ ...meta, lang: ctx.lang, escalated: false }) });
  return { text, escalated: false };
}

async function escalate(
  ctx: Ctx, reason: EscalationReason | typeof AI_CAP_REASON, kind: T.HandoffKind, meta: Record<string, unknown>, opts: { intro?: string } = {},
): Promise<EngineReply> {
  const { state } = ctx;
  const bh = parseBusinessHours(ctx.settings.businessHours);
  const open = isOpenNow(bh, ctx.now);
  const intro = opts.intro ?? T.handoffIntro(kind, ctx.lang, ctx.tone, ctx.lang === ctx.settings.languageDefault ? customText(ctx.settings.fallbackMessage, "fallback") : "");
  const hours = formatBusinessHours(bh, ctx.lang);
  // Safety/legal are flagged urgent: never just "we will answer when we open".
  const when = reason === "safety" || reason === "legal"
    ? C.urgentWhen(ctx.lang, ctx.tone, open, hours)
    : T.handoffWhen(ctx.lang, ctx.tone, open, hours);
  const text = `${intro} ${when}`;
  delete state.offer;
  state.misses = 0; // a later "return to bot" starts with a fresh clarify turn (QA FINDING-C)
  state.greeted = true;
  state.botTurns = (state.botTurns ?? 0) + 1;
  if (state.order) { delete state.order.email; delete state.order.stage; }
  const data = getData();
  await data.conversations.setState(ctx.tenantId, ctx.conv.id, state as Record<string, unknown>);
  await data.conversations.setStatus(ctx.tenantId, ctx.conv.id, "needs_human", reason);
  await data.events.add(ctx.tenantId, ctx.conv.id, { actorUserId: null, kind: "handoff", detail: { reason } }).catch(() => undefined);
  await data.messages.add(ctx.tenantId, ctx.conv.id, {
    direction: "out", sender: "bot", body: text,
    meta: clean({ ...meta, lang: ctx.lang, escalated: true, escalationReason: reason, outsideHours: open === false || undefined }),
  });
  await safeNotify(ctx.deps, ctx.tenantId, ctx.conv.id, reason);
  await pushHandoff(ctx.tenantId, ctx.conv.id, ctx.conv.channel, reason); // phone / computer notices (never throws)
  return { text, escalated: true, reason };
}

async function safeNotify(d: Required<EngineDeps>, tenantId: string, conversationId: string, reason: string) {
  try { await d.notifyHandoff(tenantId, conversationId, reason); }
  catch (e) { console.error("[engine] notifyHandoff failed:", e instanceof Error ? e.message : "error"); }
}

/** Owner-written greeting/fallback; "" (use the tone-aware template) when empty or a legacy default saved by old versions. */
function customText(v: string | undefined | null, kind: "greeting" | "fallback"): string {
  const t = (v ?? "").trim();
  return t && !isLegacyDefault(t, kind) ? t : "";
}

const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
