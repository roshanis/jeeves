/**
 * Single sign-on settings for a production install (phase P3): one OpenID
 * Connect provider, the customer's own (Okta, Microsoft Entra ID, Google,
 * Auth0, Amazon Cognito, or any other that publishes discovery metadata).
 * SAML-only directories connect through one of those.
 *
 * All three variables or none. None leaves the install closed, as before:
 * /sign-in says single sign-on is not configured. A partial set is a boot
 * failure (lib/config/deployment-mode.ts), because it is always a mistake.
 *
 * Messages name variables, never configured values.
 */
type Env = Record<string, string | undefined>;

export interface OidcSettings {
  /** The issuer identifier: discovery is read from `<issuer>/.well-known/openid-configuration`. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** `<APP_BASE_URL>/api/auth/callback`, registered with the provider. */
  redirectUri: string;
  /**
   * Accept a provider's `email` claim on first sign-in when it sends no
   * `email_verified` claim. Microsoft Entra ID is the common case: its work
   * accounts carry an administrator-managed address and no such claim.
   * An explicit `email_verified: false` is refused either way.
   */
  trustUnverifiedEmail: boolean;
}

export const OIDC_CALLBACK_PATH = "/api/auth/callback";

const VARS = ["JEEVES_OIDC_ISSUER", "JEEVES_OIDC_CLIENT_ID", "JEEVES_OIDC_CLIENT_SECRET"] as const;

function httpsUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

/** Problems with the OIDC variables, for the production boot check. Empty when all are set and valid, or none is. */
export function oidcProblems(env: Env = process.env): string[] {
  const set = VARS.filter((name) => env[name]?.trim());
  if (set.length === 0) return [];
  const problems: string[] = [];
  if (set.length !== VARS.length) {
    const missing = VARS.filter((name) => !set.includes(name));
    problems.push(`single sign-on is partly configured: set ${missing.join(" and ")} too, or unset all of ${VARS.join(", ")}`);
  }
  const issuer = env.JEEVES_OIDC_ISSUER?.trim();
  if (issuer && !httpsUrl(issuer)) {
    problems.push("JEEVES_OIDC_ISSUER must be an absolute https URL without credentials, query or fragment");
  }
  const trust = env.JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL?.trim();
  if (trust && trust !== "1" && trust !== "0") problems.push("JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL must be 1, 0 or unset");
  return problems;
}

/** The settings, or null when single sign-on is not configured (or is misconfigured, which the boot check reports). */
export function oidcSettings(env: Env = process.env): OidcSettings | null {
  if (oidcProblems(env).length > 0) return null;
  const issuer = env.JEEVES_OIDC_ISSUER?.trim();
  const clientId = env.JEEVES_OIDC_CLIENT_ID?.trim();
  const clientSecret = env.JEEVES_OIDC_CLIENT_SECRET?.trim();
  const base = env.APP_BASE_URL?.trim();
  if (!issuer || !clientId || !clientSecret || !base) return null;
  const baseUrl = httpsUrl(base.replace(/\/+$/, ""));
  if (!baseUrl) return null;
  return {
    issuer,
    clientId,
    clientSecret,
    redirectUri: new URL(OIDC_CALLBACK_PATH, baseUrl).href,
    trustUnverifiedEmail: env.JEEVES_OIDC_TRUST_UNVERIFIED_EMAIL?.trim() === "1",
  };
}
