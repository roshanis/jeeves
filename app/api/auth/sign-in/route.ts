/**
 * GET /api/auth/sign-in — start single sign-on (phase P3).
 *
 * Production only (404 in the demo). Sends the browser to the customer's
 * OpenID Connect provider with a fresh state, nonce and PKCE challenge, and
 * keeps those in a signed, ten-minute, HttpOnly `__Host-` cookie for the
 * callback. Creates nothing and touches no database, so it needs no rate
 * limit of its own; the provider rate-limits its own sign-in page.
 */
import { appBaseUrl, hostCookie, productionDoorClosed, signInError } from "@/lib/auth/http";
import { beginOidcSignIn } from "@/lib/auth/oidc";
import { encodeOidcFlow, OIDC_FLOW_TTL_MS } from "@/lib/auth/oidc-flow-cookie";
import { oidcSettings } from "@/lib/auth/oidc-settings";
import { OIDC_FLOW_COOKIE_NAME } from "@/lib/security/session-cookie-name";
import { resolveWorkspaceCookieSecret } from "@/lib/security/workspace-cookie";
import { logUnexpectedError } from "@/lib/http/log-error";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const closed = productionDoorClosed();
  if (closed) return closed;
  const base = appBaseUrl();
  const settings = oidcSettings();
  const secret = resolveWorkspaceCookieSecret();
  if (!settings || !secret) return signInError(base, "not_configured");

  let started;
  try {
    started = await beginOidcSignIn(settings);
  } catch (error) {
    // Discovery failed: the provider is down or the issuer is wrong.
    logUnexpectedError("Single sign-on could not reach the identity provider", error);
    return signInError(base, "unavailable");
  }
  const headers = new Headers({ "Cache-Control": "no-store", Location: started.authorizationUrl.href });
  headers.append("Set-Cookie", hostCookie(OIDC_FLOW_COOKIE_NAME, encodeOidcFlow(started.flow, secret), OIDC_FLOW_TTL_MS / 1000));
  return new Response(null, { status: 303, headers });
}
