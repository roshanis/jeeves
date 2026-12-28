/**
 * POST /api/auth/sign-out — end this browser's production session.
 *
 * Production only (404 in the demo). A cross-site POST is refused (403) so
 * another site cannot sign a user out. Deletes the session row, clears the
 * cookie and sends the browser to /sign-in. Signing out of Jeeves does not
 * sign the user out of their identity provider.
 */
import { getDb } from "@/lib/db/client";
import { appBaseUrl, hostCookie, productionDoorClosed, readCookie, redirectTo } from "@/lib/auth/http";
import { isSameSiteProductionRequest } from "@/lib/auth/same-origin";
import { SIGN_IN_PATH } from "@/lib/config/production-routes";
import { revokeUserSession } from "@/lib/services/users";
import { PRODUCTION_SESSION_COOKIE_NAME } from "@/lib/security/session-cookie-name";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const closed = productionDoorClosed();
  if (closed) return closed;
  if (!isSameSiteProductionRequest(req)) {
    return Response.json({ error: "cross-site request refused" }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const token = readCookie(req, PRODUCTION_SESSION_COOKIE_NAME);
  if (token) await revokeUserSession(getDb(), token);
  return redirectTo(appBaseUrl(), SIGN_IN_PATH, [hostCookie(PRODUCTION_SESSION_COOKIE_NAME, "", 0)]);
}
