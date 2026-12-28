// @vitest-environment node
/**
 * Production sign-in sessions (phase P2): a `user_sessions` token resolves to
 * the user's actor in the installation's organisation workspace, and nothing
 * else does.
 *
 * The other half of this boundary, that demo persona and public rows never
 * authenticate anyone in production, is pinned in production-doors.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, closeTestDb, type TestDb } from "@/lib/db/test-client";
import { installation } from "@/lib/db/schema";
import { resolveSession, runMutationGuard } from "@/lib/services/route-guard";
import { createUser, disableUser, issueUserSession, setUserRole } from "@/lib/services/users";
import { issueDemoSession } from "@/lib/services/route-guard";

let testDb: TestDb;
vi.mock("@/lib/db/client", () => ({ getDb: () => testDb }));

const ORG = "org-acme";

async function stamp(mode: "production" | "demo", orgWorkspaceId: string | null): Promise<void> {
  await testDb.insert(installation).values({ deployMode: mode, installId: "install-test", orgWorkspaceId });
}

async function approverToken(): Promise<{ token: string; userId: string }> {
  const user = await createUser(testDb, { email: "dana@example.com", displayName: "Dana Lee", role: "approver" });
  const { token } = await issueUserSession(testDb, user.id);
  return { token, userId: user.id };
}

function post(token: string): Request {
  return new Request("http://localhost/api/anything", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "192.0.2.50" },
  });
}

beforeEach(async () => {
  testDb = await createTestDb();
  vi.stubEnv("JEEVES_MODE", undefined); // production
  vi.stubEnv("JEEVES_COOKIE_SECRET", "user-sessions-test-cookie-secret-0123456789");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeTestDb(testDb);
});

describe("production: user sessions", () => {
  it("resolve to the user's actor in the organisation workspace", async () => {
    await stamp("production", ORG);
    const { token, userId } = await approverToken();
    expect(await resolveSession(token)).toEqual({
      actor: { id: userId, role: "approver", name: "Dana Lee", reviewerDomain: null },
      workspaceId: ORG,
    });
  });

  it("pass the mutation guard with the user's actor", async () => {
    await stamp("production", ORG);
    const { token, userId } = await approverToken();
    expect(await runMutationGuard(post(token), undefined)).toMatchObject({
      ok: true,
      actor: { id: userId, role: "approver" },
      workspaceId: ORG,
    });
  });

  it("sign nobody in when the stamp has no organisation workspace", async () => {
    await stamp("production", null);
    const { token } = await approverToken();
    expect(await resolveSession(token)).toEqual({ actor: null, workspaceId: null });
    expect(await runMutationGuard(post(token), undefined)).toMatchObject({ ok: false, failure: { status: 401 } });
  });

  it("sign nobody in on a database with no stamp or a demo stamp", async () => {
    const { token } = await approverToken();
    expect(await resolveSession(token)).toEqual({ actor: null, workspaceId: null });
    await stamp("demo", ORG);
    expect(await resolveSession(token)).toEqual({ actor: null, workspaceId: null });
  });

  it("end when the user is disabled or their role changes", async () => {
    await stamp("production", ORG);
    const a = await approverToken();
    await setUserRole(testDb, a.userId, "requester");
    expect((await resolveSession(a.token)).actor).toBeNull();
    const b = await issueUserSession(testDb, a.userId);
    expect((await resolveSession(b.token)).actor?.role).toBe("requester");
    await disableUser(testDb, a.userId);
    expect((await resolveSession(b.token)).actor).toBeNull();
  });

  it("are not read in demo mode", async () => {
    await stamp("production", ORG);
    const { token } = await approverToken();
    vi.stubEnv("JEEVES_MODE", "demo");
    expect(await resolveSession(token)).toEqual({ actor: null, workspaceId: null });
    const persona = await issueDemoSession("priya-raman");
    expect((await resolveSession(persona!.token)).actor?.id).toBe("priya-raman");
  });
});
