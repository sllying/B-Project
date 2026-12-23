-- paperclip:migration-compat online_compatible: Add empty device tables, scoped functions and guards only. No native data changes.
CREATE SCHEMA "devices";
--> statement-breakpoint
CREATE TABLE "devices"."bindings" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"issue_id" uuid NOT NULL,
	"card_version" integer NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"viewer_revision" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"device_public_key" text NOT NULL,
	"device_fingerprint" text NOT NULL,
	"scope" text NOT NULL,
	"registration_hash" text NOT NULL,
	"origin" text NOT NULL,
	"server_public_key" text NOT NULL,
	"server_private_key_material" jsonb NOT NULL,
	"pairing_signature" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "bindings_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "device_binding_card" UNIQUE("company_id","id","issue_id","card_version"),
	CONSTRAINT "device_registration_once" UNIQUE("company_id","registration_hash"),
	CONSTRAINT "device_binding_scope" CHECK (
    "devices"."bindings"."card_version" > 0 and "devices"."bindings"."generation" > 0 and "devices"."bindings"."viewer_revision" ~ '^[0-9a-f]{64}$'
    and "devices"."bindings"."registration_hash" ~ '^[0-9a-f]{64}$' and "devices"."bindings"."scope" ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
    and "devices"."bindings"."device_public_key" ~ '^[A-Za-z0-9_-]{85}[AQgw]$'
    and "devices"."bindings"."device_fingerprint" = encode(sha256(decode(translate("devices"."bindings"."device_public_key", '-_', '+/') || '==', 'base64')), 'hex')
    and "devices"."bindings"."server_public_key" ~ '^[A-Za-z0-9_-]{85}[AQgw]$' and "devices"."bindings"."pairing_signature" ~ '^[A-Za-z0-9_-]{85}[AQgw]$'
    and length("devices"."bindings"."origin") <= 300 and ("devices"."bindings"."origin" = 'http://127.0.0.1:17127' or "devices"."bindings"."origin" ~ '^https://[][a-z0-9.:-]+$')
    and isfinite("devices"."bindings"."created_at") and "devices"."bindings"."expires_at" > "devices"."bindings"."created_at"
    and "devices"."bindings"."expires_at" <= "devices"."bindings"."created_at" + interval '24 hours'
    and ("devices"."bindings"."confirmed_at" is null or ("devices"."bindings"."confirmed_at" >= "devices"."bindings"."created_at" and "devices"."bindings"."confirmed_at" < "devices"."bindings"."expires_at"))
    and ("devices"."bindings"."revoked_at" is null or "devices"."bindings"."revoked_at" >= "devices"."bindings"."created_at")),
	CONSTRAINT "device_encrypted_key" CHECK (
    jsonb_typeof("devices"."bindings"."server_private_key_material") = 'object'
    and "devices"."bindings"."server_private_key_material" @> '{"scheme":"local_encrypted_v1"}'::jsonb
    and "devices"."bindings"."server_private_key_material" - array['scheme','iv','tag','ciphertext'] = '{}'::jsonb
    and jsonb_typeof("devices"."bindings"."server_private_key_material"->'iv') is not distinct from 'string'
    and jsonb_typeof("devices"."bindings"."server_private_key_material"->'tag') is not distinct from 'string'
    and jsonb_typeof("devices"."bindings"."server_private_key_material"->'ciphertext') is not distinct from 'string'
    and length("devices"."bindings"."server_private_key_material"->>'iv') = 16 and length("devices"."bindings"."server_private_key_material"->>'tag') = 24
    and length("devices"."bindings"."server_private_key_material"->>'ciphertext') between 1 and 4096)
);
--> statement-breakpoint
ALTER TABLE "devices"."bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "devices"."jobs" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"issue_id" uuid NOT NULL,
	"card_version" integer NOT NULL,
	"binding_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"fencing_token" integer DEFAULT 0 NOT NULL,
	"nonce_hash" text,
	"lease_expires_at" timestamp with time zone,
	"result" jsonb,
	CONSTRAINT "jobs_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "device_lease" CHECK (
    "devices"."jobs"."generation" > 0 and "devices"."jobs"."version" > 0 and "devices"."jobs"."fencing_token" >= 0
    and "devices"."jobs"."status" in ('waiting','leased','succeeded','failed','declined','cancelled','expired')
    and ("devices"."jobs"."lease_expires_at" is not null) = ("devices"."jobs"."status" = 'leased')
    and ("devices"."jobs"."lease_expires_at" is null or (isfinite("devices"."jobs"."lease_expires_at") and "devices"."jobs"."lease_expires_at" > "devices"."jobs"."created_at"))
    and ("devices"."jobs"."nonce_hash" is null or ("devices"."jobs"."fencing_token" > 0 and "devices"."jobs"."nonce_hash" ~ '^[0-9a-f]{64}$'))
    and ("devices"."jobs"."status" not in ('leased','succeeded','failed','declined') or "devices"."jobs"."nonce_hash" is not null)
    and ("devices"."jobs"."status" <> 'waiting' or "devices"."jobs"."nonce_hash" is null)),
	CONSTRAINT "device_csv_result" CHECK (
    case when "devices"."jobs"."status" = 'succeeded' then (
      "devices"."jobs"."result" = jsonb_build_object('status', 'succeeded', 'bytes', ("devices"."jobs"."result"->>'bytes')::integer,
        'rows', ("devices"."jobs"."result"->>'rows')::integer, 'columns', ("devices"."jobs"."result"->>'columns')::integer, 'sha256', "devices"."jobs"."result"->>'sha256')
      and ("devices"."jobs"."result"->>'bytes')::integer between 1 and 10485760 and ("devices"."jobs"."result"->>'sha256') ~ '^[0-9a-f]{64}$'
      and ("devices"."jobs"."result"->>'rows')::integer between 1 and least(100000, ("devices"."jobs"."result"->>'bytes')::integer)
      and ("devices"."jobs"."result"->>'columns')::integer between 1 and 4096
      and ("devices"."jobs"."result"->>'rows')::bigint * ("devices"."jobs"."result"->>'columns')::bigint <= ("devices"."jobs"."result"->>'bytes')::bigint + 1
    ) is true when "devices"."jobs"."status" in ('failed','declined') then
      "devices"."jobs"."result" is not distinct from jsonb_build_object('status', "devices"."jobs"."status")
    else "devices"."jobs"."result" is null end)
);
--> statement-breakpoint
ALTER TABLE "devices"."jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "devices"."receipts" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"actor_user_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"session_id" text NOT NULL,
	"source" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"action" text NOT NULL,
	"binding_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"response_status" text,
	"lease_hash" text,
	CONSTRAINT "receipts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "device_request_once" UNIQUE("company_id","actor_user_id","source","idempotency_key"),
	CONSTRAINT "device_receipt_scope" CHECK (
    "devices"."receipts"."version" > 0 and "devices"."receipts"."request_hash" ~ '^[0-9a-f]{64}$' and "devices"."receipts"."idempotency_key" ~ '^[0-9a-f]{64}$'
    and ("devices"."receipts"."lease_hash" is null or "devices"."receipts"."lease_hash" ~ '^[0-9a-f]{64}$')
    and (("devices"."receipts"."source" = 'board' and "devices"."receipts"."action" in ('pair','revoke','start','cancel','retry')
           and "devices"."receipts"."response_status" is null and "devices"."receipts"."lease_hash" is null)
      or ("devices"."receipts"."source" = 'device' and "devices"."receipts"."response_status" is not null
        and ("devices"."receipts"."lease_hash" is not null) = ("devices"."receipts"."action" = 'complete' and "devices"."receipts"."response_status" = 'accepted')
        and (("devices"."receipts"."action" = 'confirm' and "devices"."receipts"."response_status" in ('confirmed','stopped'))
          or ("devices"."receipts"."action" = 'poll' and "devices"."receipts"."response_status" in ('idle','leased','stopped'))
          or ("devices"."receipts"."action" = 'check' and "devices"."receipts"."response_status" in ('leased','accepted','stopped'))
          or ("devices"."receipts"."action" = 'complete' and "devices"."receipts"."response_status" in ('accepted','stopped'))))))
);
--> statement-breakpoint
ALTER TABLE "devices"."receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "devices"."bindings" ADD CONSTRAINT "bindings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices"."bindings" ADD CONSTRAINT "device_card_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "coordination"."cards"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices"."jobs" ADD CONSTRAINT "jobs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices"."jobs" ADD CONSTRAINT "device_job_card_fk" FOREIGN KEY ("company_id","binding_id","issue_id","card_version") REFERENCES "devices"."bindings"("company_id","id","issue_id","card_version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices"."receipts" ADD CONSTRAINT "receipts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices"."receipts" ADD CONSTRAINT "device_receipt_binding_fk" FOREIGN KEY ("company_id","binding_id") REFERENCES "devices"."bindings"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_session" ON "devices"."bindings" USING btree ("company_id","user_id","session_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "device_one_live_job" ON "devices"."jobs" USING btree ("company_id","binding_id") WHERE "devices"."jobs"."status" in ('waiting','leased');--> statement-breakpoint
CREATE INDEX "device_binding_jobs" ON "devices"."jobs" USING btree ("company_id","binding_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "device_completion_once" ON "devices"."receipts" USING btree ("company_id","binding_id","target_id","lease_hash") WHERE "devices"."receipts"."lease_hash" is not null;
--> statement-breakpoint
-- The ordinary application may not enumerate sessions, envelopes or jobs
-- outside the original viewer. Only the migration owner runs the guards.
REVOKE ALL ON SCHEMA devices FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA devices FROM PUBLIC;
--> statement-breakpoint
DO $setup$
DECLARE relation regclass;
BEGIN
  FOREACH relation IN ARRAY ARRAY['devices.bindings'::regclass, 'devices.jobs'::regclass, 'devices.receipts'::regclass]
  LOOP
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY internal ON %s TO CURRENT_USER USING (true) WITH CHECK (true)', relation);
  END LOOP;
END
$setup$;
--> statement-breakpoint
-- Private predicate called under the definer. P2 sets all three transaction
-- settings after authenticating the real Better Auth session. Regranting a
-- changed P1 grant must not revive an existing device. P2 membership and
-- card versions are snapshots, so their normal updates are never blocked.
CREATE FUNCTION devices.eligible(b devices.bindings) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  SELECT EXISTS (
    SELECT FROM coordination.cards c
      JOIN public.companies co ON co.id = c.company_id AND co.status = 'active'
      JOIN public.issues i ON i.company_id = c.company_id AND i.id = c.issue_id
      JOIN public.goals g ON g.company_id = c.company_id AND g.id = c.goal_id
      JOIN public."session" s ON s.id = b.session_id AND s.user_id = b.user_id
    WHERE b.revoked_at IS NULL AND b.expires_at > clock_timestamp() AND b.expires_at <= s.expires_at
      AND b.user_id = current_setting('bproject.user_id', true)
      AND b.session_id = current_setting('bproject.session_id', true)
      AND b.membership_generation = coordination.generation(b.company_id, ARRAY['owner','admin','operator','member'])
      AND c.company_id = b.company_id AND c.issue_id = b.issue_id AND c.version = b.card_version
      AND c.executor_user_id = b.user_id AND c.generations ->> b.user_id = b.membership_generation::text
      AND c.status = 'active' AND c.claimed_at IS NOT NULL AND c.wait IS NULL
      AND c.paused_from IS NULL AND c.completed_at IS NULL AND b.expires_at <= (c.spec->>'finalDeadlineAt')::timestamptz
      AND i.status IN ('backlog','todo','in_progress','in_review','blocked')
      AND i.checkout_run_id IS NULL AND i.execution_run_id IS NULL AND i.claim_token_hash IS NULL
      AND (i.goal_id IS NULL OR i.goal_id = c.goal_id) AND g.status IN ('active','planned')
      AND coordination.visible_issue(c.company_id, c.issue_id)
      AND coordination.has_pending_conflict(c.company_id, c.issue_id) IS FALSE
      AND (coordination.generation(b.company_id, ARRAY['owner']) IS NOT NULL OR NOT EXISTS (
        SELECT FROM public.quotes q JOIN public.quote_grants p ON p.company_id = q.company_id AND p.quote_id = q.id
        WHERE q.company_id = b.company_id AND q.issue_id = b.issue_id AND p.user_id = b.user_id
          AND (p.updated_at > b.created_at OR p.expires_at < b.expires_at)
      ))
      AND ((b.user_id = c.spec->>'executorUserId' AND c.spec->>'bindingId' IS NULL) OR EXISTS (
        SELECT FROM coordination.bindings d WHERE d.company_id = b.company_id AND d.user_id = b.user_id
          AND d.membership_generation = b.membership_generation AND d.revoked_at IS NULL AND d.expires_at >= b.expires_at
          AND (d.issue_id IS NULL OR d.issue_id = b.issue_id) AND d.agent_id::text IS NOT DISTINCT FROM c.spec->>'agentId'
          AND CASE WHEN b.user_id = c.spec->>'executorUserId'
            THEN d.id::text = c.spec->>'bindingId' AND d.role IN ('primary','use')
            ELSE d.id::text = c.spec->>'backupBindingId' AND d.role = 'backup' END
          AND (d.agent_id IS NULL OR EXISTS (SELECT FROM public.agents a WHERE a.company_id = b.company_id
            AND a.id = d.agent_id AND a.lifecycle_state = 'ready' AND a.status IN ('active','idle','running')))
      ))
  )
$f$;
--> statement-breakpoint
-- This is the only pre-session lookup. No token, signing material, task,
-- nonce or user profile is available to the verifier. Validate the signature
-- against this public key before entering withCoordination, then lock again.
CREATE FUNCTION devices.lookup_device(tenant uuid, binding uuid, expected integer, fingerprint text, directory text)
RETURNS TABLE(user_id text, session_id text, viewer_revision text, device_public_key text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT b.user_id, b.session_id, b.viewer_revision, b.device_public_key
  FROM devices.bindings b JOIN public."session" s ON s.id = b.session_id AND s.user_id = b.user_id
  JOIN public.company_memberships m ON m.company_id = b.company_id AND m.principal_type = 'user' AND m.principal_id = b.user_id
  WHERE b.company_id = tenant AND b.id = binding AND b.generation = expected
    AND b.device_fingerprint = fingerprint AND b.scope = directory AND b.revoked_at IS NULL
    AND b.expires_at > clock_timestamp() AND b.expires_at <= s.expires_at
    AND m.status = 'active' AND m.quote_access_generation = b.membership_generation
    AND m.membership_role IN ('owner','admin','operator','member')
    AND nullif(current_setting('bproject.company_id', true), '') IS NULL
    AND nullif(current_setting('bproject.user_id', true), '') IS NULL
    AND nullif(current_setting('bproject.session_id', true), '') IS NULL
$f$;
--> statement-breakpoint
CREATE FUNCTION devices.signing_material(tenant uuid, binding uuid, expected integer) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT b.server_private_key_material FROM devices.bindings b
  WHERE b.company_id = tenant AND b.id = binding AND b.generation = expected
    AND b.confirmed_at IS NOT NULL AND devices.eligible(b)
$f$;
--> statement-breakpoint
CREATE FUNCTION devices.pairing_signature(tenant uuid, binding uuid, expected integer) RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT b.pairing_signature FROM devices.bindings b
  WHERE b.company_id = tenant AND b.id = binding AND b.generation = expected
    AND b.confirmed_at IS NULL AND devices.eligible(b)
$f$;
--> statement-breakpoint
CREATE FUNCTION devices.active_binding(tenant uuid, binding uuid, expected integer) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT EXISTS (SELECT FROM devices.bindings b
    WHERE b.company_id = tenant AND b.id = binding AND b.generation = expected
      AND b.confirmed_at IS NOT NULL AND devices.eligible(b))
$f$;
--> statement-breakpoint
-- Owners only need these fields to revoke a different session's binding.
CREATE FUNCTION devices.owner_bindings(tenant uuid)
RETURNS TABLE(id uuid, generation integer, device_fingerprint text, expires_at timestamptz,
  confirmed_at timestamptz, revoked_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT b.id, b.generation, b.device_fingerprint, b.expires_at, b.confirmed_at, b.revoked_at
    FROM devices.bindings b WHERE b.company_id = tenant AND coordination.generation(tenant, ARRAY['owner']) IS NOT NULL
      AND (b.user_id, b.session_id, b.membership_generation) IS DISTINCT FROM
        (current_setting('bproject.user_id', true), current_setting('bproject.session_id', true), coordination.generation(tenant))
    ORDER BY (b.revoked_at IS NULL AND b.expires_at > statement_timestamp()) DESC, b.created_at DESC, b.id
    LIMIT 100
$f$;
--> statement-breakpoint
CREATE FUNCTION devices.revoke_binding(tenant uuid, binding uuid, expected integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE next_generation integer;
BEGIN
  UPDATE devices.bindings b SET revoked_at = clock_timestamp(), generation = b.generation + 1
    WHERE b.company_id = tenant AND b.id = binding AND b.generation = expected AND b.revoked_at IS NULL
      AND (coordination.generation(tenant, ARRAY['owner']) IS NOT NULL OR (
        b.user_id = current_setting('bproject.user_id', true) AND b.session_id = current_setting('bproject.session_id', true)
        AND b.membership_generation = coordination.generation(tenant, ARRAY['owner','admin','operator','member'])
      ))
    RETURNING generation INTO next_generation;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE devices.jobs SET status = 'cancelled', version = version + 1, nonce_hash = NULL, lease_expires_at = NULL
    WHERE company_id = tenant AND binding_id = binding AND status IN ('waiting','leased');
  RETURN next_generation;
END
$f$;
--> statement-breakpoint
-- Use the same session and actor across the mutation and its private receipt.
-- Calling a scoped accessor or SELECT FOR UPDATE never authorizes a transition.
CREATE FUNCTION devices.guard_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.generation <> 1 OR NEW.confirmed_at IS NOT NULL OR NEW.created_at > clock_timestamp()
      OR NOT devices.eligible(NEW) THEN
      RAISE EXCEPTION 'Invalid device registration' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.revoked_at IS NOT NULL THEN
    -- Only revoke_binding may write these two columns.
    IF OLD.revoked_at IS NOT NULL OR NEW.generation <> OLD.generation + 1 THEN
      RAISE EXCEPTION 'Invalid device revocation' USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.confirmed_at IS NOT NULL OR NEW.confirmed_at IS NULL OR NEW.confirmed_at > clock_timestamp()
    OR NOT devices.eligible(NEW) THEN
    RAISE EXCEPTION 'Invalid device activation' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER device_binding_change BEFORE INSERT OR UPDATE ON devices.bindings
  FOR EACH ROW EXECUTE FUNCTION devices.guard_binding();
--> statement-breakpoint
CREATE FUNCTION devices.guard_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  now_at timestamptz := clock_timestamp();
  valid boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    valid := NEW.status = 'waiting' AND NEW.version = 1 AND NEW.fencing_token = 0;
  ELSIF OLD.version + 1 = NEW.version THEN
    valid := CASE NEW.status
      WHEN 'waiting' THEN NEW.fencing_token = OLD.fencing_token AND (
        OLD.status IN ('failed','expired') OR (OLD.status = 'leased' AND OLD.lease_expires_at <= now_at))
      WHEN 'leased' THEN OLD.status = 'waiting' AND NEW.fencing_token = OLD.fencing_token + 1
        AND NEW.lease_expires_at > now_at AND NEW.lease_expires_at <= now_at + interval '5 minutes'
        AND EXISTS (SELECT FROM devices.bindings b WHERE b.company_id = NEW.company_id
          AND b.id = NEW.binding_id AND b.expires_at >= NEW.lease_expires_at)
      WHEN 'cancelled' THEN OLD.status IN ('waiting','leased') AND NEW.fencing_token = OLD.fencing_token
        AND NEW.nonce_hash IS NULL
      ELSE NEW.status IN ('succeeded','failed','declined') AND OLD.status = 'leased'
        AND OLD.lease_expires_at > now_at AND OLD.fencing_token = NEW.fencing_token AND OLD.nonce_hash = NEW.nonce_hash
    END;
  END IF;
  IF valid IS NOT TRUE THEN RAISE EXCEPTION 'Invalid device job transition' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER device_job_change BEFORE INSERT OR UPDATE ON devices.jobs
  FOR EACH ROW EXECUTE FUNCTION devices.guard_job();
--> statement-breakpoint
-- Restrict appends to existing targets in the original session. A check may
-- refer to the prior version of an already accepted attempt, even after retry.
CREATE FUNCTION devices.guard_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE b devices.bindings;
BEGIN
  SELECT * INTO b FROM devices.bindings t WHERE t.company_id = NEW.company_id AND t.id = NEW.binding_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing device binding' USING ERRCODE = '42501'; END IF;
  IF NEW.action = 'revoke' THEN
    IF b.revoked_at IS NULL OR NEW.target_id <> b.id OR NEW.version <> b.generation OR
      (coordination.generation(b.company_id, ARRAY['owner']) IS NULL AND
       (b.user_id, b.session_id, b.membership_generation) IS DISTINCT FROM
       (NEW.actor_user_id, NEW.session_id, NEW.membership_generation)) THEN
      RAISE EXCEPTION 'Invalid device revocation receipt' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT devices.eligible(b) OR (NEW.action <> 'pair' AND b.confirmed_at IS NULL) THEN
    RAISE EXCEPTION 'Invalid device authority' USING ERRCODE = '42501';
  ELSIF NEW.action = 'pair' OR NEW.response_status IN ('confirmed','idle','stopped') THEN
    IF NEW.target_id <> b.id OR NEW.version <> b.generation OR (NEW.action = 'pair' AND b.confirmed_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Invalid device binding receipt' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT EXISTS (
    SELECT FROM devices.jobs j WHERE j.company_id = b.company_id AND j.binding_id = b.id AND j.id = NEW.target_id
      AND j.generation = b.generation AND CASE
        WHEN NEW.action = 'check' AND NEW.response_status = 'accepted' THEN EXISTS (
          SELECT FROM devices.receipts r WHERE r.company_id = b.company_id AND r.binding_id = b.id
            AND r.target_id = j.id AND r.version = NEW.version AND r.lease_hash IS NOT NULL)
        ELSE j.version = NEW.version AND CASE
          WHEN NEW.action IN ('start','retry') THEN j.status = 'waiting'
          WHEN NEW.action = 'cancel' THEN j.status = 'cancelled'
          WHEN NEW.response_status = 'leased' THEN j.status = 'leased' AND j.lease_expires_at > clock_timestamp()
          WHEN NEW.action = 'complete' THEN j.status IN ('succeeded','failed','declined')
          ELSE false END
      END
  ) THEN RAISE EXCEPTION 'Invalid device job receipt' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER device_receipt_target BEFORE INSERT ON devices.receipts
  FOR EACH ROW EXECUTE FUNCTION devices.guard_receipt();
--> statement-breakpoint
-- Recheck the deadline at commit and require the matching action receipt.
-- Revocation cancels any in-flight job under the same binding receipt.
CREATE FUNCTION devices.verify_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  command text;
  revision integer;
  binding uuid;
BEGIN
  IF TG_TABLE_NAME = 'bindings' THEN
    binding := NEW.id;
    revision := NEW.generation;
    command := CASE WHEN TG_OP = 'INSERT' THEN 'pair' WHEN NEW.revoked_at IS NOT NULL THEN 'revoke' ELSE 'confirm' END;
    IF command <> 'revoke' AND NOT devices.eligible(NEW) THEN
      RAISE EXCEPTION 'Stale device binding' USING ERRCODE = '42501';
    END IF;
  ELSE
    binding := NEW.binding_id;
    revision := NEW.version;
    IF NEW.status = 'cancelled' AND EXISTS (SELECT FROM devices.bindings b WHERE b.company_id = NEW.company_id
      AND b.id = binding AND b.revoked_at IS NOT NULL AND b.generation = NEW.generation + 1) THEN RETURN NULL; END IF;
    command := CASE WHEN TG_OP = 'INSERT' THEN 'start' WHEN NEW.status = 'waiting' THEN 'retry'
      WHEN NEW.status = 'cancelled' THEN 'cancel' WHEN NEW.status = 'leased' THEN 'poll' ELSE 'complete' END;
    IF NOT devices.active_binding(NEW.company_id, binding, NEW.generation)
      OR (command = 'poll' AND NEW.lease_expires_at <= clock_timestamp())
      OR (command = 'complete' AND OLD.lease_expires_at <= clock_timestamp()) THEN
      RAISE EXCEPTION 'Stale device lease' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NOT EXISTS (
    SELECT FROM devices.receipts r WHERE r.company_id = NEW.company_id AND r.binding_id = binding
      AND r.target_id = NEW.id AND r.version = revision AND r.action = command
      AND r.actor_user_id = current_setting('bproject.user_id', true)
      AND r.session_id = current_setting('bproject.session_id', true)
      AND r.membership_generation = coordination.generation(NEW.company_id, ARRAY['owner','admin','member','operator'])
      AND (command <> 'complete' OR r.response_status = 'accepted')
      AND (command <> 'confirm' OR r.response_status = 'confirmed')
  ) THEN RAISE EXCEPTION 'Missing device receipt' USING ERRCODE = '42501'; END IF;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER device_binding_receipt AFTER INSERT OR UPDATE ON devices.bindings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION devices.verify_transition();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER device_job_receipt AFTER INSERT OR UPDATE ON devices.jobs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION devices.verify_transition();
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA devices FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')) THEN
    RETURN; -- No activation or runtime grants on ordinary Paperclip installations.
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.member
      WHERE r.rolname IN ('bproject_app','bproject_pricing')
  ) THEN RAISE EXCEPTION 'Invalid device role' USING ERRCODE = '42501'; END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'devices' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = current_user::regrole AND c.relrowsecurity
        AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 3 THEN
    RAISE EXCEPTION 'Device row security is inactive' USING ERRCODE = '42501';
  END IF;
  REVOKE ALL ON SCHEMA devices FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL TABLES IN SCHEMA devices FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA devices FROM bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA devices TO bproject_app;
  GRANT EXECUTE ON FUNCTION devices.lookup_device(uuid,uuid,integer,text,text),
    devices.active_binding(uuid,uuid,integer), devices.signing_material(uuid,uuid,integer),
    devices.pairing_signature(uuid,uuid,integer), devices.owner_bindings(uuid),
    devices.revoke_binding(uuid,uuid,integer) TO bproject_app;
  GRANT SELECT(company_id,id,created_at,issue_id,card_version,user_id,session_id,membership_generation,viewer_revision,
    generation,device_public_key,device_fingerprint,scope,registration_hash,origin,server_public_key,expires_at,
    confirmed_at,revoked_at) ON devices.bindings TO bproject_app;
  GRANT INSERT ON devices.bindings TO bproject_app;
  GRANT UPDATE(confirmed_at) ON devices.bindings TO bproject_app;
  GRANT SELECT, INSERT ON devices.jobs, devices.receipts TO bproject_app;
  GRANT UPDATE(version,status,fencing_token,nonce_hash,lease_expires_at,result) ON devices.jobs TO bproject_app;

  -- Original-session metadata remains available for revocation after loss
  -- of issue access. Job data, confirmation and signing require live access.
  CREATE POLICY original_session ON devices.bindings TO bproject_app USING (
    user_id = current_setting('bproject.user_id', true) AND session_id = current_setting('bproject.session_id', true)
    AND membership_generation = coordination.generation(company_id)
  ) WITH CHECK (
    user_id = current_setting('bproject.user_id', true) AND session_id = current_setting('bproject.session_id', true)
    AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
    AND revoked_at IS NULL
  );
  CREATE POLICY current_job ON devices.jobs TO bproject_app
    USING (devices.active_binding(company_id, binding_id, generation))
    WITH CHECK (devices.active_binding(company_id, binding_id, generation));
  CREATE POLICY own_receipt ON devices.receipts TO bproject_app USING (
    actor_user_id = current_setting('bproject.user_id', true) AND session_id = current_setting('bproject.session_id', true)
    AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
  );
END
$roles$;
