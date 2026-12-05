"use server";
// Team management (Supabase mode). Every action: requireRole("admin") on the ACTIVE tenant first, then the USER-session
// client (RLS is the second check). Only createInvitation uses the service role, after its own admin check.
// Never log emails, tokens or links.
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { authBackend } from "@/lib/auth/backend";
import { AUDIT, auditEvent } from "@/lib/audit-events";
import { teamLimitReached } from "@/lib/plans/limits";

export type TeamActionResult = { ok: true } | { ok: false; error: "invalid" | "failed" | "forbidden" | "unsupported" };
export type InviteActionResult = { ok: true; link: string } | { ok: false; error: "invalid" | "failed" | "forbidden" | "unsupported" | "plan_limit" };

const RoleIn = z.enum(["admin", "agent"]);
const Uuid = z.uuid();

async function userClient() {
  const { createSupabaseServerClient } = await import("@/lib/auth/supabase-server");
  return createSupabaseServerClient();
}

export async function inviteMemberAction(input: unknown): Promise<InviteActionResult> {
  const s = await requireRole("admin");
  if (authBackend() !== "supabase") return { ok: false, error: "unsupported" };
  const p = z.object({ email: z.string().max(320), role: RoleIn }).safeParse(input);
  if (!p.success) return { ok: false, error: "invalid" };
  const [{ createInvitation }, { appBaseUrl }, { listPendingInvites }] = await Promise.all([
    import("@/lib/auth/invitations"), import("@/lib/auth/base-url"), import("@/lib/auth/team"),
  ]);
  const client = await userClient();
  // Plan Gratis: 2 people (members + pending invitations). A new link for an address already invited replaces it.
  const email = p.data.email.trim().toLowerCase();
  const pending = (await listPendingInvites(client, s.tenantId)).filter((i) => i.email.toLowerCase() !== email).length;
  if (await teamLimitReached(s.tenantId, pending)) return { ok: false, error: "plan_limit" };
  const r = await createInvitation({ userClient: client, baseUrl: await appBaseUrl() }, { tenantId: s.tenantId, email: p.data.email, role: p.data.role });
  if (r.ok) {
    await auditEvent(s.tenantId, s.userId, AUDIT.inviteCreated, `role=${p.data.role}`); // never the email or the link
    revalidatePath("/team");
  }
  return r;
}

export async function changeRoleAction(input: unknown): Promise<TeamActionResult> {
  const s = await requireRole("admin");
  if (authBackend() !== "supabase") return { ok: false, error: "unsupported" };
  const p = z.object({ userId: Uuid, role: RoleIn }).safeParse(input);
  if (!p.success || p.data.userId === s.userId) return { ok: false, error: "invalid" }; // no self-demotion lockout
  const { changeMemberRole } = await import("@/lib/auth/team");
  const ok = await changeMemberRole(await userClient(), s.tenantId, p.data.userId, p.data.role);
  if (ok) await auditEvent(s.tenantId, s.userId, AUDIT.roleChanged, `${p.data.userId} role=${p.data.role}`);
  revalidatePath("/team");
  return ok ? { ok: true } : { ok: false, error: "failed" };
}

export async function removeMemberAction(input: unknown): Promise<TeamActionResult> {
  const s = await requireRole("admin");
  if (authBackend() !== "supabase") return { ok: false, error: "unsupported" };
  const p = z.object({ userId: Uuid }).safeParse(input);
  if (!p.success || p.data.userId === s.userId) return { ok: false, error: "invalid" };
  const { removeMember } = await import("@/lib/auth/team");
  const ok = await removeMember(await userClient(), s.tenantId, p.data.userId);
  if (ok) await auditEvent(s.tenantId, s.userId, AUDIT.memberRemoved, p.data.userId);
  revalidatePath("/team");
  return ok ? { ok: true } : { ok: false, error: "failed" };
}

export async function revokeInviteAction(input: unknown): Promise<TeamActionResult> {
  const s = await requireRole("admin");
  if (authBackend() !== "supabase") return { ok: false, error: "unsupported" };
  const p = z.object({ id: Uuid }).safeParse(input);
  if (!p.success) return { ok: false, error: "invalid" };
  const { revokeInvite } = await import("@/lib/auth/team");
  const ok = await revokeInvite(await userClient(), s.tenantId, p.data.id);
  if (ok) await auditEvent(s.tenantId, s.userId, AUDIT.inviteRevoked, p.data.id);
  revalidatePath("/team");
  return ok ? { ok: true } : { ok: false, error: "failed" };
}
