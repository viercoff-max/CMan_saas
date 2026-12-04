// The DataStore CONTRACT: one set of behavioural assertions every backend must pass. Not a test file itself
// (no .test.ts suffix): it is run by
//   * tenant-isolation.test.ts          -> SQLite (every `npm test`)
//   * supabase-backend.test.ts          -> Supabase store on the in-memory query-builder fake (every `npm test`)
//   * supabase-contract-live.test.ts    -> Supabase store on a REAL project (RUN_LIVE=1 only; excluded by *-live)
// Part 1 is the cross-tenant negative test (AGENTS.md): tenant B's rows are created first; every sub-repo method
// that takes tenantId is then called AS TENANT A with B's ids / keys, and must neither return B's data nor change it.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { DataConflictError, DataValidationError } from "../errors";
import { SUPABASE_FREE_TOKEN_CAP, TENANT_DEFAULTS } from "../rules";
import { AUDIT_GLOBAL_TENANT, type DataStore, type SecretKind } from "../types";

export interface ContractTarget {
  name: string;
  store: () => DataStore;
  /** The stored secret exactly as persisted (ciphertext), to prove nothing is stored in plain text. */
  rawSecret: (tenantId: string, kind: SecretKind, key: string) => Promise<string | null>;
  /** Adds a team member to a tenant (returns its user id), or undefined when the target cannot create users. */
  addMember?: (tenantId: string, email: string, name: string) => Promise<string>;
  /** Creates two members of `tenantId` and makes ONLY the first a platform admin (undefined: checks skipped). */
  makePlatformAdmin?: (tenantId: string) => Promise<{ admin: string; other: string }>;
  /** Platform action (SQL today): sets tenants.status. */
  setTenantStatus: (tenantId: string, status: "active" | "suspended" | "deleted") => Promise<void>;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const PURGE_NOOP = { cutoff: "2999-01-01T00:00:00.000Z", maskCutoff: "2999-01-01T00:00:00.000Z", maskedBody: "[masked]" };
/** Valid as a SQLite tenant id AND as a Supabase tenant slug. */
export const tenantKey = (p: string) => `${p}-${randomUUID()}`;
const OLD = "2000-01-01T00:00:00.000Z";
const TAX = { rfc: "XAXX010101000", legalName: "Negocio Ejemplo SA de CV", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "facturas@example.test" };
/** A unique Stripe-shaped id (cus_..., sub_..., price_...). */
const sid = (p: string) => `${p}_${randomUUID().replace(/-/g, "")}`;

export function defineDataStoreContract(t: ContractTarget): void {
  describe(`DataStore contract [${t.name}]`, () => {
    let data: DataStore;
    // Contract tenants get some UIA so the token budget is what these tests measure (a tenant with 0 UIA has no AI).
    const newTenant = async (p: string, name = p) => {
      const id = await data.tenants.ensure(tenantKey(p), name);
      await data.platform.updateTenant(id, { aiMonthlyUia: 1_000 });
      return id;
    };
    // Default monthly AI cap of a new tenant: Supabase self-serve 300k (M3 migration), SQLite on-prem 2M.
    const CAP = () => (data.backend === "supabase" ? SUPABASE_FREE_TOKEN_CAP : TENANT_DEFAULTS.aiMonthlyTokenCap);
    beforeEach(() => { data = t.store(); });

    // ------------------------------------------------------------------ part 1: tenant isolation
    describe("tenant isolation", () => {
      let A: string, B: string;
      let bConv: string, bMsg: string, bSource: string;
      let bCustomer = "", bSub = "", bPrice = "";

      beforeEach(async () => {
        A = await newTenant("ta", "Tenant A");
        B = await newTenant("tb", "Tenant B");
        if (t.addMember) await t.addMember(B, `b-${randomUUID()}@example.test`, "B admin");

        await data.settings.save(B, { agentName: "Bot B", handoffEmail: "ops@b.test", toneLevel: 5 });
        await data.settings.markToneSaved(B, "user-b");
        await data.brand.save(B, { displayName: "Brand B", primaryColor: "#112233" });
        await data.sections.saveContent(B, "warranty", "Garantía secreta de B");
        const src = await data.sources.create(B, { kind: "link", title: "Fuente B", url: "https://b.example/x" });
        bSource = src.id;
        await data.sources.updateStatus(B, bSource, "indexed", undefined, "texto de B");
        await data.sections.setFile(B, "faq", bSource);
        await data.sections.setMode(B, "faq", "file");
        await data.sections.link(B, "products", bSource);
        await data.chunks.replace(B, { sourceId: bSource }, [{ title: "B", text: "chunk de B" }]);
        await data.chunks.replaceSection(B, "warranty", [{ sourceId: null, title: "Garantía", text: "garantía de B" }]);
        const conv = await data.conversations.getOrCreate(B, "whatsapp", "5215500000000", "Cliente B");
        bConv = conv.id;
        await data.conversations.setStatus(B, bConv, "needs_human", "safety");
        await data.conversations.setState(B, bConv, { misses: 3, offer: { reason: "no_answer" } });
        const msg = await data.messages.add(B, bConv, { direction: "in", sender: "customer", body: "hola soy B", providerMessageId: "wamid.B1" });
        bMsg = msg.id;
        await data.addons.save(B, "shopify", { status: "connected", publicInfo: { shop: "b.myshopify.com" } });
        await data.secrets.set(B, "addon", "shopify", { shop: "b.myshopify.com", accessToken: "shpat_B" });
        await data.channels.save(B, "whatsapp", { status: "connected", publicInfo: { externalId: `phone-${B}` } });
        await data.secrets.set(B, "channel", "whatsapp", { accessToken: "EAAG-B" });
        await data.audit.log(B, "user-b", "test.action", "detail-b");
        await data.usage.record(B, { inputTokens: 100, outputTokens: 50, model: "claude-haiku-5-5", cacheReadTokens: 30 });
        await data.limiter.recordLookupFailure(B, "order-hash-b", "email-hash-b", Date.now(), 0);
        bCustomer = sid("cus_B"); bSub = sid("sub_B"); bPrice = sid("price_B");
        await data.billing.ensureCustomer(B, bCustomer);
        await data.billing.save(B, { stripeSubscriptionId: bSub, plan: "business", status: "active", priceId: bPrice, amount: 49900, currency: "mxn", cancelAtPeriodEnd: false });
        await data.billing.createOffer(B, { amount: 49900, currency: "mxn", stripePriceId: bPrice, createdBy: "platform-admin" });
        await data.billing.saveTaxInfo(B, TAX);
      });

      it("A cannot read B: settings / brand / members", async () => {
        expect((await data.settings.get(A)).agentName).not.toBe("Bot B");
        expect(await data.settings.isToneSaved(A)).toBe(false);
        expect((await data.brand.get(A)).displayName).toBe("Tenant A");
        expect((await data.brand.get(A)).primaryColor).toBe("#D11C7F");
        expect(await data.members.list(A)).toEqual([]);
        if (t.addMember) expect((await data.members.list(B)).map((m) => m.tenantId)).toEqual([B]);
      });

      it("A cannot read B: knowledge", async () => {
        expect((await data.sections.list(A)).every((s) => s.content === "")).toBe(true);
        expect(await data.sections.getRow(A, "warranty")).toBeNull();
        expect((await data.sections.listRows(A)).every((r) => r.fileSourceId === null && r.mode === "text")).toBe(true);
        expect(await data.sections.listLinks(A)).toEqual([]);
        expect(await data.sections.sectionsForSource(A, bSource)).toEqual([]);
        expect(await data.sources.list(A)).toEqual([]);
        expect(await data.sources.get(A, bSource)).toBeNull();
        expect(await data.sources.getText(A, bSource)).toBeNull();
        expect(await data.sources.exists(A, bSource)).toBe(false);
        expect(await data.chunks.list(A)).toEqual([]);
      });

      it("A cannot read B: inbox", async () => {
        expect(await data.conversations.get(A, bConv)).toBeNull();
        expect(await data.conversations.list(A)).toEqual([]);
        expect(await data.conversations.findIdByExternal(A, "whatsapp", "5215500000000")).toBeNull();
        expect(await data.conversations.listIdsByExternalPrefix(A, "521")).toEqual([]);
        expect(await data.conversations.countByStatus(A)).toEqual({ bot: 0, needs_human: 0, human: 0, pending: 0, waiting_customer: 0, resolved: 0 });
        expect(await data.messages.list(A, bConv)).toEqual([]);
        expect(await data.messages.recent(A, bConv, 10)).toEqual([]);
        expect((await data.messages.latest(A, [bConv])).size).toBe(0);
        expect(await data.messages.lastInboundAt(A, bConv)).toBeNull();
        expect(await data.messages.hasProviderMessage(A, bConv, "wamid.B1")).toBe(false);
        // Same external id under tenant A is a NEW conversation, never B's.
        const mine = await data.conversations.getOrCreate(A, "whatsapp", "5215500000000");
        expect(mine.id).not.toBe(bConv);
        expect(mine.tenantId).toBe(A);
      });

      it("A cannot read B: add-ons, channels and secrets", async () => {
        expect((await data.addons.get(A, "shopify")).status).toBe("disconnected");
        expect((await data.channels.get(A, "whatsapp")).status).toBe("disconnected");
        expect(await data.secrets.get(A, "addon", "shopify")).toBeNull();
        expect(await data.secrets.get(A, "channel", "whatsapp")).toBeNull();
      });

      it("A cannot read B: audit, usage, limiter, retention lookups", async () => {
        expect(await data.audit.find(A, { action: "test.action" })).toBeNull();
        expect(await data.audit.list(A)).toEqual([]);
        expect((await data.usage.get(A)).inputTokens).toBe(0);
        expect(await data.usage.remaining(A)).toBe(CAP()); // B's 150 tokens never count against A's budget
        expect(await data.usage.remaining(B)).toBe(CAP() - 150);
        // Per model (phase A): A sees none of B's model rows, in the tenant repo or in the platform read filtered to A.
        expect(await data.usage.byModel(A)).toEqual([]);
        expect(await data.usage.byModel(B)).toEqual([{ model: "claude-haiku-5-5", requests: 1, inputTokens: 70, cacheWriteTokens: 0, cacheReadTokens: 30, outputTokens: 50 }]);
        const aMonth = (await data.platform.aiUsage({ tenantId: A, months: 1 }))[0];
        expect(aMonth.models).toEqual([]);
        expect(aMonth.total).toEqual({ requests: 0, inputTokens: 0, outputTokens: 0 });
        expect((await data.platform.aiUsage({ tenantId: B, months: 1 }))[0].models).toEqual([expect.objectContaining({ model: "claude-haiku-5-5", inputTokens: 70, cacheReadTokens: 30 })]);
        expect(await data.limiter.countLookupFailures(A, 0)).toBe(0);
        expect(await data.limiter.countLookupFailures(A, 0, { orderHash: "order-hash-b" })).toBe(0);
        expect(await data.retention.findCustomerConversations(A, "whatsapp", "5215500000000")).toEqual([]);
        expect(await data.retention.exportMessages(A, bConv)).toEqual([]);
      });

      it("A cannot change B: writes with B's ids / keys leave B untouched", async () => {
        await data.settings.save(A, { agentName: "Bot A" });
        await data.brand.save(A, { displayName: "Brand A" });
        await data.sections.saveContent(A, "warranty", "texto de A");
        await data.sections.setMode(A, "faq", "text");
        await data.sections.setFile(A, "faq", null);
        expect(await data.sections.link(A, "extra", bSource)).toBe(false); // cross-tenant source id refused
        await data.sections.unlink(A, "products", bSource);
        expect(await data.sections.removeSourceReferences(A, bSource)).toEqual([]);
        await data.sources.updateStatus(A, bSource, "error", "hacked", "texto de A");
        await data.sources.delete(A, bSource);
        await data.chunks.replace(A, { sourceId: bSource }, []);
        await data.chunks.replaceSection(A, "warranty", []);
        await data.chunks.deleteGeneralForSource(A, bSource);
        await data.conversations.setStatus(A, bConv, "resolved", "x");
        await data.conversations.setState(A, bConv, {});
        await data.conversations.markRead(A, bConv);
        await data.conversations.resetForBot(A, bConv);
        await data.conversations.setTimestamps(A, bConv, { unread: 99, lastMessageAt: OLD });
        expect(await data.conversations.delete(A, bConv)).toEqual({ conversations: 0, messages: 0 });
        await data.messages.setCreatedAt(A, bMsg, OLD);
        await data.addons.save(A, "shopify", { status: "disconnected" });
        await data.secrets.clear(A, "addon", "shopify");
        await data.secrets.clear(A, "channel", "whatsapp");
        await data.channels.save(A, "whatsapp", { status: "disconnected", publicInfo: {} });
        expect(await data.audit.deleteByActor(A, "user-b")).toBe(0);
        expect(await data.retention.deleteConversations(A, [bConv])).toEqual({ conversations: 0, messages: 0 });
        expect(await data.retention.purgeTenant(A, PURGE_NOOP)).toMatchObject({ messagesDeleted: 0, conversationsDeleted: 0, messagesMasked: 0 });

        // B is exactly as before.
        expect((await data.settings.get(B)).agentName).toBe("Bot B");
        expect(await data.settings.isToneSaved(B)).toBe(true);
        expect((await data.brand.get(B)).displayName).toBe("Brand B");
        expect((await data.sections.getRow(B, "warranty"))?.content).toBe("Garantía secreta de B");
        expect(await data.sections.getRow(B, "faq")).toMatchObject({ mode: "file", fileSourceId: bSource });
        expect(await data.sections.listLinks(B)).toEqual([{ sectionKey: "products", sourceId: bSource }]);
        expect(await data.sources.getText(B, bSource)).toMatchObject({ status: "indexed", error: null, text: "texto de B" });
        const chunks = await data.chunks.list(B);
        expect(chunks.map((c) => c.text).sort()).toEqual(["chunk de B", "garantía de B"]);
        const conv = await data.conversations.get(B, bConv);
        expect(conv).toMatchObject({ status: "needs_human", escalationReason: "safety", unread: 1, state: { misses: 3, offer: { reason: "no_answer" } } });
        expect(conv!.lastMessageAt).not.toBe(OLD);
        const msgs = await data.messages.list(B, bConv);
        expect(msgs).toHaveLength(1);
        expect(msgs[0]).toMatchObject({ body: "hola soy B", providerMessageId: "wamid.B1" });
        expect(msgs[0].createdAt).not.toBe(OLD);
        expect((await data.addons.get(B, "shopify")).status).toBe("connected");
        expect(await data.secrets.get(B, "addon", "shopify")).toEqual({ shop: "b.myshopify.com", accessToken: "shpat_B" });
        expect(await data.secrets.get(B, "channel", "whatsapp")).toEqual({ accessToken: "EAAG-B" });
        expect((await data.channels.get(B, "whatsapp")).status).toBe("connected");
        expect(await data.audit.find(B, { action: "test.action" })).toBe("detail-b");
        expect((await data.usage.get(B)).inputTokens).toBe(100);
        expect(await data.limiter.countLookupFailures(B, 0)).toBe(1);
      });

      it("A cannot read or change B: billing, offers and fiscal data", async () => {
        expect(await data.billing.get(A)).toBeNull();
        expect(await data.billing.openOffer(A)).toBeNull();
        expect(await data.billing.getTaxInfo(A)).toBeNull();
        expect(await data.billing.hasOfferPrice(A, bPrice)).toBe(false);
        // A writes with B's ids: nothing is found, nothing changes.
        expect(await data.billing.save(A, { status: "canceled", plan: null })).toBeNull(); // A has no billing row
        expect(await data.billing.acceptOffer(A, bPrice)).toBe(false);
        expect(await data.billing.cancelOffer(A)).toBeNull();
        expect(await data.billing.deleteTaxInfo(A)).toBe(false);
        // B's Stripe customer / subscription cannot be claimed by A.
        await expect(data.billing.ensureCustomer(A, bCustomer)).rejects.toBeInstanceOf(DataConflictError);
        const aCustomer = sid("cus_A");
        await data.billing.ensureCustomer(A, aCustomer);
        await expect(data.billing.save(A, { stripeSubscriptionId: bSub })).rejects.toBeInstanceOf(DataConflictError);
        // The customer id maps to ITS tenant only.
        expect(await data.billing.findTenantByCustomer(bCustomer)).toBe(B);
        expect(await data.billing.findTenantByCustomer(aCustomer)).toBe(A);
        expect(await data.billing.findTenantByCustomer(sid("cus_none"))).toBeNull();
        // B is exactly as before.
        expect(await data.billing.get(B)).toMatchObject({ stripeCustomerId: bCustomer, stripeSubscriptionId: bSub, plan: "business", status: "active", priceId: bPrice, amount: 49900 });
        expect(await data.billing.openOffer(B)).toMatchObject({ stripePriceId: bPrice, status: "open", amount: 49900 });
        expect(await data.billing.getTaxInfo(B)).toMatchObject({ rfc: TAX.rfc, legalName: TAX.legalName });
      });

      it("A's usage/limiter writes never count for B", async () => {
        await data.usage.record(A, { inputTokens: 7, outputTokens: 3 });
        await data.limiter.recordLookupFailure(A, "order-hash-b", "email-hash-b", Date.now(), 0);
        expect(await data.limiter.recordInbound(A, bConv, Date.now(), 0, 0)).toBe(1);
        expect(await data.limiter.recordInbound(B, bConv, Date.now(), 0, 0)).toBe(1);
        expect((await data.usage.get(B)).inputTokens).toBe(100);
        expect(await data.limiter.countLookupFailures(B, 0, { orderHash: "order-hash-b" })).toBe(1);
      });

      it("cross-tenant lookups are explicit and exact", async () => {
        expect(await data.channels.findTenantByExternalId("whatsapp", `phone-${B}`)).toBe(B);
        expect(await data.channels.findTenantByExternalId("whatsapp", `phone-${A}`)).toBeNull();
        // Webhook routing ids: B's id routes to B only; A has no row (null) and never sees B's id.
        const bHook = (await data.channels.get(B, "whatsapp")).webhookId;
        expect(bHook).toMatch(UUID_RE);
        expect(await data.channels.findByWebhookId("whatsapp", bHook!)).toEqual({ tenantId: B, channel: "whatsapp" });
        expect((await data.channels.get(A, "whatsapp")).webhookId).toBeNull();
        expect((await data.tenants.get(A))?.id).toBe(A);
        expect((await data.tenants.get(B))?.name).toBe("Tenant B");
        expect((await data.retention.tenantIds())).toEqual(expect.arrayContaining([A, B]));
      });
    });

    // ------------------------------------------------------------------ part 2: behaviour
    describe("secrets", () => {
      it("are never part of addon / channel reads and survive status changes until cleared", async () => {
        const T = await newTenant("sec");
        await data.secrets.set(T, "addon", "shopify", { shop: "s.myshopify.com", accessToken: "shpat_secret" });
        await data.addons.save(T, "shopify", { status: "connected", publicInfo: { shop: "s.myshopify.com" } });
        const addon = await data.addons.get(T, "shopify");
        expect(addon.status).toBe("connected");
        expect(addon.connectedAt).toBeTruthy();
        expect(JSON.stringify(addon)).not.toContain("shpat_secret");
        await data.addons.save(T, "shopify", { status: "connected", publicInfo: { shop: "s.myshopify.com", name: "S" } });
        expect(await data.secrets.get(T, "addon", "shopify")).toMatchObject({ accessToken: "shpat_secret" });
        await data.addons.save(T, "shopify", { status: "disconnected" });
        expect(await data.secrets.get(T, "addon", "shopify")).toBeNull();

        await data.channels.save(T, "telegram", { status: "connected", publicInfo: { externalId: `bot-${T}` } });
        await data.secrets.set(T, "channel", "telegram", { botToken: "123:ABC" });
        const ch = await data.channels.get(T, "telegram");
        expect(ch).toEqual({ channel: "telegram", status: "connected", publicInfo: { externalId: `bot-${T}` }, webhookId: expect.stringMatching(UUID_RE) });
        expect(JSON.stringify(ch)).not.toContain("123:ABC");
        await data.channels.save(T, "telegram", { status: "disconnected", publicInfo: {} });
        expect(await data.secrets.get(T, "channel", "telegram")).toEqual({ botToken: "123:ABC" }); // channels keep them...
        await data.secrets.clear(T, "channel", "telegram"); // ...until explicitly cleared
        expect(await data.secrets.get(T, "channel", "telegram")).toBeNull();
      });

      it("are stored encrypted (no plain token persisted)", async () => {
        const T = await newTenant("enc");
        await data.secrets.set(T, "channel", "whatsapp", { accessToken: "EAAG-plain-check" });
        const raw = await t.rawSecret(T, "channel", "whatsapp");
        expect(raw).toBeTruthy();
        expect(raw).not.toContain("EAAG-plain-check");
      });
    });

    describe("channels", () => {
      it("one external account belongs to one tenant: DataConflictError, and routing finds the owner", async () => {
        const a = await newTenant("cha"), b = await newTenant("chb"); const ext = `page-${randomUUID()}`;
        await data.channels.save(a, "messenger", { status: "connected", publicInfo: { externalId: ext } });
        await expect(data.channels.save(b, "messenger", { status: "connected", publicInfo: { externalId: ext } })).rejects.toBeInstanceOf(DataConflictError);
        expect(await data.channels.findTenantByExternalId("messenger", ext)).toBe(a);
        expect((await data.channels.get(b, "messenger")).status).toBe("disconnected");
        // Once A disconnects, B may connect the same account.
        await data.channels.save(a, "messenger", { status: "disconnected", publicInfo: { externalId: ext } });
        await data.channels.save(b, "messenger", { status: "connected", publicInfo: { externalId: ext } });
        expect(await data.channels.findTenantByExternalId("messenger", ext)).toBe(b);
      });
    });

    describe("e-mail channel and webhook routing", () => {
      it("one support address belongs to one tenant; webhook ids route only to the e-mail row of that tenant", async () => {
        const a = await newTenant("ema"), b = await newTenant("emb"); const addr = `soporte-${randomUUID().slice(0, 8)}@example.test`;
        await data.channels.save(a, "email", { status: "connected", publicInfo: { externalId: addr } });
        await expect(data.channels.save(b, "email", { status: "connected", publicInfo: { externalId: addr } })).rejects.toBeInstanceOf(DataConflictError);
        expect(await data.channels.findTenantByExternalId("email", addr)).toBe(a);
        const hook = (await data.channels.get(a, "email")).webhookId!;
        expect(await data.channels.findByWebhookId("email", hook)).toEqual({ tenantId: a, channel: "email" });
        expect(await data.channels.findByWebhookId("instagram", hook)).toBeNull(); // another channel's route never matches
        expect((await data.channels.get(b, "email")).status).toBe("disconnected");
        const conv = await data.conversations.getOrCreate(a, "email", "cliente@example.test", "Cliente");
        expect(conv.channel).toBe("email");
        expect(await data.conversations.get(b, conv.id)).toBeNull(); // B never sees A's e-mail conversation
      });
    });

    describe("sales contact requests (platform-level)", () => {
      const lead = (over: Record<string, unknown> = {}) => ({
        name: " Ana Pérez ", company: "Ferretería Norte", email: "ANA@Example.test", phone: "+52 55 1234 5678",
        companySize: "mid" as const, plan: "pro" as const, message: "Queremos atender WhatsApp y correo.", locale: "es" as const, ...over,
      });
      it("lists filtered by plan (and by status) in the query itself, before the row cap; '' = no plan", async () => {
        const biz = await data.salesLeads.create(lead({ email: `biz-${randomUUID()}@example.test`, plan: "business" }));
        const none = await data.salesLeads.create(lead({ email: `none-${randomUUID()}@example.test`, plan: "" }));
        for (let i = 0; i < 3; i++) await data.salesLeads.create(lead({ email: `pro-${i}-${randomUUID()}@example.test`, plan: "pro" })); // newer, other plan
        const onlyBiz = await data.salesLeads.list({ plan: "business", limit: 1 }); // a post-cap filter would lose it
        expect(onlyBiz.map((l) => l.id)).toEqual([biz.id]);
        expect((await data.salesLeads.list({ plan: "" })).every((l) => l.plan === "")).toBe(true);
        expect((await data.salesLeads.list({ plan: "" })).some((l) => l.id === none.id)).toBe(true);
        expect(await data.salesLeads.setStatus(biz.id, "closed")).toBe(true);
        expect((await data.salesLeads.list({ plan: "business", status: "new" })).some((l) => l.id === biz.id)).toBe(false);
        expect((await data.salesLeads.list({ plan: "business", status: "closed" })).some((l) => l.id === biz.id)).toBe(true);
      });

      it("creates, lists newest first, changes status, counts new ones, deletes and purges by date", async () => {
        const first = await data.salesLeads.create(lead());
        expect(first).toMatchObject({ name: "Ana Pérez", email: "ana@example.test", status: "new", companySize: "mid", plan: "pro", locale: "es" });
        // created_at has millisecond precision: two inserts in the same ms tie (then ordered by random id), so let the clock move.
        const t0 = Date.now(); while (Date.now() <= t0 + 1) await new Promise((r) => setTimeout(r, 1));
        const second = await data.salesLeads.create(lead({ name: "Beto", email: "beto@example.test", companySize: "", plan: "" }));
        const ids = (await data.salesLeads.list()).map((l) => l.id);
        expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id));
        const before = await data.salesLeads.countNew();
        expect(await data.salesLeads.setStatus(first.id, "contacted")).toBe(true);
        expect(await data.salesLeads.countNew()).toBe(before - 1);
        expect((await data.salesLeads.list({ status: "contacted" })).some((l) => l.id === first.id)).toBe(true);
        expect(await data.salesLeads.setStatus(first.id, "lost" as never)).toBe(false);
        expect(await data.salesLeads.delete(second.id)).toBe(true);
        expect(await data.salesLeads.delete(second.id)).toBe(false);
        expect(await data.salesLeads.purgeBefore("2000-01-01T00:00:00.000Z")).toBe(0);
        expect(await data.salesLeads.purgeBefore(new Date(Date.now() + 60_000).toISOString())).toBeGreaterThanOrEqual(1);
        expect((await data.salesLeads.list()).some((l) => l.id === first.id)).toBe(false);
      });
      it("validates like the CHECK constraints", async () => {
        await expect(data.salesLeads.create(lead({ name: "" }))).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.salesLeads.create(lead({ email: "no-es-correo" }))).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.salesLeads.create(lead({ message: "x".repeat(2001) }))).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.salesLeads.create(lead({ companySize: "huge" }))).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.salesLeads.create(lead({ plan: "gold" }))).rejects.toBeInstanceOf(DataValidationError);
      });
    });

    describe("mercadopago (subscriptions and UIA pack orders)", () => {
      const pre = () => `pre_${randomUUID().replace(/-/g, "")}`;
      const subIn = (preapprovalId: string, plan: "basic" | "pro" | "business" = "basic") => ({ preapprovalId, plan, amountCents: 114840, currency: "mxn", livemode: false, createdBy: "owner-1" });
      it("subscriptions: create, conflict on a reused id, compare-and-set sync, ends_at, invalid input", async () => {
        const T = await newTenant("mp-sub");
        const id = pre();
        expect(await data.mercadopago.subscriptions(T)).toEqual([]);
        expect(await data.mercadopago.createSubscription(T, subIn(id))).toMatchObject({ preapprovalId: id, tenantId: T, plan: "basic", status: "pending", amountCents: 114840, currency: "mxn", endsAt: null, syncedAt: null });
        await expect(data.mercadopago.createSubscription(T, subIn(id))).rejects.toBeInstanceOf(DataConflictError);
        await expect(data.mercadopago.createSubscription(T, subIn("bad id!"))).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.mercadopago.createSubscription(T, { ...subIn(pre()), plan: "free" as never })).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.mercadopago.createSubscription(T, { ...subIn(pre()), amountCents: 0 })).rejects.toBeInstanceOf(DataValidationError);
        expect(await data.mercadopago.findSubscriptionTenant(id)).toBe(T);
        expect(await data.mercadopago.findSubscriptionTenant(pre())).toBeNull();
        const next = "2027-01-04T00:00:00.000Z";
        const t1 = "2026-12-04T10:00:00.000Z", t0 = "2026-12-04T09:00:00.000Z";
        expect(await data.mercadopago.applySubscriptionSync(T, id, { status: "authorized", nextPaymentDate: next }, t1)).toBe(true);
        // An older read never overwrites a newer one.
        expect(await data.mercadopago.applySubscriptionSync(T, id, { status: "pending", nextPaymentDate: null }, t0)).toBe(false);
        await expect(data.mercadopago.applySubscriptionSync(T, id, { status: "nope" as never, nextPaymentDate: null }, t1)).rejects.toBeInstanceOf(DataValidationError);
        await data.mercadopago.setEndsAt(T, id, next);
        const [row] = await data.mercadopago.subscriptions(T);
        expect(row).toMatchObject({ status: "authorized", nextPaymentDate: next, endsAt: next, syncedAt: t1 });
      });
      it("pack orders: create, find by our id, paid once", async () => {
        const T = await newTenant("mp-pack");
        const o = await data.mercadopago.createPackOrder(T, { units: 4000, amountCents: 56840, currency: "mxn", livemode: false, createdBy: "owner-1" });
        expect(o).toMatchObject({ tenantId: T, units: 4000, amountCents: 56840, status: "pending", paymentId: null, paidAt: null });
        await expect(data.mercadopago.createPackOrder(T, { units: 0, amountCents: 56840, currency: "mxn", livemode: false, createdBy: "x" })).rejects.toBeInstanceOf(DataValidationError);
        expect(await data.mercadopago.findPackOrder(o.id)).toMatchObject({ id: o.id, tenantId: T });
        expect(await data.mercadopago.findPackOrder(randomUUID())).toBeNull();
        expect(await data.mercadopago.findPackOrder("not-a-uuid")).toBeNull();
        expect(await data.mercadopago.markPackPaid(T, o.id, "123456789")).toBe(true);
        expect(await data.mercadopago.markPackPaid(T, o.id, "987654321")).toBe(false); // the first payment id stays
        expect((await data.mercadopago.packOrders(T))[0]).toMatchObject({ id: o.id, status: "paid", paymentId: "123456789" });
      });
      it("A cannot read or change B's subscriptions or pack orders (cross-tenant negative)", async () => {
        const A = await newTenant("mp-a"), B = await newTenant("mp-b");
        const bId = pre();
        await data.mercadopago.createSubscription(B, subIn(bId, "pro"));
        const bOrder = await data.mercadopago.createPackOrder(B, { units: 4000, amountCents: 56840, currency: "mxn", livemode: false, createdBy: "b" });
        expect(await data.mercadopago.subscriptions(A)).toEqual([]);
        expect(await data.mercadopago.packOrders(A)).toEqual([]);
        // As A, with B's ids: nothing changes.
        expect(await data.mercadopago.applySubscriptionSync(A, bId, { status: "authorized", nextPaymentDate: null }, new Date().toISOString())).toBe(false);
        await data.mercadopago.setEndsAt(A, bId, "2030-01-01T00:00:00.000Z");
        expect(await data.mercadopago.markPackPaid(A, bOrder.id, "111")).toBe(false);
        // A reusing B's preapproval id is a conflict, never a takeover.
        await expect(data.mercadopago.createSubscription(A, subIn(bId))).rejects.toBeInstanceOf(DataConflictError);
        const [bSub] = await data.mercadopago.subscriptions(B);
        expect(bSub).toMatchObject({ tenantId: B, status: "pending", endsAt: null, syncedAt: null });
        expect((await data.mercadopago.packOrders(B))[0]).toMatchObject({ status: "pending", paymentId: null });
        // The routing lookups name the owner exactly.
        expect(await data.mercadopago.findSubscriptionTenant(bId)).toBe(B);
        expect((await data.mercadopago.findPackOrder(bOrder.id))?.tenantId).toBe(B);
      });
    });

    describe("billing (Stripe subscriptions)", () => {
      it("stores the customer once, keeps the first one, and routes it back to its tenant", async () => {
        const T = await newTenant("bil"), U = await newTenant("bil2");
        expect(await data.billing.get(T)).toBeNull();
        const c1 = sid("cus");
        expect(await data.billing.ensureCustomer(T, c1)).toBe(c1);
        expect(await data.billing.ensureCustomer(T, sid("cus"))).toBe(c1); // a second customer never replaces the first
        expect(await data.billing.get(T)).toMatchObject({ tenantId: T, stripeCustomerId: c1, stripeSubscriptionId: null, plan: null, status: null, cancelAtPeriodEnd: false });
        await expect(data.billing.ensureCustomer(U, c1)).rejects.toBeInstanceOf(DataConflictError);
        await expect(data.billing.ensureCustomer(U, "bad id!")).rejects.toBeInstanceOf(DataValidationError);
        expect(await data.billing.findTenantByCustomer(c1)).toBe(T);
        expect(await data.billing.findTenantByCustomer("bad id!")).toBeNull();
      });

      it("saves subscription fields, validates them and never lets two businesses share a subscription", async () => {
        const T = await newTenant("bsv"), U = await newTenant("bsv2");
        expect(await data.billing.save(T, { status: "active" })).toBeNull(); // no row yet
        await data.billing.ensureCustomer(T, sid("cus")); await data.billing.ensureCustomer(U, sid("cus"));
        const sub = sid("sub"), end = "2027-01-15T12:00:00.000Z", at = "2026-12-15T10:00:00.000Z";
        const saved = await data.billing.save(T, { stripeSubscriptionId: sub, plan: "pro", status: "active", priceId: sid("price"), amount: 29900, currency: "MXN", currentPeriodEnd: end, cancelAtPeriodEnd: true, syncedAt: at });
        expect(saved).toMatchObject({ stripeSubscriptionId: sub, plan: "pro", status: "active", amount: 29900, currency: "mxn", currentPeriodEnd: end, cancelAtPeriodEnd: true, syncedAt: at });
        // A partial patch only touches what it names; null clears.
        expect(await data.billing.save(T, { status: "past_due", cancelAtPeriodEnd: false })).toMatchObject({ plan: "pro", status: "past_due", cancelAtPeriodEnd: false, stripeSubscriptionId: sub });
        expect(await data.billing.save(T, { plan: null })).toMatchObject({ plan: null, status: "past_due" });
        for (const bad of [{ status: "weird" }, { plan: "free" }, { amount: -1 }, { amount: 1.5 }, { currency: "pesos" }, { stripeSubscriptionId: "no spaces" }, { currentPeriodEnd: "not a date" }])
          await expect(data.billing.save(T, bad as never)).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.billing.save(U, { stripeSubscriptionId: sub })).rejects.toBeInstanceOf(DataConflictError);
        expect(await data.billing.get(U)).toMatchObject({ stripeSubscriptionId: null });
        // The platform console lists the businesses that have a subscription status (cross-tenant by design).
        const listed = (await data.billing.listSubscribed()).map((b) => b.tenantId);
        expect(listed).toContain(T);
        expect(listed).not.toContain(U); // customer only, no status
      });

      it("offers: one open at a time, cancel, accept by price, and the price stays recognisable", async () => {
        const T = await newTenant("bof");
        const price = sid("price");
        expect(await data.billing.openOffer(T)).toBeNull();
        const o = await data.billing.createOffer(T, { amount: 59900, currency: "mxn", stripePriceId: price, createdBy: "admin-1" });
        expect(o).toMatchObject({ tenantId: T, amount: 59900, currency: "mxn", stripePriceId: price, status: "open", createdBy: "admin-1" });
        await expect(data.billing.createOffer(T, { amount: 100000, currency: "mxn", stripePriceId: sid("price"), createdBy: "x" })).rejects.toBeInstanceOf(DataConflictError);
        for (const bad of [{ amount: 0 }, { amount: 999 }, { amount: 100_000_001 }, { amount: 10.5 }, { currency: "MXN" }, { stripePriceId: "bad id" }])
          await expect(data.billing.createOffer(T, { amount: 59900, currency: "mxn", stripePriceId: sid("price"), createdBy: "x", ...bad })).rejects.toBeInstanceOf(DataValidationError);
        expect(await data.billing.hasOfferPrice(T, price)).toBe(true);
        expect(await data.billing.cancelOffer(T)).toMatchObject({ id: o.id, status: "canceled" });
        expect(await data.billing.openOffer(T)).toBeNull();
        expect(await data.billing.cancelOffer(T)).toBeNull();
        expect(await data.billing.hasOfferPrice(T, price)).toBe(false); // canceled quotes are not recognised
        // A new quote after cancelling; accepting needs the right price.
        const price2 = sid("price");
        await data.billing.createOffer(T, { amount: 65000, currency: "mxn", stripePriceId: price2, createdBy: "admin-1" });
        expect(await data.billing.acceptOffer(T, price)).toBe(false);
        expect(await data.billing.acceptOffer(T, price2)).toBe(true);
        expect(await data.billing.acceptOffer(T, price2)).toBe(false); // no longer open
        expect(await data.billing.openOffer(T)).toBeNull();
        expect(await data.billing.hasOfferPrice(T, price2)).toBe(true); // accepted quotes still are
        await data.billing.createOffer(T, { amount: 70000, currency: "mxn", stripePriceId: sid("price"), createdBy: "admin-1" }); // another one can be opened
      });

      it("fiscal data: validated, replaced as a whole, deletable", async () => {
        const T = await newTenant("btx");
        expect(await data.billing.getTaxInfo(T)).toBeNull();
        const saved = await data.billing.saveTaxInfo(T, { ...TAX, rfc: " xaxx 010101 000 ", cfdiUse: "g03", email: "Facturas@Example.test", legalName: "  Negocio   Ejemplo  " });
        expect(saved).toMatchObject({ tenantId: T, rfc: "XAXX010101000", cfdiUse: "G03", email: "facturas@example.test", legalName: "Negocio Ejemplo", taxRegime: "612", postalCode: "06600" });
        expect((await data.billing.saveTaxInfo(T, { ...TAX, rfc: "GODE561231GR8", postalCode: "11000" })).rfc).toBe("GODE561231GR8");
        // 12 characters = persona moral (its own regimes); 13 = persona física. A regime of the other type is refused.
        expect((await data.billing.saveTaxInfo(T, { ...TAX, rfc: "ABC010101AB1", taxRegime: "601" })).taxRegime).toBe("601");
        await expect(data.billing.saveTaxInfo(T, { ...TAX, rfc: "ABC010101AB1", taxRegime: "612" })).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.billing.saveTaxInfo(T, { ...TAX, rfc: "GODE561231GR8", taxRegime: "601" })).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.billing.saveTaxInfo(T, { ...TAX, rfc: "GODE561231GR8", taxRegime: "999" })).rejects.toBeInstanceOf(DataValidationError);
        for (const date of ["561331", "560031", "560100", "570229", "560230", "990431"]) // month 13 / 00, day 00, Feb 29 in a non-leap year, Feb 30, Apr 31
          await expect(data.billing.saveTaxInfo(T, { ...TAX, rfc: `GODE${date}GR8` }), date).rejects.toBeInstanceOf(DataValidationError);
        expect((await data.billing.saveTaxInfo(T, { ...TAX, rfc: "GODE560229GR8" })).rfc).toBe("GODE560229GR8"); // 1956 / 2056: a leap year
        await data.billing.saveTaxInfo(T, { ...TAX, rfc: "GODE561231GR8", postalCode: "11000" });
        expect(await data.billing.getTaxInfo(T)).toMatchObject({ rfc: "GODE561231GR8", postalCode: "11000" });
        for (const bad of [{ rfc: "ABC" }, { rfc: "XAXX010101000000" }, { rfc: "XAXX010101-00" }, { legalName: "" }, { taxRegime: "60" }, { taxRegime: "6x1" }, { postalCode: "0660" }, { postalCode: "0660a" }, { cfdiUse: "G" }, { cfdiUse: "GGG03" }, { email: "no-es-correo" }])
          await expect(data.billing.saveTaxInfo(T, { ...TAX, ...bad })).rejects.toBeInstanceOf(DataValidationError);
        expect(await data.billing.getTaxInfo(T)).toMatchObject({ rfc: "GODE561231GR8" }); // a rejected save changed nothing
        expect(await data.billing.deleteTaxInfo(T)).toBe(true);
        expect(await data.billing.deleteTaxInfo(T)).toBe(false);
        expect(await data.billing.getTaxInfo(T)).toBeNull();
      });

      it("webhook idempotency, two phases: claimed -> processing for a duplicate -> done; a crashed claim is retaken after 5 minutes", async () => {
        const e = sid("evt"), t0 = new Date("2026-12-01T10:00:00.000Z");
        expect(await data.billing.claimEvent(e, "invoice.paid", { now: t0 })).toBe("claimed");
        expect(await data.billing.claimEvent(e, "invoice.paid", { now: new Date(t0.getTime() + 60_000) })).toBe("processing"); // still being handled
        expect(await data.billing.claimEvent(e, "invoice.paid", { now: new Date(t0.getTime() + 299_000) })).toBe("processing");
        // The owner crashed: after 5 minutes exactly one new request takes it over, and the next one sees it as processing again.
        const later = new Date(t0.getTime() + 6 * 60_000);
        expect(await data.billing.claimEvent(e, "invoice.paid", { now: later })).toBe("claimed");
        expect(await data.billing.claimEvent(e, "invoice.paid", { now: new Date(later.getTime() + 1000) })).toBe("processing");
        await data.billing.completeEvent(e);
        expect(await data.billing.claimEvent(e, "invoice.paid", { now: new Date(later.getTime() + 3_600_000) })).toBe("duplicate"); // done stays done, however old
        // A release that never happens (it threw) cannot lose the event: the row is just a stale 'processing' one.
        const lost = sid("evt");
        await data.billing.claimEvent(lost, "invoice.paid", { now: t0 });
        expect(await data.billing.claimEvent(lost, "invoice.paid", { now: later })).toBe("claimed");
      });

      it("webhook idempotency: an event id is claimed once, can be released, and old ids are purged", async () => {
        const e = sid("evt");
        expect(await data.billing.claimEvent(e, "customer.subscription.updated")).toBe("claimed");
        expect(await data.billing.claimEvent(e, "customer.subscription.updated")).toBe("processing");
        await data.billing.completeEvent(e);
        expect(await data.billing.claimEvent(e, "customer.subscription.updated")).toBe("duplicate");
        await data.billing.releaseEvent(e);
        expect(await data.billing.claimEvent(e, "customer.subscription.updated")).toBe("claimed");
        await expect(data.billing.claimEvent("not-an-event", "x")).rejects.toBeInstanceOf(DataValidationError);
        expect(await data.billing.purgeEventsBefore("2000-01-01T00:00:00.000Z")).toBe(0);
        expect(await data.billing.purgeEventsBefore(new Date(Date.now() + 60_000).toISOString())).toBeGreaterThanOrEqual(1);
        expect(await data.billing.claimEvent(e, "customer.subscription.updated")).toBe("claimed"); // forgotten, so claimable again
      });

      it("compare-and-set sync: only a read that started no earlier than the stored one can write", async () => {
        const T = await newTenant("bcs"), U = await newTenant("bcs2");
        const t1 = "2026-12-01T10:00:00.000Z", t2 = "2026-12-01T10:00:05.000Z", t0 = "2026-12-01T09:59:59.000Z";
        expect(await data.billing.applySync(T, { status: "active" }, t1)).toBe("no_row");
        await data.billing.ensureCustomer(T, sid("cus"), false);
        await data.billing.ensureCustomer(U, sid("cus"), true);
        const sub = sid("sub");
        expect(await data.billing.applySync(T, { stripeSubscriptionId: sub, status: "active", plan: "pro", cancelAt: "2027-01-01T00:00:00.000Z", pastDueSince: null, livemode: false }, t2)).toBe("applied");
        expect(await data.billing.applySync(T, { status: "canceled" }, t1)).toBe("stale"); // an OLDER read arrives late: it loses
        expect(await data.billing.applySync(T, { status: "canceled" }, t0)).toBe("stale");
        expect(await data.billing.get(T)).toMatchObject({ status: "active", plan: "pro", syncedAt: t2, cancelAt: "2027-01-01T00:00:00.000Z", livemode: false, pastDueSince: null });
        expect(await data.billing.applySync(T, { status: "past_due", pastDueSince: "2026-12-01T10:00:06.000Z" }, t2)).toBe("applied"); // same instant: allowed
        expect(await data.billing.get(T)).toMatchObject({ status: "past_due", pastDueSince: "2026-12-01T10:00:06.000Z" });
        expect(await data.billing.applySync(T, { status: "active", pastDueSince: null }, "2026-12-01T10:01:00.000Z")).toBe("applied");
        await expect(data.billing.applySync(T, { status: "active" }, "not a date")).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.billing.applySync(U, { stripeSubscriptionId: sub }, t2)).rejects.toBeInstanceOf(DataConflictError); // another business's subscription
        expect((await data.billing.get(U))?.livemode).toBe(true);
      });

      it("a customer deleted at Stripe is replaced (only while the row still holds the old id) and its mode recorded", async () => {
        const T = await newTenant("brc"), U = await newTenant("brc2");
        const old = sid("cus"), fresh = sid("cus"), other = sid("cus");
        await data.billing.ensureCustomer(T, old, false);
        await data.billing.ensureCustomer(U, other, false);
        expect(await data.billing.replaceCustomer(T, "cus_notthis", fresh, true)).toBe(false); // wrong old id: nothing
        expect(await data.billing.replaceCustomer(T, old, fresh, true)).toBe(true);
        expect(await data.billing.get(T)).toMatchObject({ stripeCustomerId: fresh, livemode: true });
        expect(await data.billing.findTenantByCustomer(old)).toBeNull();
        expect(await data.billing.findTenantByCustomer(fresh)).toBe(T);
        await expect(data.billing.replaceCustomer(T, fresh, other, false)).rejects.toBeInstanceOf(DataConflictError); // another business's customer
        expect(await data.billing.replaceCustomer(U, other, fresh, false).catch((e) => e)).toBeInstanceOf(DataConflictError);
        expect((await data.billing.get(U))?.stripeCustomerId).toBe(other);
      });
    });

    describe("channel webhook routing ids (Telegram)", () => {
      it("one stable public id per channel row; findByWebhookId routes connected accounts only", async () => {
        const a = await newTenant("wha"), b = await newTenant("whb");
        expect((await data.channels.get(a, "telegram")).webhookId).toBeNull(); // no row yet
        await data.channels.save(a, "telegram", { status: "connected", publicInfo: { externalId: `bot-${a}` } });
        const hookA = (await data.channels.get(a, "telegram")).webhookId!;
        expect(hookA).toMatch(UUID_RE);
        await data.channels.save(a, "telegram", { status: "connected", publicInfo: { externalId: `bot-${a}`, displayName: "Bot A" } });
        expect((await data.channels.get(a, "telegram")).webhookId).toBe(hookA); // saves never rotate it
        await data.channels.save(b, "telegram", { status: "connected", publicInfo: { externalId: `bot-${b}` } });
        const hookB = (await data.channels.get(b, "telegram")).webhookId!;
        expect(hookB).not.toBe(hookA);

        expect(await data.channels.findByWebhookId("telegram", hookA)).toEqual({ tenantId: a, channel: "telegram" });
        expect(await data.channels.findByWebhookId("telegram", hookA.toUpperCase())).toEqual({ tenantId: a, channel: "telegram" });
        expect(await data.channels.findByWebhookId("telegram", hookB)).toEqual({ tenantId: b, channel: "telegram" });
        expect(await data.channels.findByWebhookId("whatsapp", hookA)).toBeNull(); // other channel
        expect(await data.channels.findByWebhookId("telegram", randomUUID())).toBeNull();
        for (const bad of ["", "not-a-uuid", `${hookA}/../x`, "x' OR 1=1 --"]) expect(await data.channels.findByWebhookId("telegram", bad)).toBeNull();

        await data.channels.save(a, "telegram", { status: "disconnected", publicInfo: {} });
        expect(await data.channels.findByWebhookId("telegram", hookA)).toBeNull(); // fail closed once disconnected
        expect((await data.channels.get(a, "telegram")).webhookId).toBe(hookA);
        expect(await data.channels.findByWebhookId("telegram", hookB)).toEqual({ tenantId: b, channel: "telegram" });
      });
    });

    describe("tenants, platform admins and AI budget", () => {
      it("tenants.get returns the public tenant record with plan defaults", async () => {
        const T = await newTenant("tg", "Tienda G");
        const t1 = await data.tenants.get(T);
        expect(t1).toMatchObject({ id: T, name: "Tienda G", plan: "free", status: "active", aiMonthlyTokenCap: CAP() });
        expect(t1!.slug).toMatch(/^tg-/);
        expect(Number.isNaN(Date.parse(t1!.createdAt))).toBe(false);
        expect(await data.tenants.get(randomUUID())).toBeNull();
      });

      it("tenants.listAll: counts per tenant (this month only), search, paging, literal wildcards", async () => {
        const tag = `lst${randomUUID().slice(0, 8)}`;
        const a = await data.tenants.ensure(tenantKey(`${tag}a`), `List ${tag} A`);
        const b = await data.tenants.ensure(tenantKey(`${tag}b`), `List ${tag} B`);
        const c = await data.tenants.ensure(tenantKey(`${tag}c`), `Other ${tag} C`);
        if (t.addMember) await t.addMember(a, `m-${randomUUID()}@example.test`, "Miembro A");
        await data.conversations.getOrCreate(a, "telegram", "x1", "Uno");
        await data.conversations.getOrCreate(a, "whatsapp", "x2", "Dos");
        await data.conversations.getOrCreate(a, "simulator", "s1", "Sim"); // not counted
        const old = await data.conversations.getOrCreate(a, "telegram", "x3", "Viejo");
        await data.conversations.setTimestamps(a, old.id, { lastMessageAt: OLD }); // other month: not counted
        await data.conversations.getOrCreate(b, "telegram", "y1", "B");
        await data.channels.save(a, "telegram", { status: "connected", publicInfo: { externalId: `bot-${a}` } });
        await data.channels.save(a, "messenger", { status: "disconnected", publicInfo: {} });
        await data.usage.record(a, { inputTokens: 100, outputTokens: 20 });
        await data.usage.record(a, { inputTokens: 999 }, new Date("2000-01-15T00:00:00Z")); // other month
        await data.usage.record(b, { inputTokens: 4, outputTokens: 1 });

        const all = await data.tenants.listAll({ search: tag });
        expect(all.total).toBe(3);
        expect(all.period).toMatch(/^\d{4}-\d{2}-01$/);
        expect(all.items.map((x) => x.id).sort()).toEqual([a, b, c].sort());
        const ra = all.items.find((x) => x.id === a)!;
        expect(ra).toMatchObject({ name: `List ${tag} A`, plan: "free", status: "active", aiMonthlyTokenCap: CAP(), conversationsThisMonth: 2, connectedChannels: 1, aiTokensThisMonth: 120 });
        if (t.addMember) expect(ra.members).toBe(1);
        expect(all.items.find((x) => x.id === b)).toMatchObject({ conversationsThisMonth: 1, connectedChannels: 0, aiTokensThisMonth: 5, members: 0 });
        expect(all.items.find((x) => x.id === c)).toMatchObject({ conversationsThisMonth: 0, connectedChannels: 0, aiTokensThisMonth: 0, members: 0 });

        expect((await data.tenants.listAll({ search: `LIST ${tag}` })).total).toBe(2); // case-insensitive
        expect((await data.tenants.listAll({ search: `${tag}%` })).total).toBe(0); // % is literal
        expect((await data.tenants.listAll({ search: `${tag.slice(0, 3)}_${tag.slice(4)}` })).total).toBe(0); // _ is literal
        const p1 = await data.tenants.listAll({ search: tag, limit: 2 });
        const p2 = await data.tenants.listAll({ search: tag, limit: 2, offset: 2 });
        expect(p1.total).toBe(3);
        expect(p1.items).toHaveLength(2);
        expect(p2.items).toHaveLength(1);
        expect([...p1.items, ...p2.items].map((x) => x.id).sort()).toEqual([a, b, c].sort());
        // Another month: only that month's usage counts.
        const jan = await data.tenants.listAll({ search: tag, now: new Date("2000-01-20T00:00:00Z") });
        expect(jan.period).toBe("2000-01-01");
        expect(jan.items.find((x) => x.id === a)?.aiTokensThisMonth).toBe(999);
      });

      it("usage.remaining = cap - (input + output) this month, never negative, 0 for unknown tenants", async () => {
        const T = await newTenant("rem");
        expect(await data.usage.remaining(T)).toBe(CAP());
        await data.usage.record(T, { inputTokens: 1500, outputTokens: 500 });
        expect(await data.usage.remaining(T)).toBe(CAP() - 2000);
        await data.usage.record(T, { inputTokens: 3_000_000, outputTokens: 1 }, new Date("2000-01-02T00:00:00Z"));
        expect(await data.usage.remaining(T, new Date("2000-01-20T00:00:00Z"))).toBe(0);
        expect(await data.usage.remaining(T)).toBe(CAP() - 2000);
        expect(await data.usage.remaining(randomUUID())).toBe(0);
      });

      it("UIA: monthly allowance first, then packs (never expire); 0 UIA left blocks the token budget too", async () => {
        const T = await newTenant("uia");
        await data.platform.updateTenant(T, { aiMonthlyUia: 3 });
        const jan = new Date("2000-01-10T00:00:00Z"), feb = new Date("2000-02-10T00:00:00Z");
        expect(await data.usage.uia(T, jan)).toEqual({ allowance: 3, used: 0, packBalance: 0, remaining: 3 });
        for (let i = 0; i < 2; i++) await data.usage.record(T, { inputTokens: 10, outputTokens: 5, requests: 1 }, jan);
        expect(await data.usage.uia(T, jan)).toEqual({ allowance: 3, used: 2, packBalance: 0, remaining: 1 });
        expect(await data.usage.remaining(T, jan)).toBeGreaterThan(0);
        for (let i = 0; i < 2; i++) await data.usage.record(T, { inputTokens: 10, outputTokens: 5, requests: 1 }, jan); // 1 over
        expect((await data.usage.uia(T, jan)).remaining).toBe(0);
        expect(await data.usage.remaining(T, jan)).toBe(0); // the engine hands off: no UIA left
        // A pack: credited once per ref (a payment id), the overflow above is taken from it.
        expect(await data.usage.addUiaPack(T, { units: 10, source: "purchase", ref: `pay-${T}` }, jan)).toEqual({ added: true });
        expect(await data.usage.addUiaPack(T, { units: 10, source: "purchase", ref: `pay-${T}` }, jan)).toEqual({ added: false });
        expect(await data.usage.uia(T, jan)).toEqual({ allowance: 3, used: 4, packBalance: 9, remaining: 9 });
        expect(await data.usage.remaining(T, jan)).toBeGreaterThan(0);
        await data.usage.record(T, { inputTokens: 10, outputTokens: 5, requests: 1 }, jan);
        expect((await data.usage.uia(T, jan)).packBalance).toBe(8);
        // Next month: the monthly UIA start again and the pack balance carries over.
        expect(await data.usage.uia(T, feb)).toEqual({ allowance: 3, used: 0, packBalance: 8, remaining: 11 });
        await data.usage.record(T, { inputTokens: 10, outputTokens: 5, requests: 1 }, feb);
        expect(await data.usage.uia(T, feb)).toEqual({ allowance: 3, used: 1, packBalance: 8, remaining: 10 });
        // Grants without a ref are separate entries; the list is the tenant's own, newest first.
        expect(await data.usage.addUiaPack(T, { units: 5, source: "grant", createdBy: "admin" }, feb)).toEqual({ added: true });
        expect((await data.usage.uiaPacks(T)).map((x) => [x.units, x.source])).toEqual([[5, "grant"], [10, "purchase"]]);
        for (const bad of [0, -1, 1.5, 1_000_001, Number.NaN]) {
          await expect(data.usage.addUiaPack(T, { units: bad, source: "grant" })).rejects.toBeInstanceOf(DataValidationError);
        }
        await expect(data.usage.addUiaPack(T, { units: 1, source: "gift" as never })).rejects.toBeInstanceOf(DataValidationError);
        // Unknown tenant: nothing at all.
        expect(await data.usage.uia(data.backend === "supabase" ? randomUUID() : `nope-${randomUUID()}`)).toEqual({ allowance: 0, used: 0, packBalance: 0, remaining: 0 });
      });

      it("UIA packs never cross tenants: B does not see, spend or re-credit A's pack", async () => {
        const A = await newTenant("uiaa"), B = await newTenant("uiab");
        await data.platform.updateTenant(A, { aiMonthlyUia: 0 });
        await data.platform.updateTenant(B, { aiMonthlyUia: 0 });
        const ref = `pay-x-${A}`;
        expect(await data.usage.addUiaPack(A, { units: 50, source: "purchase", ref })).toEqual({ added: true });
        expect(await data.usage.addUiaPack(B, { units: 50, source: "purchase", ref })).toEqual({ added: false }); // one payment, one credit
        expect(await data.usage.uiaPacks(B)).toEqual([]);
        expect((await data.usage.uia(B)).packBalance).toBe(0);
        expect(await data.usage.remaining(B)).toBe(0);
        await data.usage.record(B, { inputTokens: 1, outputTokens: 1, requests: 7 });
        expect((await data.usage.uia(A)).packBalance).toBe(50); // B's usage never spends A's pack
        expect((await data.usage.uia(A)).remaining).toBe(50);
      });

      it("menus: one validated options menu per tenant; invalid menus are refused; B never sees or removes A's", async () => {
        const A = await newTenant("mna"), B = await newTenant("mnb");
        expect(await data.menus.get(A)).toBeNull();
        const menu = { greeting: "Hola, elige:", handoffLabel: "Hablar con una persona", options: [{ id: "h", label: "Horario", answer: "9 a 18 h", options: [] }] };
        const saved = await data.menus.save(A, menu, null);
        expect(saved.menu).toEqual(menu);
        expect(await data.menus.get(A)).toEqual({ menu, updatedAt: expect.any(String) });
        const edited = { ...menu, options: [...menu.options, { id: "p", label: "Pagos", answer: "Tarjeta y efectivo", options: [] }] };
        await data.menus.save(A, edited, null);
        expect((await data.menus.get(A))?.menu.options.map((o) => o.id)).toEqual(["h", "p"]);
        for (const bad of [null, {}, { ...menu, options: [] }, { ...menu, greeting: "" }, "x"]) {
          await expect(data.menus.save(A, bad, null)).rejects.toBeInstanceOf(DataValidationError);
        }
        expect((await data.menus.get(A))?.menu.options).toHaveLength(2); // a refused save changes nothing
        // Cross-tenant: B has no menu, and removing B's leaves A's.
        expect(await data.menus.get(B)).toBeNull();
        await data.menus.remove(B);
        expect(await data.menus.get(A)).not.toBeNull();
        await data.menus.save(B, menu, null);
        expect((await data.menus.get(A))?.menu.options).toHaveLength(2);
        await data.menus.remove(A);
        expect(await data.menus.get(A)).toBeNull();
        expect(await data.menus.get(B)).not.toBeNull();
      });

      it("platformAdmins.isPlatformAdmin is true only for configured admins", async () => {
        const T = await newTenant("pa");
        expect(await data.platformAdmins.isPlatformAdmin(randomUUID())).toBe(false);
        expect(await data.platformAdmins.isPlatformAdmin("")).toBe(false);
        expect(await data.platformAdmins.isPlatformAdmin("not-a-uuid")).toBe(false);
        if (!t.makePlatformAdmin) return;
        const { admin, other } = await t.makePlatformAdmin(T);
        expect(await data.platformAdmins.isPlatformAdmin(admin)).toBe(true);
        expect(await data.platformAdmins.isPlatformAdmin(other)).toBe(false);
        const list = await data.platformAdmins.list();
        expect(list.map((a) => a.userId)).toContain(admin);
        expect(list.map((a) => a.userId)).not.toContain(other);
        const me = list.find((a) => a.userId === admin)!;
        expect(me.email.toLowerCase()).toMatch(/^pa-.*@example\.test$/);
        expect(me.name).toBe("PA");
      });

      it("global audit rows (no tenant) are accepted and never show up in a tenant's log", async () => {
        const T = await newTenant("ag");
        await data.audit.log(AUDIT_GLOBAL_TENANT, "anonymous", "auth.login_failed", `hash-${T}`);
        expect(await data.audit.list(T)).toEqual([]);
      });
    });

    // ------------------------------------------------------------------ platform console (CROSS-TENANT by design)
    describe("platform console", () => {
      const soon = () => new Date(Date.now() + 60_000);
      const seed = async (p: string) => {
        const T = await newTenant(p, `Negocio ${p}`);
        const c1 = await data.conversations.getOrCreate(T, "telegram", "c1", "Uno");
        const c2 = await data.conversations.getOrCreate(T, "whatsapp", "c2", "Dos");
        await data.conversations.getOrCreate(T, "simulator", "s1", "Sim"); // never counted
        await data.conversations.setStatus(T, c1.id, "needs_human", "safety"); // urgent + legal hold
        await data.conversations.setStatus(T, c2.id, "needs_human", "no_answer"); // waiting, not urgent
        await data.channels.save(T, "telegram", { status: "connected", publicInfo: { externalId: `bot-${T}` } });
        await data.channels.save(T, "messenger", { status: "error", publicInfo: {} });
        await data.usage.record(T, { inputTokens: 300, outputTokens: 70 });
        return { T, c1: c1.id, c2: c2.id };
      };

      it("stats for one tenant: tenants, conversations per day, waiting / urgent, channels, AI, holds, activity", async () => {
        const { T } = await seed("pst");
        const s = await data.platform.stats({ tenantId: T, now: soon(), days: 30 });
        expect(s.tenants).toMatchObject({ total: 1, active: 1, suspended: 0, free: 1 });
        expect(s.byDay).toHaveLength(30);
        expect(s.byDay.every((d, i, xs) => /^\d{4}-\d{2}-\d{2}$/.test(d.day) && (i === 0 || xs[i - 1].day < d.day))).toBe(true);
        expect(s.byDay.reduce((n, d) => n + d.count, 0)).toBe(2);
        expect(s).toMatchObject({ waiting: 2, urgent: 1, urgentTenants: 1, aiInputTokens: 300, aiOutputTokens: 70, legalHolds: 1, legalHoldTenants: 1 });
        expect(Number.isNaN(Date.parse(String(s.oldestUrgentAt)))).toBe(false);
        expect(s.channels).toEqual(expect.arrayContaining([
          { channel: "telegram", status: "connected", count: 1 }, { channel: "messenger", status: "error", count: 1 },
        ]));
        expect(s.channelErrors).toEqual([{ tenantId: T, channel: "messenger" }]);
        expect(s.activity.map((a) => a.tenantId)).toEqual([T]);
        expect((await data.platform.stats({ tenantId: T, days: 7 })).byDay).toHaveLength(7);
      });

      it("global stats cover every tenant (cross-tenant by design)", async () => {
        const a = await seed("pga");
        const b = await seed("pgb");
        const g = await data.platform.stats({ now: soon() });
        expect(g.tenants.total).toBeGreaterThanOrEqual(2);
        expect(g.urgentTenants).toBeGreaterThanOrEqual(2);
        expect(g.activity.map((x) => x.tenantId)).toEqual(expect.arrayContaining([a.T, b.T]));
        expect(g.aiInputTokens).toBeGreaterThanOrEqual(600);
      });

      it("updateTenant: suspend / reactivate, plan and AI cap; validation; deleted or unknown tenants untouched", async () => {
        const T = await newTenant("pup");
        expect(await data.platform.updateTenant(T, { status: "suspended" })).toMatchObject({ id: T, status: "suspended" });
        expect(await data.tenants.isActive(T)).toBe(false);
        expect(await data.usage.remaining(T)).toBe(0); // suspended: no AI spend
        expect(await data.platform.updateTenant(T, { status: "active", plan: "pro", aiMonthlyTokenCap: 3_000_000 }))
          .toMatchObject({ status: "active", plan: "pro", aiMonthlyTokenCap: 3_000_000 });
        expect(await data.usage.remaining(T)).toBe(3_000_000);
        for (const bad of [{}, { status: "deleted" }, { plan: "gold" }, { aiMonthlyTokenCap: -1 }, { aiMonthlyTokenCap: 1.5 }, { aiMonthlyTokenCap: 2_000_000_000 }])
          await expect(data.platform.updateTenant(T, bad as never)).rejects.toBeInstanceOf(DataValidationError);
        const D = await newTenant("pdl");
        await t.setTenantStatus(D, "deleted");
        expect(await data.platform.updateTenant(D, { status: "active" })).toBeNull();
        expect((await data.tenants.get(D))?.status).toBe("deleted");
        expect(await data.platform.updateTenant(data.backend === "supabase" ? randomUUID() : `nope-${randomUUID()}`, { plan: "pro" })).toBeNull();
      });

      it("legal holds: listed per tenant (metadata only); lifting needs a reason, is audited and cannot cross tenants", async () => {
        const a = await seed("plh");
        const b = await seed("plx");
        const holds = await data.platform.legalHolds({ tenantId: a.T });
        expect(holds).toEqual([{ tenantId: a.T, conversationId: a.c1, channel: "telegram", reason: "safety", createdAt: expect.any(String) }]);
        expect((await data.platform.legalHolds()).map((h) => h.conversationId)).toEqual(expect.arrayContaining([a.c1, b.c1]));
        await expect(data.platform.liftLegalHold(a.T, a.c1, "admin-1", "because")).rejects.toBeInstanceOf(DataValidationError);
        expect(await data.platform.liftLegalHold(b.T, a.c1, "admin-1", "resolved")).toBe(false); // A's case through B: no
        expect(await data.platform.liftLegalHold(a.T, a.c2, "admin-1", "resolved")).toBe(false); // not on hold
        expect(await data.platform.liftLegalHold(a.T, a.c1, "admin-1", "resolved")).toBe(true);
        expect(await data.platform.legalHolds({ tenantId: a.T })).toEqual([]);
        expect(await data.platform.legalHolds({ tenantId: b.T })).toHaveLength(1); // B untouched
        expect((await data.conversations.get(a.T, a.c1))?.escalationReason ?? null).toBeNull();
        const log = await data.platform.audit({ prefixes: ["platform."], tenantId: a.T });
        expect(log).toEqual([expect.objectContaining({ tenantId: a.T, actor: "admin-1", action: "platform.legal_hold.lifted", detail: `${a.c1} resolved` })]);
        expect(await data.platform.liftLegalHold(a.T, a.c1, "admin-1", "resolved")).toBe(false); // already lifted
        // The purge may now delete it like any other conversation.
        await data.conversations.setTimestamps(a.T, a.c1, { lastMessageAt: OLD });
        await data.retention.purgeTenant(a.T, { cutoff: "2001-01-01T00:00:00.000Z", maskCutoff: OLD, maskedBody: "[masked]" });
        expect(await data.conversations.get(a.T, a.c1)).toBeNull();
      });

      it("audit by action prefix, newest first, with a tenant filter; demo ids; AI reserved today", async () => {
        const A = await newTenant("pau");
        const B = await newTenant("pav");
        await data.audit.log(A, "u1", "platform.tenant.plan", "pro");
        await data.audit.log(B, "u1", "platform.tenant.suspended", "payment");
        await data.audit.log(A, "u1", "privacy.customer_deleted", "1");
        await data.audit.log(A, "u1", "other.action", "x");
        const a = await data.platform.audit({ prefixes: ["platform.", "privacy."], tenantId: A, limit: 10 });
        expect(a.map((r) => r.action)).toEqual(["privacy.customer_deleted", "platform.tenant.plan"]);
        const all = await data.platform.audit({ prefixes: ["platform."], limit: 200 });
        expect(all.some((r) => r.tenantId === B && r.action === "platform.tenant.suspended")).toBe(true);
        expect(all.every((r) => r.action.startsWith("platform."))).toBe(true);
        for (const bad of [[], ["platform"], ["a.", "b.", "c.", "d.", "e.", "f."], ["x%."]])
          await expect(data.platform.audit({ prefixes: bad })).rejects.toBeInstanceOf(DataValidationError);

        await data.audit.log(B, "demo", "demo.business", "cafe");
        expect(await data.platform.demoTenantIds()).toContain(B);
        expect(await data.platform.demoTenantIds()).not.toContain(A);

        const day = new Date("2031-05-04T10:00:00Z");
        expect(await data.platform.aiReservedToday(day)).toBe(0);
        await data.rateLimits.hit("engine-ai-day:2031-05-04", 100, 172_800_000, day.getTime());
        await data.rateLimits.hit("engine-ai-day:2031-05-04", 100, 172_800_000, day.getTime());
        expect(await data.platform.aiReservedToday(day)).toBe(2_000);
      });
    });

    describe("conversations and messages", () => {
      it("providerMessageId is stored, mapped and used for inbound dedupe", async () => {
        const T = await newTenant("msg");
        const c = await data.conversations.getOrCreate(T, "telegram", "chat-1", "Ana");
        const m = await data.messages.add(T, c.id, { direction: "in", sender: "customer", body: "hola", meta: { media: "photo" }, providerMessageId: "tg-77" });
        expect(m).toMatchObject({ providerMessageId: "tg-77", meta: { media: "photo", providerMessageId: "tg-77" } });
        expect(await data.messages.hasProviderMessage(T, c.id, "tg-77")).toBe(true);
        expect(await data.messages.hasProviderMessage(T, c.id, "tg-78")).toBe(false);
        const out = await data.messages.add(T, c.id, { direction: "out", sender: "bot", body: "¡hola!", meta: { intent: "greeting" } });
        expect(out.providerMessageId).toBeNull();
        expect((await data.conversations.get(T, c.id))?.unread).toBe(1);
        expect(await data.messages.recent(T, c.id, 5)).toEqual([
          { sender: "customer", body: "hola", intent: null }, { sender: "bot", body: "¡hola!", intent: "greeting" },
        ]);
        expect((await data.messages.list(T, c.id)).map((x) => x.body)).toEqual(["hola", "¡hola!"]);
        expect((await data.messages.latest(T, [c.id])).get(c.id)).toEqual({ body: "¡hola!", sender: "bot" });
        expect(await data.messages.lastInboundAt(T, c.id)).toBe(m.createdAt);
        await data.conversations.markRead(T, c.id);
        expect((await data.conversations.get(T, c.id))?.unread).toBe(0);
      });

      it("getOrCreate, list filters, search, counts, prefix lookup (LIKE chars are literal), reset", async () => {
        const T = await newTenant("inbox");
        const a = await data.conversations.getOrCreate(T, "whatsapp", "x_1", "");
        expect((await data.conversations.getOrCreate(T, "whatsapp", "x_1", "Lupe")).id).toBe(a.id);
        expect((await data.conversations.get(T, a.id))?.customerName).toBe("Lupe");
        const b = await data.conversations.getOrCreate(T, "messenger", "xy1", "Mario");
        await data.conversations.getOrCreate(T, "simulator", "sim-1", "Sim");
        await data.conversations.setStatus(T, b.id, "needs_human", "human_request");
        await data.conversations.setStatus(T, b.id, "human"); // reason kept
        expect((await data.conversations.get(T, b.id))?.escalationReason).toBe("human_request");
        expect(await data.conversations.countByStatus(T)).toEqual({ bot: 1, needs_human: 0, human: 1, pending: 0, waiting_customer: 0, resolved: 0 });
        expect((await data.conversations.list(T, { channel: "messenger" })).map((c) => c.id)).toEqual([b.id]);
        expect((await data.conversations.list(T, { status: "human" })).map((c) => c.id)).toEqual([b.id]);
        expect((await data.conversations.list(T, { search: "lup" })).map((c) => c.id)).toEqual([a.id]);
        expect((await data.conversations.list(T, { search: "xy" })).map((c) => c.id)).toEqual([b.id]);
        expect(await data.conversations.list(T, { limit: 2 })).toHaveLength(2);
        expect(await data.conversations.listIdsByExternalPrefix(T, "x_")).toEqual([a.id]);
        expect(await data.conversations.findIdByExternal(T, "messenger", "xy1")).toBe(b.id);

        await data.conversations.setState(T, b.id, { offer: { reason: "x" }, misses: 2, botTurns: 4, capOffered: true, orderLock: "123" });
        await data.conversations.resetForBot(T, b.id);
        const r = await data.conversations.get(T, b.id);
        expect(r?.escalationReason).toBeNull();
        expect(r?.state).toEqual({ misses: 0, botTurns: 0, capOffered: false, orderLock: "123" });

        await data.messages.add(T, b.id, { direction: "in", sender: "customer", body: "uno" });
        expect(await data.conversations.delete(T, b.id)).toEqual({ conversations: 1, messages: 1 });
        expect(await data.conversations.get(T, b.id)).toBeNull();
      });

      // H1 (REVIEW-security-2): the legal hold is sticky. Resolve / return to bot / re-escalation / state writes never
      // clear it, the purge keeps the conversation (masked) and the customer lookup reports it as held.
      it("legal hold: set by a safety/legal escalation, kept by resolve, return-to-bot, re-escalation and setState", async () => {
        const T = await newTenant("hold"), O = await newTenant("hold-other");
        const c = await data.conversations.getOrCreate(T, "messenger", `psid-${randomUUID()}`, "Ana");
        const plain = await data.conversations.getOrCreate(T, "messenger", `psid-${randomUUID()}`, "Beto");
        const m = await data.messages.add(T, c.id, { direction: "in", sender: "customer", body: "sacó humo y me quemé" });
        expect((await data.conversations.get(T, c.id))?.legalHold).toBe(false);

        await data.conversations.setStatus(T, c.id, "needs_human", "safety");
        expect((await data.conversations.get(T, c.id))?.legalHold).toBe(true);
        // The inbox "Resolve" sequence (status route): setStatus(resolved) + resetForBot.
        await data.conversations.setStatus(T, c.id, "resolved");
        await data.conversations.resetForBot(T, c.id);
        let r = await data.conversations.get(T, c.id);
        expect(r?.escalationReason).toBeNull(); // display-only reason is cleared...
        expect(r?.legalHold).toBe(true); // ...the hold is not
        // "Return to bot", a later escalation with another reason and an engine state write keep it too.
        await data.conversations.setStatus(T, c.id, "bot");
        await data.conversations.resetForBot(T, c.id);
        await data.conversations.setStatus(T, c.id, "needs_human", "human_request");
        await data.conversations.setState(T, c.id, {});
        r = await data.conversations.get(T, c.id);
        expect(r?.escalationReason).toBe("human_request");
        expect(r?.legalHold).toBe(true);
        // "legal" holds as well; other reasons do not.
        await data.conversations.setStatus(T, plain.id, "needs_human", "no_answer");
        expect((await data.conversations.get(T, plain.id))?.legalHold).toBe(false);
        await data.conversations.setStatus(T, plain.id, "needs_human", "legal");
        await data.conversations.resetForBot(T, plain.id);
        expect((await data.conversations.get(T, plain.id))?.legalHold).toBe(true);

        // Purge: kept (body masked), even though it is idle and its reason is gone.
        await data.conversations.setTimestamps(T, c.id, { lastMessageAt: OLD, createdAt: OLD });
        await data.messages.setCreatedAt(T, m.id, OLD);
        const p = await data.retention.purgeTenant(T, {
          cutoff: new Date(Date.now() - 90 * 86_400_000).toISOString(), maskCutoff: new Date(Date.now() - 365 * 86_400_000).toISOString(), maskedBody: "[masked]",
        });
        expect(p.deletedConversationIds).not.toContain(c.id);
        expect((await data.messages.list(T, c.id)).map((x) => x.body)).toEqual(["[masked]"]);
        // Customer lookups (delete-customer / Meta deletion) see the hold through state.legalHold.
        const found = await data.retention.findCustomerConversations(T, "messenger", c.externalId);
        expect(JSON.parse(found[0].state).legalHold).toBe(true);

        // Cross-tenant: tenant O escalating with T's id holds nothing and changes nothing in T.
        const fresh = await data.conversations.getOrCreate(T, "telegram", `chat-${randomUUID()}`, "Caro");
        await data.conversations.setStatus(O, fresh.id, "needs_human", "safety");
        const f = await data.conversations.get(T, fresh.id);
        expect(f?.legalHold).toBe(false);
        expect(f?.status).toBe("bot");
        expect(await data.conversations.get(O, c.id)).toBeNull();
      });
    });

    // L1 (REVIEW-security-2): suspended / deleted tenants get no webhook routing and no AI budget.
    describe("team inbox: customers, notes, activity, assignment", () => {
      it("a real conversation gets a customer record; the simulator never does", async () => {
        const T = await newTenant("cust");
        const c = await data.conversations.getOrCreate(T, "telegram", "4242", "Ana López");
        expect(c.customerId).toBeTruthy();
        const cust = await data.customers.get(T, c.customerId!);
        expect(cust?.name).toBe("Ana López");
        expect((await data.conversations.getOrCreate(T, "telegram", "4242")).customerId).toBe(c.customerId);
        const sim = await data.conversations.getOrCreate(T, "simulator", "sim-1", "Prueba");
        expect(sim.customerId ?? null).toBeNull();
        const list = await data.customers.list(T);
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ id: c.customerId, conversations: 1, channels: ["telegram"] });
        expect((await data.conversations.list(T, { customerId: c.customerId! })).map((x) => x.id)).toEqual([c.id]);
      });

      it("customer update validates like the database; merge moves conversations and deletes the merged record", async () => {
        const T = await newTenant("merge");
        const a = await data.conversations.getOrCreate(T, "telegram", "1", "Ana");
        const b = await data.conversations.getOrCreate(T, "whatsapp", "5215500000000", "");
        const up = await data.customers.update(T, a.customerId!, { email: " ANA@Example.test ", phone: "+52 55 1234 5678", tags: ["vip", " vip ", "garantía"], notes: "Prefiere WhatsApp" });
        expect(up).toMatchObject({ email: "ana@example.test", phone: "+52 55 1234 5678", tags: ["vip", "garantía"], notes: "Prefiere WhatsApp" });
        await expect(data.customers.update(T, a.customerId!, { email: "no-es-correo" })).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.customers.update(T, a.customerId!, { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) })).rejects.toBeInstanceOf(DataValidationError);
        await data.customers.update(T, b.customerId!, { tags: ["mayoreo"] });
        expect(await data.customers.merge(T, b.customerId!, a.customerId!)).toBe(true);
        expect(await data.customers.get(T, b.customerId!)).toBeNull();
        expect((await data.conversations.get(T, b.id))?.customerId).toBe(a.customerId);
        expect((await data.customers.get(T, a.customerId!))?.tags.sort()).toEqual(["garantía", "mayoreo", "vip"]);
        expect(await data.customers.merge(T, a.customerId!, a.customerId!)).toBe(false);
      });

      it("orphan customers are deleted once their last conversation is gone", async () => {
        const T = await newTenant("orphan");
        const c = await data.conversations.getOrCreate(T, "telegram", "77", "Beto");
        const keep = await data.conversations.getOrCreate(T, "telegram", "78", "Caro");
        await data.conversations.delete(T, c.id);
        expect(await data.customers.deleteOrphans(T)).toBe(0); // too recent: may be linked right now
        expect(await data.customers.deleteOrphans(T, -3_600_000)).toBe(1); // cutoff in the future (the Supabase fake clock runs ahead)
        expect(await data.customers.get(T, c.customerId!)).toBeNull();
        expect(await data.customers.get(T, keep.customerId!)).not.toBeNull();
      });

      it("notes and events: listed in order, only the author deletes a note, gone with the conversation", async () => {
        const T = await newTenant("notes");
        const c = await data.conversations.getOrCreate(T, "telegram", "90", "Dani");
        const u1 = randomUUID(), u2 = randomUUID();
        const n1 = await data.notes.add(T, c.id, { authorUserId: u1, body: "Cliente molesto, llamar mañana" });
        await data.notes.add(T, c.id, { authorUserId: u2, body: "Ya le marqué" });
        expect((await data.notes.list(T, c.id)).map((n) => n.body)).toEqual(["Cliente molesto, llamar mañana", "Ya le marqué"]);
        expect(await data.notes.remove(T, c.id, n1!.id, u2)).toBe(false); // not the author
        const other = await data.conversations.getOrCreate(T, "telegram", "90b");
        expect(await data.notes.remove(T, other.id, n1!.id, u1)).toBe(false); // not through another conversation
        expect(await data.notes.remove(T, c.id, n1!.id, u1)).toBe(true);
        await data.events.add(T, c.id, { actorUserId: null, kind: "handoff", detail: { reason: "safety" } });
        await data.events.add(T, c.id, { actorUserId: u1, kind: "status", detail: { from: "needs_human", to: "human" } });
        const ev = await data.events.list(T, c.id);
        expect(ev.map((e) => e.kind)).toEqual(["handoff", "status"]);
        expect(ev[0].detail).toEqual({ reason: "safety" });
        await data.conversations.delete(T, c.id);
        expect(await data.notes.list(T, c.id)).toEqual([]);
        expect(await data.events.list(T, c.id)).toEqual([]);
      });

      it("countLegalHolds: real held conversations only (simulator and demo- transcripts excluded), uncapped", async () => {
        const T = await newTenant("holds"), U = await newTenant("holds2");
        const demo = await data.conversations.getOrCreate(T, "telegram", "demo-seguridad");
        await data.conversations.setStatus(T, demo.id, "needs_human", "safety");
        const sim = await data.conversations.getOrCreate(T, "simulator", "sim-x");
        await data.conversations.setStatus(T, sim.id, "needs_human", "legal");
        expect(await data.conversations.countLegalHolds(T, "demo-")).toBe(0);
        const real = await data.conversations.getOrCreate(T, "telegram", "777");
        await data.conversations.setStatus(T, real.id, "needs_human", "safety");
        await data.conversations.setStatus(T, real.id, "resolved");
        expect(await data.conversations.countLegalHolds(T, "demo-")).toBe(1);
        expect(await data.conversations.countLegalHolds(U, "demo-")).toBe(0); // cross-tenant
      });

      it("new statuses: pending and waiting_customer are stored, filtered and counted", async () => {
        const T = await newTenant("status2");
        const c = await data.conversations.getOrCreate(T, "telegram", "91");
        await data.conversations.setStatus(T, c.id, "pending");
        expect((await data.conversations.list(T, { status: "pending" })).map((x) => x.id)).toEqual([c.id]);
        await data.conversations.setStatus(T, c.id, "waiting_customer");
        expect((await data.conversations.countByStatus(T)).waiting_customer).toBe(1);
      });

      it("assignment: assign / unassign, filter by assignee and unassigned", async () => {
        const T = await newTenant("assign");
        const user = t.addMember ? await t.addMember(T, `agent-${randomUUID()}@example.test`, "Agente") : randomUUID();
        const c = await data.conversations.getOrCreate(T, "telegram", "92");
        const d = await data.conversations.getOrCreate(T, "telegram", "93");
        expect(await data.conversations.assign(T, c.id, user)).toBe(true);
        expect((await data.conversations.get(T, c.id))?.assignedTo).toBe(user);
        expect((await data.conversations.list(T, { assignedTo: user })).map((x) => x.id)).toEqual([c.id]);
        expect((await data.conversations.list(T, { assignedTo: "none" })).map((x) => x.id)).toEqual([d.id]);
        expect(await data.conversations.assign(T, c.id, null)).toBe(true);
        expect((await data.conversations.get(T, c.id))?.assignedTo ?? null).toBeNull();
      });

      it("cross-tenant negative: A cannot read, change, merge, link or annotate B's customers and conversations", async () => {
        const A = await newTenant("ta"), B = await newTenant("tb");
        const b = await data.conversations.getOrCreate(B, "telegram", "500", "Cliente de B");
        const a = await data.conversations.getOrCreate(A, "telegram", "501", "Cliente de A");
        await data.notes.add(B, b.id, { authorUserId: null, body: "nota de B" });
        await data.events.add(B, b.id, { actorUserId: null, kind: "handoff" });
        expect(await data.customers.get(A, b.customerId!)).toBeNull();
        expect((await data.customers.list(A)).map((c) => c.id)).toEqual([a.customerId]);
        expect(await data.customers.update(A, b.customerId!, { name: "hack" })).toBeNull();
        expect(await data.customers.merge(A, b.customerId!, a.customerId!)).toBe(false);
        expect(await data.customers.merge(A, a.customerId!, b.customerId!)).toBe(false);
        expect(await data.conversations.setCustomer(A, a.id, b.customerId!)).toBe(false);
        expect(await data.conversations.setCustomer(A, b.id, a.customerId!)).toBe(false);
        expect(await data.conversations.assign(A, b.id, randomUUID())).toBe(false);
        expect(await data.notes.add(A, b.id, { authorUserId: null, body: "x" })).toBeNull();
        expect(await data.notes.list(A, b.id)).toEqual([]);
        await data.events.add(A, b.id, { actorUserId: null, kind: "note" });
        expect(await data.events.list(A, b.id)).toEqual([]);
        expect(await data.conversations.list(A, { customerId: b.customerId! })).toEqual([]);
        expect(await data.customers.deleteOrphans(A)).toBe(0);
        // B untouched
        expect((await data.customers.get(B, b.customerId!))?.name).toBe("Cliente de B");
        expect(await data.notes.list(B, b.id)).toHaveLength(1);
        expect(await data.events.list(B, b.id)).toHaveLength(1);
        expect((await data.conversations.get(B, b.id))?.assignedTo ?? null).toBeNull();
      });
    });

    describe("dashboard: period reads and preferences", () => {
      it("messages.listSince / events.listSince return only this tenant's rows since the date", async () => {
        const A = await newTenant("dsa"), B = await newTenant("dsb");
        const a = await data.conversations.getOrCreate(A, "telegram", "1");
        const b = await data.conversations.getOrCreate(B, "telegram", "1");
        const old = await data.messages.add(A, a.id, { direction: "in", sender: "customer", body: "viejo" });
        await data.messages.setCreatedAt(A, old.id, OLD);
        await data.messages.add(A, a.id, { direction: "in", sender: "customer", body: "nuevo" });
        await data.messages.add(B, b.id, { direction: "in", sender: "customer", body: "de B" });
        await data.events.add(A, a.id, { actorUserId: null, kind: "handoff" });
        await data.events.add(B, b.id, { actorUserId: null, kind: "handoff" });
        const since = "2020-01-01T00:00:00.000Z";
        expect((await data.messages.listSince(A, since)).map((m) => m.body)).toEqual(["nuevo"]);
        expect((await data.events.listSince(A, since)).map((e) => e.conversationId)).toEqual([a.id]);
      });

      it("prefs are per person and per business (cross-tenant negative)", async () => {
        const A = await newTenant("dpa"), B = await newTenant("dpb");
        const u = randomUUID(), v = randomUUID();
        expect(await data.dashboardPrefs.get(A, u)).toBeNull();
        await data.dashboardPrefs.save(A, u, ["waiting", "per_day"]);
        await data.dashboardPrefs.save(A, u, ["ai"]);
        await data.dashboardPrefs.save(B, u, ["agents"]);
        expect(await data.dashboardPrefs.get(A, u)).toEqual(["ai"]);
        expect(await data.dashboardPrefs.get(B, u)).toEqual(["agents"]);
        expect(await data.dashboardPrefs.get(A, v)).toBeNull();
      });
    });

    describe("notices: devices, preferences and notices", () => {
      it("per person and per business; cross-tenant negative; a device moves to whoever subscribes it last", async () => {
        const A = await newTenant("pa"), B = await newTenant("pb");
        const u = randomUUID(), v = randomUUID();
        const e1 = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
        expect(await data.push.getPrefs(A, u)).toEqual({ waiting: true, urgent: true, assigned: true });
        await data.push.savePrefs(A, u, { waiting: false, urgent: true, assigned: false });
        expect(await data.push.getPrefs(A, u)).toEqual({ waiting: false, urgent: true, assigned: false });
        expect(await data.push.getPrefs(B, u)).toEqual({ waiting: true, urgent: true, assigned: true });
        await data.push.subscribe(A, u, e1, "Chrome");
        expect((await data.push.devicesFor(A, [u, v])).map((d) => d.endpoint)).toEqual([e1]);
        expect(await data.push.devicesFor(B, [u])).toEqual([]);
        expect(await data.push.unsubscribe(B, u, e1)).toBe(false); // other tenant
        await data.push.subscribe(B, v, e1, "Chrome"); // same device, now another person / business
        expect(await data.push.listDevices(A, u)).toEqual([]);
        expect((await data.push.listDevices(B, v)).map((d) => d.endpoint)).toEqual([e1]);
        await data.push.removeEndpoint(e1);
        expect(await data.push.listDevices(B, v)).toEqual([]);
        await data.push.addNotice(A, u, { kind: "waiting", title: "t1", body: "", url: "/inbox" });
        await data.push.addNotice(B, v, { kind: "urgent", title: "t2", body: "", url: "/inbox" });
        expect((await data.push.latestNotices(u, "2000-01-01T00:00:00.000Z")).map((n) => n.title)).toEqual(["t1"]);
        expect(await data.push.purgeNotices(B, "2999-01-01T00:00:00.000Z")).toBe(1);
        expect((await data.push.latestNotices(u, "2000-01-01T00:00:00.000Z")).map((n) => n.title)).toEqual(["t1"]); // A untouched
      });
    });

    describe("tenant status", () => {
      it("isActive, webhook routing and the AI budget follow tenants.status; other tenants are unaffected", async () => {
        const S = await newTenant("susp"), K = await newTenant("keep");
        const extS = `page-${randomUUID()}`, extK = `page-${randomUUID()}`;
        await data.channels.save(S, "messenger", { status: "connected", publicInfo: { externalId: extS } });
        await data.channels.save(S, "telegram", { status: "connected", publicInfo: { externalId: `bot-${S}` } });
        await data.channels.save(K, "messenger", { status: "connected", publicInfo: { externalId: extK } });
        const hookS = (await data.channels.get(S, "telegram")).webhookId!;
        expect(await data.tenants.isActive(S)).toBe(true);
        expect(await data.channels.findTenantByExternalId("messenger", extS)).toBe(S);
        expect(await data.channels.findByWebhookId("telegram", hookS)).toEqual({ tenantId: S, channel: "telegram" });

        for (const status of ["suspended", "deleted"] as const) {
          await t.setTenantStatus(S, status);
          expect(await data.tenants.isActive(S)).toBe(false);
          expect((await data.tenants.get(S))?.status).toBe(status);
          expect(await data.channels.findTenantByExternalId("messenger", extS)).toBeNull();
          expect(await data.channels.findByWebhookId("telegram", hookS)).toBeNull();
          expect(await data.usage.remaining(S)).toBe(0);
          // The other tenant keeps working.
          expect(await data.tenants.isActive(K)).toBe(true);
          expect(await data.channels.findTenantByExternalId("messenger", extK)).toBe(K);
          expect(await data.usage.remaining(K)).toBe(CAP());
        }
        // The account stays owned while suspended (unique index): another tenant still cannot take it.
        await expect(data.channels.save(K, "telegram", { status: "connected", publicInfo: { externalId: `bot-${S}` } })).rejects.toBeInstanceOf(DataConflictError);

        await t.setTenantStatus(S, "active");
        expect(await data.tenants.isActive(S)).toBe(true);
        expect(await data.channels.findByWebhookId("telegram", hookS)).toEqual({ tenantId: S, channel: "telegram" });
        expect(await data.usage.remaining(S)).toBe(CAP());
        expect(await data.tenants.isActive(randomUUID())).toBe(data.backend === "sqlite"); // SQLite: no row = legacy active
      });
    });

    describe("knowledge", () => {
      it("sections, sources, links and chunks", async () => {
        const T = await newTenant("kn");
        expect((await data.sections.list(T))).toHaveLength(8);
        await data.sections.saveContent(T, "faq", "preguntas");
        await data.sections.setMode(T, "shipping_returns", "file"); // creates the row with empty text
        expect(await data.sections.getRow(T, "shipping_returns")).toMatchObject({ content: "", mode: "file", fileSourceId: null });
        expect(await data.sections.getRow(T, "faq")).toMatchObject({ content: "preguntas", mode: "text" });

        const s1 = await data.sources.create(T, { kind: "link", title: "Envíos", url: "https://t.example/envios" });
        expect(s1).toMatchObject({ kind: "link", status: "pending", url: "https://t.example/envios", filePath: null, error: null });
        expect(await data.sources.exists(T, s1.id)).toBe(true);
        await data.sources.updateStatus(T, s1.id, "indexed", undefined, "texto");
        await data.sources.updateStatus(T, s1.id, "error", "fetch_failed"); // keeps the text
        expect(await data.sources.getText(T, s1.id)).toMatchObject({ status: "error", error: "fetch_failed", text: "texto" });
        expect((await data.sources.list(T)).map((s) => s.id)).toEqual([s1.id]);

        expect(await data.sections.link(T, "shipping_returns", s1.id)).toBe(true);
        expect(await data.sections.link(T, "shipping_returns", s1.id)).toBe(true); // idempotent
        await data.sections.setFile(T, "faq", s1.id);
        expect((await data.sections.sectionsForSource(T, s1.id)).sort()).toEqual(["faq", "shipping_returns"]);
        await data.chunks.replace(T, { sourceId: s1.id }, [{ text: "general" }]);
        await data.chunks.replaceSection(T, "shipping_returns", [{ sourceId: s1.id, title: "Envíos", text: "linked" }, { sourceId: null, title: "", text: "own" }]);
        expect((await data.chunks.list(T)).map((c) => c.text).sort()).toEqual(["general", "linked", "own"]);
        await data.chunks.deleteGeneralForSource(T, s1.id);
        expect((await data.chunks.list(T)).map((c) => c.text).sort()).toEqual(["linked", "own"]);

        expect((await data.sections.removeSourceReferences(T, s1.id)).sort()).toEqual(["faq", "shipping_returns"]);
        expect(await data.sections.listLinks(T)).toEqual([]);
        expect(await data.sections.getRow(T, "faq")).toMatchObject({ mode: "text", fileSourceId: null, content: "preguntas" });
        await data.sources.delete(T, s1.id);
        expect(await data.sources.get(T, s1.id)).toBeNull();
        expect((await data.chunks.list(T)).map((c) => c.text)).toEqual(["own"]);
      });
    });

    describe("settings and brand", () => {
      it("settings default, clamp, tone marker", async () => {
        const T = await newTenant("set");
        const d = await data.settings.get(T);
        expect(d).toMatchObject({ tenantId: T, toneLevel: 3, crossSellLevel: 1, botEnabled: true, languageDefault: "es" });
        const s = await data.settings.save(T, { toneLevel: 9 as never, crossSellLevel: -2 as never, botEnabled: false, businessHours: "L-V 9-18" });
        expect(s).toMatchObject({ toneLevel: 5, crossSellLevel: 0, botEnabled: false, businessHours: "L-V 9-18" });
        expect(await data.settings.isToneSaved(T)).toBe(false);
        await data.settings.markToneSaved(T, "user-1");
        expect(await data.settings.isToneSaved(T)).toBe(true);
      });

      it("brand defaults like Supabase, saves a patch, validates like the CHECK constraints", async () => {
        const T = await newTenant("brand", "Mi Marca");
        expect(await data.brand.get(T)).toMatchObject({
          displayName: "Mi Marca", logoPath: null, primaryColor: "#D11C7F", accentColor: "#16133D", menuBgColor: "#FFFFFF", headingFont: "brand", updatedAt: null,
        });
        const saved = await data.brand.save(T, { primaryColor: "#aa00FF", headingFont: "Inter", logoPath: `${T}/logo.png` });
        expect(saved).toMatchObject({ displayName: "Mi Marca", primaryColor: "#aa00FF", headingFont: "Inter", logoPath: `${T}/logo.png` });
        expect(saved.updatedAt).toBeTruthy();
        await expect(data.brand.save(T, { primaryColor: "red" })).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.brand.save(T, { headingFont: "Inter; } body { x" })).rejects.toBeInstanceOf(DataValidationError);
        await expect(data.brand.save(T, { displayName: "x".repeat(121) })).rejects.toBeInstanceOf(DataValidationError);
        expect((await data.brand.get(T)).primaryColor).toBe("#aa00FF");
        // A row that still holds the pre-"hola conversa" defaults was never customised: it reads as the current
        // defaults (no data migration). Any other colour is kept, and only this tenant is affected.
        const O = await newTenant("brand-other", "Otra");
        await data.brand.save(T, { primaryColor: "#0F766E", accentColor: "#14181F", menuBgColor: "#F6F7F9", headingFont: "system" });
        expect(await data.brand.get(T)).toMatchObject({ primaryColor: "#D11C7F", accentColor: "#16133D", menuBgColor: "#FFFFFF", headingFont: "brand" });
        await data.brand.save(O, { primaryColor: "#0F766E", accentColor: "#14181F", menuBgColor: "#F6F7F9", headingFont: "serif" });
        expect(await data.brand.get(O)).toMatchObject({ primaryColor: "#0F766E", headingFont: "serif" });
        expect((await data.brand.get(T)).headingFont).toBe("brand");
      });
    });

    describe("usage, audit, limiter, rate limits", () => {
      it("AI usage accumulates per tenant and calendar month (UTC)", async () => {
        const T = await newTenant("use");
        await data.usage.record(T, { inputTokens: 120, outputTokens: 30 }, new Date("2026-11-03T10:00:00Z"));
        const r = await data.usage.record(T, { inputTokens: 80, outputTokens: 20 }, new Date("2026-11-30T23:59:00Z"));
        expect(r).toEqual({ tenantId: T, period: "2026-11-01", requests: 2, inputTokens: 200, outputTokens: 50 });
        await data.usage.record(T, { requests: 1, inputTokens: 5 }, new Date("2026-12-01T00:00:00Z"));
        expect(await data.usage.get(T, "2026-11-01")).toMatchObject({ requests: 2, inputTokens: 200 });
        expect(await data.usage.get(T, "2026-12-01")).toMatchObject({ requests: 1, inputTokens: 5, outputTokens: 0 });
        expect(await data.usage.record(T, { inputTokens: -50 }, new Date("2026-12-02T00:00:00Z"))).toMatchObject({ inputTokens: 5 });
      });

      it("AI usage per model: split cache, normalised model keys, offline/unknown not stored, total unchanged", async () => {
        const T = await newTenant("mdl");
        const at = new Date("2026-11-10T10:00:00Z");
        // input 1000 total = 600 uncached + 100 cache write + 300 cache read.
        const r = await data.usage.record(T, { inputTokens: 1000, outputTokens: 50, model: "Claude-Haiku-5-5-20261001", cacheWriteTokens: 100, cacheReadTokens: 300 }, at);
        expect(r).toMatchObject({ requests: 1, inputTokens: 1000, outputTokens: 50 }); // the cap keeps counting the TOTAL
        await data.usage.record(T, { inputTokens: 10, outputTokens: 5, model: "claude-haiku-5-5" }, at);
        await data.usage.record(T, { inputTokens: 200, outputTokens: 20, model: "claude-sonnet-5-5" }, at);
        await data.usage.record(T, { inputTokens: 7, outputTokens: 1, model: "offline" }, at);
        await data.usage.record(T, { inputTokens: 8, outputTokens: 1, model: "unknown" }, at);
        await data.usage.record(T, { inputTokens: 9, outputTokens: 1 }, at);
        await data.usage.record(T, { inputTokens: 3, outputTokens: 1, model: "Weird Model!" }, at);
        await data.usage.record(T, { inputTokens: 5, outputTokens: 1, model: "claude-haiku-5-5", cacheReadTokens: 50 }, at); // cache > total: uncached never negative
        await data.usage.record(T, { inputTokens: 40, outputTokens: 4, model: "claude-haiku-5-5" }, new Date("2026-12-02T00:00:00Z")); // other month
        expect(await data.usage.get(T, "2026-11-01")).toMatchObject({ requests: 8, inputTokens: 1000 + 10 + 200 + 7 + 8 + 9 + 3 + 5 });
        expect(await data.usage.byModel(T, "2026-11-01")).toEqual([
          { model: "claude-haiku-5-5", requests: 3, inputTokens: 600 + 10 + 0, cacheWriteTokens: 100, cacheReadTokens: 300 + 50, outputTokens: 56 },
          { model: "claude-sonnet-5-5", requests: 1, inputTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 20 },
          { model: "other", requests: 1, inputTokens: 3, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1 },
        ]);
        expect(await data.usage.byModel(T, "2026-12-01")).toHaveLength(1);
        expect(await data.usage.byModel(T, "2001-01-01")).toEqual([]);
      });

      it("platform.aiUsage: last months oldest first, per model and total, clamped to 1..12", async () => {
        const T = await newTenant("aiu");
        await data.usage.record(T, { inputTokens: 100, outputTokens: 10, model: "claude-haiku-5-5" }, new Date("2026-09-15T00:00:00Z"));
        await data.usage.record(T, { inputTokens: 50, outputTokens: 5 }, new Date("2026-09-16T00:00:00Z")); // no model: only in the total
        await data.usage.record(T, { inputTokens: 300, outputTokens: 30, model: "claude-opus-5-5", cacheWriteTokens: 100 }, new Date("2026-11-02T00:00:00Z"));
        const now = new Date("2026-11-30T12:00:00Z");
        const m = await data.platform.aiUsage({ tenantId: T, now, months: 4 });
        expect(m.map((x) => x.period)).toEqual(["2026-08-01", "2026-09-01", "2026-10-01", "2026-11-01"]);
        expect(m[0]).toMatchObject({ total: { requests: 0, inputTokens: 0, outputTokens: 0 }, models: [] });
        expect(m[1].total).toEqual({ requests: 2, inputTokens: 150, outputTokens: 15 });
        expect(m[1].models).toEqual([{ model: "claude-haiku-5-5", requests: 1, inputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 10 }]);
        expect(m[3].models).toEqual([{ model: "claude-opus-5-5", requests: 1, inputTokens: 200, cacheWriteTokens: 100, cacheReadTokens: 0, outputTokens: 30 }]);
        expect(await data.platform.aiUsage({ tenantId: T, now, months: 99 })).toHaveLength(12);
        expect(await data.platform.aiUsage({ tenantId: T, now, months: 0 })).toHaveLength(1);
        expect(await data.platform.aiUsage({ now })).toHaveLength(6);
        // Another business never shows up in a business-filtered read.
        const U = await newTenant("aiu2");
        await data.usage.record(U, { inputTokens: 1, outputTokens: 1, model: "claude-haiku-5-5" }, new Date("2026-11-03T00:00:00Z"));
        expect((await data.platform.aiUsage({ tenantId: T, now, months: 1 }))[0].models).toHaveLength(1);
        expect((await data.platform.aiUsage({ tenantId: U, now, months: 1 }))[0].models[0]).toMatchObject({ model: "claude-haiku-5-5", requests: 1, inputTokens: 1 });
      });

      it("model price list: seeded with the official prices, editable, validated like the CHECK constraints", async () => {
        const seeded = await data.platform.modelPrices();
        expect(seeded.map((p) => p.model)).toEqual(expect.arrayContaining(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]));
        expect(seeded.find((p) => p.model === "claude-haiku-5-5")).toMatchObject({ model: "claude-haiku-5-5", label: "Claude Haiku 5.5", inputPerMtok: 0.1, cacheWritePerMtok: 0.125, cacheReadPerMtok: 0.01, outputPerMtok: 0.5 });
        const id = `test-model-${Math.floor(Math.random() * 1e6)}`;
        const price = { model: id, label: "Test", inputPerMtok: 1.5, cacheWritePerMtok: 1.875, cacheReadPerMtok: 0.15, outputPerMtok: 7.5 };
        const actor = randomUUID();
        await data.platform.setModelPrice(price, actor);
        const stored = (await data.platform.modelPrices()).find((p) => p.model === id);
        expect(stored).toMatchObject(price);
        expect(Number.isNaN(Date.parse(stored?.updatedAt ?? ""))).toBe(false);
        await data.platform.setModelPrice({ ...price, outputPerMtok: 9 }, actor); // upsert
        expect((await data.platform.modelPrices()).filter((p) => p.model === id)).toEqual([expect.objectContaining({ ...price, outputPerMtok: 9 })]);
        for (const bad of [{ model: "Bad Model" }, { model: "" }, { inputPerMtok: -1 }, { outputPerMtok: 1001 }, { cacheReadPerMtok: 0.00001 }, { cacheWritePerMtok: Number.NaN }, { label: "x".repeat(81) }])
          await expect(data.platform.setModelPrice({ ...price, ...bad } as never, actor)).rejects.toBeInstanceOf(DataValidationError);
      });

      it("audit log find / list / deleteByActor", async () => {
        const T = await newTenant("aud");
        await data.audit.log(T, "u1", "a.one", "d1");
        await data.audit.log(T, "u2", "a.two", "d2");
        await data.audit.log(T, "u1", "a.two", "d3");
        expect(await data.audit.find(T, { action: "a.two", actor: "u2" })).toBe("d2");
        expect((await data.audit.list(T, { actor: "u1" })).map((r) => r.detail)).toEqual(["d1", "d3"]);
        expect(await data.audit.deleteByActor(T, "u1")).toBe(2);
        expect((await data.audit.list(T)).map((r) => r.actor)).toEqual(["u2"]);
      });

      it("limiter counts by window (epoch ms) and prunes", async () => {
        const T = await newTenant("lim"); const now = Date.now();
        await data.limiter.recordLookupFailure(T, "o1", "e1", now - 5000, 0);
        await data.limiter.recordLookupFailure(T, "o2", "e1", now - 1000, 0);
        expect(await data.limiter.countLookupFailures(T, now - 10_000)).toBe(2);
        expect(await data.limiter.countLookupFailures(T, now - 3000)).toBe(1);
        expect(await data.limiter.countLookupFailures(T, 0, { emailHash: "e1" })).toBe(2);
        expect(await data.limiter.countLookupFailures(T, 0, { orderHash: "o1" })).toBe(1);
        await data.limiter.recordLookupFailure(T, "o3", "e3", now, now - 2000); // prunes the -5000 row
        expect(await data.limiter.countLookupFailures(T, 0)).toBe(2);
        const conv = randomUUID();
        expect(await data.limiter.recordInbound(T, conv, now - 4000, 0, now - 10_000)).toBe(1);
        expect(await data.limiter.recordInbound(T, conv, now, now - 3000, now - 10_000)).toBe(1); // pruned the first
      });

      it("rate limits: fixed window and login failure counters", async () => {
        const key = `rl-${randomUUID()}`; const t0 = 1_000_000;
        expect(await data.rateLimits.hit(key, 2, 60_000, t0)).toEqual({ ok: true, retryAfterS: 0 });
        expect(await data.rateLimits.hit(key, 2, 60_000, t0 + 1000)).toEqual({ ok: true, retryAfterS: 0 });
        expect(await data.rateLimits.hit(key, 2, 60_000, t0 + 2000)).toEqual({ ok: false, retryAfterS: 58 });
        expect(await data.rateLimits.hit(key, 2, 60_000, t0 + 60_000)).toEqual({ ok: true, retryAfterS: 0 });

        const lk = `login-${randomUUID()}`; const now = Date.now();
        await data.rateLimits.recordLoginFailure([lk, `${lk}-ip`], now);
        await data.rateLimits.recordLoginFailure([lk], now);
        expect(await data.rateLimits.countLoginFailures(lk, now - 1000)).toBe(2);
        expect(await data.rateLimits.countLoginFailures(`${lk}-ip`, now - 1000)).toBe(1);
        await data.rateLimits.clearLoginFailures(lk);
        expect(await data.rateLimits.countLoginFailures(lk, 0)).toBe(0);
        const old = `old-${randomUUID()}`;
        await data.rateLimits.recordLoginFailure([old], 1000);
        expect(await data.rateLimits.purge(2000)).toBeGreaterThanOrEqual(1);
        expect(await data.rateLimits.countLoginFailures(old, 0)).toBe(0);
      });
    });

    describe("retention", () => {
      it("purge deletes old data, keeps legal hold (masked), customer lookups/export/delete", async () => {
        const T = await newTenant("ret"); const psid = `psid-${randomUUID()}`;
        const old = await data.conversations.getOrCreate(T, "messenger", "psid-old", "Viejo");
        await data.messages.add(T, old.id, { direction: "in", sender: "customer", body: "viejo" });
        const heldC = await data.conversations.getOrCreate(T, "messenger", "psid-held", "Retenido");
        const hm = await data.messages.add(T, heldC.id, { direction: "in", sender: "customer", body: "amenaza" });
        await data.conversations.setStatus(T, heldC.id, "needs_human", "safety");
        const fresh = await data.conversations.getOrCreate(T, "messenger", psid, "Nuevo");
        await data.messages.add(T, fresh.id, { direction: "in", sender: "customer", body: "nuevo" });
        for (const c of [old, heldC]) await data.conversations.setTimestamps(T, c.id, { lastMessageAt: OLD, createdAt: OLD });
        for (const m of await data.messages.list(T, old.id)) await data.messages.setCreatedAt(T, m.id, OLD);
        await data.messages.setCreatedAt(T, hm.id, OLD);

        const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString();
        const maskCutoff = new Date(Date.now() - 365 * 86_400_000).toISOString();
        const p = await data.retention.purgeTenant(T, { cutoff, maskCutoff, maskedBody: "[masked]" });
        expect(p).toEqual({ messagesDeleted: 1, conversationsDeleted: 1, messagesMasked: 1, deletedConversationIds: [old.id] });
        expect(await data.conversations.get(T, old.id)).toBeNull();
        const kept = await data.messages.list(T, heldC.id);
        expect(kept.map((m) => m.body)).toEqual(["[masked]"]);
        expect(kept[0].meta.masked).toBeTruthy();

        const found = await data.retention.findCustomerConversations(T, "messenger", psid);
        expect(found.map((c) => c.id)).toEqual([fresh.id]);
        expect(JSON.parse(found[0].state)).toEqual({});
        expect((await data.retention.exportMessages(T, fresh.id)).map((m) => m.body)).toEqual(["nuevo"]);
        expect(await data.retention.findMetaDeletionTargets(psid)).toEqual([{ tenantId: T, channel: "messenger" }]);
        expect(await data.retention.deleteConversations(T, [fresh.id, heldC.id])).toEqual({ conversations: 2, messages: 2 });
        expect(await data.retention.findMetaDeletionTargets(psid)).toEqual([]);

        const code = `code-${randomUUID()}`;
        expect(await data.retention.metaDeletionReceived(code)).toBe(false);
        await data.audit.log(T, "meta", "privacy.meta_deletion_request", JSON.stringify({ confirmation_code: code }));
        expect(await data.retention.metaDeletionReceived(code)).toBe(true);
      });
    });
  });
}
