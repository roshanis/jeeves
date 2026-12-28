/**
 * POST /api/initiatives — create a new intake draft (task brief deliverable 3).
 *
 * Auth: session required (Bearer token or `jeeves_session` cookie), role
 * must be `requester` — enforced by `createDraft` receiving the resolved
 * session actor unchanged; requester name is looked up server-side too.
 *
 * Body:  { payload: IntakePayload }  — see lib/services/intake-payload-schema.ts
 * 200:   { initiativeId: string, slug: string, intakeVersionId: string, version: 1 }
 * 400:   { error: string, gaps?: InputGap[] }
 * 401:   { error: string }
 * 429:   { error: string, retryAfterSeconds?: number }
 */
import { getDb } from "@/lib/db/client";
import { ConflictError, createDraft } from "@/lib/services/initiative-service";
import { intakePayloadSchema } from "@/lib/services/intake-payload-schema";
import { guardFailureResponse, runMutationGuard } from "@/lib/services/route-guard";
import { BodyReadError, hasNul, readBodyText } from "@/lib/http/read-json-body";
import { ACTOR_DIRECTORY, isPersonaKey } from "@/lib/services/actors";
import { INTAKE_AUTHOR_ROLES } from "@/lib/services/intake-author-roles";
import type { PersonaKey } from "@/lib/services/actors";
import { databaseNotReady } from "@/lib/http/database-gate";

export async function POST(req: Request): Promise<Response> {
  const unavailable = databaseNotReady();
  if (unavailable) return unavailable;
  const guard = await runMutationGuard(req, undefined, { allowPublic: true });
  if (!guard.ok) {
    return guardFailureResponse(guard.failure);
  }

  if (!INTAKE_AUTHOR_ROLES.has(guard.actor.role)) {
    return Response.json({ error: "only requesters may create an intake draft" }, { status: 403 });
  }

  let json: unknown;
  try {
    const raw = await readBodyText(req, 64_000);
    json = JSON.parse(raw);
  } catch (error) {
    if (error instanceof BodyReadError && error.status === 413) return Response.json({ error: "request body exceeds 64000 bytes" }, { status: 413 });
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }

  if (!json || typeof json !== "object" || Array.isArray(json) || hasNul(json)) return Response.json({ error: "invalid request body" }, { status: 400 });
  const body = json as { payload?: unknown; requestId?: unknown };
  if (typeof body.requestId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(body.requestId)) {
    return Response.json({ error: "requestId must be 16-100 URL-safe characters" }, { status: 400 });
  }
  const parsed = intakePayloadSchema.safeParse(body.payload);
  if (!parsed.success) {
    return Response.json({ error: "invalid intake payload", issues: parsed.error.issues }, { status: 400 });
  }

  // A public submitter has no directory entry — they are a stranger, not a
  // demo persona — so the name on the record is the one they typed into the
  // form. Validated by the payload schema like every other field. A signed-in
  // production user's name comes from their users row (lib/services/users.ts).
  const requesterName = isPersonaKey(guard.actor.id)
    ? ACTOR_DIRECTORY[guard.actor.id as PersonaKey].name
    : guard.actor.role === "public"
      ? parsed.data.basics.requesterName
      : guard.actor.name ?? guard.actor.id;

  const db = getDb();
  let result;
  try {
    result = await createDraft(db, {
      payload: parsed.data,
      requesterActor: guard.actor,
      requesterName,
      workspaceId: guard.workspaceId,
      requestId: body.requestId,
    });
  } catch (error) {
    if (error instanceof ConflictError) return Response.json({ error: error.message }, { status: 409 });
    throw error;
  }

  return Response.json(result, { status: 200 });
}
