/**
 * The OpenID Connect authorization-code flow with PKCE, through
 * `openid-client` (a certified relying-party library).
 *
 * The library does the protocol checks that matter and that are easy to get
 * wrong by hand: the returned `state` must match ours, PKCE binds the code to
 * this browser's attempt, and the ID token's issuer, audience, expiry and
 * `nonce` must all be right. OpenID Connect lets a client skip the ID token's
 * signature when the token came straight from the token endpoint over TLS;
 * Jeeves turns that check on anyway (`enableNonRepudiationChecks`), so the
 * token must also verify against the provider's published keys. This module
 * only wires those calls to Jeeves' settings and cookie.
 *
 * Discovery metadata is fetched once per process and kept. A failed fetch is
 * not kept, so a provider outage at boot does not stick.
 */
import * as client from "openid-client";
import type { OidcSettings } from "./oidc-settings";
import { OIDC_FLOW_TTL_MS, type OidcFlow } from "./oidc-flow-cookie";
import type { VerifiedIdentity } from "./sign-in-match";

const SCOPE = "openid email profile";

let cached: { key: string; config: Promise<client.Configuration> } | null = null;

function cacheKey(settings: OidcSettings): string {
  return `${settings.issuer}\0${settings.clientId}\0${settings.clientSecret}`;
}

/** The checks Jeeves adds to the library's defaults. Applied to every configuration, the tests' included. */
function harden(config: client.Configuration): client.Configuration {
  client.enableNonRepudiationChecks(config);
  return config;
}

/** Test hook: replace the provider configuration (built with a stubbed fetch) or clear the cache. */
export function setOidcConfigurationForTests(settings: OidcSettings | null, config?: client.Configuration): void {
  cached = settings && config ? { key: cacheKey(settings), config: Promise.resolve(harden(config)) } : null;
}

export function oidcConfiguration(settings: OidcSettings): Promise<client.Configuration> {
  const key = cacheKey(settings);
  if (cached?.key === key) return cached.config;
  const config = client.discovery(new URL(settings.issuer), settings.clientId, settings.clientSecret).then(harden);
  const entry = { key, config };
  cached = entry;
  config.catch(() => {
    if (cached === entry) cached = null;
  });
  return config;
}

/** Start a sign-in: the provider URL to send the browser to, and the flow to keep in the cookie. */
export async function beginOidcSignIn(
  settings: OidcSettings,
  now: number = Date.now(),
): Promise<{ authorizationUrl: URL; flow: OidcFlow }> {
  const config = await oidcConfiguration(settings);
  const codeVerifier = client.randomPKCECodeVerifier();
  const flow: OidcFlow = {
    state: client.randomState(),
    nonce: client.randomNonce(),
    codeVerifier,
    expiresAt: now + OIDC_FLOW_TTL_MS,
  };
  const authorizationUrl = client.buildAuthorizationUrl(config, {
    redirect_uri: settings.redirectUri,
    scope: SCOPE,
    code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: "S256",
    state: flow.state,
    nonce: flow.nonce,
  });
  return { authorizationUrl, flow };
}

/**
 * Finish a sign-in: exchange the code and verify the ID token. Throws on any
 * protocol failure (wrong state, provider error, bad token); the caller maps
 * every throw to one generic refusal.
 *
 * `callbackUrl` must be the public URL the provider redirected to (built from
 * APP_BASE_URL), not the server's bind address, because its origin and path
 * are sent back as the `redirect_uri`.
 */
export async function completeOidcSignIn(
  settings: OidcSettings,
  callbackUrl: URL,
  flow: OidcFlow,
): Promise<VerifiedIdentity & { name?: string }> {
  const config = await oidcConfiguration(settings);
  const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
    pkceCodeVerifier: flow.codeVerifier,
    expectedState: flow.state,
    expectedNonce: flow.nonce,
    idTokenExpected: true,
  });
  const claims = tokens.claims();
  if (!claims) throw new Error("the provider returned no ID token");
  return {
    issuer: claims.iss,
    subject: claims.sub,
    email: typeof claims.email === "string" ? claims.email : null,
    emailVerified: typeof claims.email_verified === "boolean" ? claims.email_verified : null,
    name: typeof claims.name === "string" ? claims.name : undefined,
  };
}
