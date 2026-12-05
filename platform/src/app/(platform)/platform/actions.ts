"use server";
// Platform console actions. Each one re-checks the platform admin inside lib/platform/console.ts (404 otherwise),
// validates its input here, is rate limited and writes an audit row with codes only.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  UIA_GRANT_MAX, cancelOffer, changePlan, createOffer, deleteDemoTenant, deleteLead, grantUia, liftLegalHold, reactivateTenant, setAiCap, setLeadStatus, setModelPrice, suspendTenant, type ActionResult,
} from "@/lib/platform/console";
import { MODEL_RE } from "@/lib/data/rules";

const id = z.string().min(1).max(80);
const bad: ActionResult = { ok: false, error: "invalid" };
const done = (r: ActionResult, tenantId?: string): ActionResult => {
  if (r.ok) {
    revalidatePath("/platform", "layout");
    if (tenantId) revalidatePath(`/platform/tenants/${tenantId}`);
  }
  return r.ok ? { ok: true } : r; // never send the tenant record back to the browser
};

export async function suspendAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id, reason: z.string().max(40), confirm: z.string().max(80) }).safeParse(input);
  if (!p.success) return bad;
  return done(await suspendTenant(p.data.tenantId, p.data.reason, p.data.confirm), p.data.tenantId);
}

export async function reactivateAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id }).safeParse(input);
  if (!p.success) return bad;
  return done(await reactivateTenant(p.data.tenantId), p.data.tenantId);
}

export async function changePlanAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id, plan: z.string().max(20), reason: z.string().max(40) }).safeParse(input);
  if (!p.success) return bad;
  return done(await changePlan(p.data.tenantId, p.data.plan, p.data.reason), p.data.tenantId);
}

export async function setAiCapAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id, cap: z.number().int().min(0).max(1_000_000_000), reason: z.string().max(40) }).safeParse(input);
  if (!p.success) return bad;
  return done(await setAiCap(p.data.tenantId, p.data.cap, p.data.reason), p.data.tenantId);
}

export async function grantUiaAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id, units: z.number().int().min(1).max(UIA_GRANT_MAX), reason: z.string().max(40) }).safeParse(input);
  if (!p.success) return bad;
  return done(await grantUia(p.data.tenantId, p.data.units, p.data.reason), p.data.tenantId);
}

export async function deleteDemoAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id, confirm: z.string().max(80) }).safeParse(input);
  if (!p.success) return bad;
  return done(await deleteDemoTenant(p.data.tenantId, p.data.confirm));
}

export async function liftHoldAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id, conversationId: id, reason: z.string().max(40) }).safeParse(input);
  if (!p.success) return bad;
  return done(await liftLegalHold(p.data.tenantId, p.data.conversationId, p.data.reason), p.data.tenantId);
}

export async function leadStatusAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ id: z.string().min(1).max(80), status: z.string().max(20) }).safeParse(input);
  if (!p.success) return bad;
  return done(await setLeadStatus(p.data.id, p.data.status));
}

export async function deleteLeadAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ id: z.string().min(1).max(80) }).safeParse(input);
  if (!p.success) return bad;
  return done(await deleteLead(p.data.id));
}

/** USD per million tokens: 0..1000 with at most 4 decimals (same rule as the table's CHECK constraints). */
const price = z.number().min(0).max(1000).refine((n) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6);

export async function setModelPriceAction(input: unknown): Promise<ActionResult> {
  const p = z.object({
    model: z.string().regex(MODEL_RE), label: z.string().max(80), input: price, cacheWrite: price, cacheRead: price, output: price,
  }).safeParse(input);
  if (!p.success) return bad;
  return done(await setModelPrice(p.data));
}

/** The monthly price of a business's "Negocio" quote, in pesos as typed (the server converts to centavos and validates). */
export async function createOfferAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id, pesos: z.string().min(1).max(14) }).safeParse(input);
  if (!p.success) return bad;
  return done(await createOffer(p.data.tenantId, p.data.pesos), p.data.tenantId);
}

export async function cancelOfferAction(input: unknown): Promise<ActionResult> {
  const p = z.object({ tenantId: id }).safeParse(input);
  if (!p.success) return bad;
  return done(await cancelOffer(p.data.tenantId), p.data.tenantId);
}
