// @vitest-environment node
/**
 * Single sign-on end to end (phase P3), against a stubbed OpenID Connect
 * provider: real openid-client, real RS256-signed ID tokens, real routes,
 * real database. Only the provider's HTTP endpoints are fakes.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "openid-client";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { createTestDb, closeTestDb, type TestDb } from "@/lib/db/test-client";
import { installation, userSessions, users } from "@/lib/db/schema";
import { createUser, disableUser, hashSessionToken } from "@/lib/services/users";
import { resolveSession, runMutationGuard } from "@/lib/services/route-guard";
import { oidcSettings } from "@/lib/auth/oidc-settings";
import { setOidcConfigurationForTests } from "@/lib/auth/oidc";
import * as signInRoute from "../sign-in/route";
import * as callbackRoute from "../callback/route";
import * as signOutRoute from "../sign-out/route";

let testDb: TestDb;
vi.mock("@/lib/db/client", () => ({ getDb: () => testDb }));

const BASE = "https://jeeves.example.com";
const ISSUER = "https://idp.example.test";
const CLIENT_ID = "jeeves-client";
const CLIENT_SECRET = "client-secret-for-tests";
const ORG = "org-acme";

let privateKey: CryptoKey;
let jwks: { keys: Record<string, unknown>[] };

/** What the provider will put in the next ID token, and what it saw. */
const provider = {
  claims: {} as Record<string, unknown>,
  /** The code_challenge and nonce of the last authorization request. */
  challenge: "",
  nonce: "",
  /** Overrides for one exchange. */
  signWith: null as CryptoKey | null,
  tokenCalls: 0,
};

async function providerFetch(url: string, init: { body?: unknown }): Promise<Response> {
  if (url === `${ISSUER}/jwks`) return Response.json(jwks);
  if (url === `${ISSUER}/token`) {
    provider.tokenCalls++;
    const body = new URLSearchParams(String(init.body));
    if (body.get("code") !== "good-code") return Response.json({ error: "invalid_grant" }, { status: 400 });
    const verifier = body.get("code_verifier") ?? "";
    if (createHash("sha256").update(verifier).digest("base64url") !== provider.challenge) {
      return Response.json({ error: "invalid_grant", error_description: "PKCE" }, { status: 400 });
    }
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({ nonce: provider.nonce, ...provider.claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(provider.signWith ?? privateKey);
    return Response.json({ access_token: "at", token_type: "Bearer", expires_in: 300, id_token: idToken });
  }
  return new Response("not found", { status: 404 });
}

function configureProduction(): void {
  vi.stubEnv("JEEVES_MODE", undefined);
  vi.stubEnv("APP_BASE_URL", BASE);
  vi.stubEnv("JEEVES_COOKIE_SECRET", "oidc-flow-test-cookie-secret-0123456789");
  vi.stubEnv("JEEVES_OIDC_ISSUER", ISSUER);
  vi.stubEnv("JEEVES_OIDC_CLIENT_ID", CLIENT_ID);
  vi.stubEnv("JEEVES_OIDC_CLIENT_SECRET", CLIENT_SECRET);
  const config = new client.Configuration(
    {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      id_token_signing_alg_values_supported: ["RS256"],
    },
    CLIENT_ID,
    CLIENT_SECRET,
  );
  config[client.customFetch] = providerFetch as never;
  setOidcConfigurationForTests(oidcSettings()!, config);
}

function setCookies(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const eq = pair!.indexOf("=");
    out.set(pair!.slice(0, eq), decodeURIComponent(pair!.slice(eq + 1)));
  }
  return out;
}

/** Start a sign-in; returns the flow cookie and the state the provider must echo. */
async function start(): Promise<{ flowCookie: string; state: string; res: Response }> {
  const res = await signInRoute.GET();
  const location = new URL(res.headers.get("location")!);
  provider.challenge = location.searchParams.get("code_challenge") ?? "";
  provider.nonce = location.searchParams.get("nonce") ?? "";
  return { res, flowCookie: setCookies(res).get("__Host-jeeves_oidc") ?? "", state: location.searchParams.get("state") ?? "" };
}

async function callback(query: string, flowCookie: string | null): Promise<Response> {
  return callbackRoute.GET(
    new Request(`http://0.0.0.0:3000/api/auth/callback?${query}`, {
      headers: flowCookie === null ? {} : { cookie: `__Host-jeeves_oidc=${encodeURIComponent(flowCookie)}` },
    }),
  );
}

/** A full sign-in; returns the callback response. */
async function signIn(claims: Record<string, unknown>): Promise<Response> {
  provider.claims = claims;
  const { flowCookie, state } = await start();
  return callback(`code=good-code&state=${state}`, flowCookie);
}

function sessionCookieOf(res: Response): string | undefined {
  return setCookies(res).get("__Host-jeeves_session");
}

function errorOf(res: Response): string | null {
  return new URL(res.headers.get("location")!).searchParams.get("error");
}

beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  privateKey = keys.privateKey;
  jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
});

beforeEach(async () => {
  testDb = await createTestDb();
  await testDb.insert(installation).values({ deployMode: "production", installId: "install-test", orgWorkspaceId: ORG });
  provider.signWith = null;
  provider.tokenCalls = 0;
  configureProduction();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setOidcConfigurationForTests(null);
  await closeTestDb(testDb);
});

const DANA = { sub: "idp-sub-dana", email: "Dana@Example.com", email_verified: true, name: "Dana from IdP" };

describe("GET /api/auth/sign-in", () => {
  it("sends the browser to the provider with state, nonce and an S256 PKCE challenge", async () => {
    const { res, flowCookie } = await start();
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${ISSUER}/authorize`);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      client_id: CLIENT_ID,
      response_type: "code",
      redirect_uri: `${BASE}/api/auth/callback`,
      scope: "openid email profile",
      code_challenge_method: "S256",
    });
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("nonce")).toBeTruthy();
    // The verifier stays in the cookie; only its hash goes to the provider.
    expect(flowCookie).not.toBe("");
    expect(location.href).not.toContain(flowCookie.split(".")[0]!);
  });

  it("sets the flow cookie HttpOnly, Secure, __Host- and short-lived", async () => {
    const { res } = await start();
    const line = res.headers.getSetCookie().find((l) => l.startsWith("__Host-jeeves_oidc="))!;
    expect(line).toMatch(/; Path=\/;/);
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/Secure/);
    expect(line).toMatch(/SameSite=Lax/);
    expect(line).toMatch(/Max-Age=600\b/);
    expect(line).not.toMatch(/Domain=/i);
  });

  it("goes back to /sign-in when single sign-on is not configured", async () => {
    vi.stubEnv("JEEVES_OIDC_ISSUER", "");
    vi.stubEnv("JEEVES_OIDC_CLIENT_ID", "");
    vi.stubEnv("JEEVES_OIDC_CLIENT_SECRET", "");
    const res = await signInRoute.GET();
    expect(res.headers.get("location")).toBe(`${BASE}/sign-in?error=not_configured`);
  });
});

describe("GET /api/auth/callback", () => {
  it("signs a provisioned user in, binds their provider identity and sets the session cookie", async () => {
    const dana = await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    const res = await signIn(DANA);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${BASE}/inbox`);
    const token = sessionCookieOf(res)!;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const line = res.headers.getSetCookie().find((l) => l.startsWith("__Host-jeeves_session="))!;
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/Secure/);
    expect(line).toMatch(/SameSite=Lax/);
    expect(setCookies(res).get("__Host-jeeves_oidc")).toBe("");

    const [row] = await testDb.select().from(users).where(eq(users.id, dana.id));
    expect(row).toMatchObject({ idpIssuer: ISSUER, idpSubject: "idp-sub-dana", displayName: "Dana Lee", role: "approver" });
    const [session] = await testDb.select().from(userSessions);
    expect(session!.tokenHash).toBe(hashSessionToken(token));

    // The cookie is the session: reads resolve, and so do same-origin mutations.
    const cookie = `__Host-jeeves_session=${token}`;
    const resolved = await resolveSession(token);
    expect(resolved).toMatchObject({ actor: { id: dana.id, role: "approver", name: "Dana Lee" }, workspaceId: ORG });
    const guard = await runMutationGuard(
      new Request("http://0.0.0.0/api/x", { method: "POST", headers: { cookie, origin: BASE, "x-forwarded-for": "192.0.2.1" } }),
      undefined,
    );
    expect(guard).toMatchObject({ ok: true, actor: { id: dana.id } });
  });

  it("refuses a cookie-authenticated mutation from another origin or with no Origin (CSRF)", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    const cookie = `__Host-jeeves_session=${sessionCookieOf(await signIn(DANA))}`;
    for (const headers of [{ cookie, origin: "https://evil.example" }, { cookie }] as Record<string, string>[]) {
      const guard = await runMutationGuard(new Request("http://0.0.0.0/api/x", { method: "POST", headers }), undefined);
      expect(guard).toMatchObject({ ok: false, failure: { status: 403 } });
    }
  });

  it("does not read the demo session cookie name in production", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    const token = sessionCookieOf(await signIn(DANA))!;
    const guard = await runMutationGuard(
      new Request("http://0.0.0.0/api/x", { method: "POST", headers: { cookie: `jeeves_session=${token}`, origin: BASE } }),
      undefined,
    );
    expect(guard).toMatchObject({ ok: false, failure: { status: 401 } });
  });

  it("signs the same identity in again by its subject, even after the e-mail changes", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    await signIn(DANA);
    const again = await signIn({ ...DANA, email: "dana.lee@new.example", email_verified: false });
    expect(sessionCookieOf(again)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a second provider identity that shows a bound user's e-mail", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    await signIn(DANA);
    const impostor = await signIn({ ...DANA, sub: "someone-else" });
    expect(errorOf(impostor)).toBe("not_allowed");
    expect(sessionCookieOf(impostor)).toBeUndefined();
  });

  it.each([
    ["an address nobody provisioned", { ...DANA, email: "stranger@example.com" }, "not_allowed"],
    ["an address the provider says is unverified", { ...DANA, email_verified: false }, "email_unverified"],
    ["no verification claim at all", { sub: DANA.sub, email: DANA.email }, "email_unverified"],
    ["no e-mail at all", { sub: DANA.sub }, "email_unverified"],
  ])("refuses %s", async (_label, claims, code) => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    const res = await signIn(claims);
    expect(errorOf(res)).toBe(code);
    expect(sessionCookieOf(res)).toBeUndefined();
    expect(await testDb.select().from(userSessions)).toHaveLength(0);
  });

  it("accepts a missing verification claim when JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL=1 (Entra ID), never an explicit false", async () => {
    vi.stubEnv("JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL", "1");
    configureProduction();
    vi.stubEnv("JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL", "1");
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    expect(errorOf(await signIn({ ...DANA, email_verified: false }))).toBe("email_unverified");
    expect(sessionCookieOf(await signIn({ sub: DANA.sub, email: DANA.email }))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a disabled user, before and after their first sign-in", async () => {
    const dana = await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    await disableUser(testDb, dana.id);
    expect(errorOf(await signIn(DANA))).toBe("not_allowed");
    await testDb.update(users).set({ status: "active" }).where(eq(users.id, dana.id));
    await signIn(DANA);
    await disableUser(testDb, dana.id);
    expect(errorOf(await signIn(DANA))).toBe("not_allowed");
  });

  it("refuses a returned state that does not match the cookie, without a session", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    provider.claims = DANA;
    const { flowCookie } = await start();
    const res = await callback("code=good-code&state=attacker-state", flowCookie);
    expect(errorOf(res)).toBe("failed");
    expect(provider.tokenCalls).toBe(0);
  });

  it("refuses an ID token signed by another key", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    provider.signWith = (await generateKeyPair("RS256")).privateKey;
    expect(errorOf(await signIn(DANA))).toBe("failed");
  });

  it("refuses an ID token whose nonce is not this attempt's", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    expect(errorOf(await signIn({ ...DANA, nonce: "replayed-nonce" }))).toBe("failed");
  });

  it("refuses a code the provider rejects", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    provider.claims = DANA;
    const { flowCookie, state } = await start();
    expect(errorOf(await callback(`code=bad-code&state=${state}`, flowCookie))).toBe("failed");
  });

  it.each([
    ["no flow cookie", null],
    ["a tampered flow cookie", "tampered"],
  ])("answers expired for %s, before calling the provider", async (_label, cookie) => {
    const { flowCookie, state } = await start();
    const value = cookie === null ? null : `${flowCookie}x`;
    const res = await callback(`code=good-code&state=${state}`, value);
    expect(errorOf(res)).toBe("expired");
    expect(provider.tokenCalls).toBe(0);
  });

  it("answers expired for a flow cookie older than ten minutes", async () => {
    const { flowCookie, state } = await start();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60 * 1000);
    try {
      expect(errorOf(await callback(`code=good-code&state=${state}`, flowCookie))).toBe("expired");
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("POST /api/auth/sign-out", () => {
  it("ends the session and clears the cookie", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    const token = sessionCookieOf(await signIn(DANA))!;
    const res = await signOutRoute.POST(
      new Request(`${BASE}/api/auth/sign-out`, { method: "POST", headers: { cookie: `__Host-jeeves_session=${token}`, origin: BASE } }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${BASE}/sign-in`);
    expect(setCookies(res).get("__Host-jeeves_session")).toBe("");
    expect(await resolveSession(token)).toEqual({ actor: null, workspaceId: null });
  });

  it("refuses a cross-site sign-out and keeps the session", async () => {
    await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
    const token = sessionCookieOf(await signIn(DANA))!;
    const res = await signOutRoute.POST(
      new Request(`${BASE}/api/auth/sign-out`, { method: "POST", headers: { cookie: `__Host-jeeves_session=${token}`, origin: "https://evil.example" } }),
    );
    expect(res.status).toBe(403);
    expect((await resolveSession(token)).actor).not.toBeNull();
  });
});

describe("demo mode", () => {
  it("answers 404 on all three routes and touches nothing", async () => {
    vi.stubEnv("JEEVES_MODE", "demo");
    expect((await signInRoute.GET()).status).toBe(404);
    expect((await callback("code=good-code&state=x", "x")).status).toBe(404);
    expect((await signOutRoute.POST(new Request(`${BASE}/api/auth/sign-out`, { method: "POST", headers: { origin: BASE } }))).status).toBe(404);
    expect(provider.tokenCalls).toBe(0);
  });
});
