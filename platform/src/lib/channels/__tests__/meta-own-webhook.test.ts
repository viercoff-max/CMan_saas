// Instagram and Messenger with the business's OWN Meta app: /api/webhooks/<channel>/<webhookId> (real handlers) ->
// handshake with the tenant's verify token, HMAC with the tenant's App Secret -> engine -> sendToCustomer -> Graph
// (fetch mocked). Includes the cross-tenant negative cases (another tenant's secret, token or account id).
import "@/e2e/setup";
import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("@/e2e/mocks")).headersMock());
vi.mock("next/cache", async () => (await import("@/e2e/mocks")).cacheMock());
vi.mock("next/server", async (orig) => (await import("@/e2e/mocks")).serverMock(await orig()));

import * as IG from "@/app/api/webhooks/instagram/[webhookId]/route";
import * as FB from "@/app/api/webhooks/messenger/[webhookId]/route";
import { flushAfter } from "@/e2e/mocks";
import { newTenant, seedContext, type TestTenant } from "@/e2e/helpers";
import { saveChannelForTest } from "@/lib/data/__tests__/fixtures";
import { getData } from "@/lib/data";
import { itemsForAccount, ownMetaWebhookUrl, type OwnMetaChannel } from "@/lib/channels/meta-own";
import { newWhatsAppVerifyToken } from "@/lib/channels/whatsapp-own";

const ROUTES = { instagram: IG, messenger: FB } as const;
interface Biz { tenant: TestTenant; accountId: string; appSecret: string; verifyToken: string; webhookId: string }
let seq = 0;

async function connect(channel: OwnMetaChannel, name: string, own = true): Promise<Biz> {
  const tenant = await newTenant(name);
  await seedContext(tenant.tenantId);
  const accountId = `17${Date.now() % 1_000_000}${++seq}`;
  const appSecret = randomBytes(16).toString("hex");
  const verifyToken = newWhatsAppVerifyToken();
  const idKey = channel === "instagram" ? "igId" : "pageId";
  await saveChannelForTest(tenant.tenantId, channel, {
    status: "connected",
    secrets: { [idKey]: accountId, accessToken: `EAA${name}token`, ...(own ? { appSecret, verifyToken } : {}) },
    publicInfo: { externalId: accountId, displayName: name, mode: own ? "own_app" : "platform", webhook: "pending" },
  });
  const webhookId = (await getData().channels.get(tenant.tenantId, channel)).webhookId!;
  return { tenant, accountId, appSecret, verifyToken, webhookId };
}

type Sent = { url: string; auth: string; body: Record<string, unknown> };
function stubGraph() {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
    if (!/^https:\/\/graph\.facebook\.com\/v\d+\.0\/[^/]+\/messages$/.test(String(input))) throw new Error("unexpected network call in test");
    sent.push({ url: String(input), auth: String((init.headers as Record<string, string>).authorization ?? ""), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ message_id: `m.${sent.length}` }), { status: 200 });
  }));
  return sent;
}

let mid = 0;
const payload = (channel: OwnMetaChannel, accountId: string, text = "cuanto dura la garantia", from = `psid-${++mid}`) => ({
  object: channel === "instagram" ? "instagram" : "page",
  entry: [{ id: accountId, time: Date.now(), messaging: [{ sender: { id: from }, recipient: { id: accountId }, timestamp: Date.now(), message: { mid: `mid.${++mid}`, text } }] }],
});
const sign = (raw: string, secret: string) => `sha256=${createHmac("sha256", secret).update(raw, "utf8").digest("hex")}`;

for (const channel of ["instagram", "messenger"] as const) {
  const R = ROUTES[channel];
  let A: Biz, B: Biz;
  const post = async (webhookId: string, body: unknown, signature: string | null, raw = JSON.stringify(body)) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (signature !== null) headers["x-hub-signature-256"] = signature;
    const res = await R.POST(new Request(`https://inbox.test/api/webhooks/${channel}/${webhookId}`, { method: "POST", headers, body: raw }), { params: Promise.resolve({ webhookId }) });
    await flushAfter();
    return res;
  };
  const handshake = (webhookId: string, token: string) => R.GET(
    new Request(`https://inbox.test/api/webhooks/${channel}/${webhookId}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=4242`),
    { params: Promise.resolve({ webhookId }) },
  );
  const convs = async (t: TestTenant) => (await getData().conversations.list(t.tenantId)).filter((c) => c.channel === channel);

  describe(`${channel} own-app webhook`, () => {
    beforeEach(async () => { A = await connect(channel, "TiendaA"); B = await connect(channel, "TiendaB"); });
    afterEach(() => { vi.unstubAllGlobals(); });

    it("handshake: only the tenant's verify token echoes the challenge and marks the webhook verified", async () => {
      expect((await handshake(A.webhookId, "wrong")).status).toBe(403);
      expect((await handshake(A.webhookId, B.verifyToken)).status).toBe(403); // cross-tenant token
      const ok = await handshake(A.webhookId, A.verifyToken);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("4242");
      expect((await getData().channels.get(A.tenant.tenantId, channel)).publicInfo.webhook).toBe("ok");
      const P = await connect(channel, "Plataforma", false);
      expect((await handshake(P.webhookId, "anything")).status).toBe(403); // platform-app connection: not this route
    });

    it("a message signed with the tenant's App Secret is answered with the tenant's token", async () => {
      const sent = stubGraph();
      const body = payload(channel, A.accountId);
      const raw = JSON.stringify(body);
      expect((await post(A.webhookId, body, sign(raw, A.appSecret), raw)).status).toBe(200);
      expect(await convs(A.tenant)).toHaveLength(1);
      expect(sent).toHaveLength(1);
      expect(sent[0].auth).toBe("Bearer EAATiendaAtoken");
      expect(sent[0].url).toContain(channel === "messenger" ? `/${A.accountId}/messages` : "/me/messages");
      expect(sent[0].body).toMatchObject({ messaging_type: "RESPONSE", message: { text: expect.any(String) } });
    });

    it("missing, wrong or non-raw signature: 403 and nothing stored", async () => {
      const sent = stubGraph();
      const body = payload(channel, A.accountId);
      expect((await post(A.webhookId, body, null)).status).toBe(403);
      expect((await post(A.webhookId, body, sign(JSON.stringify(body), "0".repeat(32)))).status).toBe(403);
      expect((await post(A.webhookId, body, sign(`${JSON.stringify(body)} `, A.appSecret))).status).toBe(403);
      expect(await convs(A.tenant)).toHaveLength(0);
      expect(sent).toHaveLength(0);
    });

    it("cross-tenant: B's secret cannot post into A, and A's signed payload for B's account is ignored", async () => {
      const sent = stubGraph();
      const forA = payload(channel, A.accountId);
      const rawA = JSON.stringify(forA);
      expect((await post(A.webhookId, forA, sign(rawA, B.appSecret), rawA)).status).toBe(403);
      const forB = payload(channel, B.accountId);
      const rawB = JSON.stringify(forB);
      expect((await post(A.webhookId, forB, sign(rawB, A.appSecret), rawB)).status).toBe(200);
      expect(await convs(A.tenant)).toHaveLength(0);
      expect(await convs(B.tenant)).toHaveLength(0);
      expect(sent).toHaveLength(0);
    });
  });
}

describe("meta-own helpers", () => {
  it("only the tenant's account (Instagram may name it in recipient.id)", () => {
    const items = [
      { channel: "instagram" as const, accountId: "page-1", altAccountIds: ["ig-1"], externalId: "u", customerName: "", text: "hola" },
      { channel: "instagram" as const, accountId: "ig-2", externalId: "u", customerName: "", text: "hola" },
      { channel: "messenger" as const, accountId: "ig-1", externalId: "u", customerName: "", text: "hola" },
    ];
    expect(itemsForAccount("instagram", items, "ig-1")).toHaveLength(1);
    expect(itemsForAccount("messenger", items, "ig-1")).toHaveLength(1);
    expect(itemsForAccount("instagram", items, "nobody")).toHaveLength(0);
  });
  it("webhook URL per channel", () => {
    expect(ownMetaWebhookUrl("https://app.example/", "instagram", "abc-123")).toBe("https://app.example/api/webhooks/instagram/abc-123");
    expect(ownMetaWebhookUrl("https://app.example", "messenger", null)).toBe("");
  });
});
