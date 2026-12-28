// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeTestDb, createTestDb, type TestDb } from "../lib/db/test-client";
import { installation, users } from "../lib/db/schema";
import { findUser, issueUserSession, resolveUserSession } from "../lib/services/users";
import { organisationWorkspaceId, runUsersCommand } from "./users";

let db: TestDb;
let out: string[];
let err: string[];
const env = { JEEVES_TENANT_ID: "acme" };

function run(...argv: string[]): Promise<number> {
  return runUsersCommand(argv, db, env, (l) => out.push(l), (l) => err.push(l));
}

async function stamp(mode: "production" | "demo", orgWorkspaceId: string | null = null): Promise<void> {
  await db.insert(installation).values({ deployMode: mode, installId: "install-test", orgWorkspaceId });
}

beforeEach(async () => {
  db = await createTestDb();
  out = [];
  err = [];
});

afterEach(async () => {
  await closeTestDb(db);
});

describe("npm run users", () => {
  it("adds a user and binds a fresh installation to org-<tenant>", async () => {
    await stamp("production");
    expect(await run("add", "--email", "Dana@Example.com", "--name", "Dana Lee", "--role", "approver")).toBe(0);
    expect(out.join("\n")).toMatch(/Added dana@example\.com {2}Dana Lee {2}approver {2}active/);
    expect(out.join("\n")).toContain("Organisation workspace: org-acme");
    expect((await db.select().from(installation))[0]!.orgWorkspaceId).toBe("org-acme");
    expect(await findUser(db, "dana@example.com")).toMatchObject({ role: "approver" });
  });

  it("leaves an installation already bound to another workspace as it is", async () => {
    await stamp("production", "org-existing");
    expect(await run("add", "--email", "a@example.com", "--name", "A", "--role", "requester")).toBe(0);
    expect((await db.select().from(installation))[0]!.orgWorkspaceId).toBe("org-existing");
  });

  it("refuses a demo database or one with no stamp, and writes nothing", async () => {
    expect(await run("add", "--email", "a@example.com", "--name", "A", "--role", "requester")).toBe(1);
    expect(err.join("\n")).toMatch(/not stamped as a production installation/);
    await stamp("demo");
    expect(await run("list")).toBe(1);
    expect(await db.select().from(users)).toHaveLength(0);
  });

  it("refuses a tenant id that cannot name a workspace", async () => {
    await stamp("production");
    const code = await runUsersCommand(["add", "--email", "a@example.com", "--name", "A", "--role", "requester"], db, { JEEVES_TENANT_ID: "Acme Corp" }, (l) => out.push(l), (l) => err.push(l));
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/JEEVES_TENANT_ID/);
    expect(() => organisationWorkspaceId(undefined)).toThrow();
    expect(organisationWorkspaceId(" acme-health ")).toBe("org-acme-health");
  });

  it("reports bad input with exit 1 and a readable message", async () => {
    await stamp("production");
    expect(await run("add", "--email", "r@example.com", "--name", "R", "--role", "reviewer")).toBe(1);
    expect(err.join("\n")).toMatch(/a reviewer needs a domain/);
    expect(await run("add", "--email", "r@example.com", "--name", "R")).toBe(1);
    expect(err.join("\n")).toMatch(/--role is required/);
  });

  it("prints usage with exit 2 for an unknown command or a stray argument", async () => {
    expect(await run("delete", "a@example.com")).toBe(2);
    expect(await run("add", "extra", "--email", "a@example.com", "--name", "A", "--role", "requester")).toBe(2);
    expect(await run("list", "--bogus")).toBe(2);
    expect(err.join("\n")).toContain("Usage:");
  });

  it("lists, changes a role, disables and enables", async () => {
    await stamp("production");
    await run("add", "--email", "dana@example.com", "--name", "Dana", "--role", "requester");
    const dana = (await findUser(db, "dana@example.com"))!;
    const { token } = await issueUserSession(db, dana.id);

    expect(await run("set-role", "dana@example.com", "--role", "reviewer", "--domain", "security")).toBe(0);
    expect(await resolveUserSession(db, token)).toBeNull();
    expect(await run("disable", dana.id)).toBe(0);
    out = [];
    expect(await run("list")).toBe(0);
    expect(out).toEqual([expect.stringMatching(/^dana@example\.com {2}Dana {2}reviewer \(security\) {2}disabled {2}not signed in yet {2}usr_/)]);
    expect(await run("enable", "dana@example.com")).toBe(0);
    expect((await findUser(db, dana.id))!.status).toBe("active");
  });
});
