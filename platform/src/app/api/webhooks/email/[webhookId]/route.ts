// E-mail webhook (the business's own Resend account): /api/webhooks/email/<webhookId>, event "email.received".
// Accepted only when the Svix signature over the RAW body verifies with THAT tenant's signing secret (timing-safe,
// 5-minute window). The event has metadata only: the mail is then fetched with the tenant's key, and only mail
// addressed to the tenant's support address is processed (never another tenant's). Auto-replies are ignored.
// Answers 200 fast (Resend retries non-2xx), then runs the engine and the reply with after().
// Never logs keys, secrets, addresses, subjects or message bodies.
import { after } from "next/server";
import { getData } from "@/lib/data";
import { handleInbound } from "@/lib/engine";
import { sendToCustomer } from "@/lib/channels/send";
import { fetchReceivedEmail, inboundText, parseReceivedEvent, verifySvixSignature, type EmailChannelSecrets } from "@/lib/channels/email";
import { hit } from "@/lib/security/rate-limit";

export const dynamic = "force-dynamic";

const WEBHOOK_ID_SHAPE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_BODY_BYTES = 1_000_000; // the event is metadata only (a few KB)
const forbidden = () => new Response("forbidden", { status: 403 });

async function resolve(webhookId: string): Promise<{ tenantId: string; secrets: Required<EmailChannelSecrets> } | null> {
  const data = getData();
  const route = await data.channels.findByWebhookId("email", webhookId);
  if (!route) return null;
  const s = await data.secrets.get<EmailChannelSecrets>(route.tenantId, "channel", "email");
  if (!s?.apiKey || !s.address || !s.signingSecret) return null;
  return { tenantId: route.tenantId, secrets: { apiKey: s.apiKey, address: s.address, signingSecret: s.signingSecret } };
}

async function processEmail(tenantId: string, secrets: Required<EmailChannelSecrets>, emailId: string) {
  const mail = await fetchReceivedEmail(secrets.apiKey, emailId);
  if (!mail) { console.warn("[email webhook] received e-mail could not be read"); return; }
  const own = secrets.address.toLowerCase();
  if (!mail.to.includes(own) || mail.from === own || mail.automated) return; // not for this support address / loop guard
  const text = inboundText(mail);
  if (!text) return;
  const data = getData();
  // Thread info for the reply (In-Reply-To / References / subject), kept in the conversation state.
  const conv = await data.conversations.getOrCreate(tenantId, "email", mail.from, mail.fromName);
  await data.conversations.setState(tenantId, conv.id, {
    ...conv.state, emailThread: { subject: mail.subject, messageId: mail.messageId, references: mail.references },
  });
  const reply = await handleInbound({
    tenantId, channel: "email", externalId: mail.from, customerName: mail.fromName || undefined,
    text, providerMessageId: mail.messageId || `resend:${emailId}`,
  });
  if (!reply.text) return; // duplicate, a person has the conversation, or the bot is off
  const fresh = (await data.conversations.get(tenantId, conv.id)) ?? conv;
  const sent = await sendToCustomer(tenantId, fresh, reply.text);
  if (!sent.ok) console.error(`[email webhook] reply not delivered error=${sent.error}`);
}

export async function POST(req: Request, ctx: { params: Promise<{ webhookId: string }> }) {
  const { webhookId } = await ctx.params;
  if (!WEBHOOK_ID_SHAPE.test(webhookId ?? "")) return forbidden();
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return new Response("payload too large", { status: 413 });
  if (!(await hit(`email-hook:${webhookId}`, 300, 60_000)).ok) return new Response("rate limited", { status: 429 });
  const route = await resolve(webhookId);
  if (!route) return forbidden();

  const raw = await req.text(); // RAW body: the signature is computed over these exact bytes
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return new Response("payload too large", { status: 413 });
  const ok = verifySvixSignature(raw, {
    id: req.headers.get("svix-id"), timestamp: req.headers.get("svix-timestamp"), signature: req.headers.get("svix-signature"),
  }, route.secrets.signingSecret);
  if (!ok) {
    console.warn("[email webhook] rejected: bad_signature");
    return forbidden();
  }
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return new Response("bad request", { status: 400 }); }
  const ev = parseReceivedEvent(body);
  // The first signed delivery proves the webhook works: show "Webhook verificado" in /channels.
  const data = getData();
  const a = await data.channels.get(route.tenantId, "email");
  if (a.status === "connected" && a.publicInfo.webhook !== "ok") {
    await data.channels.save(route.tenantId, "email", { status: "connected", publicInfo: { ...a.publicInfo, webhook: "ok" } });
  }
  if (!ev) return new Response("ok", { status: 200 }); // other event types: acknowledged, ignored
  if (!ev.to.includes(route.secrets.address.toLowerCase())) return new Response("ok", { status: 200 });

  const { tenantId, secrets } = route;
  after(async () => {
    try { await processEmail(tenantId, secrets, ev.emailId); } catch { console.error("[email webhook] processing failed"); }
  });
  return new Response("ok", { status: 200 });
}
