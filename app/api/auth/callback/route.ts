/**
 * GET /api/auth/callback — finish single sign-on (phase P3).
 *
 * Production only (404 in the demo). The provider redirects here with a
 * code. In order:
 *   1. the flow cookie must be ours and fresh (else "expired");
 *   2. openid-client exchanges the code and verifies the ID token: state,
 *      signature, issuer, audience, expiry, nonce, PKCE (any failure is
 *      "failed", and only the error's name is logged);
 *   3. the verified identity must belong to an active, provisioned user
 *      (lib/auth/sign-in-match.ts), else "not_allowed" or "email_unverified";
 *   4. a user session is issued (only its hash is stored) and set as the
 *      `__Host-jeeves_session` cookie, HttpOnly, Secure, SameSite=Lax, for
 *      the session's lifetime.
 * The flow cookie is cleared on every answer, so a code cannot be replayed
 * through this browser.
 */
import { getDb } from "@/lib/db/client";
import { appBaseUrl, hostCookie, productionDoorClosed, readCookie, redirectTo, signInError } from "@/lib/auth/http";
import { completeOidcSignIn } from "@/lib/auth/oidc";
import { decodeOidcFlow } from "@/lib/auth/oidc-flow-cookie";
import { OIDC_CALLBACK_PATH, oidcSettings } from "@/lib/auth/oidc-settings";
import { matchSignIn } from "@/lib/auth/sign-in-match";
import { issueUserSession } from "@/lib/services/users";
import { OIDC_FLOW_COOKIE_NAME, PRODUCTION_SESSION_COOKIE_NAME } from "@/lib/security/session-cookie-name";
import { resolveWorkspaceCookieSecret } from "@/lib/security/workspace-cookie";
import { redactDbError } from "@/lib/db/redact-error";

export const dynamic = "force-dynamic";

/** Where a signed-in user lands. */
export const SIGNED_IN_PATH = "/inbox";

export async function GET(req: Request): Promise<Response> {
  const closed = productionDoorClosed();
  if (closed) return closed;
  const base = appBaseUrl();
  const clearFlow = hostCookie(OIDC_FLOW_COOKIE_NAME, "", 0);
  const settings = oidcSettings();
  const secret = resolveWorkspaceCookieSecret();
  if (!settings || !secret) return signInError(base, "not_configured", [clearFlow]);

  const flow = decodeOidcFlow(readCookie(req, OIDC_FLOW_COOKIE_NAME), secret);
  if (!flow) return signInError(base, "expired", [clearFlow]);

  // The URL the provider redirected to, on this install's public origin.
  const incoming = new URL(req.url);
  const callbackUrl = new URL(OIDC_CALLBACK_PATH, `${base}/`);
  callbackUrl.search = incoming.search;

  let identity;
  try {
    identity = await completeOidcSignIn(settings, callbackUrl, flow);
  } catch (error) {
    // Never the message: a provider's error text can echo the code or a claim.
    console.warn("Single sign-on refused", { errorName: error instanceof Error ? error.name : "unknown" });
    return signInError(base, "failed", [clearFlow]);
  }

  const db = getDb();
  let session;
  try {
    const match = await matchSignIn(db, identity, { trustUnverifiedEmail: settings.trustUnverifiedEmail });
    if (!match.ok) {
      console.warn("Single sign-on: no matching user", { reason: match.reason });
      return signInError(base, match.reason, [clearFlow]);
    }
    session = await issueUserSession(db, match.user.id);
  } catch (error) {
    console.error("Single sign-on could not start a session", { errorName: redactDbError(error).name });
    return signInError(base, "unavailable", [clearFlow]);
  }

  const maxAge = Math.floor((session.expiresAt - Date.now()) / 1000);
  return redirectTo(base, SIGNED_IN_PATH, [clearFlow, hostCookie(PRODUCTION_SESSION_COOKIE_NAME, session.token, maxAge)]);
}
