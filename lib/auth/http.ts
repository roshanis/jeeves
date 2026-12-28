/**
 * Shared HTTP pieces of the three sign-in routes (app/api/auth/*): the
 * production-only door, cookie reading and writing, and the redirects back to
 * /sign-in with a reason code.
 */
import { bootFailure } from "../config/boot-state";
import { isDemoMode } from "../config/deployment-mode";
import { SIGN_IN_PATH } from "../config/production-routes";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * Sign-in exists in production only: the demo has passwordless personas and
 * no identity provider. A demo answers a bare 404, the mirror of
 * demoDoorClosed(); a server that failed its boot checks answers 503.
 */
export function productionDoorClosed(): Response | null {
  if (isDemoMode()) return new Response(null, { status: 404, headers: NO_STORE });
  if (bootFailure() !== null) return Response.json({ error: "service unavailable" }, { status: 503, headers: NO_STORE });
  return null;
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${name}=`)) continue;
    try {
      const value = decodeURIComponent(trimmed.slice(name.length + 1));
      return value.includes("\u0000") ? null : value;
    } catch {
      return null;
    }
  }
  return null;
}

/** A `__Host-` cookie: Secure, HttpOnly, Path=/, no Domain, SameSite=Lax. `maxAgeSeconds` 0 deletes it. */
export function hostCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}; HttpOnly; Secure; SameSite=Lax`;
}

/** Reasons /sign-in knows how to explain (app/sign-in/page.tsx). */
export type SignInErrorCode = "not_configured" | "expired" | "failed" | "not_allowed" | "email_unverified" | "unavailable";

/** 303 to an absolute URL on this install, with any cookies to set or clear. */
export function redirectTo(baseUrl: string, path: string, cookies: string[] = []): Response {
  const headers = new Headers({ ...NO_STORE, Location: new URL(path, baseUrl).href });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

export function signInError(baseUrl: string, code: SignInErrorCode, cookies: string[] = []): Response {
  return redirectTo(baseUrl, `${SIGN_IN_PATH}?error=${code}`, cookies);
}

/** APP_BASE_URL without a trailing slash. Production's boot check guarantees an https URL. */
export function appBaseUrl(): string {
  return (process.env.APP_BASE_URL?.trim() ?? "").replace(/\/+$/, "");
}
