// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { closeTestDb, createTestDb, type TestDb } from "../db/test-client";
import { userSessions, users } from "../db/schema";
import {
  USER_SESSION_TTL_MS,
  UserInputError,
  createUser,
  disableUser,
  displayNamesFor,
  enableUser,
  findUser,
  hashSessionToken,
  issueUserSession,
  listUsers,
  resolveUserSession,
  revokeUserSession,
  setUserRole,
} from "./users";

let db: TestDb;
const NOW = Date.parse("2027-01-04T09:00:00Z");
const clock = () => NOW;

beforeEach(async () => {
  db = await createTestDb();
});

afterEach(async () => {
  await closeTestDb(db);
});

describe("createUser", () => {
  it("stores a lower-cased e-mail, the role and an opaque usr_ id", async () => {
    const user = await createUser(db, { email: "  Dana.Lee@Example.COM ", displayName: " Dana Lee ", role: "approver" });
    expect(user).toMatchObject({ email: "dana.lee@example.com", displayName: "Dana Lee", role: "approver", reviewerDomain: null, status: "active" });
    expect(user.id).toMatch(/^usr_[0-9a-f-]{36}$/);
  });

  it("requires a domain for a reviewer and refuses one for any other role", async () => {
    await expect(createUser(db, { email: "r@example.com", displayName: "R", role: "reviewer" })).rejects.toThrow(UserInputError);
    await expect(createUser(db, { email: "a@example.com", displayName: "A", role: "approver", reviewerDomain: "legal" })).rejects.toThrow(UserInputError);
    await expect(createUser(db, { email: "r@example.com", displayName: "R", role: "reviewer", reviewerDomain: "not-a-domain" as never })).rejects.toThrow(UserInputError);
    const reviewer = await createUser(db, { email: "r@example.com", displayName: "R", role: "reviewer", reviewerDomain: "privacy-hipaa" });
    expect(reviewer.reviewerDomain).toBe("privacy-hipaa");
  });

  it.each(["public", "system", "superuser", ""])("refuses the role %j", async (role) => {
    await expect(createUser(db, { email: "x@example.com", displayName: "X", role: role as never })).rejects.toThrow(UserInputError);
  });

  it.each(["", "no-at-sign", "a@b", "two@@example.com", `${"a".repeat(320)}@example.com`])("refuses the e-mail %j", async (email) => {
    await expect(createUser(db, { email, displayName: "X", role: "requester" })).rejects.toThrow(UserInputError);
  });

  it("refuses a blank or overlong display name", async () => {
    await expect(createUser(db, { email: "x@example.com", displayName: "   ", role: "requester" })).rejects.toThrow(UserInputError);
    await expect(createUser(db, { email: "x@example.com", displayName: "x".repeat(201), role: "requester" })).rejects.toThrow(UserInputError);
  });

  it("refuses a second user with the same e-mail in any letter case", async () => {
    await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "requester" });
    await expect(createUser(db, { email: "DANA@example.com", displayName: "Dana 2", role: "approver" })).rejects.toThrow(/already/);
  });

  it("is backed by the database, not only by app checks", async () => {
    await expect(
      db.insert(users).values({ id: "usr_x", email: "x@example.com", displayName: "X", role: "reviewer" }),
    ).rejects.toThrow();
    await expect(
      db.insert(users).values({ id: "usr_y", email: "Y@example.com", displayName: "Y", role: "requester" }),
    ).rejects.toThrow();
    await expect(
      db.insert(users).values({ id: "usr_z", email: "z@example.com", displayName: "Z", role: "public" }),
    ).rejects.toThrow();
  });
});

describe("findUser, listUsers, setUserRole", () => {
  it("finds by id or by e-mail in any case", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "requester" });
    expect((await findUser(db, user.id))?.id).toBe(user.id);
    expect((await findUser(db, "DANA@example.com"))?.id).toBe(user.id);
    expect(await findUser(db, "nobody@example.com")).toBeNull();
  });

  it("lists users by e-mail", async () => {
    await createUser(db, { email: "b@example.com", displayName: "B", role: "requester" });
    await createUser(db, { email: "a@example.com", displayName: "A", role: "approver" });
    expect((await listUsers(db)).map((u) => u.email)).toEqual(["a@example.com", "b@example.com"]);
  });

  it("changes a role and ends the user's sessions, so the old role stops at once", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "requester" });
    const { token } = await issueUserSession(db, user.id, clock);
    const updated = await setUserRole(db, user.id, "reviewer", "security");
    expect(updated).toMatchObject({ role: "reviewer", reviewerDomain: "security" });
    expect(await resolveUserSession(db, token, clock)).toBeNull();
    await expect(setUserRole(db, user.id, "reviewer")).rejects.toThrow(UserInputError);
    await expect(setUserRole(db, "nobody@example.com", "approver")).rejects.toThrow(/no user/);
  });
});

describe("user sessions", () => {
  it("stores only the SHA-256 of the token, never the token", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "approver" });
    const { token, expiresAt } = await issueUserSession(db, user.id, clock);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(expiresAt).toBe(NOW + USER_SESSION_TTL_MS);
    const rows = await db.select().from(userSessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).toBe(hashSessionToken(token));
    expect(rows[0]!.tokenHash).not.toBe(token);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("resolves a live token to an actor with the user's id, role, name and domain", async () => {
    const user = await createUser(db, { email: "r@example.com", displayName: "Rae", role: "reviewer", reviewerDomain: "legal" });
    const { token } = await issueUserSession(db, user.id, clock);
    expect(await resolveUserSession(db, token, clock)).toEqual({
      actor: { id: user.id, role: "reviewer", name: "Rae", reviewerDomain: "legal" },
      expiresAt: NOW + USER_SESSION_TTL_MS,
    });
  });

  it("does not resolve the stored hash used as a token", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "approver" });
    const { token } = await issueUserSession(db, user.id, clock);
    expect(await resolveUserSession(db, hashSessionToken(token), clock)).toBeNull();
  });

  it("expires exactly at the deadline and deletes the expired row", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "approver" });
    const { token, expiresAt } = await issueUserSession(db, user.id, clock);
    expect(await resolveUserSession(db, token, () => expiresAt - 1)).not.toBeNull();
    expect(await resolveUserSession(db, token, () => expiresAt)).toBeNull();
    expect(await db.select().from(userSessions)).toHaveLength(0);
  });

  it("refuses to issue for a disabled or unknown user", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "approver" });
    await disableUser(db, user.id);
    await expect(issueUserSession(db, user.id, clock)).rejects.toThrow(UserInputError);
    await expect(issueUserSession(db, "usr_missing", clock)).rejects.toThrow(UserInputError);
  });

  it("stops resolving the moment a user is disabled, and enabling does not revive old sessions", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "approver" });
    const { token } = await issueUserSession(db, user.id, clock);
    await disableUser(db, "DANA@example.com");
    expect(await resolveUserSession(db, token, clock)).toBeNull();
    expect((await db.select().from(users).where(eq(users.id, user.id)))[0]).toMatchObject({ status: "disabled" });
    await enableUser(db, user.id);
    expect(await resolveUserSession(db, token, clock)).toBeNull();
    const fresh = await issueUserSession(db, user.id, clock);
    expect(await resolveUserSession(db, fresh.token, clock)).not.toBeNull();
  });

  it("does not resolve a disabled user's row even if a session row survived", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "approver" });
    const { token } = await issueUserSession(db, user.id, clock);
    await db.update(users).set({ status: "disabled" }).where(eq(users.id, user.id));
    expect(await resolveUserSession(db, token, clock)).toBeNull();
  });

  it("revokes one session only", async () => {
    const user = await createUser(db, { email: "dana@example.com", displayName: "Dana", role: "approver" });
    const a = await issueUserSession(db, user.id, clock);
    const b = await issueUserSession(db, user.id, clock);
    await revokeUserSession(db, a.token);
    expect(await resolveUserSession(db, a.token, clock)).toBeNull();
    expect(await resolveUserSession(db, b.token, clock)).not.toBeNull();
  });

  it.each([null, "", "short", "g".repeat(64)])("answers null for the malformed token %j without a query error", async (token) => {
    expect(await resolveUserSession(db, token, clock)).toBeNull();
  });
});

describe("displayNamesFor", () => {
  it("maps user ids to display names and ignores everything else", async () => {
    const a = await createUser(db, { email: "a@example.com", displayName: "Ana", role: "approver" });
    const names = await displayNamesFor(db, [a.id, "angela-torres", "system", null, "usr_unknown"]);
    expect(names.get(a.id)).toBe("Ana");
    expect(names.has("angela-torres")).toBe(false);
    expect(names.has("usr_unknown")).toBe(false);
  });

  it("does not query when no value looks like a user id", async () => {
    const names = await displayNamesFor({} as TestDb, ["angela-torres", "Angela Torres", null]);
    expect(names.size).toBe(0);
  });
});
