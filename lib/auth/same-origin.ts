/**
 * CSRF check for production requests authenticated by the session cookie.
 *
 * The cookie is SameSite=Lax, so a browser does not attach it to another
 * site's POST, fetch or form. This is the second lock: the request must also
 * carry an Origin header equal to this install's own origin (APP_BASE_URL).
 * Browsers send Origin on every non-GET fetch and form POST, so a missing
 * header is refused too, unlike lib/security/same-origin.ts, which the demo
 * uses and which lets a header-less request through.
 */
export function isSameSiteProductionRequest(req: Request, env: Record<string, string | undefined> = process.env): boolean {
  const origin = req.headers.get("origin");
  const base = env.APP_BASE_URL?.trim();
  if (!origin || !base) return false;
  try {
    return new URL(origin).origin === new URL(base).origin;
  } catch {
    return false;
  }
}
