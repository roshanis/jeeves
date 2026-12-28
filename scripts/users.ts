/**
 * `npm run users -- <command>` — manage who may sign in to a production install.
 *
 *   npm run users -- list
 *   npm run users -- add --email dana@example.com --name "Dana Lee" --role approver
 *   npm run users -- add --email rae@example.com --name "Rae Kim" --role reviewer --domain legal
 *   npm run users -- set-role dana@example.com --role reviewer --domain security
 *   npm run users -- disable dana@example.com
 *   npm run users -- enable dana@example.com
 *
 * Roles: requester, reviewer (needs --domain), approver, admin, program. A
 * user holds one role; changing it or disabling the user ends their sessions.
 * Users are never deleted, because decisions and audit events name them.
 *
 * The first `add` on a fresh production install also binds the installation
 * to its organisation workspace, `org-<JEEVES_TENANT_ID>`, which every user
 * session works in (lib/services/route-guard.ts). An installation already
 * bound to another workspace is left as it is.
 *
 * Production databases only: the demo has personas, not users, and this
 * refuses a database that is not stamped 'production'.
 */
import { parseArgs } from "node:util";
import { eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "../lib/db/schema";
import { installation } from "../lib/db/schema";
import type { Domain } from "../lib/domain/types";
import {
  USER_ROLES,
  UserInputError,
  createUser,
  disableUser,
  enableUser,
  listUsers,
  setUserRole,
  type UserRole,
  type UserRow,
} from "../lib/services/users";
import { isMain } from "./is-main";

type AnyDb = PgDatabase<PgQueryResultHKT, typeof schema>;
type Env = Record<string, string | undefined>;

const USAGE = `Usage:
  npm run users -- list
  npm run users -- add --email <address> --name <display name> --role <role> [--domain <domain>]
  npm run users -- set-role <id or email> --role <role> [--domain <domain>]
  npm run users -- disable <id or email>
  npm run users -- enable <id or email>
Roles: ${USER_ROLES.join(", ")} (a reviewer needs --domain)`;

/** The organisation workspace id for a tenant: `org-` plus the tenant id. */
export function organisationWorkspaceId(tenantId: string | undefined): string {
  const tenant = tenantId?.trim() ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant)) {
    throw new UserInputError("JEEVES_TENANT_ID must be 1 to 63 lower-case letters, digits and hyphens to bind the organisation workspace");
  }
  return `org-${tenant}`;
}

async function requireProductionDatabase(db: AnyDb): Promise<{ orgWorkspaceId: string | null }> {
  const [stamp] = await db
    .select({ deployMode: installation.deployMode, orgWorkspaceId: installation.orgWorkspaceId })
    .from(installation)
    .limit(1);
  if (!stamp || stamp.deployMode !== "production") {
    throw new UserInputError("this database is not stamped as a production installation; users exist only there");
  }
  return { orgWorkspaceId: stamp.orgWorkspaceId };
}

/** Bind the installation to `org-<tenant>` if it has no organisation workspace yet. Returns the workspace in force. */
export async function bindOrganisationWorkspace(db: AnyDb, env: Env): Promise<string> {
  const { orgWorkspaceId } = await requireProductionDatabase(db);
  if (orgWorkspaceId?.trim()) return orgWorkspaceId;
  const workspace = organisationWorkspaceId(env.JEEVES_TENANT_ID);
  await db
    .update(installation)
    .set({ orgWorkspaceId: workspace })
    .where(sql`${installation.orgWorkspaceId} IS NULL OR ${installation.orgWorkspaceId} = ''`);
  const [after] = await db.select({ orgWorkspaceId: installation.orgWorkspaceId }).from(installation).where(eq(installation.id, true));
  return after!.orgWorkspaceId!;
}

function describe(user: UserRow): string {
  const role = user.reviewerDomain ? `${user.role} (${user.reviewerDomain})` : user.role;
  const signIn = user.idpSubject ? "signed in before" : "not signed in yet";
  return `${user.email}  ${user.displayName}  ${role}  ${user.status}  ${signIn}  ${user.id}`;
}

function roleArg(value: string | undefined): UserRole {
  if (!value) throw new UserInputError("--role is required");
  return value as UserRole;
}

/** Run one command. Returns the process exit code; writes results to `out`, problems to `err`. */
export async function runUsersCommand(
  argv: string[],
  db: AnyDb,
  env: Env = process.env,
  out: (line: string) => void = console.log,
  err: (line: string) => void = console.error,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        email: { type: "string" },
        name: { type: "string" },
        role: { type: "string" },
        domain: { type: "string" },
      },
    });
  } catch (e) {
    err(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const [command, target, ...extra] = parsed.positionals;
  const { values } = parsed;
  try {
    switch (command) {
      case "list": {
        await requireProductionDatabase(db);
        const rows = await listUsers(db);
        if (rows.length === 0) out("No users yet. Add one with: npm run users -- add --email ... --name ... --role ...");
        for (const row of rows) out(describe(row));
        return 0;
      }
      case "add": {
        if (target || extra.length) break;
        if (!values.email || !values.name) throw new UserInputError("--email and --name are required");
        const workspace = await bindOrganisationWorkspace(db, env);
        const user = await createUser(db, {
          email: values.email,
          displayName: values.name,
          role: roleArg(values.role),
          reviewerDomain: (values.domain as Domain | undefined) ?? null,
        });
        out(`Added ${describe(user)}`);
        out(`Organisation workspace: ${workspace}`);
        return 0;
      }
      case "set-role": {
        if (!target || extra.length) break;
        await requireProductionDatabase(db);
        const user = await setUserRole(db, target, roleArg(values.role), (values.domain as Domain | undefined) ?? null);
        out(`Updated ${describe(user)} (their sessions were ended)`);
        return 0;
      }
      case "disable":
      case "enable": {
        if (!target || extra.length) break;
        await requireProductionDatabase(db);
        const user = command === "disable" ? await disableUser(db, target) : await enableUser(db, target);
        out(`${command === "disable" ? "Disabled" : "Enabled"} ${describe(user)}`);
        return 0;
      }
    }
    err(USAGE);
    return 2;
  } catch (e) {
    if (e instanceof UserInputError) {
      err(e.message);
      return 1;
    }
    throw e;
  }
}

async function main(): Promise<void> {
  const { getDb, closeDb } = await import("../lib/db/client");
  try {
    process.exitCode = await runUsersCommand(process.argv.slice(2), getDb());
  } finally {
    await closeDb();
  }
}

if (isMain(import.meta.url, process.argv[1])) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
