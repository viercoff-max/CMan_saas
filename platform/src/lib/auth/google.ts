// "Continuar con Google" (Supabase mode only). Supabase Auth runs the OAuth flow with PKCE: the code verifier is a
// cookie of THIS browser, so the code that comes back to /auth/callback can only be exchanged here (no login CSRF).
// The button stays hidden until the owner turns the Google provider on in Supabase and sets GOOGLE_SIGNIN_ENABLED=1,
// so a half-configured provider never shows a broken button. Never log tokens, codes or emails.
import type { SupabaseClient } from "@supabase/supabase-js";
import { authBackend, supabasePublicEnv } from "./backend";

export function googleSignInEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return authBackend(env) === "supabase" && (env.GOOGLE_SIGNIN_ENABLED ?? "").trim() === "1" && !!supabasePublicEnv(env);
}

/**
 * The Google consent URL to send the browser to, or null. Only a URL on this app's own Supabase project is
 * accepted (defense in depth: the redirect never goes to a host the SDK did not get from our settings).
 */
export async function googleAuthUrl(client: SupabaseClient, redirectTo: string, env: Record<string, string | undefined> = process.env): Promise<string | null> {
  const pub = supabasePublicEnv(env);
  if (!pub) return null;
  try {
    const { data, error } = await client.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo, skipBrowserRedirect: true, queryParams: { prompt: "select_account" } },
    });
    if (error || !data?.url) return null;
    return new URL(data.url).origin === new URL(pub.url).origin ? data.url : null;
  } catch {
    return null;
  }
}
