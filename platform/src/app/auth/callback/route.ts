// Google (OAuth) comes back here: ?code=... on success, ?error=... when the person cancels or Google refuses.
// The code is exchanged with the PKCE verifier cookie of this same browser, so a code from someone else's flow
// cannot sign a victim into the attacker's account. Success -> `next` (relative only; a person without a business
// lands on /onboarding from the app shell). Sign-ins are audited like the password ones (hashed IP, never the email).
import { redirect } from "next/navigation";
import { cookies, headers } from "next/headers";
import { authBackend } from "@/lib/auth/backend";
import { AUTH_NEXT_COOKIE } from "@/lib/auth/cookies";
import { safeNext } from "@/lib/auth/redirect";
import { clientIp } from "@/lib/security/client-ip";

const FAILED = "/login?notice=google_failed";
const MAX_CODE = 512;

export async function GET(req: Request) {
  if (authBackend() !== "supabase") redirect("/login");
  const q = new URL(req.url).searchParams;
  const jar = await cookies();
  const dest = safeNext(q.get("next") ?? jar.get(AUTH_NEXT_COOKIE)?.value);
  jar.delete(AUTH_NEXT_COOKIE);
  const code = q.get("code");
  if (q.get("error") || !code || code.length > MAX_CODE) redirect(FAILED);

  let userId: string | null = null;
  let tenantIds: string[] = [];
  try {
    const [{ createSupabaseServerClient }, { listMemberships }] = await Promise.all([
      import("@/lib/auth/supabase-server"), import("@/lib/auth/supabase-session"),
    ]);
    const client = await createSupabaseServerClient();
    const { data, error } = await client.auth.exchangeCodeForSession(code);
    if (!error && data?.user?.id) {
      userId = data.user.id;
      tenantIds = (await listMemberships(client, userId).catch(() => [])).map((m) => m.id);
    }
  } catch {
    userId = null;
  }
  const { auditSignIn } = await import("@/lib/audit-events");
  await auditSignIn({ ok: !!userId, userId, tenantIds }, clientIp(await headers()));
  redirect(userId ? dest : FAILED);
}
