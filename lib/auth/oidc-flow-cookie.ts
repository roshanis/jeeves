/**
 * The cookie that carries one sign-in attempt from /api/auth/sign-in to the
 * provider's redirect back to /api/auth/callback: the OAuth `state`, the
 * OpenID `nonce` and the PKCE code verifier.
 *
 * HttpOnly, `__Host-` (so Secure, Path=/, no Domain), SameSite=Lax (the
 * provider's redirect back is a top-level GET, which Lax still carries), and
 * ten minutes long. Its value is signed with an HMAC under a key derived from
 * JEEVES_COOKIE_SECRET, so a value the server did not write is refused before
 * anything is sent to the provider. The state check in the code exchange is
 * what stops login CSRF; the signature only keeps junk out.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const OIDC_FLOW_TTL_MS = 10 * 60 * 1000;

export interface OidcFlow {
  state: string;
  nonce: string;
  codeVerifier: string;
  /** Epoch ms after which the attempt is refused. */
  expiresAt: number;
}

function key(secret: string): Buffer {
  return createHmac("sha256", secret).update("jeeves-oidc-flow-v1").digest();
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", key(secret)).update(payload).digest("base64url");
}

export function encodeOidcFlow(flow: OidcFlow, secret: string): string {
  const payload = Buffer.from(JSON.stringify(flow)).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

/** The flow, or null for a missing, tampered, malformed or expired value. Never throws. */
export function decodeOidcFlow(value: string | null | undefined, secret: string, now: number = Date.now()): OidcFlow | null {
  if (!value || !secret) return null;
  const dot = value.indexOf(".");
  if (dot <= 0 || dot !== value.lastIndexOf(".")) return null;
  const payload = value.slice(0, dot);
  const given = Buffer.from(value.slice(dot + 1));
  const want = Buffer.from(sign(payload, secret));
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  let flow: unknown;
  try {
    flow = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const f = flow as Partial<OidcFlow>;
  if (
    typeof f.state !== "string" || !f.state ||
    typeof f.nonce !== "string" || !f.nonce ||
    typeof f.codeVerifier !== "string" || !f.codeVerifier ||
    typeof f.expiresAt !== "number" || !(f.expiresAt > now)
  ) {
    return null;
  }
  return { state: f.state, nonce: f.nonce, codeVerifier: f.codeVerifier, expiresAt: f.expiresAt };
}
