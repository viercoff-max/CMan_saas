// Instagram and Messenger with the BUSINESS'S OWN Meta app ("manual" mode), like WhatsApp (whatsapp-own.ts). SERVER ONLY.
// Each tenant pastes in /channels its account id (IG professional account id / Facebook Page id), a Page token (or an
// Instagram Login token) and its app's App Secret. We give it a per-tenant webhook URL
// (/api/webhooks/<channel>/<webhookId>, the public random uuid of its channel row) and a verify token we generate:
//   GET  (Meta handshake): hub.verify_token must equal the tenant's stored verifyToken (constant time).
//   POST (messages): X-Hub-Signature-256 over the RAW body must verify with THAT tenant's App Secret (constant time,
//        verifyMetaSignature); only messages addressed to the tenant's own account id are processed, so a signed
//        payload can never land in another tenant.
// Fail closed: unknown id, disconnected channel, platform-mode connection (no appSecret), wrong token/signature.
// Never log tokens, secrets, header values, message text or customer ids.
import { after } from "next/server";
import { getData } from "../data";
import { handleInbound } from "../engine";
import { hit } from "../security/rate-limit";
import { parseMetaPayload, verifyMetaSignature, type MetaInbound } from "./meta";
import { sendToCustomer } from "./send";
import { tokenMatches } from "./whatsapp-own";

export type OwnMetaChannel = "instagram" | "messenger";

export interface OwnMetaSecrets {
  /** Instagram: the IG professional account id; Messenger: the Page id. */
  igId?: string; pageId?: string;
  accessToken?: string; igLogin?: string;
  /** Own-app mode only: the business's Meta App Secret (or Instagram app secret for Instagram Login apps). */
  appSecret?: string;
  /** Own-app mode only: the token Meta must echo in the webhook handshake (we generate it). */
  verifyToken?: string;
}

export const ownMetaWebhookPath = (channel: OwnMetaChannel, webhookId: string) => `/api/webhooks/${channel}/${webhookId}`;
export function ownMetaWebhookUrl(publicUrl: string | undefined, channel: OwnMetaChannel, webhookId: string | null): string {
  if (!webhookId) return "";
  return `${String(publicUrl ?? "").replace(/\/+$/, "")}${ownMetaWebhookPath(channel, webhookId)}`;
}

export interface OwnMetaRoute { tenantId: string; accountId: string; appSecret: string; verifyToken: string }

/** webhookId -> CONNECTED row of an ACTIVE tenant for THIS channel -> own-app secrets. Null otherwise (no hint why). */
export async function resolveOwnMetaWebhook(channel: OwnMetaChannel, webhookId: string): Promise<OwnMetaRoute | null> {
  const data = getData();
  const route = await data.channels.findByWebhookId(channel, webhookId);
  if (!route) return null;
  const s = await data.secrets.get<OwnMetaSecrets>(route.tenantId, "channel", channel);
  const accountId = channel === "instagram" ? s?.igId : s?.pageId;
  if (!s?.appSecret || !s.verifyToken || !accountId) return null; // platform-app connection: not this route
  return { tenantId: route.tenantId, accountId, appSecret: s.appSecret, verifyToken: s.verifyToken };
}

/** Only the tenant's own account: Instagram may name it in entry.id or in recipient.id (altAccountIds). */
export function itemsForAccount(channel: OwnMetaChannel, items: MetaInbound[], accountId: string): MetaInbound[] {
  return items.filter((i) => i.channel === channel && (i.accountId === accountId || (i.altAccountIds ?? []).includes(accountId)));
}

const WEBHOOK_ID_SHAPE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_BODY_BYTES = 3_500_000; // same cap as the platform Meta route
const forbidden = () => new Response("forbidden", { status: 403 });

/** GET + POST handlers for /api/webhooks/<channel>/<webhookId> (route files only re-export them). */
export function ownMetaWebhookHandlers(channel: OwnMetaChannel) {
  const tag = `[${channel} webhook]`;
  // Pre-auth throttle per webhook id (DB lookup + decrypt + HMAC are not free).
  const preAuthOk = async (webhookId: string) => (await hit(`${channel}-hook:${webhookId}`, 600, 60_000)).ok;

  async function GET(req: Request, ctx: { params: Promise<{ webhookId: string }> }) {
    const { webhookId } = await ctx.params;
    if (!WEBHOOK_ID_SHAPE.test(webhookId ?? "")) return forbidden();
    const q = new URL(req.url).searchParams;
    const challenge = q.get("hub.challenge");
    if (q.get("hub.mode") !== "subscribe" || challenge === null || challenge.length > 200) return forbidden();
    if (!(await preAuthOk(webhookId))) return new Response("rate limited", { status: 429 });
    const route = await resolveOwnMetaWebhook(channel, webhookId);
    if (!route || !tokenMatches(route.verifyToken, q.get("hub.verify_token"))) return forbidden();
    const data = getData();
    const a = await data.channels.get(route.tenantId, channel);
    if (a.status === "connected" && a.publicInfo.webhook !== "ok") {
      await data.channels.save(route.tenantId, channel, { status: "connected", publicInfo: { ...a.publicInfo, webhook: "ok" } });
    }
    return new Response(challenge, { status: 200, headers: { "content-type": "text/plain" } });
  }

  async function processOne(tenantId: string, item: MetaInbound) {
    const reply = await handleInbound({
      tenantId, channel, externalId: item.externalId, customerName: item.customerName || undefined,
      text: item.text, providerMessageId: item.providerMessageId, media: item.media,
    });
    if (!reply.text) return; // duplicate, a person has the conversation, or the bot is off
    const conv = await getData().conversations.getOrCreate(tenantId, channel, item.externalId, item.customerName);
    const sent = await sendToCustomer(tenantId, conv, reply.text);
    if (!sent.ok) console.error(`${tag} reply not delivered error=${sent.error}`);
  }

  async function POST(req: Request, ctx: { params: Promise<{ webhookId: string }> }) {
    const { webhookId } = await ctx.params;
    if (!WEBHOOK_ID_SHAPE.test(webhookId ?? "")) return forbidden();
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY_BYTES) return new Response("payload too large", { status: 413 });
    if (!(await preAuthOk(webhookId))) return new Response("rate limited", { status: 429 });
    const route = await resolveOwnMetaWebhook(channel, webhookId);
    if (!route) return forbidden();

    const raw = await req.text(); // RAW body: the signature is computed over these exact bytes
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return new Response("payload too large", { status: 413 });
    if (!verifyMetaSignature(raw, req.headers.get("x-hub-signature-256"), route.appSecret)) {
      console.warn(`${tag} rejected: bad_signature`);
      return forbidden();
    }
    let items: MetaInbound[] = [];
    try { items = itemsForAccount(channel, parseMetaPayload(JSON.parse(raw)), route.accountId); }
    catch { return new Response("bad request", { status: 400 }); }

    if (items.length > 0) {
      const { tenantId } = route;
      after(async () => {
        for (const item of items) {
          try { await processOne(tenantId, item); } catch { console.error(`${tag} processing failed`); }
        }
      });
    }
    return new Response("ok", { status: 200 });
  }

  return { GET, POST };
}
