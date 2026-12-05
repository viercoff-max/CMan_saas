// "Continuar con Google" (Supabase mode): hidden until enabled, only follows our own Supabase URL, the callback
// accepts only relative `next` targets and audits the sign-in; onboarding requires accepting the Terms (offline mocks).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

type Jar = Map<string, string>;
type Fn = Mock<(...a: unknown[]) => Promise<unknown>>;
const G = globalThis as {
  __gjar?: Jar; __oauth?: ReturnType<typeof vi.fn>; __exchange?: ReturnType<typeof vi.fn>;
  __audit?: Fn; __event?: Fn; __members?: Fn;
  __auth?: unknown; __create?: Fn;
};
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (G.__gjar?.has(n) ? { name: n, value: G.__gjar.get(n)! } : undefined),
    set: (n: string, v: string) => { G.__gjar?.set(n, v); },
    delete: (n: string) => { G.__gjar?.delete(n); },
    getAll: () => [],
  }),
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }),
}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); } }));
vi.mock("@/lib/auth/supabase-server", () => ({
  createSupabaseServerClient: async () => ({ auth: { signInWithOAuth: G.__oauth, exchangeCodeForSession: G.__exchange } }),
}));
vi.mock("@/lib/auth/supabase-session", () => ({ listMemberships: (...a: unknown[]) => G.__members!(...a) }));
vi.mock("@/lib/auth/base-url", () => ({ appBaseUrl: async () => "https://app.example" }));
vi.mock("@/lib/audit-events", async (orig) => ({
  ...(await orig<typeof import("@/lib/audit-events")>()),
  auditSignIn: (...a: unknown[]) => G.__audit!(...a),
  auditEvent: (...a: unknown[]) => G.__event!(...a),
}));
vi.mock("@/lib/auth", () => ({ getAuthState: async () => G.__auth, logout: async () => {} }));
vi.mock("@/lib/auth/team", () => ({ createTenant: (...a: unknown[]) => G.__create!(...a) }));

import { googleAuthUrl, googleSignInEnabled } from "../google";
import { googleSignInAction } from "@/app/login/google-action";
import { GoogleButton } from "@/app/login/GoogleButton";
import { GET } from "@/app/auth/callback/route";
import { createTenantAction } from "@/app/onboarding/actions";
import { AUDIT } from "@/lib/audit-events";
import { TERMS_VERSION } from "@/lib/platform/brand";

const SB = "https://proj.supabase.co";
const ENV = { DATA_BACKEND: "supabase", GOOGLE_SIGNIN_ENABLED: "1", NEXT_PUBLIC_SUPABASE_URL: SB, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "pk" };
const saved: Record<string, string | undefined> = {};
const thrown = async (p: Promise<unknown>) => String(await p.then(() => "no-redirect", (e: Error) => e.message));
const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const callback = (qs: string) => thrown(GET(new Request(`https://app.example/auth/callback?${qs}`)));

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  G.__gjar = new Map();
  G.__oauth = vi.fn(async () => ({ data: { url: `${SB}/auth/v1/authorize?provider=google` }, error: null }));
  G.__exchange = vi.fn(async () => ({ data: { user: { id: "u1" } }, error: null }));
  G.__audit = vi.fn(async () => {});
  G.__event = vi.fn(async () => {});
  G.__members = vi.fn(async () => [{ id: "t1", name: "A", role: "owner" }]);
  G.__create = vi.fn(async () => ({ ok: true, tenantId: "t-new" }));
  G.__auth = { status: "no_tenant", user: { id: "u1", email: "x@example.test", name: "x" } };
});
afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe("googleSignInEnabled / googleAuthUrl", () => {
  it("needs Supabase mode, the flag and the Supabase settings", () => {
    expect(googleSignInEnabled(ENV)).toBe(true);
    expect(googleSignInEnabled({ ...ENV, DATA_BACKEND: "sqlite" })).toBe(false);
    expect(googleSignInEnabled({ ...ENV, GOOGLE_SIGNIN_ENABLED: "" })).toBe(false);
    expect(googleSignInEnabled({ ...ENV, GOOGLE_SIGNIN_ENABLED: "true" })).toBe(false);
    expect(googleSignInEnabled({ ...ENV, NEXT_PUBLIC_SUPABASE_URL: "" })).toBe(false);
  });
  it("asks for Google with PKCE redirect and only follows our own Supabase URL", async () => {
    const client = { auth: { signInWithOAuth: G.__oauth } } as never;
    expect(await googleAuthUrl(client, "https://app.example/auth/callback", ENV)).toBe(`${SB}/auth/v1/authorize?provider=google`);
    expect(G.__oauth).toHaveBeenCalledWith({
      provider: "google", options: { redirectTo: "https://app.example/auth/callback", skipBrowserRedirect: true, queryParams: { prompt: "select_account" } },
    });
    G.__oauth!.mockResolvedValueOnce({ data: { url: "https://evil.example/authorize" }, error: null });
    expect(await googleAuthUrl(client, "x", ENV)).toBeNull();
    G.__oauth!.mockResolvedValueOnce({ data: { url: null }, error: { message: "provider disabled" } });
    expect(await googleAuthUrl(client, "x", ENV)).toBeNull();
    G.__oauth!.mockRejectedValueOnce(new Error("network"));
    expect(await googleAuthUrl(client, "x", ENV)).toBeNull();
  });
});

describe("the button and its action", () => {
  it("the button is hidden unless enabled, and posts a safe next", () => {
    process.env.GOOGLE_SIGNIN_ENABLED = "";
    expect(GoogleButton({ next: "/inbox", label: "Continuar con Google", or: "o" })).toBeNull();
    process.env.GOOGLE_SIGNIN_ENABLED = "1";
    const html = renderToStaticMarkup(GoogleButton({ next: "/inbox", label: "Continuar con Google", or: "o" })!);
    expect(html).toContain('data-testid="google-signin"');
    expect(html).toContain('name="next" value="/inbox"');
    expect(html).toContain("Continuar con Google");
  });
  it("disabled: goes back to /login without calling Supabase", async () => {
    process.env.GOOGLE_SIGNIN_ENABLED = "";
    expect(await thrown(googleSignInAction(form({ next: "/inbox" })))).toBe("REDIRECT:/login");
    expect(G.__oauth).not.toHaveBeenCalled();
  });
  it("enabled: sends the browser to Google, coming back to /auth/callback with a relative next", async () => {
    expect(await thrown(googleSignInAction(form({ next: "/inbox" })))).toBe(`REDIRECT:${SB}/auth/v1/authorize?provider=google`);
    expect(G.__oauth!.mock.calls[0][0].options.redirectTo).toBe("https://app.example/auth/callback?next=%2Finbox");
    expect(G.__gjar!.get("auth_next")).toBe("/inbox");
    await thrown(googleSignInAction(form({ next: "https://evil.example" })));
    expect(G.__oauth!.mock.calls[1][0].options.redirectTo).toBe("https://app.example/auth/callback?next=%2Fdashboard");
  });
  it("Supabase refuses: a generic notice on /login", async () => {
    G.__oauth = vi.fn(async () => ({ data: { url: null }, error: { message: "x" } }));
    expect(await thrown(googleSignInAction(form({})))).toBe("REDIRECT:/login?notice=google_failed");
  });
});

describe("GET /auth/callback", () => {
  it("exchanges the code, audits the sign-in and goes to a relative next", async () => {
    expect(await callback("code=c1&next=%2Finbox")).toBe("REDIRECT:/inbox");
    expect(G.__exchange).toHaveBeenCalledWith("c1");
    expect(G.__audit).toHaveBeenCalledWith({ ok: true, userId: "u1", tenantIds: ["t1"] }, "203.0.113.7");
  });
  it("open redirects fall back to the app; the next cookie is used once", async () => {
    expect(await callback("code=c1&next=https%3A%2F%2Fevil.example")).toBe("REDIRECT:/dashboard");
    expect(await callback("code=c1&next=%2F%2Fevil.example")).toBe("REDIRECT:/dashboard");
    G.__gjar!.set("auth_next", "/team");
    expect(await callback("code=c1")).toBe("REDIRECT:/team");
    expect(G.__gjar!.has("auth_next")).toBe(false);
  });
  it("cancelled, missing or oversized code: generic notice and no exchange", async () => {
    expect(await callback("error=access_denied&error_description=x")).toBe("REDIRECT:/login?notice=google_failed");
    expect(await callback("")).toBe("REDIRECT:/login?notice=google_failed");
    expect(await callback(`code=${"x".repeat(600)}`)).toBe("REDIRECT:/login?notice=google_failed");
    expect(G.__exchange).not.toHaveBeenCalled();
  });
  it("a code that does not belong to this browser fails and is audited as a failed sign-in", async () => {
    G.__exchange = vi.fn(async () => ({ data: { user: null }, error: { message: "invalid flow state" } }));
    expect(await callback("code=stolen")).toBe("REDIRECT:/login?notice=google_failed");
    expect(G.__audit).toHaveBeenCalledWith({ ok: false, userId: null, tenantIds: [] }, "203.0.113.7");
  });
  it("sqlite mode: inert", async () => {
    process.env.DATA_BACKEND = "sqlite";
    expect(await callback("code=c1")).toBe("REDIRECT:/login");
    expect(G.__exchange).not.toHaveBeenCalled();
  });
});

describe("onboarding asks every new business to accept the Terms", () => {
  const biz = { name: "Panadería Sol", slug: "panaderia-sol" };
  it("without the checkbox: refused before the business is created", async () => {
    expect(await createTenantAction({}, form(biz))).toEqual({ error: "terms" });
    expect(await createTenantAction({}, form({ ...biz, terms: "yes" }))).toEqual({ error: "terms" });
    expect(G.__create).not.toHaveBeenCalled();
  });
  it("accepted: the business is created and the acceptance is audited with the version", async () => {
    expect(await thrown(createTenantAction({}, form({ ...biz, terms: "on" })))).toBe("REDIRECT:/onboarding?step=brand");
    expect(G.__create).toHaveBeenCalledTimes(1);
    expect(G.__event).toHaveBeenCalledWith("t-new", "u1", AUDIT.termsAccepted, TERMS_VERSION);
  });
});
