// E-mail channel (the business's own Resend account): Svix signature, parsing, loop guards, threading, and the real
// /api/webhooks/email/<webhookId> handler end to end (Resend API mocked), including the cross-tenant negative cases.
import "@/e2e/setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());
vi.mock("next/server", async (orig) => (await import("@/e2e/mocks")).serverMock(await orig()));

import { POST } from "@/app/api/webhooks/email/[webhookId]/route";
import { flushAfter } from "@/e2e/mocks";
import { newTenant, seedContext, type TestTenant } from "@/e2e/helpers";
import { saveChannelForTest } from "@/lib/data/__tests__/fixtures";
import { getData } from "@/lib/data";
import {
  emailWebhookUrl, inboundText, newTestSigningSecret, parseAddress, parseReceivedEmail, parseReceivedEvent, replySubject, sendEmailReply,
  stripQuoted, svixSignature, testResendAccount, verifySvixSignature,
} from "@/lib/channels/email";

describe("Svix signature (Resend webhooks)", () => {
  const secret = newTestSigningSecret();
  const body = '{"type":"email.received"}';
  const now = Date.now();
  const ts = String(Math.floor(now / 1000));
  it("accepts the right signature (also among several), rejects tampering, other secrets and stale timestamps", () => {
    const sig = svixSignature(body, "msg_1", ts, secret);
    expect(verifySvixSignature(body, { id: "msg_1", timestamp: ts, signature: sig }, secret, now)).toBe(true);
    expect(verifySvixSignature(body, { id: "msg_1", timestamp: ts, signature: `v1,AAAA ${sig}` }, secret, now)).toBe(true);
    expect(verifySvixSignature(`${body} `, { id: "msg_1", timestamp: ts, signature: sig }, secret, now)).toBe(false);
    expect(verifySvixSignature(body, { id: "msg_2", timestamp: ts, signature: sig }, secret, now)).toBe(false);
    expect(verifySvixSignature(body, { id: "msg_1", timestamp: ts, signature: sig }, newTestSigningSecret(), now)).toBe(false);
    expect(verifySvixSignature(body, { id: "msg_1", timestamp: ts, signature: sig }, secret, now + 6 * 60_000)).toBe(false);
    expect(verifySvixSignature(body, { id: null, timestamp: ts, signature: sig }, secret, now)).toBe(false);
    expect(verifySvixSignature(body, { id: "msg_1", timestamp: ts, signature: sig.replace("v1,", "v2,") }, secret, now)).toBe(false);
  });
});

describe("parsing and loop guards", () => {
  it("reads the received event (metadata only) and the full e-mail", () => {
    expect(parseReceivedEvent({ type: "email.sent", data: {} })).toBeNull();
    expect(parseReceivedEvent({ type: "email.received", data: { email_id: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c", from: "Ana <ANA@x.test>", to: ["Soporte@Marca.test"], subject: "Factura", message_id: "<a@x>" } }))
      .toEqual({ emailId: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c", from: "ana@x.test", to: ["soporte@marca.test"], subject: "Factura", messageId: "<a@x>" });
    expect(parseAddress('"Ana Pérez" <ana@x.test>')).toEqual({ address: "ana@x.test", name: "Ana Pérez" });
    const mail = parseReceivedEmail({
      from: "ana@x.test", to: ["soporte@marca.test"], subject: "Re: Factura", message_id: "<b@x>",
      headers: { from: "Ana Pérez <ana@x.test>", references: "<a@x>" },
      text: "Sí, es el pedido 4821.\n\nEl lun, 2 dic 2026 a las 10:00, Soporte escribió:\n> ¿Me compartes tu número de pedido?",
    })!;
    expect(mail).toMatchObject({ from: "ana@x.test", fromName: "Ana Pérez", text: "Sí, es el pedido 4821.", references: "<a@x>", automated: false });
    expect(inboundText(mail)).toBe("Sí, es el pedido 4821.");
    expect(inboundText({ subject: "Factura del pedido", text: "¿Me la reenvían?" })).toBe("Factura del pedido\n\n¿Me la reenvían?");
  });
  it("flags auto-replies, bounces and lists; strips quoted history and signatures", () => {
    const base = { from: "ana@x.test", to: ["s@m.test"], subject: "x", text: "hola" };
    expect(parseReceivedEmail({ ...base, headers: { "Auto-Submitted": "auto-replied" } })!.automated).toBe(true);
    expect(parseReceivedEmail({ ...base, headers: { Precedence: "bulk" } })!.automated).toBe(true);
    expect(parseReceivedEmail({ ...base, headers: { "List-Id": "<n.x>" } })!.automated).toBe(true);
    expect(parseReceivedEmail({ ...base, from: "mailer-daemon@x.test", headers: {} })!.automated).toBe(true);
    expect(parseReceivedEmail({ ...base, headers: { "Auto-Submitted": "no" } })!.automated).toBe(false);
    expect(stripQuoted("Gracias\n-- \nAna\nTel 555")).toBe("Gracias");
    expect(stripQuoted("Listo\n\nOn Mon, Dec 2, 2026 at 10:00 AM Soporte wrote:\n> hola")).toBe("Listo");
    expect(stripQuoted("Va\n\n-----Mensaje original-----\nDe: x")).toBe("Va");
    expect(replySubject("Factura")).toBe("Re: Factura");
    expect(replySubject("RE: Factura")).toBe("RE: Factura");
  });
});

describe("Resend API calls (fetch mocked)", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("connect test: key + the address's domain must be in the account; a sending-only key is accepted", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ data: [{ name: "marca.test", status: "verified" }] }), { status: 200 }));
    expect(await testResendAccount("re_123456789012", "soporte@marca.test", f as never)).toEqual({ ok: true, domainChecked: true });
    expect(await testResendAccount("re_123456789012", "soporte@otra.test", f as never)).toEqual({ ok: false, error: "domain" });
    const restricted = vi.fn(async () => new Response("{}", { status: 403 }));
    expect(await testResendAccount("re_123456789012", "soporte@otra.test", restricted as never)).toEqual({ ok: true, domainChecked: false });
    const bad = vi.fn(async () => new Response("{}", { status: 401 }));
    expect(await testResendAccount("re_123456789012", "soporte@marca.test", bad as never)).toEqual({ ok: false, error: "token" });
  });
  it("reply: plain text from the brand, threaded with In-Reply-To / References", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('{"id":"e1"}', { status: 200 }); });
    const r = await sendEmailReply({ apiKey: "re_k", from: "soporte@marca.test", fromName: "Mi <Marca>", to: "ana@x.test", text: "Claro", thread: { subject: "Factura", messageId: "<b@x>", references: "<a@x>" } }, f as never);
    expect(r).toEqual({ ok: true });
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer re_k");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      from: "Mi Marca <soporte@marca.test>", to: ["ana@x.test"], subject: "Re: Factura", text: "Claro",
      headers: { "In-Reply-To": "<b@x>", References: "<a@x> <b@x>" },
    });
  });
  it("helpers: webhook URL", () => {
    expect(emailWebhookUrl("https://app.example/", "abc-123")).toBe("https://app.example/api/webhooks/email/abc-123");
    expect(emailWebhookUrl("https://app.example", null)).toBe("");
  });
});

// ---------------------------------------------------------------- webhook end to end
interface Biz { tenant: TestTenant; address: string; apiKey: string; secret: string; webhookId: string }
let seq = 0;
async function connect(name: string): Promise<Biz> {
  const tenant = await newTenant(name);
  await seedContext(tenant.tenantId);
  const address = `soporte${++seq}@${name.toLowerCase()}.test`;
  const apiKey = `re_${name}key${seq}abcdef`;
  const secret = newTestSigningSecret();
  await saveChannelForTest(tenant.tenantId, "email", {
    status: "connected", secrets: { apiKey, address, signingSecret: secret },
    publicInfo: { externalId: address, displayName: address, webhook: "pending" },
  });
  const webhookId = (await getData().channels.get(tenant.tenantId, "email")).webhookId!;
  return { tenant, address, apiKey, secret, webhookId };
}

let n = 0;
type Mail = { from: string; to: string; subject?: string; text?: string; headers?: Record<string, string> };
function stubResend(mails: Map<string, Mail>) {
  const sent: { auth: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    const url = String(input);
    const auth = String((init.headers as Record<string, string>).authorization ?? "");
    const m = /^https:\/\/api\.resend\.com\/emails\/receiving\/([^/?]+)$/.exec(url);
    if (m) {
      const mail = mails.get(m[1]);
      if (!mail) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ id: m[1], from: mail.from, to: [mail.to], subject: mail.subject ?? "Garantía", text: mail.text ?? "cuanto dura la garantia", message_id: `<${m[1]}@x.test>`, headers: { from: mail.from, ...(mail.headers ?? {}) } }), { status: 200 });
    }
    if (url === "https://api.resend.com/emails" && init.method === "POST") {
      sent.push({ auth, body: JSON.parse(String(init.body)) });
      return new Response('{"id":"out"}', { status: 200 });
    }
    throw new Error(`unexpected network call in test: ${url}`);
  }));
  return sent;
}
async function deliver(b: Biz, to: string, mails: Map<string, Mail>, mail: Mail, secret = b.secret) {
  const emailId = `0000000${++n}-aaaa-4bbb-8ccc-${String(n).padStart(12, "0")}`;
  mails.set(emailId, mail);
  const raw = JSON.stringify({ type: "email.received", created_at: new Date().toISOString(), data: { email_id: emailId, from: mail.from, to: [to], subject: mail.subject ?? "Garantía", message_id: `<${emailId}@x.test>` } });
  const id = `msg_${n}`, ts = String(Math.floor(Date.now() / 1000));
  const res = await POST(new Request(`https://inbox.test/api/webhooks/email/${b.webhookId}`, {
    method: "POST", headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": ts, "svix-signature": svixSignature(raw, id, ts, secret) }, body: raw,
  }), { params: Promise.resolve({ webhookId: b.webhookId }) });
  await flushAfter();
  return res;
}
const emailConvs = async (t: TestTenant) => (await getData().conversations.list(t.tenantId)).filter((c) => c.channel === "email");

describe("e-mail webhook end to end", () => {
  let A: Biz, B: Biz;
  beforeEach(async () => { A = await connect("MarcaA"); B = await connect("MarcaB"); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("a signed e-mail to the support address becomes a conversation and gets a threaded reply from the brand", async () => {
    const mails = new Map<string, Mail>();
    const sent = stubResend(mails);
    expect((await deliver(A, A.address, mails, { from: "Ana Pérez <ana@cliente.test>", to: A.address })).status).toBe(200);
    const convs = await emailConvs(A.tenant);
    expect(convs).toHaveLength(1);
    expect(convs[0].externalId).toBe("ana@cliente.test");
    expect(sent).toHaveLength(1);
    expect(sent[0].auth).toBe(`Bearer ${A.apiKey}`);
    expect(sent[0].body).toMatchObject({ to: ["ana@cliente.test"], subject: "Re: Garantía", headers: { "In-Reply-To": expect.stringMatching(/@x\.test>$/) } });
    expect(String(sent[0].body.from)).toContain(`<${A.address}>`);
    expect((await getData().channels.get(A.tenant.tenantId, "email")).publicInfo.webhook).toBe("ok");
  });

  it("auto-replies and mail from the support address itself are never answered", async () => {
    const mails = new Map<string, Mail>();
    const sent = stubResend(mails);
    await deliver(A, A.address, mails, { from: "ana@cliente.test", to: A.address, headers: { "auto-submitted": "auto-replied" } });
    await deliver(A, A.address, mails, { from: A.address, to: A.address });
    expect(await emailConvs(A.tenant)).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("cross-tenant: B's signing secret cannot post into A, and mail for B's address on A's webhook is ignored", async () => {
    const mails = new Map<string, Mail>();
    const sent = stubResend(mails);
    expect((await deliver(A, A.address, mails, { from: "ana@cliente.test", to: A.address }, B.secret)).status).toBe(403);
    expect((await deliver(A, B.address, mails, { from: "ana@cliente.test", to: B.address })).status).toBe(200);
    expect(await emailConvs(A.tenant)).toHaveLength(0);
    expect(await emailConvs(B.tenant)).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("unknown or disconnected webhook ids are refused", async () => {
    const mails = new Map<string, Mail>();
    stubResend(mails);
    await getData().channels.save(A.tenant.tenantId, "email", { status: "disconnected", publicInfo: {} });
    expect((await deliver(A, A.address, mails, { from: "ana@cliente.test", to: A.address })).status).toBe(403);
  });
});
