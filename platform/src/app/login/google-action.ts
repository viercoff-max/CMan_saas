"use server";
// "Continuar con Google": asks Supabase Auth for the Google consent URL (PKCE verifier cookie set on this browser)
// and sends the browser there. Google comes back to /auth/callback. Hidden and inert unless googleSignInEnabled().
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { AUTH_NEXT_COOKIE, baseCookieOptions } from "@/lib/auth/cookies";
import { googleSignInEnabled } from "@/lib/auth/google";
import { safeNext } from "@/lib/auth/redirect";

export async function googleSignInAction(form: FormData): Promise<void> {
  if (!googleSignInEnabled()) redirect("/login");
  const [{ createSupabaseServerClient }, { googleAuthUrl }, { appBaseUrl }] = await Promise.all([
    import("@/lib/auth/supabase-server"), import("@/lib/auth/google"), import("@/lib/auth/base-url"),
  ]);
  const back = safeNext(form.get("next"));
  const base = await appBaseUrl();
  const url = await googleAuthUrl(await createSupabaseServerClient(), `${base}/auth/callback?next=${encodeURIComponent(back)}`);
  if (!url) redirect("/login?notice=google_failed");
  // Backup for a redirect that drops the query string (read once by /auth/callback, same browser).
  (await cookies()).set(AUTH_NEXT_COOKIE, back, { ...baseCookieOptions(), maxAge: 60 * 15 });
  redirect(url);
}
