// Pure billing logic: subscription snapshot, plan resolution, state transitions, stale events, money text, offer amounts.
import { describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { SUBSCRIPTION_STATUSES, type SubscriptionStatus } from "@/lib/data/types";
import { fmtDay, formatMoney, priceLine, taxNote } from "../format";
import { pesosToCents } from "../offers";
import { decideSubscription, graceExpired, planOfSnapshot, snapshotFromSubscription, tenantPlanFor } from "../sync";
import { isPaying, stripeCustomerUrl, summarizeBilling } from "@/lib/platform/console";

const END = 1_800_000_000; // 2027-01-15T08:00:00Z
const sub = (over: Record<string, unknown> = {}) => ({
  id: "sub_1", object: "subscription", customer: "cus_1", status: "active", cancel_at_period_end: false, cancel_at: null,
  items: { data: [{ current_period_end: END, price: { id: "price_pro", product: "prod_pro", unit_amount: 29900, currency: "MXN" } }] },
  ...over,
}) as unknown as Stripe.Subscription;

describe("snapshotFromSubscription", () => {
  it("flattens the subscription (ids from strings or expanded objects, lower-case currency, period end ISO)", () => {
    expect(snapshotFromSubscription(sub())).toEqual({
      subscriptionId: "sub_1", customerId: "cus_1", status: "active", priceId: "price_pro", productId: "prod_pro", amount: 29900, currency: "mxn",
      currentPeriodEnd: new Date(END * 1000).toISOString(), cancelAtPeriodEnd: false, cancelAt: null, livemode: null,
    });
    const expanded = snapshotFromSubscription(sub({ customer: { id: "cus_2" }, items: { data: [{ current_period_end: END, price: { id: "price_x", product: { id: "prod_x" }, unit_amount: 100, currency: "mxn" } }] } }));
    expect(expanded).toMatchObject({ customerId: "cus_2", priceId: "price_x", productId: "prod_x" });
  });
  it("cancelling at the period end or on a set date both mean it will not renew, and cancel_at keeps its OWN date", () => {
    const atEnd = snapshotFromSubscription(sub({ cancel_at_period_end: true }))!;
    expect(atEnd).toMatchObject({ cancelAtPeriodEnd: true, cancelAt: new Date(END * 1000).toISOString() }); // the period end
    const onDate = snapshotFromSubscription(sub({ cancel_at: END + 5 * 86400 }))!;
    expect(onDate).toMatchObject({ cancelAtPeriodEnd: true, cancelAt: new Date((END + 5 * 86400) * 1000).toISOString() }); // not the period end
    expect(snapshotFromSubscription(sub())).toMatchObject({ cancelAtPeriodEnd: false, cancelAt: null });
  });
  it("livemode comes from the subscription object", () => {
    expect(snapshotFromSubscription(sub({ livemode: true }))?.livemode).toBe(true);
    expect(snapshotFromSubscription(sub({ livemode: false }))?.livemode).toBe(false);
    expect(snapshotFromSubscription(sub())?.livemode).toBeNull();
  });
  it("the latest item period end wins; no items still works", () => {
    const two = sub({ items: { data: [{ current_period_end: END, price: { id: "a" } }, { current_period_end: END + 86400, price: { id: "b" } }] } });
    expect(snapshotFromSubscription(two)?.currentPeriodEnd).toBe(new Date((END + 86400) * 1000).toISOString());
    expect(snapshotFromSubscription(sub({ items: { data: [] } }))).toMatchObject({ priceId: null, amount: null, currency: null, currentPeriodEnd: null });
  });
  it("a malformed subscription is not usable", () => {
    expect(snapshotFromSubscription(sub({ id: "" }))).toBeNull();
    expect(snapshotFromSubscription(sub({ customer: null }))).toBeNull();
    expect(snapshotFromSubscription(sub({ status: "weird" }))).toBeNull();
    expect(snapshotFromSubscription(null as never)).toBeNull();
  });
});

describe("planOfSnapshot", () => {
  const ctx = { proPriceId: "price_pro", businessProductId: "prod_biz", ownsOfferPrice: false };
  it("Pro by its price, Negocio by this business's quote or by the Negocio product, otherwise unknown", () => {
    expect(planOfSnapshot({ priceId: "price_pro", productId: "prod_pro" }, ctx)).toBe("pro");
    expect(planOfSnapshot({ priceId: "price_q", productId: "prod_other" }, { ...ctx, ownsOfferPrice: true })).toBe("business");
    expect(planOfSnapshot({ priceId: "price_q", productId: "prod_biz" }, ctx)).toBe("business");
    expect(planOfSnapshot({ priceId: "price_q", productId: "prod_other" }, ctx)).toBeNull();
    expect(planOfSnapshot({ priceId: null, productId: null }, ctx)).toBeNull();
  });
  it("an unset configuration never matches an empty id", () => {
    expect(planOfSnapshot({ priceId: "", productId: "" }, { proPriceId: "", businessProductId: "", ownsOfferPrice: false })).toBeNull();
    expect(planOfSnapshot({ priceId: "price_pro", productId: "prod_x" }, { proPriceId: "", businessProductId: "", ownsOfferPrice: false })).toBeNull();
  });
});

describe("tenantPlanFor: every subscription status", () => {
  const table: [SubscriptionStatus, "pro" | "business" | null, string | null][] = [
    ["active", "pro", "pro"], ["trialing", "business", "business"], ["past_due", "pro", "pro"], // past_due keeps the plan
    ["canceled", "pro", "free"], ["unpaid", "business", "free"], ["incomplete_expired", "pro", "free"], // back to free
    ["paused", "pro", "free"], // not paying: back to free
    ["incomplete", "pro", null], // unchanged
    ["active", null, null], // a price we do not know never changes the plan
  ];
  for (const [status, plan, expected] of table) it(`${status} + ${plan ?? "unknown plan"} -> ${expected ?? "unchanged"}`, () => expect(tenantPlanFor(status, plan)).toBe(expected));
  it("past_due keeps the plan only during the grace period", () => {
    expect(tenantPlanFor("past_due", "pro", false)).toBe("pro");
    expect(tenantPlanFor("past_due", "business", true)).toBe("free");
  });
  it("every status has an answer", () => { for (const s of SUBSCRIPTION_STATUSES) expect(() => tenantPlanFor(s, "pro")).not.toThrow(); });
});

describe("past_due grace period", () => {
  const since = "2026-12-01T00:00:00.000Z";
  it("counts whole days from the first time we saw past_due", () => {
    expect(graceExpired(since, new Date("2026-12-14T23:59:59Z"), 14)).toBe(false);
    expect(graceExpired(since, new Date("2026-12-15T00:00:00Z"), 14)).toBe(true);
    expect(graceExpired(since, new Date("2026-12-01T00:00:00Z"), 0)).toBe(true);
    expect(graceExpired(null, new Date("2030-01-01T00:00:00Z"), 14)).toBe(false);
    expect(graceExpired("garbage", new Date("2030-01-01T00:00:00Z"), 14)).toBe(false);
  });
});

describe("decideSubscription", () => {
  const snap = snapshotFromSubscription(sub({ livemode: false }))!;
  const NOW = new Date("2026-12-10T12:00:00Z");
  it("an active quoted subscription stores everything, sets the plan and accepts the quote", () => {
    const d = decideSubscription(snap, "business", NOW);
    expect(d.patch).toMatchObject({ stripeSubscriptionId: "sub_1", status: "active", plan: "business", priceId: "price_pro", amount: 29900, currency: "mxn", cancelAtPeriodEnd: false, cancelAt: null, pastDueSince: null, livemode: false });
    expect("syncedAt" in d.patch).toBe(false); // the compare-and-set timestamp is passed separately, from the START of the retrieval
    expect(d.tenantPlan).toBe("business");
    expect(d.acceptOfferPrice).toBe("price_pro");
  });
  it("Pro never accepts a quote; an unknown plan keeps the stored plan out of the patch", () => {
    expect(decideSubscription(snap, "pro", NOW).acceptOfferPrice).toBeNull();
    const unknown = decideSubscription(snap, null, NOW);
    expect("plan" in unknown.patch).toBe(false);
    expect(unknown.tenantPlan).toBeNull();
  });
  it("deleted forces canceled and the free plan even if the payload still says active", () => {
    const d = decideSubscription({ ...snap, cancelAtPeriodEnd: true, cancelAt: "2027-01-01T00:00:00.000Z" }, "pro", NOW, { deleted: true });
    expect(d.patch).toMatchObject({ status: "canceled", cancelAtPeriodEnd: false, cancelAt: null });
    expect(d.tenantPlan).toBe("free");
    expect(d.acceptOfferPrice).toBeNull();
  });
  it("past_due: remembers when it first appeared, keeps that time, keeps the plan until the grace ends, then free; leaving past_due clears it", () => {
    const pd = { ...snap, status: "past_due" as const };
    const first = decideSubscription(pd, "pro", NOW);
    expect(first.patch.pastDueSince).toBe(NOW.toISOString());
    expect(first.tenantPlan).toBe("pro");
    const later = decideSubscription(pd, "pro", new Date("2026-12-20T00:00:00Z"), { prevPastDueSince: "2026-12-01T00:00:00.000Z", graceDays: 14 });
    expect(later.patch.pastDueSince).toBe("2026-12-01T00:00:00.000Z"); // not reset by a later event
    expect(later.tenantPlan).toBe("free");
    expect(decideSubscription(pd, "pro", new Date("2026-12-10T00:00:00Z"), { prevPastDueSince: "2026-12-01T00:00:00.000Z", graceDays: 14 }).tenantPlan).toBe("pro");
    expect(decideSubscription(snap, "pro", NOW, { prevPastDueSince: "2026-12-01T00:00:00.000Z" }).patch.pastDueSince).toBeNull();
    expect(decideSubscription({ ...snap, status: "paused" }, "pro", NOW).tenantPlan).toBe("free");
  });
});

describe("console billing summary", () => {
  it("'Pagando' is active + trialing everywhere; MRR adds their MXN amounts; past_due is counted apart; other currencies are not added", () => {
    const s = summarizeBilling([
      { status: "active", amount: 29900, currency: "mxn" }, { status: "active", amount: 49900, currency: "mxn" },
      { status: "past_due", amount: 29900, currency: "mxn" }, { status: "trialing", amount: 29900, currency: "mxn" },
      { status: "canceled", amount: 29900, currency: "mxn" }, { status: "active", amount: 1000, currency: "usd" }, { status: null, amount: null, currency: null },
    ]);
    expect(s).toEqual({ mrr: 109700, paying: 4, pastDue: 1, otherCurrency: 1 });
    for (const st of ["active", "trialing"] as const) expect(isPaying(st)).toBe(true);
    for (const st of ["past_due", "canceled", "unpaid", "incomplete", "paused", null, undefined] as const) expect(isPaying(st)).toBe(false);
    expect(summarizeBilling([])).toEqual({ mrr: 0, paying: 0, pastDue: 0, otherCurrency: 0 });
  });
  it("the Stripe dashboard link follows the mode and only accepts customer ids", () => {
    expect(stripeCustomerUrl("cus_ABC123", "test")).toBe("https://dashboard.stripe.com/test/customers/cus_ABC123");
    expect(stripeCustomerUrl("cus_ABC123", "live")).toBe("https://dashboard.stripe.com/customers/cus_ABC123");
    for (const bad of [null, "sub_1", "cus_x/../y", "cus_a b"]) expect(stripeCustomerUrl(bad, "live")).toBeNull();
    expect(stripeCustomerUrl("cus_ABC123", null)).toBeNull();
  });
});

describe("money and dates", () => {
  it("pesosToCents accepts what a person types and rejects the rest", () => {
    expect(pesosToCents("499")).toBe(49900);
    expect(pesosToCents("499.5")).toBe(49950);
    expect(pesosToCents("1,299.00")).toBe(129900);
    expect(pesosToCents(" $ 1 499.50 ")).toBe(149950);
    expect(pesosToCents(10)).toBe(1000);
    for (const bad of ["", "abc", "-5", "1.234", "12345678", "1e3", "5,5,5x", "0x10"]) expect(pesosToCents(bad), bad).toBeNull();
  });
  it("formatMoney / priceLine / taxNote", () => {
    expect(formatMoney(29900, "mxn", "es")).toBe("$299 MXN");
    expect(formatMoney(29950, "mxn", "es")).toBe("$299.50 MXN");
    expect(formatMoney(129900, "mxn", "en")).toBe("$1,299 MXN");
    expect(formatMoney(5000, "eur", "es")).toBe("50 EUR");
    expect(priceLine({ amount: 29900, currency: "mxn", taxBehavior: "inclusive" }, "es")).toBe("$299 MXN al mes, IVA incluido");
    expect(priceLine({ amount: 29900, currency: "mxn", taxBehavior: "exclusive" }, "es")).toBe("$299 MXN al mes, + IVA");
    expect(priceLine({ amount: 29900, currency: "mxn", taxBehavior: "inclusive" }, "en")).toBe("$299 MXN per month, VAT included");
    expect(priceLine({ amount: 29900, currency: "mxn", taxBehavior: "unspecified" }, "es")).toBe("$299 MXN al mes");
    expect(taxNote("unspecified", "es")).toBe("");
  });
  it("fmtDay is UTC and empty for garbage", () => {
    expect(fmtDay("2027-01-15T23:30:00.000Z", "es")).toBe("15 de enero");
    expect(fmtDay("2027-01-15T00:30:00.000Z", "en")).toBe("January 15");
    expect(fmtDay("nope", "es")).toBe("");
  });
});
