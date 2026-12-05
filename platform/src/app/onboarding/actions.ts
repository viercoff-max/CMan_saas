"use server";
// Onboarding step 1 "Tu negocio" (then step 2 "Tu marca", see page.tsx): public.create_tenant(p_name, p_slug) with the USER's session (the caller becomes
// owner; the RPC also creates agent_settings / brand_settings). Supabase mode only.
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { z } from "zod";
import { getAuthState, logout } from "@/lib/auth";
import { authBackend } from "@/lib/auth/backend";
import { ACTIVE_TENANT_COOKIE, baseCookieOptions } from "@/lib/auth/cookies";
import { isReservedName, isReservedSlug, isValidSlug } from "@/lib/auth/slug";
import { AUDIT, auditEvent } from "@/lib/audit-events";
import { TERMS_VERSION } from "@/lib/platform/brand";

export type OnboardingState = { error?: "name" | "slug_format" | "slug_taken" | "limit" | "terms" | "failed" };

const Name = z.string().trim().min(1).max(120);

export async function createTenantAction(_prev: OnboardingState, form: FormData): Promise<OnboardingState> {
  if (authBackend() !== "supabase") redirect("/dashboard");
  const st = await getAuthState();
  if (st.status === "anonymous") redirect("/login?next=%2Fonboarding");
  if (st.status === "no_tenant" && st.suspended) return { error: "failed" }; // L1 (create_tenant refuses too)
  const name = Name.safeParse(form.get("name"));
  if (!name.success || isReservedName(name.data)) return { error: "name" }; // L8: reserved names (create_tenant checks too)
  const slug = String(form.get("slug") ?? "").trim().toLowerCase();
  if (isReservedSlug(slug)) return { error: "slug_taken" }; // L8: same answer as a taken slug (list not disclosed)
  if (!isValidSlug(slug)) return { error: "slug_format" };
  // Every new business accepts the Terms + Privacy notice here (also people who signed in with Google).
  if (form.get("terms") !== "on") return { error: "terms" };

  const [{ createSupabaseServerClient }, { createTenant }] = await Promise.all([
    import("@/lib/auth/supabase-server"), import("@/lib/auth/team"),
  ]);
  const r = await createTenant(await createSupabaseServerClient(), name.data, slug);
  if (!r.ok) return { error: r.error === "slug_taken" ? "slug_taken" : r.error === "name_reserved" ? "name" : r.error === "limit" ? "limit" : "failed" };
  await auditEvent(r.tenantId, st.status === "ok" ? st.session.userId : st.user.id, AUDIT.termsAccepted, TERMS_VERSION);
  (await cookies()).set(ACTIVE_TENANT_COOKIE, r.tenantId, { ...baseCookieOptions(), maxAge: 60 * 60 * 24 * 365 });
  redirect("/onboarding?step=brand"); // step 2 "Tu marca" (skippable), then the dashboard
}

export async function onboardingLogout() {
  await logout();
  redirect("/login");
}
