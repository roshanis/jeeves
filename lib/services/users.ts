/**
 * Production user directory and sign-in sessions (phase P2).
 *
 * The demo has thirteen fictional personas that any visitor may pick
 * (lib/services/actors.ts). A production install has real people instead:
 * one `users` row each, with one role assigned by the install's operator
 * (`npm run users`, scripts/users.ts). Nothing in a request, and nothing the
 * identity provider asserts on its own, sets a role.
 *
 * One role per user is what makes separation of duties hold for real people:
 * a user who drafts requests is not the user who approves them. The decision
 * path also compares stable ids (lib/services/initiative-service.ts, decide()),
 * so an operator who later changes a requester into an approver still cannot
 * approve that person's own earlier request.
 *
 * Sessions live in `user_sessions`, never in the demo `sessions` table, and
 * only the SHA-256 of the bearer value is stored. Changing a role or
 * disabling a user deletes that user's sessions, and resolution re-reads the
 * user row every time, so a disabled user is out at once.
 *
 * Users are never deleted: decisions, reviews and audit events name them by
 * id, and an id that no longer resolves would turn a named approval back into
 * an anonymous one.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "../db/schema";
import { userSessions, users } from "../db/schema";
import { redactDbError } from "../db/redact-error";
import type { Actor, Domain } from "../domain/types";
import { ALL_DOMAINS } from "../triage/routing";

type AnyDb = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Roles a real user may hold. `public` and `system` are never people. */
export const USER_ROLES = ["requester", "reviewer", "approver", "admin", "program"] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Prefix of every user id. Distinguishes a user from a demo persona key in stored actor columns. */
export const USER_ID_PREFIX = "usr_";

/** A working day: long enough not to interrupt one, short enough to end with it. */
export const USER_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const TOKEN_BYTES = 32;
const MAX_EMAIL_LENGTH = 320;
const MAX_NAME_LENGTH = 200;

export type UserRow = typeof users.$inferSelect;

/** Bad operator input: an unknown role, a missing domain, a duplicate e-mail. The message is safe to print. */
export class UserInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserInputError";
  }
}

export interface NewUser {
  email: string;
  displayName: string;
  role: UserRole;
  reviewerDomain?: Domain | null;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Does this stored actor value name a production user (rather than a persona key, a display name or `system`)? */
export function isUserId(value: string | null | undefined): value is string {
  return typeof value === "string" && value.startsWith(USER_ID_PREFIX) && value.length > USER_ID_PREFIX.length;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function validEmail(email: string): boolean {
  // Deliberately loose: the identity provider is the authority on addresses.
  // This only keeps typos and junk out of the directory.
  return email.length <= MAX_EMAIL_LENGTH && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function checkRoleAndDomain(role: string, reviewerDomain: string | null | undefined): Domain | null {
  if (!(USER_ROLES as readonly string[]).includes(role)) {
    throw new UserInputError(`role must be one of ${USER_ROLES.join(", ")}`);
  }
  if (role === "reviewer") {
    if (!reviewerDomain || !(ALL_DOMAINS as readonly string[]).includes(reviewerDomain)) {
      throw new UserInputError(`a reviewer needs a domain: one of ${ALL_DOMAINS.join(", ")}`);
    }
    return reviewerDomain as Domain;
  }
  if (reviewerDomain) throw new UserInputError("only a reviewer has a domain");
  return null;
}

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if ((e as { code?: unknown }).code === "23505") return true;
  }
  return false;
}

export async function createUser(db: AnyDb, input: NewUser): Promise<UserRow> {
  const email = normalizeEmail(input.email);
  if (!validEmail(email)) throw new UserInputError("email is not a valid address");
  const displayName = input.displayName.trim();
  if (!displayName || displayName.length > MAX_NAME_LENGTH) {
    throw new UserInputError(`display name must be 1 to ${MAX_NAME_LENGTH} characters`);
  }
  const reviewerDomain = checkRoleAndDomain(input.role, input.reviewerDomain);
  try {
    const [row] = await db
      .insert(users)
      .values({ id: `${USER_ID_PREFIX}${randomUUID()}`, email, displayName, role: input.role, reviewerDomain })
      .returning();
    return row!;
  } catch (err) {
    if (isUniqueViolation(err)) throw new UserInputError(`a user with the e-mail ${email} already exists`);
    throw err;
  }
}

/** By id, or by e-mail in any letter case. */
export async function findUser(db: AnyDb, idOrEmail: string): Promise<UserRow | null> {
  const key = idOrEmail.trim();
  const where = isUserId(key) ? eq(users.id, key) : eq(users.email, normalizeEmail(key));
  const [row] = await db.select().from(users).where(where).limit(1);
  return row ?? null;
}

async function requireUser(db: AnyDb, idOrEmail: string): Promise<UserRow> {
  const user = await findUser(db, idOrEmail);
  if (!user) throw new UserInputError(`no user ${idOrEmail.trim()}`);
  return user;
}

export async function listUsers(db: AnyDb): Promise<UserRow[]> {
  return db.select().from(users).orderBy(asc(users.email));
}

async function endSessions(db: AnyDb, userId: string): Promise<void> {
  await db.delete(userSessions).where(eq(userSessions.userId, userId));
}

/** Change a user's role. Their sessions end, so the old role cannot outlive the change. */
export async function setUserRole(
  db: AnyDb,
  idOrEmail: string,
  role: UserRole,
  reviewerDomain?: Domain | null,
): Promise<UserRow> {
  const domain = checkRoleAndDomain(role, reviewerDomain);
  const user = await requireUser(db, idOrEmail);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(users)
      .set({ role, reviewerDomain: domain, updatedAt: sql`now()` })
      .where(eq(users.id, user.id))
      .returning();
    await endSessions(tx as unknown as AnyDb, user.id);
    return row!;
  });
}

/** Disable a user and end every session they hold. */
export async function disableUser(db: AnyDb, idOrEmail: string): Promise<UserRow> {
  const user = await requireUser(db, idOrEmail);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(users)
      .set({ status: "disabled", disabledAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(users.id, user.id))
      .returning();
    await endSessions(tx as unknown as AnyDb, user.id);
    return row!;
  });
}

/** Enable a disabled user. Sessions ended by the disable stay ended. */
export async function enableUser(db: AnyDb, idOrEmail: string): Promise<UserRow> {
  const user = await requireUser(db, idOrEmail);
  const [row] = await db
    .update(users)
    .set({ status: "active", disabledAt: null, updatedAt: sql`now()` })
    .where(eq(users.id, user.id))
    .returning();
  return row!;
}

export interface IssuedUserSession {
  /** The bearer value. Returned once and never stored. */
  token: string;
  expiresAt: number;
}

/** Start a session for an active user. The caller has already authenticated them (phase P3: the identity provider). */
export async function issueUserSession(
  db: AnyDb,
  userId: string,
  now: () => number = Date.now,
  ttlMs: number = USER_SESSION_TTL_MS,
): Promise<IssuedUserSession> {
  const [user] = await db.select({ status: users.status }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new UserInputError("no such user");
  if (user.status !== "active") throw new UserInputError("this user is disabled");
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const expiresAt = now() + ttlMs;
  await db.insert(userSessions).values({ tokenHash: hashSessionToken(token), userId, expiresAt });
  return { token, expiresAt };
}

export interface ResolvedUserSession {
  actor: Actor;
  expiresAt: number;
}

const TOKEN_SHAPE = /^[0-9a-f]{64}$/;

/**
 * The actor for a bearer token, or null. Null for a malformed, unknown or
 * expired token and for a user who is not active. Role, name and domain are
 * read from the user row on every call, never cached in the session.
 */
export async function resolveUserSession(
  db: AnyDb,
  token: string | null,
  now: () => number = Date.now,
): Promise<ResolvedUserSession | null> {
  if (!token || !TOKEN_SHAPE.test(token)) return null;
  const tokenHash = hashSessionToken(token);
  const [row] = await db
    .select({
      expiresAt: userSessions.expiresAt,
      id: users.id,
      role: users.role,
      displayName: users.displayName,
      reviewerDomain: users.reviewerDomain,
    })
    .from(userSessions)
    .innerJoin(users, eq(users.id, userSessions.userId))
    .where(and(eq(userSessions.tokenHash, tokenHash), eq(users.status, "active")))
    .limit(1)
    .catch((err: unknown) => {
      throw redactDbError(err);
    });
  if (!row) return null;
  if (row.expiresAt <= now()) {
    await db.delete(userSessions).where(eq(userSessions.tokenHash, tokenHash));
    return null;
  }
  if (!(USER_ROLES as readonly string[]).includes(row.role)) return null;
  return {
    actor: {
      id: row.id,
      role: row.role as UserRole,
      name: row.displayName,
      reviewerDomain: (row.reviewerDomain as Domain | null) ?? null,
    },
    expiresAt: row.expiresAt,
  };
}

/** End one session (sign-out). */
export async function revokeUserSession(db: AnyDb, token: string): Promise<void> {
  if (!TOKEN_SHAPE.test(token)) return;
  await db.delete(userSessions).where(eq(userSessions.tokenHash, hashSessionToken(token)));
}

/**
 * Display names for the user ids among `values`. Values that are not user ids
 * (persona keys, display names already stored, `system`) are skipped, and no
 * query runs when there is none, so demo reads never touch the table.
 */
export async function displayNamesFor(
  db: AnyDb,
  values: Iterable<string | null | undefined>,
): Promise<Map<string, string>> {
  const ids = [...new Set([...values].filter(isUserId))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, ids));
  return new Map(rows.map((r) => [r.id, r.displayName]));
}
