// The cookies that carry a session token. Their own import-free module because
// two very different callers need the names: route-guard reads the token from
// them (and pulls in the database layer to do so), while proxy.ts only asks
// whether a credential is present at all and must stay small.

/** Demo persona and public-submitter sessions. Never read in production. */
export const SESSION_COOKIE_NAME = "jeeves_session";

/**
 * Production sign-in sessions (app/api/auth/callback). The `__Host-` prefix
 * makes the browser refuse it unless it is Secure, has Path=/ and no Domain,
 * so a sibling subdomain cannot plant or overwrite it. Read in production only.
 */
export const PRODUCTION_SESSION_COOKIE_NAME = "__Host-jeeves_session";

/** The short-lived cookie that carries one OIDC sign-in attempt (state, nonce, PKCE verifier). */
export const OIDC_FLOW_COOKIE_NAME = "__Host-jeeves_oidc";
