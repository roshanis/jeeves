// Real Drizzle Postgres schema — plan.md §5 domain model.
//
// Entities: Initiative, IntakeVersion, RiskAssessment (versioned), ReviewCycle
// (initial | reassessment), ReviewDecision (per domain), DeploymentVersion,
// ControlDefinition, EffectiveControl (versioned, per deployment),
// Observation (synthetic telemetry), Incident, AuditEvent (append-only at
// the DB level — see drizzle/0002_audit_events_append_only.sql), RunBudget,
// Session, Installation (singleton stamp).
//
// Uniqueness/linkage constraints (plan §5):
//   - one ReviewDecision per (cycle, domain)
//   - breach/incident identity unique per (deployment, control, windowStart)
//   - one RunBudget row per day
//
// The "registry" (plan §5: "Registry = a SQL view over authoritative
// records") is defined as a Postgres view in
// drizzle/0001_initiative_registry_view.sql — a read-only projection over
// initiatives + latest risk assessment + latest deployment, not a table.
import { sql } from "drizzle-orm";
import type { DeploymentMode } from "../config/deployment-mode";
import type { StoredIntakeFields } from "../intake/stored-overlay";
import {
  customType,
  bigint,
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------
 * Initiative + Intake
 * ---------------------------------------------------------------------- */

export const initiatives = pgTable("initiatives", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  requester: text("requester").notNull(),
  state: text("state").notNull(), // LifecycleState
  tier: text("tier"), // Tier | null until triaged
  accountableApprover: text("accountable_approver"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  // Workspace isolation foundation (M2.5 inc.2a) — nullable so seeded/shared
  // demo rows (created outside a workspace-bound session) stay visible to
  // everyone unchanged. Only rows created by a live, session-bound requester
  // get tagged. Filtering on this column is entirely OPT-IN via
  // DataProvider's `viewerWorkspaceId` (lib/data/provider.ts) — omitting it
  // preserves today's behavior exactly. See drizzle/0004_initiatives_workspace.sql.
  workspaceId: text("workspace_id"),
  // Stable id of the actor who created the draft (migration 0021). `requester`
  // is the display name; ownership and separation of duties compare this id.
  // Null on rows written before 0021 and on seeded demo rows.
  requesterId: text("requester_id"),
});

export const intakeVersions = pgTable(
  "intake_versions",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => initiatives.id),
    version: integer("version").notNull(),
    submitted: boolean("submitted").notNull().default(false),
    // Overlay flags captured at this intake version (seed-spec §2.1). Nullable
    // fields are permitted (e.g. champion #1's data.retentionIntent is
    // intentionally missing pre-submission).
    fields: jsonb("fields").$type<StoredIntakeFields>().notNull(),
    missing: jsonb("missing").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("intake_versions_initiative_version_uq").on(t.initiativeId, t.version)],
);

/* -------------------------------------------------------------------------
 * Risk assessment (versioned) + review cycle / decision
 * ---------------------------------------------------------------------- */

export const riskAssessments = pgTable(
  "risk_assessments",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => initiatives.id),
    version: integer("version").notNull(),
    intakeVersionId: text("intake_version_id")
      .notNull()
      .references(() => intakeVersions.id),
    tier: text("tier").notNull(),
    flags: jsonb("flags").$type<Record<string, boolean>>().notNull(),
    requiredDomains: jsonb("required_domains").$type<string[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("risk_assessments_initiative_version_uq").on(t.initiativeId, t.version)],
);

export const reviewCycles = pgTable("review_cycles", {
  id: text("id").primaryKey(),
  initiativeId: text("initiative_id")
    .notNull()
    .references(() => initiatives.id),
  kind: text("kind").notNull(), // 'initial' | 'reassessment'
  riskAssessmentId: text("risk_assessment_id")
    .notNull()
    .references(() => riskAssessments.id),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  // Nullable: only reassessment cycles opened from a breach/incident carry this.
  incidentId: text("incident_id"),
});

export const reviewDecisions = pgTable(
  "review_decisions",
  {
    id: text("id").primaryKey(),
    cycleId: text("cycle_id")
      .notNull()
      .references(() => reviewCycles.id),
    domain: text("domain").notNull(),
    status: text("status").notNull(), // 'pending' | 'drafted' | 'signed' | 'returned' | 'abstained'
    reviewer: text("reviewer"),
    draftMd: text("draft_md"),
    citations: jsonb("citations").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    signedAt: timestamp("signed_at", { withTimezone: true }),
    returnReason: text("return_reason"),
    // A signature identifies the exact review revision, never whichever draft is current later.
    revision: integer("revision").notNull().default(0),
    activeAttemptId: text("active_attempt_id"),
    activeAttemptExpiresAt: timestamp("active_attempt_expires_at", { withTimezone: true }),
    signatureEventId: text("signature_event_id"),
    missingEvidence: jsonb("missing_evidence").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    evidenceRequests: jsonb("evidence_requests").$type<{ controlId: string; description: string }[]>()
      .notNull().default(sql`'[]'::jsonb`),
    sourceMetadata: jsonb("source_metadata").$type<Record<string, unknown>>(),
    citationProvenance: text("citation_provenance").notNull().default("legacy-unverified"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    // plan §5: one ReviewDecision per (cycle, domain).
    uniqueIndex("review_decisions_cycle_domain_uq").on(t.cycleId, t.domain),
  ],
);

/* -------------------------------------------------------------------------
 * Decisions at the initiative level (approve / conditionally approve /
 * reject / fast-lane approve) — distinct from per-domain ReviewDecision
 * rows above. Modeled as its own table so DecisionRow (lib/data/dto.ts) has
 * a direct source with approver + conditions + citations.
 * ---------------------------------------------------------------------- */

export const initiativeDecisions = pgTable(
  "initiative_decisions",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => initiatives.id),
    cycleId: text("cycle_id")
      .notNull()
      .references(() => reviewCycles.id),
    type: text("type").notNull(), // 'approved' | 'conditionally_approved' | 'rejected' | 'fast_lane_approved'
    approver: text("approver").notNull(),
    policyId: text("policy_id"), // set for fast_lane_approved
    citations: jsonb("citations").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    conditions: jsonb("conditions")
      .$type<{ text: string; controlId: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    // Security-hardening pass (external review finding #3 — governance
    // transitions race under concurrency): at most one initiative-level
    // decision per review cycle. Paired with decide()'s compare-and-set
    // UPDATE (lib/services/initiative-service.ts) — this index is the
    // last-line, DB-enforced backstop against two concurrent decide() calls
    // both writing a row for the same cycle. See drizzle/0006_initiative_decisions_cycle_uq.sql.
    uniqueIndex("initiative_decisions_cycle_uq").on(t.cycleId),
  ],
);

/* -------------------------------------------------------------------------
 * Deployment versions
 * ---------------------------------------------------------------------- */

export const deploymentVersions = pgTable("deployment_versions", {
  id: text("id").primaryKey(),
  initiativeId: text("initiative_id")
    .notNull()
    .references(() => initiatives.id),
  version: text("version").notNull(), // e.g. "v1.2", "v2.0", "v2.1"
  status: text("status").notNull(), // 'deployed' | 'paused' | 'awaiting_promotion_signoff' | 'retired'
  modelVersion: text("model_version"),
  selfHosted: boolean("self_hosted").notNull().default(false),
  feedbackProvenanceSignedOff: boolean("feedback_provenance_signed_off").notNull().default(false),
  deployedAt: timestamp("deployed_at", { withTimezone: true }).notNull(),
  pausedAt: timestamp("paused_at", { withTimezone: true }),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
});

/* -------------------------------------------------------------------------
 * Control catalog + effective (versioned, per-deployment) controls
 * ---------------------------------------------------------------------- */

export const controlDefinitions = pgTable("control_definitions", {
  id: text("id").primaryKey(), // e.g. "H-01", "Q-01"
  domain: text("domain").notNull(), // Domain | 'runtime' (Q-01)
  name: text("name").notNull(),
  applicability: text("applicability").notNull(),
  policySource: text("policy_source"), // e.g. "MP-H v3 §MP-H-2"; null for Q-01
  owner: text("owner").notNull(),
  requiredEvidence: text("required_evidence").notNull(),
  cadence: text("cadence").notNull(),
  enforcementMode: text("enforcement_mode").notNull(), // 'monitor' | 'gate' | 'block'
  exceptionProcess: text("exception_process"),
  remediationOwner: text("remediation_owner"),
  // Q-01 only: observation kind + tier-default thresholds + sustained window.
  observationKind: text("observation_kind"),
  tierDefaultThresholds: jsonb("tier_default_thresholds").$type<Record<string, number>>(),
  sustainedWindow: integer("sustained_window"),
});

export const effectiveControls = pgTable(
  "effective_controls",
  {
    id: text("id").primaryKey(),
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => deploymentVersions.id),
    controlId: text("control_id")
      .notNull()
      .references(() => controlDefinitions.id),
    version: integer("version").notNull(),
    status: text("status").notNull(), // 'met' | 'pending' | 'overdue' | 'breached' | 'exception_requested'
    thresholdOverride: doublePrecision("threshold_override"),
    evidence: text("evidence"),
    evidenceAt: timestamp("evidence_at", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }),
    remediationOwner: text("remediation_owner"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("effective_controls_deployment_control_version_uq").on(
      t.deploymentId,
      t.controlId,
      t.version,
    ),
  ],
);

/* -------------------------------------------------------------------------
 * Observations (synthetic telemetry)
 * ---------------------------------------------------------------------- */

export const observations = pgTable("observations", {
  id: text("id").primaryKey(),
  deploymentId: text("deployment_id")
    .notNull()
    .references(() => deploymentVersions.id),
  kind: text("kind").notNull(), // 'cost_tokens_usd_day' | 'eval_hallucination' | 'eval_relevance' | 'gpu_util_pct'
  ts: timestamp("ts", { withTimezone: true }).notNull(),
  value: doublePrecision("value").notNull(),
});

/* -------------------------------------------------------------------------
 * Incidents (breach -> paused -> reassessment linkage)
 * ---------------------------------------------------------------------- */

export const incidents = pgTable(
  "incidents",
  {
    id: text("id").primaryKey(),
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => deploymentVersions.id),
    controlId: text("control_id")
      .notNull()
      .references(() => controlDefinitions.id),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    // Deterministic identity key `${deploymentId}:${controlId}:${windowStartTsMs}`
    // mirroring lib/controls/evaluate.ts's ControlEvaluationResult.identityKey —
    // stored explicitly so re-running the monitor can upsert-on-conflict.
    identityKey: text("identity_key").notNull().unique(),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull(),
    reviewCycleId: text("review_cycle_id"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    // plan §5: breach/incident identity unique per (deployment, control, windowStart).
    uniqueIndex("incidents_deployment_control_window_uq").on(
      t.deploymentId,
      t.controlId,
      t.windowStart,
    ),
  ],
);

/* -------------------------------------------------------------------------
 * Audit events — append-only AT THE DB LEVEL. See
 * drizzle/0002_audit_events_append_only.sql for the trigger that rejects
 * UPDATE/DELETE regardless of application role.
 * ---------------------------------------------------------------------- */

export const auditEvents = pgTable("audit_events", {
  id: text("id").primaryKey(),
  initiativeId: text("initiative_id").references(() => initiatives.id),
  ts: timestamp("ts", { withTimezone: true }).notNull(),
  actor: text("actor").notNull(),
  actorRole: text("actor_role").notNull(),
  action: text("action").notNull(),
  detail: text("detail").notNull(),
  before: text("before"),
  after: text("after"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
});

/* -------------------------------------------------------------------------
 * Run budget — atomic per-day token budget check (plan §3, §8 test 7).
 * ---------------------------------------------------------------------- */

export const runBudget = pgTable(
  "run_budget",
  {
    id: text("id").primaryKey(),
    day: text("day").notNull().unique(), // 'YYYY-MM-DD', one row per day (plan §5)
    tokensUsed: integer("tokens_used").notNull().default(0),
    tokensCap: integer("tokens_cap").notNull(),
  },
  (t) => [uniqueIndex("run_budget_day_uq").on(t.day)],
);

/* -------------------------------------------------------------------------
 * Demo sessions — DB-backed (M2.5 inc.1) so a server-issued session and
 * its bound persona survive a process restart / span multiple serverless
 * instances, instead of living in a module-scoped Map. One row per issued
 * session token; expiry enforced in app code (`expiresAt` is an epoch-ms
 * cutoff, checked against `Date.now()` by the route guard).
 * ---------------------------------------------------------------------- */

export const sessions = pgTable("sessions", {
  token: text("token").primaryKey(),
  personaKey: text("persona_key").notNull(),
  workspaceId: text("workspace_id").notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/* -------------------------------------------------------------------------
 * Production identity (migration 0021) — real users and their sign-in
 * sessions. Separate from `sessions`, which holds demo persona and public
 * submitter sessions and never authenticates anyone in production.
 * `user_sessions.token_hash` is the SHA-256 of the bearer value; the value
 * itself is never stored.
 * ---------------------------------------------------------------------- */

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  displayName: text("display_name").notNull(),
  role: text("role").notNull(), // requester | reviewer | approver | admin | program
  reviewerDomain: text("reviewer_domain"), // Domain, set exactly when role = reviewer
  status: text("status").notNull().default("active"), // active | disabled
  idpIssuer: text("idp_issuer"),
  idpSubject: text("idp_subject"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  disabledAt: timestamp("disabled_at", { withTimezone: true }),
});

export const userSessions = pgTable("user_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/* -------------------------------------------------------------------------
 * Control exceptions (M4) — time-boxed, accountable exceptions to a control
 * that cannot currently be met. Request -> approve/reject -> revoke/renew/
 * expire, with separation of duties (requester != decider) and every
 * transition linked to an audit_events row. See migration 0005.
 *
 * External-review finding #5 (P1): a renewal opens a second 'requested' row
 * while the original stays 'approved' (supersession happens later, atomically,
 * when the renewal is decided — lib/services/exception-service.ts). Two
 * partial unique indexes (migration 0007) are the DB-level backstop for the
 * app-layer active-exception check: at most one 'requested' AND at most one
 * 'approved' row per effective_control_id at a time.
 *
 * Review finding P2-8 (status-integrity): `status_at_request` (migration
 * 0008) snapshots the linked effective control's status when the exception
 * was requested, so a terminal transition that leaves no other active
 * exception can restore that prior status instead of hardcoding 'overdue'.
 * ---------------------------------------------------------------------- */
export const controlExceptions = pgTable(
  "control_exceptions",
  {
    id: text("id").primaryKey(),
    effectiveControlId: text("effective_control_id").notNull(),
    controlId: text("control_id").notNull(),
    initiativeId: text("initiative_id"),
    // 'requested' | 'approved' | 'rejected' | 'revoked' | 'expired' | 'superseded'
    status: text("status").notNull(),
    // Snapshot of the linked effective control's status at the moment this
    // exception was requested (P2-8 fix, migration 0008). Nullable: rows
    // written before this column existed have no recorded value.
    // `recomputeControlStatus` uses it to RESTORE the control's prior status
    // on a terminal transition that leaves no other active exception, instead
    // of unconditionally forcing 'overdue' — see
    // lib/services/exception-service.ts.
    statusAtRequest: text("status_at_request"),
    reason: text("reason").notNull(),
    requestedBy: text("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionReason: text("decision_reason"),
    expiresAt: bigint("expires_at", { mode: "number" }),
    supersedesId: text("supersedes_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("control_exceptions_one_requested_uq")
      .on(t.effectiveControlId)
      .where(sql`${t.status} = 'requested'`),
    uniqueIndex("control_exceptions_one_approved_uq")
      .on(t.effectiveControlId)
      .where(sql`${t.status} = 'approved'`),
  ],
);

/* -------------------------------------------------------------------------
 * Review-request notifications.
 *
 * The durable record that a domain was ASKED to review something. Written in
 * the same transaction as the review rows themselves, so if a review exists
 * the request for it was recorded — the two cannot disagree.
 *
 * Delivery is not implemented: there is no configured transport, and faking
 * one would mean claiming to have emailed Legal when nothing left the
 * process. `deliveredAt`/`deliveryChannel` stay null until something real
 * ships them. See drizzle/0013_review_notifications.sql (renumbered from 0011 on merging
 * main, whose own 0011/0012 had taken those slots).
 * ---------------------------------------------------------------------- */

export const reviewNotifications = pgTable(
  "review_notifications",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => initiatives.id),
    cycleId: text("cycle_id")
      .notNull()
      .references(() => reviewCycles.id),
    domain: text("domain").notNull(), // Domain
    kind: text("kind").notNull(), // 'review_requested' | future nudges
    /** Rendered at enqueue time — the ask as it was made, not as it reads now. */
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    deliveryChannel: text("delivery_channel"),
  },
  (t) => [
    // triage() is idempotent per (cycle, domain); the ask must be too, or a
    // re-run would queue a duplicate.
    uniqueIndex("review_notifications_cycle_domain_kind_uq").on(t.cycleId, t.domain, t.kind),
  ],
);

/* -------------------------------------------------------------------------
 * Rate-limit buckets — shared token-bucket state (M-next).
 *
 * The limiter used to keep buckets in a module-scoped Map, so on a
 * serverless fan-out every instance had its own allowance and a cold start
 * reset it. That made the anonymous workspace-creation gate on POST /api/session
 * worth 5 attempts PER WARM INSTANCE rather than 5 overall
 * (docs/production-readiness.md §1.2). Sessions and the daily token budget
 * moved to Postgres for the same reason; this was the last piece of
 * per-request guard state that had not.
 * ---------------------------------------------------------------------- */

export const rateLimitBuckets = pgTable("rate_limit_buckets", {
  /** Opaque bucket key, e.g. "session:<hashed-client>" — see route-guard. */
  key: text("key").primaryKey(),
  /** Fractional: capacity 5 refilling at 1/30 per second is not integral. */
  tokens: doublePrecision("tokens").notNull(),
  /** Epoch ms of the last refill — the basis for elapsed-time refill math. */
  lastRefillMs: bigint("last_refill_ms", { mode: "number" }).notNull(),
  /** Epoch ms of the last real request; used only for pruning. */
  lastTouchedMs: bigint("last_touched_ms", { mode: "number" }).notNull(),
});

/* -------------------------------------------------------------------------
 * Installation stamp — a singleton row recording whether this database is a
 * 'demo' or a 'production' install, and which install it is. The boot check
 * (lib/config/installation-check.ts) refuses a process whose JEEVES_MODE
 * disagrees with it, and scripts/seed.ts refuses a 'production' one.
 *
 * Singleton (`id boolean CHECK (id)`), the deploy_mode CHECK, and the
 * immutability / no-DELETE / no-TRUNCATE triggers all live in
 * drizzle/0015_installation.sql; this declaration only types the columns.
 * deploy_mode and install_id cannot change once written; org_workspace_id and
 * reference_seed_version are filled in later by the install script.
 * ---------------------------------------------------------------------- */

export const installation = pgTable("installation", {
  id: boolean("id").primaryKey().default(true),
  deployMode: text("deploy_mode").$type<DeploymentMode>().notNull(),
  installId: text("install_id").notNull(),
  orgWorkspaceId: text("org_workspace_id"),
  referenceSeedVersion: text("reference_seed_version"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/* -------------------------------------------------------------------------
 * Composite PK helper re-export (not used above but kept available for
 * migration authors / future join tables without re-importing drizzle-orm).
 * ---------------------------------------------------------------------- */
export { primaryKey };

const evidenceBytes = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: value => value,
  fromDriver: value => Buffer.from(value),
});

/* Evidence: private bytes, immutable versions and submitted review snapshots. */
export const evidenceDocuments = pgTable('evidence_documents', {
  id: text('id').primaryKey(),
  initiativeId: text('initiative_id').notNull().references(() => initiatives.id),
  requestId: text('request_id').notNull(),
  fileName: text('file_name').notNull(),
  mediaType: text('media_type').notNull(),
  byteSize: integer('byte_size').notNull(),
  sha256: text('sha256').notNull(),
  content: evidenceBytes('content').notNull(),
  scanStatus: text('scan_status').notNull().default('not_scanned'),
  version: integer('version').notNull(),
  supersedesId: text('supersedes_id'),
  uploadedBy: text('uploaded_by').notNull(),
  createdAt: timestamp('created_at', {withTimezone:true}).notNull(),
}, t => [uniqueIndex('evidence_documents_request_uq').on(t.initiativeId,t.requestId)]);

export const evidencePackets = pgTable('evidence_packets', {
  id: text('id').primaryKey(),
  initiativeId: text('initiative_id').notNull().references(() => initiatives.id),
  cycleId: text('cycle_id').notNull().references(() => reviewCycles.id),
  version: integer('version').notNull(),
  revision: integer('revision').notNull(),
  status: text('status').notNull(),
  entries: jsonb('entries').$type<import('../evidence/types').EvidenceEntry[]>().notNull(),
  submittedBy: text('submitted_by'),
  submittedAt: timestamp('submitted_at',{withTimezone:true}),
  createdAt: timestamp('created_at',{withTimezone:true}).notNull(),
}, t => [uniqueIndex('evidence_packets_version_uq').on(t.cycleId,t.version), uniqueIndex('evidence_packets_draft_uq').on(t.cycleId).where(sql`${t.status} = 'draft'`)]);

export const evidenceAssessments = pgTable('evidence_assessments', {
  id:text('id').primaryKey(),
  packetId:text('packet_id').notNull().references(()=>evidencePackets.id),
  controlId:text('control_id').notNull().references(()=>controlDefinitions.id),
  decision:text('decision').notNull(),
  reason:text('reason').notNull(),
  reviewer:text('reviewer').notNull(),
  reviewedAt:timestamp('reviewed_at',{withTimezone:true}).notNull(),
},t=>[uniqueIndex('evidence_assessments_control_uq').on(t.packetId,t.controlId)]);
