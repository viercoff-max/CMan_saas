// E-mail support channel with the BUSINESS'S OWN Resend account (like WhatsApp with its own Meta app). SERVER ONLY.
// The business verifies its domain in Resend, enables receiving for its support address, and pastes in /channels:
// its Resend API key, the support address (e.g. soporte@sumarca.com) and the signing secret of the Resend webhook it
// points at /api/webhooks/email/<webhookId> (event "email.received").
// Inbound: Resend signs webhooks with Svix headers (svix-id, svix-timestamp, svix-signature): HMAC-SHA256 over
//   "<id>.<timestamp>.<raw body>" with the base64-decoded "whsec_" secret, base64 signature(s) "v1,<sig>" separated
//   by spaces, timestamp within 5 minutes. The event only carries metadata, so the body is fetched with
//   GET https://api.resend.com/emails/receiving/{email_id} (the business's key). Only mail addressed to the tenant's
//   support address is processed; auto-replies, bounces and our own address are ignored (no mail loops).
// Outbound: POST https://api.resend.com/emails from "<Name> <support address>", "Re: <subject>", In-Reply-To and
//   References of the customer's last message, plain text only.
// Never log keys, secrets, addresses, subjects or message bodies.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const RESEND_API = "https://api.resend.com";
const TIMEOUT_MS = 10_000;
/** A reply e-mail is one message (no splitting); a very long model answer is cut here. */
export const EMAIL_TEXT_LIMIT = 20_000;
/** Inbound text kept for the conversation (quoted history is stripped first). */
export const EMAIL_INBOUND_LIMIT = 6_000;
export const SVIX_TOLERANCE_S = 5 * 60;

export interface EmailChannelSecrets {
  apiKey?: string;
  /** Support address the customers write to and that replies come from (lowercase). */
  address?: string;
  /** Resend webhook signing secret ("whsec_..."). */
  signingSecret?: string;
}

export const emailWebhookPath = (webhookId: string) => `/api/webhooks/email/${webhookId}`;
export function emailWebhookUrl(publicUrl: string | undefined, webhookId: string | null): string {
  if (!webhookId) return "";
  return `${String(publicUrl ?? "").replace(/\/+$/, "")}${emailWebhookPath(webhookId)}`;
}

/** Resend API keys start with "re_". */
export const isResendApiKey = (v: string) => /^re_[A-Za-z0-9_-]{10,200}$/.test(v.trim());
/** Svix signing secrets: "whsec_" + base64. */
export const isSigningSecret = (v: string) => /^whsec_[A-Za-z0-9+/=]{16,200}$/.test(v.trim());
const ADDRESS = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
export const isEmailAddress = (v: string) => ADDRESS.test(v.trim());
export const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

// ---------------- Svix signature (Resend webhooks) ----------------
function eqB64(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Verifies a Resend (Svix) webhook over the RAW body. Fails closed: missing headers, bad secret, stale or future
 * timestamp (more than 5 minutes off) or no matching "v1" signature.
 */
export function verifySvixSignature(rawBody: string, headers: { id: string | null; timestamp: string | null; signature: string | null }, secret: string, nowMs = Date.now()): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !secret.startsWith("whsec_") || id.length > 200 || signature.length > 2000) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > SVIX_TOLERANCE_S) return false;
  let key: Buffer;
  try { key = Buffer.from(secret.slice("whsec_".length), "base64"); } catch { return false; }
  if (key.length < 8) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`, "utf8").digest("base64");
  return signature.split(" ").some((part) => {
    const [version, sig] = part.split(",", 2);
    return version === "v1" && !!sig && eqB64(sig, expected);
  });
}

/** Test helper / documentation of the scheme: the header value Resend would send. */
export function svixSignature(rawBody: string, id: string, timestamp: string, secret: string): string {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`, "utf8").digest("base64")}`;
}
export const newTestSigningSecret = () => `whsec_${randomBytes(24).toString("base64")}`;

// ---------------- inbound parsing ----------------
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : typeof v === "string" ? [v] : []).filter(Boolean);

/** "Ana Pérez <ana@x.com>" -> { address: "ana@x.com", name: "Ana Pérez" }. */
export function parseAddress(v: string): { address: string; name: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(v);
  const address = (m ? m[2] : v).trim().toLowerCase();
  return { address, name: (m ? m[1] : "").trim().slice(0, 120) };
}

export interface ReceivedEvent { emailId: string; from: string; to: string[]; subject: string; messageId: string }

/** The "email.received" event (metadata only). Null for any other event type or a malformed payload. */
export function parseReceivedEvent(body: unknown): ReceivedEvent | null {
  if (!isObj(body) || body.type !== "email.received" || !isObj(body.data)) return null;
  const d = body.data;
  const emailId = str(d.email_id);
  if (!/^[A-Za-z0-9-]{8,80}$/.test(emailId)) return null;
  const to = [...list(d.to), ...list(d.cc), ...list(d.received_for)].map((a) => parseAddress(a).address);
  return { emailId, from: parseAddress(str(d.from)).address, to, subject: str(d.subject).slice(0, 300), messageId: str(d.message_id).slice(0, 300) };
}

export interface ReceivedEmail {
  from: string; fromName: string; to: string[]; subject: string; text: string; messageId: string; references: string;
  /** Auto-reply, bounce, mailing list or similar: never answered by the assistant. */
  automated: boolean;
}

const headerOf = (h: Obj, name: string) => {
  const k = Object.keys(h).find((x) => x.toLowerCase() === name);
  const v = k ? h[k] : "";
  return Array.isArray(v) ? v.map(str).join(" ") : str(v);
};

/** Strips HTML to plain text (very small, enough for mail that only has an HTML part). */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
}

/**
 * Keeps only the new part of a reply: cuts at the first quoted-history marker ("On ... wrote:", "El ... escribió:",
 * "-----Original Message-----", "De: ... Enviado:", a block of "> " lines) and drops the signature delimiter "-- ".
 */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const t = l.trim();
    if (/^(on|el|le|am)\s.+(wrote|escribió|a écrit|schrieb)\s*:?\s*$/i.test(t)) break;
    if (/^-{2,}\s*(original message|mensaje original|forwarded message|mensaje reenviado)\s*-{2,}$/i.test(t)) break;
    if (/^(de|from)\s*:/i.test(t) && /^(enviado|sent|fecha|date)\s*:/i.test((lines[i + 1] ?? "").trim())) break;
    if (t.startsWith(">")) { if (out.length) break; continue; }
    if (l === "-- " || t === "--") break;
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const AUTO_FROM = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounce[s]?|notifications?)@/i;

/** GET /emails/receiving/{id} response -> what the conversation needs. */
export function parseReceivedEmail(body: unknown): ReceivedEmail | null {
  if (!isObj(body)) return null;
  const headers = isObj(body.headers) ? body.headers : {};
  const fromRaw = headerOf(headers, "from") || str(body.from);
  const from = parseAddress(fromRaw);
  if (!isEmailAddress(from.address)) return null;
  const raw = str(body.text) || htmlToText(str(body.html));
  const text = stripQuoted(raw).slice(0, EMAIL_INBOUND_LIMIT);
  const auto = headerOf(headers, "auto-submitted").toLowerCase();
  const precedence = headerOf(headers, "precedence").toLowerCase();
  const automated = (auto !== "" && auto !== "no") || /^(bulk|list|junk|auto_reply)$/.test(precedence)
    || !!headerOf(headers, "x-autoreply") || !!headerOf(headers, "x-autorespond") || !!headerOf(headers, "list-id")
    || AUTO_FROM.test(from.address);
  return {
    from: from.address, fromName: from.name, to: [...list(body.to), ...list(body.cc), ...list(body.received_for)].map((a) => parseAddress(a).address),
    subject: str(body.subject).slice(0, 300), text, messageId: str(body.message_id).slice(0, 300),
    references: headerOf(headers, "references").slice(0, 2000), automated,
  };
}

/** What the assistant reads: the subject gives context on a new thread; replies ("Re:") only add the new text. */
export function inboundText(mail: Pick<ReceivedEmail, "subject" | "text">): string {
  const subject = mail.subject.trim();
  const body = mail.text.trim();
  if (!body) return subject;
  if (!subject || /^(re|aw|rv|fw|fwd)\s*:/i.test(subject)) return body;
  return `${subject}\n\n${body}`;
}

export const replySubject = (subject: string) => {
  const s = subject.trim() || "Tu mensaje";
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`;
};

// ---------------- Resend API ----------------
export type ResendFailure = "token" | "permissions" | "not_found" | "rate" | "network" | "invalid" | "unknown";

async function resend(method: "GET" | "POST", path: string, apiKey: string, body?: unknown, f: typeof fetch = fetch): Promise<{ ok: true; body: Obj } | { ok: false; error: ResendFailure; status?: number }> {
  try {
    const res = await f(`${RESEND_API}${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    let j: Obj = {};
    try { const parsed = await res.json(); if (isObj(parsed)) j = parsed; } catch { /* empty */ }
    if (res.ok) return { ok: true, body: j };
    const error: ResendFailure = res.status === 401 ? "token" : res.status === 403 ? "permissions" : res.status === 404 ? "not_found"
      : res.status === 429 ? "rate" : res.status === 400 || res.status === 422 ? "invalid" : "unknown";
    return { ok: false, error, status: res.status };
  } catch {
    return { ok: false, error: "network" };
  }
}

/**
 * Connect test: the key works and, when the key may list domains, the support address's domain is in the account.
 * A sending-only key cannot list domains (403): accepted, the first reply will tell.
 */
export async function testResendAccount(apiKey: string, address: string, f: typeof fetch = fetch): Promise<{ ok: true; domainChecked: boolean } | { ok: false; error: ResendFailure | "domain" }> {
  const r = await resend("GET", "/domains", apiKey, undefined, f);
  if (!r.ok) return r.error === "permissions" ? { ok: true, domainChecked: false } : { ok: false, error: r.error };
  const domains = Array.isArray(r.body.data) ? r.body.data.filter(isObj).map((d) => str(d.name).toLowerCase()) : [];
  const dom = domainOf(address);
  const own = domains.some((d) => dom === d || dom.endsWith(`.${d}`)) || /\.resend\.app$/.test(dom);
  return own ? { ok: true, domainChecked: true } : { ok: false, error: "domain" };
}

export async function fetchReceivedEmail(apiKey: string, emailId: string, f: typeof fetch = fetch): Promise<ReceivedEmail | null> {
  const r = await resend("GET", `/emails/receiving/${encodeURIComponent(emailId)}`, apiKey, undefined, f);
  return r.ok ? parseReceivedEmail(r.body) : null;
}

export interface EmailThread { subject: string; messageId: string; references: string }

/** Sends one plain-text reply in the customer's thread. Never throws. */
export async function sendEmailReply(opts: { apiKey: string; from: string; fromName: string; to: string; text: string; thread: EmailThread | null }, f: typeof fetch = fetch): Promise<{ ok: boolean; error?: string }> {
  const text = opts.text.trim().slice(0, EMAIL_TEXT_LIMIT);
  if (!text) return { ok: false, error: "empty_message" };
  const name = opts.fromName.replace(/[<>"\r\n]/g, "").trim().slice(0, 80);
  const headers: Record<string, string> = {};
  if (opts.thread?.messageId) {
    headers["In-Reply-To"] = opts.thread.messageId;
    headers.References = `${opts.thread.references} ${opts.thread.messageId}`.trim().slice(-1900);
  }
  const r = await resend("POST", "/emails", opts.apiKey, {
    from: name ? `${name} <${opts.from}>` : opts.from, to: [opts.to], subject: replySubject(opts.thread?.subject ?? ""), text,
    ...(Object.keys(headers).length ? { headers } : {}),
  }, f);
  if (r.ok) return { ok: true };
  return { ok: false, error: r.error === "token" ? "email_token_invalid" : r.error === "rate" ? "rate_limited" : `email_${r.error}${r.status ? ` (http ${r.status})` : ""}` };
}
