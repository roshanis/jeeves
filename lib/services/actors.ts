/**
 * Demo actor directory + fast-lane policy config (seed-spec §1).
 *
 * Server-side ONLY mapping from a session's `personaKey` to an `Actor`
 * `{id, role}`. Route handlers/services must resolve role from this
 * directory — NEVER trust a role claim in a request body (task brief §4;
 * plan.md AGENTS.md hard rule 4/5 — authoritative state lives in app code).
 */
import type { Actor, Domain } from "../domain/types";
import { isDemoMode } from "../config/deployment-mode";
import type { FastLanePolicy } from "../approval/eligibility";

import { DEMO_PERSONA_DIRECTORY, reviewerDomainForPersona } from "../demo/personas";
import type { PersonaKey } from "../demo/personas";
export type { PersonaKey } from "../demo/personas";

/** Server-side lookup over the shared public fictional identity facts. */
export const ACTOR_DIRECTORY = DEMO_PERSONA_DIRECTORY;

/**
 * Reserved persona-key prefix for passcode-free public submitters. Stored
 * in `sessions.personaKey` like any other key (text column, no migration),
 * but resolving to the `public` role rather than a directory entry.
 */
export const PUBLIC_PERSONA_PREFIX = "public:";

/** Type guard: is `value` a public submitter's session key? */
export function isPublicPersonaKey(value: string): boolean {
  return value.startsWith(PUBLIC_PERSONA_PREFIX) && value.length > PUBLIC_PERSONA_PREFIX.length;
}

/** Type guard: is `value` a known persona key? */
export function isPersonaKey(value: string): value is PersonaKey {
  return Object.prototype.hasOwnProperty.call(ACTOR_DIRECTORY, value);
}

/**
 * Resolve a persona key (from the session, never from a mutation body) to
 * an `Actor` for `lib/lifecycle/transitions.ts`. Returns `null` for an
 * unknown key so callers can 401/400 rather than default to a role.
 */
export function resolveActor(personaKey: string): Actor | null {
  if (isPublicPersonaKey(personaKey)) {
    // Public submitters have no directory entry — they are not demo
    // personas, they are strangers. The id is per-SESSION, not per-person,
    // which is deliberate: two visitors who both type the same name still
    // get separate ids (and separate workspaces), so neither can reach the
    // other's draft.
    return { id: personaKey, role: "public" };
  }
  if (!isPersonaKey(personaKey)) return null;
  const entry = ACTOR_DIRECTORY[personaKey];
  return { id: entry.id, role: entry.role };
}

/** Display name for audit details, e.g. "Angela Torres" — resolveActor() only returns id/role. */
export function actorName(personaKey: string): string {
  if (!isPersonaKey(personaKey)) return personaKey;
  return ACTOR_DIRECTORY[personaKey].name;
}

/**
 * Does `storedValue` (an `approver`/actor column read back from the DB)
 * refer to the given persona? Review finding 8: `lib/services/initiative-
 * service.ts`'s `decide()` writes the stable persona id (`actor.id`, e.g.
 * "angela-torres") into `initiative_decisions.approver`, while its fast-lane
 * path and `scripts/seed.ts` write the display name (`"Angela Torres"`,
 * via `FAST_LANE_POLICY.accountableApprover` / `ACTORS.angelaTorres.name`).
 * Both forms must match a canned audit query filtering on that persona, so
 * this helper accepts either. Returns `false` for null/undefined/unknown
 * values rather than throwing, since `approver` fields are sometimes null.
 */
export function actorMatches(
  storedValue: string | null | undefined,
  personaKey: PersonaKey,
): boolean {
  if (!storedValue) return false;
  if (storedValue === personaKey) return true;
  return storedValue === ACTOR_DIRECTORY[personaKey].name;
}

/**
 * Human display name for an actor/approver field that may be stored as
 * either a stable persona id or an already-resolved display name (review
 * finding 8 — see `actorMatches` above). Values that match neither (e.g.
 * "system", or free text) are returned unchanged.
 */
export function displayNameFor(idOrName: string): string {
  if (isPersonaKey(idOrName)) return ACTOR_DIRECTORY[idOrName].name;
  return idOrName;
}

/**
 * Did this actor create the initiative? Rows written since migration 0021
 * carry the creator's stable id, and ownership compares that, because two
 * people can share a display name. Older rows and seeded demo rows have only
 * the display name, so they keep the name match.
 */
export function ownsInitiative(
  actor: Actor,
  initiative: { requester: string; requesterId?: string | null },
): boolean {
  if (initiative.requesterId) return initiative.requesterId === actor.id;
  return (isPersonaKey(actor.id) ? ACTOR_DIRECTORY[actor.id].name : actor.id) === initiative.requester;
}

/** system pseudo-actor for automated transitions (triage, fast-lane). */
export const SYSTEM_ACTOR: Actor = { id: "system", role: "system" };

/** Resolve the standing reviewer assignment; callers still enforce reviewer role. */
export function reviewerDomainFor(actorId: string): Domain | null {
  return reviewerDomainForPersona(actorId);
}

/**
 * The domain this actor reviews: a signed-in user's own assignment
 * (`actor.reviewerDomain`, from the users row), else a demo persona's
 * standing one. A production user's id is never a persona key, so the
 * fallback finds nothing for them.
 */
export function assignedReviewerDomain(actor: Actor): Domain | null {
  return actor.reviewerDomain !== undefined ? actor.reviewerDomain : reviewerDomainFor(actor.id);
}

/**
 * The standing fast-lane authority this process may approve under, or null.
 * The demo's FL-2026-01 names the fictional Angela Torres, so it exists in
 * demo only. A production install has none until a customer-owned policy
 * with a real accountable approver is configured, and every initiative takes
 * human review.
 */
export function standingFastLanePolicy(): FastLanePolicy | null {
  return isDemoMode() ? FAST_LANE_POLICY : null;
}

/**
 * Standing fast-lane policy (seed-spec §2 fast-lane counterpoint; plan §1
 * autonomy reframe). Named accountable approver is required by
 * `transition()`'s `requiresFastLanePolicy` rule — never invented per-call.
 */
export const FAST_LANE_POLICY = {
  policyId: "FL-2026-01",
  policyVersion: "v1",
  accountableApprover: "Angela Torres",
} as const;
