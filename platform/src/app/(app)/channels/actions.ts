"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { assertRole, getSession } from "@/lib/auth";
import { DataConflictError, getData } from "@/lib/data";
import { testChannelCredentials, type GraphFailure } from "./graph-test";
import {
  isTelegramBotToken, telegramDeleteWebhook, telegramGetMe, telegramSetWebhook, telegramWebhookReachable, telegramWebhookUrl,
  type TelegramFailure,
} from "@/lib/channels/telegram";
import { newTelegramWebhookSecret, type TelegramChannelSecrets } from "@/lib/channels/telegram-secret";
import { APP_SECRET_SHAPE, newWhatsAppVerifyToken, type WhatsAppChannelSecrets } from "@/lib/channels/whatsapp-own";
import { metaPlatformReady, whatsappPlatformReady } from "@/lib/platform/channels";
import type { OwnMetaSecrets } from "@/lib/channels/meta-own";
import { domainOf, isEmailAddress, isResendApiKey, isSigningSecret, testResendAccount, type EmailChannelSecrets } from "@/lib/channels/email";
import { isManychatApiKey, manychatGetInfo, newManychatRequestToken, type ManychatSecrets } from "@/lib/channels/manychat";
import { channelLimitReached } from "@/lib/plans/limits";
import type { ChannelAccountKey } from "@/lib/data/types";

const id = z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9_.-]+$/);
const token = z.string().trim().min(10).max(1024);

const Schemas = {
  // appSecret: the business's OWN Meta app (manual mode). Empty = the platform's Meta app (when configured).
  whatsapp: z.object({ externalId: id, accessToken: token, wabaId: id, appSecret: z.string().trim().max(200).optional() }),
  // Same manual mode for Instagram / Messenger: the business's own Meta app (App Secret) when the platform app is not set.
  instagram: z.object({ externalId: id, accessToken: token, appSecret: z.string().trim().max(200).optional() }),
  messenger: z.object({ externalId: id, accessToken: token, appSecret: z.string().trim().max(200).optional() }),
} as const;
type Ch = keyof typeof Schemas;
const isCh = (c: string): c is Ch => c in Schemas;

export type ConnectResult = { ok: true; name: string } | { ok: false; error: GraphFailure | "invalid" | "auth" | "in_use" | "app_secret" | "plan_limit" };

/** Plan Gratis: 1 channel (lib/plans/limits.ts). Checked before any external call; audited without details. */
async function overChannelLimit(tenantId: string, userId: string, channel: ChannelAccountKey): Promise<boolean> {
  if (!(await channelLimitReached(tenantId, channel))) return false;
  await getData().audit.log(tenantId, userId, "channel.connect_failed", `${channel}:plan_limit`);
  return true;
}

/**
 * Tests the credentials against the Graph API first (and subscribes the app to the account's webhooks); stores the
 * channel as connected only if both pass.
 */
export async function connectChannel(channel: string, input: unknown): Promise<ConnectResult> {
  const s = await getSession();
  if (!s || !isCh(channel)) return { ok: false, error: "auth" };
  assertRole(s, "admin"); // agents: 403
  const p = Schemas[channel].safeParse(input);
  if (!p.success) return { ok: false, error: "invalid" };
  const d = p.data as { externalId: string; accessToken: string; wabaId?: string; appSecret?: string };
  // Own-app mode when an App Secret is given; it is REQUIRED while the platform Meta app is not configured.
  const appSecret = (d.appSecret ?? "").trim();
  const platformReady = channel === "whatsapp" ? whatsappPlatformReady() : metaPlatformReady();
  if (appSecret ? !APP_SECRET_SHAPE.test(appSecret) : !platformReady) return { ok: false, error: "app_secret" };
  if (await overChannelLimit(s.tenantId, s.userId, channel)) return { ok: false, error: "plan_limit" };

  // One Page / IG account / WhatsApp number belongs to ONE brand (webhook routing). Checked before calling Graph, and the
  // unique index uq_channel_external (db.ts) is the race-proof backstop below.
  const data = getData();
  const owner = await data.channels.findTenantByExternalId(channel, d.externalId);
  if (owner && owner !== s.tenantId) {
    await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", `${channel}:in_use`);
    return { ok: false, error: "in_use" };
  }

  const test = await testChannelCredentials(channel, d);
  if (!test.ok) {
    await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", `${channel}:${test.error}`);
    return { ok: false, error: test.error };
  }

  // Reconnecting keeps the verify token already pasted in the Meta app; a first connection gets a new one.
  const data0 = appSecret ? await data.secrets.get<WhatsAppChannelSecrets & OwnMetaSecrets>(s.tenantId, "channel", channel) : null;
  const own = appSecret ? { appSecret, verifyToken: data0?.verifyToken || newWhatsAppVerifyToken() } : {};
  const secrets = channel === "whatsapp"
    ? { phoneNumberId: d.externalId, accessToken: d.accessToken, wabaId: d.wabaId, ...own }
    : channel === "instagram"
      ? { igId: d.externalId, accessToken: d.accessToken, ...(test.igLogin ? { igLogin: "1" } : {}), ...own }
      : { pageId: d.externalId, accessToken: d.accessToken, ...own };
  try {
    // Status first: a conflict (another tenant owns this account) must not leave our token stored.
    await data.channels.save(s.tenantId, channel, {
      status: "connected", publicInfo: {
        externalId: d.externalId, displayName: test.name,
        mode: appSecret ? "own_app" : "platform", webhook: appSecret ? "pending" : "ok",
      },
    });
  } catch (e) {
    if (e instanceof DataConflictError) {
      await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", `${channel}:in_use`);
      return { ok: false, error: "in_use" };
    }
    throw e;
  }
  await data.secrets.set(s.tenantId, "channel", channel, secrets);
  await data.audit.log(s.tenantId, s.userId, "channel.connect", channel);
  revalidatePath("/channels");
  return { ok: true, name: test.name };
}

export async function disconnectChannel(channel: string): Promise<{ ok: boolean }> {
  const s = await getSession();
  if (!s || !isCh(channel)) return { ok: false };
  assertRole(s, "admin"); // agents: 403
  const data = getData();
  await data.channels.save(s.tenantId, channel, { status: "disconnected", publicInfo: {} });
  await data.secrets.clear(s.tenantId, "channel", channel);
  await data.audit.log(s.tenantId, s.userId, "channel.disconnect", channel);
  revalidatePath("/channels");
  return { ok: true };
}

// ---------------- Telegram ----------------
// Connect order (docs/ARCHITECTURE.md "Wave 1 additions"): getMe -> channels.save(connected) [conflict = another brand
// owns this bot] -> secrets.set({botToken, webhookSecret}) -> setWebhook(url with the row's webhookId, secret_token).
// The token is never logged, returned or put in audit details.
export type TelegramWebhookState = "ok" | "needs_https" | "failed";
export type TelegramConnectResult =
  | { ok: true; username: string; webhook: TelegramWebhookState }
  | { ok: false; error: "invalid" | "auth" | "token" | "network" | "rate" | "in_use" | "unknown" | "plan_limit" };

const TelegramInput = z.object({ botToken: z.string().trim().max(200) });

function telegramFailure(e: TelegramFailure): "token" | "network" | "rate" | "unknown" {
  return e === "token" ? "token" : e === "network" || e === "timeout" ? "network" : e === "rate" ? "rate" : "unknown";
}

/** setWebhook for the tenant's stored bot (or report why Telegram cannot reach us). */
async function registerTelegramWebhook(tenantId: string, token: string, secret: string): Promise<TelegramWebhookState> {
  const publicUrl = process.env.PUBLIC_URL;
  if (!telegramWebhookReachable(publicUrl)) return "needs_https";
  const webhookId = (await getData().channels.get(tenantId, "telegram")).webhookId;
  if (!webhookId) return "failed";
  const r = await telegramSetWebhook(token, { url: telegramWebhookUrl(publicUrl!, webhookId), secretToken: secret });
  return r.ok ? "ok" : "failed";
}

async function markWebhook(tenantId: string, state: TelegramWebhookState) {
  const data = getData();
  const a = await data.channels.get(tenantId, "telegram");
  if (a.status !== "connected") return;
  await data.channels.save(tenantId, "telegram", { status: "connected", publicInfo: { ...a.publicInfo, webhook: state } });
}

export async function connectTelegram(input: unknown): Promise<TelegramConnectResult> {
  const s = await getSession();
  if (!s) return { ok: false, error: "auth" };
  assertRole(s, "admin"); // agents: 403
  const p = TelegramInput.safeParse(input);
  if (!p.success || !isTelegramBotToken(p.data.botToken)) return { ok: false, error: "invalid" };
  const botToken = p.data.botToken;
  const data = getData();
  if (await overChannelLimit(s.tenantId, s.userId, "telegram")) return { ok: false, error: "plan_limit" };

  const me = await telegramGetMe(botToken);
  if (!me.ok) {
    await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", `telegram:${telegramFailure(me.error)}`);
    return { ok: false, error: telegramFailure(me.error) };
  }
  const bot = me.result;
  const previous = await data.secrets.get<TelegramChannelSecrets>(s.tenantId, "channel", "telegram");

  try {
    // Status first: a conflict (another tenant has this bot connected) must not leave our token stored.
    await data.channels.save(s.tenantId, "telegram", {
      status: "connected",
      publicInfo: { externalId: bot.id, displayName: `@${bot.username}`, username: bot.username, connectedAt: new Date().toISOString(), webhook: "failed" },
    });
  } catch (e) {
    if (e instanceof DataConflictError) {
      await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", "telegram:in_use");
      return { ok: false, error: "in_use" };
    }
    throw e;
  }
  const webhookSecret = newTelegramWebhookSecret();
  await data.secrets.set(s.tenantId, "channel", "telegram", { botToken, webhookSecret });

  // Switched to a different bot: stop the old one from calling us (best effort; its secret no longer matches anyway).
  if (previous?.botToken && previous.botToken !== botToken) await telegramDeleteWebhook(previous.botToken);

  const webhook = await registerTelegramWebhook(s.tenantId, botToken, webhookSecret);
  await markWebhook(s.tenantId, webhook);
  await data.audit.log(s.tenantId, s.userId, "channel.connect", `telegram:webhook_${webhook}`);
  revalidatePath("/channels");
  return { ok: true, username: bot.username, webhook };
}

/** "Volver a registrar webhook": after PUBLIC_URL changed (new tunnel) or a failed setWebhook. Rotates the secret. */
export async function reregisterTelegramWebhook(): Promise<{ ok: boolean; webhook?: TelegramWebhookState; error?: "auth" | "not_connected" }> {
  const s = await getSession();
  if (!s) return { ok: false, error: "auth" };
  assertRole(s, "admin");
  const data = getData();
  const a = await data.channels.get(s.tenantId, "telegram");
  const sec = await data.secrets.get<TelegramChannelSecrets>(s.tenantId, "channel", "telegram");
  if (a.status !== "connected" || !sec?.botToken) return { ok: false, error: "not_connected" };
  const webhookSecret = newTelegramWebhookSecret();
  await data.secrets.set(s.tenantId, "channel", "telegram", { botToken: sec.botToken, webhookSecret });
  const webhook = await registerTelegramWebhook(s.tenantId, sec.botToken, webhookSecret);
  await markWebhook(s.tenantId, webhook);
  await data.audit.log(s.tenantId, s.userId, "channel.webhook_registered", `telegram:${webhook}`);
  revalidatePath("/channels");
  return { ok: true, webhook };
}

export async function disconnectTelegram(): Promise<{ ok: boolean }> {
  const s = await getSession();
  if (!s) return { ok: false };
  assertRole(s, "admin");
  const data = getData();
  const sec = await data.secrets.get<TelegramChannelSecrets>(s.tenantId, "channel", "telegram");
  if (sec?.botToken) await telegramDeleteWebhook(sec.botToken); // best effort: we clear our side regardless
  await data.secrets.clear(s.tenantId, "channel", "telegram");
  await data.channels.save(s.tenantId, "telegram", { status: "disconnected", publicInfo: {} });
  await data.audit.log(s.tenantId, s.userId, "channel.disconnect", "telegram");
  revalidatePath("/channels");
  return { ok: true };
}

// ---------------- ManyChat ----------------
// Connect order: getInfo (key works) -> channels.save(connected) [conflict = another brand uses this ManyChat account]
// -> secrets.set({ apiKey, requestToken }). The request token is generated once and kept on reconnect (it is pasted
// in the business's ManyChat flow). Neither the key nor the token is logged or put in audit details.
export type ManychatConnectResult =
  | { ok: true; name: string }
  | { ok: false; error: "invalid" | "auth" | "token" | "plan" | "network" | "rate" | "in_use" | "unknown" | "plan_limit" };

const ManychatInput = z.object({ apiKey: z.string().trim().max(300) });

export async function connectManychat(input: unknown): Promise<ManychatConnectResult> {
  const s = await getSession();
  if (!s) return { ok: false, error: "auth" };
  assertRole(s, "admin");
  const p = ManychatInput.safeParse(input);
  if (!p.success || !isManychatApiKey(p.data.apiKey)) return { ok: false, error: "invalid" };
  const apiKey = p.data.apiKey.trim();
  const data = getData();
  if (await overChannelLimit(s.tenantId, s.userId, "manychat")) return { ok: false, error: "plan_limit" };
  const info = await manychatGetInfo(apiKey);
  if (!info.ok) {
    await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", `manychat:${info.error}`);
    const e = info.error;
    return { ok: false, error: e === "token" || e === "plan" || e === "network" || e === "rate" ? e : "unknown" };
  }
  const previous = await data.secrets.get<ManychatSecrets>(s.tenantId, "channel", "manychat");
  try {
    await data.channels.save(s.tenantId, "manychat", {
      status: "connected",
      publicInfo: { externalId: info.id ? `mc-${info.id}` : undefined, displayName: info.name, pro: info.pro, connectedAt: new Date().toISOString() },
    });
  } catch (e) {
    if (e instanceof DataConflictError) {
      await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", "manychat:in_use");
      return { ok: false, error: "in_use" };
    }
    throw e;
  }
  await data.secrets.set(s.tenantId, "channel", "manychat", { apiKey, requestToken: previous?.requestToken || newManychatRequestToken() });
  await data.audit.log(s.tenantId, s.userId, "channel.connect", "manychat");
  revalidatePath("/channels");
  return { ok: true, name: info.name };
}

/** New request token (the old one stops working at once); the business pastes the new one in its ManyChat flow. */
export async function rotateManychatToken(): Promise<{ ok: boolean }> {
  const s = await getSession();
  if (!s) return { ok: false };
  assertRole(s, "admin");
  const data = getData();
  const sec = await data.secrets.get<ManychatSecrets>(s.tenantId, "channel", "manychat");
  if (!sec?.apiKey) return { ok: false };
  await data.secrets.set(s.tenantId, "channel", "manychat", { apiKey: sec.apiKey, requestToken: newManychatRequestToken() });
  await data.audit.log(s.tenantId, s.userId, "channel.token_rotated", "manychat");
  revalidatePath("/channels");
  return { ok: true };
}

export async function disconnectManychat(): Promise<{ ok: boolean }> {
  const s = await getSession();
  if (!s) return { ok: false };
  assertRole(s, "admin");
  const data = getData();
  await data.secrets.clear(s.tenantId, "channel", "manychat");
  await data.channels.save(s.tenantId, "manychat", { status: "disconnected", publicInfo: {} });
  await data.audit.log(s.tenantId, s.userId, "channel.disconnect", "manychat");
  revalidatePath("/channels");
  return { ok: true };
}

// ---------------- E-mail (the business's own Resend account) ----------------
// Connect order: test the key (and the address's domain when the key may list domains) -> channels.save(connected)
// [conflict = another brand uses this support address] -> secrets.set({ apiKey, address, signingSecret }). The
// business then points a Resend "email.received" webhook at the URL shown in /channels. Nothing secret is logged.
export type EmailConnectResult =
  | { ok: true; address: string; domainChecked: boolean }
  | { ok: false; error: "invalid" | "auth" | "token" | "domain" | "secret" | "network" | "rate" | "in_use" | "unknown" | "plan_limit" };

const EmailInput = z.object({ apiKey: z.string().trim().max(300), address: z.string().trim().max(254), signingSecret: z.string().trim().max(300).optional() });

export async function connectEmail(input: unknown): Promise<EmailConnectResult> {
  const s = await getSession();
  if (!s) return { ok: false, error: "auth" };
  assertRole(s, "admin");
  const p = EmailInput.safeParse(input);
  if (!p.success || !isResendApiKey(p.data.apiKey) || !isEmailAddress(p.data.address)) return { ok: false, error: "invalid" };
  // Step 1 = key + address (the webhook URL only exists once the channel row does); step 2 = the signing secret.
  const givenSecret = (p.data.signingSecret ?? "").trim();
  if (givenSecret && !isSigningSecret(givenSecret)) return { ok: false, error: "secret" };
  const apiKey = p.data.apiKey.trim(), address = p.data.address.trim().toLowerCase();
  const data = getData();
  const previous = await data.secrets.get<EmailChannelSecrets>(s.tenantId, "channel", "email");
  const signingSecret = givenSecret || previous?.signingSecret || "";
  if (await overChannelLimit(s.tenantId, s.userId, "email")) return { ok: false, error: "plan_limit" };
  const owner = await data.channels.findTenantByExternalId("email", address);
  if (owner && owner !== s.tenantId) {
    await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", "email:in_use");
    return { ok: false, error: "in_use" };
  }
  const test = await testResendAccount(apiKey, address);
  if (!test.ok) {
    await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", `email:${test.error}`);
    const e = test.error;
    return { ok: false, error: e === "token" || e === "domain" || e === "network" || e === "rate" ? e : "unknown" };
  }
  try {
    await data.channels.save(s.tenantId, "email", {
      status: "connected",
      publicInfo: { externalId: address, displayName: address, domain: domainOf(address), webhook: "pending", ...(signingSecret ? { secret: "set" } : {}), connectedAt: new Date().toISOString() },
    });
  } catch (e) {
    if (e instanceof DataConflictError) {
      await data.audit.log(s.tenantId, s.userId, "channel.connect_failed", "email:in_use");
      return { ok: false, error: "in_use" };
    }
    throw e;
  }
  await data.secrets.set(s.tenantId, "channel", "email", { apiKey, address, ...(signingSecret ? { signingSecret } : {}) } satisfies EmailChannelSecrets);
  await data.audit.log(s.tenantId, s.userId, "channel.connect", "email");
  revalidatePath("/channels");
  return { ok: true, address, domainChecked: test.domainChecked };
}

/** Step 2: the signing secret of the Resend webhook that points at this tenant's URL. */
export async function saveEmailSigningSecret(input: unknown): Promise<{ ok: boolean; error?: "auth" | "secret" | "not_connected" }> {
  const s = await getSession();
  if (!s) return { ok: false, error: "auth" };
  assertRole(s, "admin");
  const p = z.object({ signingSecret: z.string().trim().max(300) }).safeParse(input);
  if (!p.success || !isSigningSecret(p.data.signingSecret)) return { ok: false, error: "secret" };
  const data = getData();
  const a = await data.channels.get(s.tenantId, "email");
  const sec = await data.secrets.get<EmailChannelSecrets>(s.tenantId, "channel", "email");
  if (a.status !== "connected" || !sec?.apiKey || !sec.address) return { ok: false, error: "not_connected" };
  await data.secrets.set(s.tenantId, "channel", "email", { ...sec, signingSecret: p.data.signingSecret.trim() });
  await data.channels.save(s.tenantId, "email", { status: "connected", publicInfo: { ...a.publicInfo, webhook: "pending", secret: "set" } });
  await data.audit.log(s.tenantId, s.userId, "channel.webhook_secret_saved", "email");
  revalidatePath("/channels");
  return { ok: true };
}

export async function disconnectEmail(): Promise<{ ok: boolean }> {
  const s = await getSession();
  if (!s) return { ok: false };
  assertRole(s, "admin");
  const data = getData();
  await data.secrets.clear(s.tenantId, "channel", "email");
  await data.channels.save(s.tenantId, "email", { status: "disconnected", publicInfo: {} });
  await data.audit.log(s.tenantId, s.userId, "channel.disconnect", "email");
  revalidatePath("/channels");
  return { ok: true };
}
