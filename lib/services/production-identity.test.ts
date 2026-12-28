/**
 * Production identity in the lifecycle (phase P2): real users own their
 * drafts by stable id, decide only what they neither requested nor reviewed,
 * review only their own domain, and never approve under the demo's fictional
 * fast-lane authority.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createTestDb, closeTestDb, type TestDb } from "../db/test-client";
import { controlDefinitions, initiativeDecisions, initiatives, reviewDecisions } from "../db/schema";
import { CONTROL_SEEDS } from "../../scripts/seed";
import { CHAMPION_PREFILL_PAYLOAD } from "../intake/champion-prefill";
import { TRIAGE_READY_CHAMPION_PAYLOAD } from "../../tests/fixtures/triage-ready-intake";
import type { IntakePayload } from "../intake/types";
import type { Actor, Domain } from "../domain/types";
import * as svc from "./initiative-service";
import { IllegalTransitionError } from "./initiative-service";
import { createUser, setUserRole, type UserRole } from "./users";
import { DbDataProvider } from "../data/db-provider";

let db: TestDb;
const WS = "org-acme";

async function seedControlCatalog(): Promise<void> {
  for (const c of CONTROL_SEEDS) {
    await db.insert(controlDefinitions).values({
      id: c.id, domain: c.domain, name: c.name, applicability: c.applicability, policySource: c.policySource,
      owner: c.owner, requiredEvidence: c.requiredEvidence, cadence: c.cadence, enforcementMode: c.enforcementMode,
      exceptionProcess: c.exceptionProcess, remediationOwner: c.remediationOwner,
      observationKind: c.observationKind ?? null, tierDefaultThresholds: c.tierDefaultThresholds ?? null,
      sustainedWindow: c.sustainedWindow ?? null,
    });
  }
}

let n = 0;
async function user(role: UserRole, name: string, reviewerDomain?: Domain): Promise<Actor> {
  const row = await createUser(db, { email: `u${++n}@example.com`, displayName: name, role, reviewerDomain });
  return { id: row.id, role, name, reviewerDomain: row.reviewerDomain as Domain | null };
}

/** A draft by `requester`, through QC and triage, with every required review signed by `signer`. */
async function readyForDecision(requester: Actor, program: Actor, signer?: Actor) {
  const draft = await svc.createDraft(db, {
    payload: TRIAGE_READY_CHAMPION_PAYLOAD, requesterActor: requester, requesterName: requester.name!, workspaceId: WS,
  });
  await svc.submitIntake(db, draft.initiativeId, requester, WS);
  await svc.startQc(db, draft.initiativeId, program, WS);
  const triaged = await svc.triage(db, draft.initiativeId, undefined, WS);
  await db.update(reviewDecisions)
    .set({ status: "signed", draftMd: "Signed draft", signedAt: new Date(), reviewer: signer?.id ?? "usr_some-other-reviewer" })
    .where(eq(reviewDecisions.cycleId, triaged.cycleId));
  return { initiativeId: draft.initiativeId, cycleId: triaged.cycleId };
}

beforeEach(async () => {
  db = await createTestDb();
  await seedControlCatalog();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeTestDb(db);
});

describe("requester ownership by stable id", () => {
  it("records the creator's id and lets only that user edit and submit", async () => {
    const dana = await user("requester", "Dana Lee");
    const namesake = await user("requester", "Dana Lee");
    const draft = await svc.createDraft(db, { payload: CHAMPION_PREFILL_PAYLOAD, requesterActor: dana, requesterName: "Dana Lee", workspaceId: WS });
    const [row] = await db.select().from(initiatives).where(eq(initiatives.id, draft.initiativeId));
    expect(row).toMatchObject({ requester: "Dana Lee", requesterId: dana.id });

    // Same display name, different person: not the owner.
    await expect(svc.submitIntake(db, draft.initiativeId, namesake, WS)).rejects.toBeInstanceOf(IllegalTransitionError);
    await expect(svc.getIntakeDraft(db, draft.initiativeId, namesake, WS)).rejects.toBeInstanceOf(IllegalTransitionError);
    await expect(svc.submitIntake(db, draft.initiativeId, dana, WS)).resolves.toBeTruthy();
  });

  it("keeps the display-name match for rows written before requester_id existed", async () => {
    const persona: Actor = { id: "priya-raman", role: "requester" };
    const draft = await svc.createDraft(db, { payload: CHAMPION_PREFILL_PAYLOAD, requesterActor: persona, requesterName: "Priya Raman" });
    await db.update(initiatives).set({ requesterId: null }).where(eq(initiatives.id, draft.initiativeId));
    await expect(svc.submitIntake(db, draft.initiativeId, persona, null)).resolves.toBeTruthy();
  });
});

describe("approver is a different person from the requester and the reviewers", () => {
  it("lets an unrelated approver decide, recording the approver's user id", async () => {
    const { initiativeId } = await readyForDecision(await user("requester", "Dana"), await user("program", "Pat"));
    const approver = await user("approver", "Ana");
    await svc.decide(db, initiativeId, approver, WS, { decision: "approved" });
    const [decision] = await db.select().from(initiativeDecisions).where(eq(initiativeDecisions.initiativeId, initiativeId));
    expect(decision!.approver).toBe(approver.id);
  });

  it("refuses a requester whose role was later changed to approver, for approval and rejection alike", async () => {
    const dana = await user("requester", "Dana");
    const { initiativeId } = await readyForDecision(dana, await user("program", "Pat"));
    await setUserRole(db, dana.id, "approver");
    const promoted: Actor = { ...dana, role: "approver" };
    for (const decision of ["approved", "rejected"] as const) {
      const error = await svc.decide(db, initiativeId, promoted, WS, { decision }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(IllegalTransitionError);
      expect((error as Error).message).toMatch(/requested this initiative/);
    }
    expect(await db.select().from(initiativeDecisions).where(eq(initiativeDecisions.initiativeId, initiativeId))).toHaveLength(0);
  });

  it("refuses a reviewer of the current cycle whose role was later changed to approver", async () => {
    const rae = await user("reviewer", "Rae", "legal");
    const { initiativeId } = await readyForDecision(await user("requester", "Dana"), await user("program", "Pat"), rae);
    const promoted: Actor = { id: rae.id, role: "approver", name: "Rae", reviewerDomain: null };
    await expect(svc.decide(db, initiativeId, promoted, WS, { decision: "approved" })).rejects.toThrow(/reviewed this initiative/);
  });
});

describe("reviewer domain comes from the user row", () => {
  it("lets a user sign only in their own domain", async () => {
    const { cycleId } = await readyForDecision(await user("requester", "Dana"), await user("program", "Pat"));
    const required = (await db.select().from(reviewDecisions).where(eq(reviewDecisions.cycleId, cycleId))).map((r) => r.domain as Domain);
    const domain = required[0]!;
    const other = required.find((d) => d !== domain)!;
    await db.update(reviewDecisions).set({ status: "drafted", reviewer: null, signedAt: null })
      .where(and(eq(reviewDecisions.cycleId, cycleId), eq(reviewDecisions.domain, domain)));
    const [row] = await db.select().from(reviewDecisions).where(and(eq(reviewDecisions.cycleId, cycleId), eq(reviewDecisions.domain, domain)));
    const wrong = await user("reviewer", "Wren", other);
    const right = await user("reviewer", "Rae", domain);
    const viewed = { expectedRevision: row!.revision, expectedEvidencePacketId: null };
    await expect(svc.signReview(db, cycleId, domain, wrong, WS, viewed)).rejects.toBeInstanceOf(IllegalTransitionError);
    await expect(svc.signReview(db, cycleId, domain, right, WS, viewed)).resolves.toBeTruthy();
  });
});

describe("fast lane", () => {
  function lowTier(): IntakePayload {
    return {
      ...CHAMPION_PREFILL_PAYLOAD,
      basics: { ...CHAMPION_PREFILL_PAYLOAD.basics, title: "Marketing Copy A/B Tester" },
      overlay: { touchesPHI: false, memberFacing: false, careCoverageInfluence: false, vendorHosted: true, humanInTheLoop: true, individualImpact: false },
      data: { ...CHAMPION_PREFILL_PAYLOAD.data, phiCategories: [], retentionIntent: "<=30 days" },
      modelVendor: { buildOrBuy: "Buy (vendor)", vendorName: "Acme Marketing AI", hosting: "Vendor-hosted", modelType: "LLM (generative)" },
    };
  }

  async function triageLowTier(): Promise<string> {
    const requester = await user("requester", "Dana");
    const draft = await svc.createDraft(db, { payload: lowTier(), requesterActor: requester, requesterName: "Dana", workspaceId: WS });
    await svc.submitIntake(db, draft.initiativeId, requester, WS);
    await svc.startQc(db, draft.initiativeId, await user("program", "Pat"), WS);
    await svc.triage(db, draft.initiativeId, undefined, WS);
    const [row] = await db.select().from(initiatives).where(eq(initiatives.id, draft.initiativeId));
    return row!.state;
  }

  it("approves under FL-2026-01 in demo (control)", async () => {
    vi.stubEnv("JEEVES_MODE", "demo");
    expect(await triageLowTier()).toBe("fast_lane_approved");
  });

  it("sends an eligible initiative to human review in production, with no fictional approver", async () => {
    vi.stubEnv("JEEVES_MODE", undefined);
    expect(await triageLowTier()).toBe("in_review");
    const rows = await db.select().from(initiatives);
    expect(rows.every((r) => r.accountableApprover !== "Angela Torres")).toBe(true);
    expect(await db.select().from(initiativeDecisions)).toHaveLength(0);
  });
});

describe("read model", () => {
  it("shows a production approver by name, not by user id", async () => {
    const { initiativeId } = await readyForDecision(await user("requester", "Dana"), await user("program", "Pat"));
    const approver = await user("approver", "Ana Approver");
    await svc.decide(db, initiativeId, approver, WS, { decision: "approved" });
    const provider = new DbDataProvider(db);
    const [summary] = (await provider.listInitiatives({ viewerWorkspaceId: WS })).filter((i) => i.initiativeId === initiativeId);
    expect(summary!.accountableApprover).toBe("Ana Approver");
    const [detail] = (await provider.listInitiativeDetails({ viewerWorkspaceId: WS })).filter((d) => d.summary.initiativeId === initiativeId);
    expect(detail!.decisions.map((d) => d.approver)).toEqual(["Ana Approver"]);
    const audit = detail!.events;
    expect(audit.some((e) => e.actor === "Ana Approver")).toBe(true);
    expect(audit.some((e) => e.actor === approver.id)).toBe(false);
  });
});
