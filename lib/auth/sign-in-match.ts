/**
 * Which user, if any, a verified OpenID Connect sign-in belongs to.
 *
 * Nobody is created here. A person can sign in only once the install's
 * operator has added them (`npm run users -- add`), with their role. The
 * provider proves who someone is; it never decides what they may do.
 *
 *  1. The provider's stable identity (`iss` + `sub`) of a user who signed in
 *     before: that user, if active.
 *  2. Otherwise the user pre-provisioned with this e-mail address, if the
 *     provider vouches for the address and the row has never been bound to
 *     a provider identity. The first sign-in binds it, atomically, and from
 *     then on only that identity is that user: a second account that later
 *     shows the same address is refused.
 *
 * Everything else is refused, with a reason that /sign-in can explain
 * without saying whether a given address has an account.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "../db/schema";
import { users } from "../db/schema";
import { normalizeEmail, type UserRow } from "../services/users";

type AnyDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  email?: string | null;
  /** The provider's `email_verified` claim, if it sent one. */
  emailVerified?: boolean | null;
}

export type SignInRefusal =
  /** No active user matches: not provisioned, disabled, or already bound to another identity. */
  | "not_allowed"
  /** The provider sent no address, or did not vouch for it, and the user has never signed in. */
  | "email_unverified";

export type SignInMatch = { ok: true; user: UserRow; firstSignIn: boolean } | { ok: false; reason: SignInRefusal };

export async function matchSignIn(
  db: AnyDb,
  identity: VerifiedIdentity,
  options: { trustUnverifiedEmail: boolean },
): Promise<SignInMatch> {
  const { issuer, subject } = identity;
  if (!issuer || !subject) return { ok: false, reason: "not_allowed" };

  const [bound] = await db
    .select()
    .from(users)
    .where(and(eq(users.idpIssuer, issuer), eq(users.idpSubject, subject)))
    .limit(1);
  if (bound) {
    return bound.status === "active" ? { ok: true, user: bound, firstSignIn: false } : { ok: false, reason: "not_allowed" };
  }

  const email = identity.email ? normalizeEmail(identity.email) : "";
  const vouched = identity.emailVerified === true || (identity.emailVerified == null && options.trustUnverifiedEmail);
  if (!email || !vouched) return { ok: false, reason: "email_unverified" };

  // Bind only a row that is active and has never been bound. The predicate is
  // the race guard: two first sign-ins for one address bind exactly once.
  const [claimed] = await db
    .update(users)
    .set({ idpIssuer: issuer, idpSubject: subject })
    .where(and(eq(users.email, email), eq(users.status, "active"), isNull(users.idpSubject)))
    .returning();
  if (!claimed) return { ok: false, reason: "not_allowed" };
  return { ok: true, user: claimed, firstSignIn: true };
}
