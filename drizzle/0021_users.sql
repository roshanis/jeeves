-- Hand-written migration (not drizzle-kit generated).
--
-- Production identity (phase P2): real users, their sessions, and a stable
-- requester id on initiatives.
--
-- Numbered 0021 because 0016-0020 are reserved by the review PRs stacked on
-- the production branch (#32, #37). Its journal `when` is above theirs, so it
-- sorts after them whichever PR lands first. drizzle skips an entry whose
-- `when` is below the newest one applied, so no database may be migrated
-- with this file before 0016-0020 are in the journal too.
--
-- users
--   One row per person who may sign in to a production install. Roles are
--   assigned here, by the install's operator (`npm run users`), never by the
--   browser and never by the identity provider's claims alone. One role per
--   user keeps separation of duties a property of the row: an approver is not
--   also a requester. `idp_issuer` + `idp_subject` are filled on first sign-in
--   (phase P3) and are the identity from then on; the e-mail address only
--   matches a pre-provisioned row to its first sign-in. Users are never
--   deleted, because decisions and audit events name them by id: they are
--   disabled.
--
-- user_sessions
--   Production sign-in sessions. Separate from `sessions` (demo personas and
--   public submitters) so that no demo row can ever authenticate anyone in
--   production. The bearer value is never stored: `token_hash` is its SHA-256,
--   so a copy of this table holds no usable credential (external review #40,
--   finding 30). Rows go when the user is deleted, which never happens; a
--   disabled user's sessions stop resolving at once.
--
-- initiatives.requester_id
--   The stable id of the actor who created the draft. `requester` stays the
--   display name shown on the record. Null on rows created before this
--   migration and on demo rows written by the seed.
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"role" text NOT NULL,
	"reviewer_domain" text,
	"status" text DEFAULT 'active' NOT NULL,
	"idp_issuer" text,
	"idp_subject" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "users_role_check" CHECK ("role" IN ('requester', 'reviewer', 'approver', 'admin', 'program')),
	CONSTRAINT "users_status_check" CHECK ("status" IN ('active', 'disabled')),
	CONSTRAINT "users_reviewer_domain_check" CHECK (("role" = 'reviewer') = ("reviewer_domain" IS NOT NULL)),
	CONSTRAINT "users_email_lower_check" CHECK ("email" = lower("email") AND "email" <> ''),
	CONSTRAINT "users_idp_pair_check" CHECK (("idp_issuer" IS NULL) = ("idp_subject" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_uq" ON "users" ("email");
--> statement-breakpoint
CREATE UNIQUE INDEX "users_idp_identity_uq" ON "users" ("idp_issuer", "idp_subject") WHERE "idp_issuer" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "user_sessions" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id"),
	"expires_at" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_sessions_token_hash_check" CHECK ("token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "user_sessions_user_idx" ON "user_sessions" ("user_id");
--> statement-breakpoint
CREATE INDEX "user_sessions_expires_idx" ON "user_sessions" ("expires_at");
--> statement-breakpoint
ALTER TABLE "initiatives" ADD COLUMN "requester_id" text;
--> statement-breakpoint
-- Supabase API-role lockdown for the two new tables, the same block 0016 runs
-- for the older ones. A no-op unless both Supabase roles exist.
DO $jeeves_lockdown$
DECLARE
  tbl text;
BEGIN
  IF NOT (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
          AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')) THEN
    RETURN;
  END IF;
  FOREACH tbl IN ARRAY ARRAY['users', 'user_sessions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', tbl);
  END LOOP;
END
$jeeves_lockdown$;
