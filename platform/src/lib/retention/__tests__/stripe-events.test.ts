// The retention job forgets Stripe event ids (idempotency rows, id + type only) after 90 days; recent ones stay so
// Stripe's retries are still recognised.
import "@/e2e/setup";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getDb } from "@/lib/db";
import { getData } from "@/lib/data";
import { purgeOldData, STRIPE_EVENT_RETENTION_DAYS } from "..";

const evt = () => `evt_${randomUUID().replace(/-/g, "")}`;

describe("purgeOldData: Stripe event ids", () => {
  it("deletes ids older than 90 days and keeps newer ones", async () => {
    const old = evt(), recent = evt(), edge = evt();
    const data = getData();
    for (const id of [old, recent, edge]) { expect(await data.billing.claimEvent(id, "invoice.paid")).toBe("claimed"); await data.billing.completeEvent(id); }
    const day = 86_400_000;
    const set = (id: string, ageDays: number) => getDb().prepare("UPDATE stripe_events SET received_at = ? WHERE id = ?").run(new Date(Date.now() - ageDays * day).toISOString(), id);
    set(old, STRIPE_EVENT_RETENTION_DAYS + 5); set(edge, STRIPE_EVENT_RETENTION_DAYS - 1); set(recent, 1);
    const res = await purgeOldData();
    expect(res.stripeEventsDeleted).toBeGreaterThanOrEqual(1);
    expect(await data.billing.claimEvent(old, "invoice.paid")).toBe("claimed"); // forgotten: claimable again
    expect(await data.billing.claimEvent(recent, "invoice.paid")).toBe("duplicate"); // still remembered
    expect(await data.billing.claimEvent(edge, "invoice.paid")).toBe("duplicate");
    expect(STRIPE_EVENT_RETENTION_DAYS).toBe(90);
  });
  it("a per-tenant purge never touches the platform-level event table", async () => {
    const id = evt();
    await getData().billing.claimEvent(id, "invoice.paid");
    await getData().billing.completeEvent(id);
    getDb().prepare("UPDATE stripe_events SET received_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", id);
    const res = await purgeOldData("some-tenant");
    expect(res.stripeEventsDeleted).toBe(0);
    expect(await getData().billing.claimEvent(id, "invoice.paid")).toBe("duplicate");
  });
});
