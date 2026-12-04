// Billing pure rules (plan caps, offer amounts, fiscal data shapes, patch validation) and the parity between the
// rules in code (SQLite + fake + both repos) and the Supabase migration 20261201120000_billing.sql.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DataValidationError } from "../errors";
import {
  REGIMES_FISICA, REGIMES_MORAL, rfcDateValid, PLAN_UIA, SUPABASE_FREE_TOKEN_CAP, TENANT_DEFAULTS, TOKENS_PER_UIA_GUARD, UIA_PACK, hasLiveSubscription, isPlan, planAiCap, planPatch, uiaRemaining, validateBillingPatch, validateOfferAmount, validateTaxInfo,
} from "../rules";
import { SUBSCRIPTION_STATUSES } from "../types";

describe("plans, UIA and the hidden token guard", () => {
  it("UIA per plan match the owner's decision (1 UIA = 1 answer) and the pack is 4,000 UIA for $490 + IVA", () => {
    expect(PLAN_UIA).toEqual({ free: 0, basic: 4_000, pro: 12_000, business: 40_000 });
    expect(UIA_PACK).toEqual({ units: 4_000, priceMxn: 490 });
  });
  it("free keeps the backend's new-tenant token cap; paid plans get UIA x TOKENS_PER_UIA_GUARD", () => {
    expect(planAiCap("free", "supabase")).toBe(SUPABASE_FREE_TOKEN_CAP);
    expect(planAiCap("free", "sqlite")).toBe(TENANT_DEFAULTS.aiMonthlyTokenCap);
    expect(planAiCap("basic", "supabase")).toBe(4_000 * TOKENS_PER_UIA_GUARD);
    expect(planAiCap("pro", "sqlite")).toBe(12_000 * TOKENS_PER_UIA_GUARD);
    expect(planAiCap("business", "supabase")).toBe(40_000 * TOKENS_PER_UIA_GUARD);
    expect(planPatch("pro", "supabase")).toEqual({ plan: "pro", aiMonthlyUia: 12_000, aiMonthlyTokenCap: 12_000 * TOKENS_PER_UIA_GUARD });
    expect(planPatch("free", "sqlite")).toEqual({ plan: "free", aiMonthlyUia: 0, aiMonthlyTokenCap: TENANT_DEFAULTS.aiMonthlyTokenCap });
  });
  it("isPlan accepts only the four plans", () => {
    for (const p of ["free", "basic", "pro", "business"]) expect(isPlan(p)).toBe(true);
    for (const p of ["", "Pro", "enterprise", null, 1]) expect(isPlan(p)).toBe(false);
  });
  it("uiaRemaining = unused monthly UIA + pack balance, never negative", () => {
    expect(uiaRemaining(4_000, 1_000, 0)).toBe(3_000);
    expect(uiaRemaining(4_000, 5_000, 4_000)).toBe(4_000); // overflow is counted in pack_used, not subtracted twice
    expect(uiaRemaining(0, 0, 0)).toBe(0);
    expect(uiaRemaining(0, 10, 250)).toBe(250);
    expect(uiaRemaining(-5, Number.NaN, -3)).toBe(0);
  });
});

describe("validateOfferAmount", () => {
  it("accepts whole centavos between 10.00 and 1,000,000.00", () => {
    expect(validateOfferAmount(1000)).toBe(1000);
    expect(validateOfferAmount(49900)).toBe(49900);
    expect(validateOfferAmount(100_000_000)).toBe(100_000_000);
    for (const bad of [0, -1, 999, 100_000_001, 10.5, NaN, "5000", null]) expect(() => validateOfferAmount(bad)).toThrow(DataValidationError);
  });
});

describe("validateTaxInfo", () => {
  const ok = { rfc: "XAXX010101000", legalName: "Negocio SA de CV", taxRegime: "612", postalCode: "06600", cfdiUse: "G03", email: "facturas@example.test" };
  it("normalises (RFC upper case without spaces, name spaces, e-mail lower case)", () => {
    expect(validateTaxInfo({ ...ok, rfc: " gode 561231 gr8 ", legalName: " A   B ", email: " A@B.TEST ", cfdiUse: "p01" }))
      .toMatchObject({ rfc: "GODE561231GR8", legalName: "A B", email: "a@b.test", cfdiUse: "P01" });
    expect(validateTaxInfo({ ...ok, rfc: "ÑAB010101AB1", taxRegime: "601" }).rfc).toBe("ÑAB010101AB1"); // 12 characters (company), with Ñ
    expect(validateTaxInfo({ ...ok, rfc: "&AB010101AB1", taxRegime: "603" }).rfc).toBe("&AB010101AB1");
  });
  it("rejects the wrong shapes", () => {
    const field = (bad: Record<string, string>) => { try { validateTaxInfo({ ...ok, ...bad }); return "ok"; } catch (e) { return (e as DataValidationError).field; } };
    expect(field({ rfc: "GODE561231GR" })).toBe("rfc"); // 12 chars but the person shape needs 4 letters + 6 digits + 3
    expect(field({ rfc: "XAX010101000X1" })).toBe("rfc");
    expect(field({ rfc: "XAXX01010100" })).toBe("rfc");
    expect(field({ legalName: "   " })).toBe("legalName");
    expect(field({ legalName: "x".repeat(255) })).toBe("legalName");
    expect(field({ taxRegime: "60" })).toBe("taxRegime");
    expect(field({ taxRegime: "601" })).toBe("taxRegime"); // a company regime on a 13-character (person) RFC
    expect(field({ rfc: "ABC010101AB1", taxRegime: "612" })).toBe("taxRegime"); // a person regime on a 12-character (company) RFC
    expect(field({ taxRegime: "999" })).toBe("taxRegime");
    expect(field({ rfc: "GODE561331GR8" })).toBe("rfc"); // month 13
    expect(field({ rfc: "GODE570229GR8" })).toBe("rfc"); // Feb 29 of a year that is never a leap year
    expect(field({ postalCode: "6600" })).toBe("postalCode");
    expect(field({ cfdiUse: "GG3" })).toBe("cfdiUse");
    expect(field({ email: "x" })).toBe("email");
  });
});

describe("RFC type and date rules", () => {
  it("regimes: persona moral vs persona física, 610 and 626 are shared", () => {
    expect(REGIMES_MORAL).toContain("601"); expect(REGIMES_MORAL).not.toContain("612");
    expect(REGIMES_FISICA).toContain("612"); expect(REGIMES_FISICA).not.toContain("601");
    for (const shared of ["610", "626"]) { expect(REGIMES_MORAL).toContain(shared); expect(REGIMES_FISICA).toContain(shared); }
  });
  it("rfcDateValid", () => {
    for (const ok of ["XAXX010101000", "GODE561231GR8", "GODE560229GR8", "ABC000229AB1", "ABC990430AB1"]) expect(rfcDateValid(ok), ok).toBe(true);
    for (const bad of ["GODE561301GR8", "GODE560001GR8", "GODE560100GR8", "GODE570229GR8", "GODE560431GR8", "123"]) expect(rfcDateValid(bad), bad).toBe(false);
  });
});

describe("validateBillingPatch", () => {
  it("keeps only what it validates, lower-cases the currency and normalises dates", () => {
    expect(validateBillingPatch({ currency: "MXN", currentPeriodEnd: "2027-01-01T06:00:00-06:00", status: "active", cancelAtPeriodEnd: true }))
      .toEqual({ currency: "mxn", currentPeriodEnd: "2027-01-01T12:00:00.000Z", status: "active", cancelAtPeriodEnd: true });
    expect(validateBillingPatch({})).toEqual({});
    for (const s of SUBSCRIPTION_STATUSES) expect(validateBillingPatch({ status: s }).status).toBe(s);
    expect(() => validateBillingPatch({ cancelAtPeriodEnd: "yes" as never })).toThrow(DataValidationError);
  });
  it("hasLiveSubscription: the plan is controlled by Stripe while trialing, active or past_due", () => {
    for (const s of ["trialing", "active", "past_due"]) expect(hasLiveSubscription(s)).toBe(true);
    for (const s of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused", null, undefined]) expect(hasLiveSubscription(s)).toBe(false);
  });
});

describe("billing migration parity", () => {
  const sql = fs.readFileSync(path.join(process.cwd(), "supabase", "migrations", "20261201120000_billing.sql"), "utf8");
  it("creates the four tables with RLS, no policies and no browser grants", () => {
    for (const t of ["tenant_billing", "billing_offers", "tenant_tax_info", "stripe_events"]) {
      expect(sql).toContain(`create table if not exists public.${t}`);
      expect(sql).toContain(`alter table public.${t} enable row level security`);
      expect(sql).toMatch(new RegExp(`revoke all on public\\.${t} from public, anon, authenticated`));
      expect(sql).toMatch(new RegExp(`grant all on public\\.${t} to service_role`));
    }
    expect(sql).not.toMatch(/create policy/i);
    expect(sql).not.toMatch(/\bdrop\b|alter table public\.(tenants|ai_usage|audit_log)/i); // additive only
  });
  it("tenant tables cascade with the business; at most one open offer; unique customer / subscription", () => {
    expect(sql.match(/references public\.tenants\(id\) on delete cascade/g)).toHaveLength(3);
    expect(sql).toContain("create unique index if not exists uq_billing_offers_open on public.billing_offers (tenant_id) where status = 'open'");
    expect(sql).toMatch(/stripe_customer_id text unique/);
    expect(sql).toMatch(/stripe_subscription_id text unique/);
  });
  it("the status and plan lists match the code", () => {
    const m = /status text check \(status is null or status in \(([^)]+)\)\)/.exec(sql);
    expect(m?.[1].split(",").map((x) => x.trim().replace(/'/g, ""))).toEqual([...SUBSCRIPTION_STATUSES]);
    expect(sql).toContain("plan in ('pro', 'business')");
    expect(sql).toContain("status in ('open', 'accepted', 'canceled')");
  });
  it("the fiscal-data CHECKs use the same shapes as validateTaxInfo", () => {
    expect(sql).toContain("rfc ~ '^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$' and char_length(rfc) between 12 and 13");
    expect(sql).toContain("tax_regime ~ '^[0-9]{3}$'");
    expect(sql).toContain("postal_code ~ '^[0-9]{5}$'");
    expect(sql).toContain("cfdi_use ~ '^[A-Z]{1,2}[0-9]{2}$'");
    expect(sql).toContain("id ~ '^evt_[A-Za-z0-9_]{3,250}$'");
  });
  it("the regime-matches-RFC CHECK lists exactly the regimes in code", () => {
    const list = (re: RegExp) => [...(re.exec(sql)?.[1] ?? "").matchAll(/'(\d{3})'/g)].map((m) => m[1]);
    expect(list(/char_length\(rfc\) = 12 and tax_regime in \(([^)]+)\)/)).toEqual([...REGIMES_MORAL]);
    expect(list(/char_length\(rfc\) = 13 and tax_regime in \(([^)]+)\)/)).toEqual([...REGIMES_FISICA]);
  });
  it("the new columns and the two-phase event table exist", () => {
    for (const col of ["cancel_at timestamptz", "synced_at timestamptz", "livemode boolean", "past_due_since timestamptz"]) expect(sql).toContain(col);
    expect(sql).toContain("status text not null default 'done' check (status in ('processing', 'done'))");
  });
});
