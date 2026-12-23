-- paperclip:migration-compat online_compatible: New channels schema with empty tables, grants and triggers only. No native table changes or backfill.
CREATE SCHEMA "channels";
--> statement-breakpoint
CREATE TABLE "channels"."slack_bindings" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_by_generation" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"group_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"user_hash" text NOT NULL,
	"user_hint" text NOT NULL,
	"nonce_hash" text,
	"nonce_expires_at" timestamp with time zone,
	"bound_at" timestamp with time zone,
	"last_received_at" timestamp with time zone,
	CONSTRAINT "slack_bindings_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "slack_member_scope" CHECK (
    "channels"."slack_bindings"."user_hash" ~ '^[0-9a-f]{64}$' and "channels"."slack_bindings"."user_hint" ~ '^[*]{3}[A-Z0-9]{4}$'
    and "channels"."slack_bindings"."version" > 0 and "channels"."slack_bindings"."expires_at" > "channels"."slack_bindings"."created_at" and isfinite("channels"."slack_bindings"."expires_at")
    and ("channels"."slack_bindings"."bound_at" is null) = ("channels"."slack_bindings"."last_received_at" is null)
    and ("channels"."slack_bindings"."nonce_hash" is null) = ("channels"."slack_bindings"."nonce_expires_at" is null)
    and ("channels"."slack_bindings"."nonce_hash" is null or ("channels"."slack_bindings"."nonce_hash" ~ '^[0-9a-f]{64}$' and "channels"."slack_bindings"."bound_at" is null
      and "channels"."slack_bindings"."revoked_at" is null and "channels"."slack_bindings"."nonce_expires_at" <= "channels"."slack_bindings"."expires_at")))
);
--> statement-breakpoint
ALTER TABLE "channels"."slack_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channels"."slack_groups" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_by_generation" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"installation_revision" text NOT NULL,
	"channel_hash" text NOT NULL,
	"channel_hint" text NOT NULL,
	"direction" text NOT NULL,
	"message_type" text NOT NULL,
	"hourly_limit" integer NOT NULL,
	CONSTRAINT "slack_groups_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "slack_group_scope" CHECK (
    "channels"."slack_groups"."installation_revision" ~ '^[0-9a-f]{64}$' and "channels"."slack_groups"."channel_hash" ~ '^[0-9a-f]{64}$'
    and "channels"."slack_groups"."channel_hint" ~ '^[*]{3}[A-Z0-9]{4}$' and "channels"."slack_groups"."hourly_limit" between 1 and 120
    and "channels"."slack_groups"."direction" = 'inbound_ephemeral' and "channels"."slack_groups"."message_type" = 'slash_command'
    and "channels"."slack_groups"."version" > 0 and "channels"."slack_groups"."expires_at" > "channels"."slack_groups"."created_at" and isfinite("channels"."slack_groups"."expires_at"))
);
--> statement-breakpoint
ALTER TABLE "channels"."slack_groups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channels"."slack_inbox" (
	"company_id" uuid NOT NULL,
	"trigger_hash" text NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"request_hash" text,
	"kind" text,
	"binding_id" uuid,
	"binding_version" integer,
	"deadline" timestamp with time zone,
	CONSTRAINT "slack_inbox_company_id_trigger_hash_pk" PRIMARY KEY("company_id","trigger_hash"),
	CONSTRAINT "slack_inbox_scope" CHECK (
    "channels"."slack_inbox"."trigger_hash" ~ '^[0-9a-f]{64}$' and (
      num_nonnulls("channels"."slack_inbox"."binding_id", "channels"."slack_inbox"."binding_version", "channels"."slack_inbox"."request_hash", "channels"."slack_inbox"."kind", "channels"."slack_inbox"."deadline") = 0 or (
        num_nonnulls("channels"."slack_inbox"."binding_id", "channels"."slack_inbox"."binding_version", "channels"."slack_inbox"."request_hash", "channels"."slack_inbox"."kind", "channels"."slack_inbox"."deadline") = 5
        and "channels"."slack_inbox"."kind" in ('bind','todo') and "channels"."slack_inbox"."request_hash" ~ '^[0-9a-f]{64}$'
        and "channels"."slack_inbox"."binding_version" > 0 and "channels"."slack_inbox"."deadline" > "channels"."slack_inbox"."received_at")))
);
--> statement-breakpoint
ALTER TABLE "channels"."slack_inbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "channels"."slack_receipts" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"action" text NOT NULL,
	"target_id" uuid NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "slack_receipts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "slack_command_once" UNIQUE("company_id","actor_user_id","idempotency_key"),
	CONSTRAINT "slack_target_revision" UNIQUE("company_id","target_id","version"),
	CONSTRAINT "slack_command_scope" CHECK (
    "channels"."slack_receipts"."version" > 0 and "channels"."slack_receipts"."request_hash" ~ '^[0-9a-f]{64}$' and "channels"."slack_receipts"."idempotency_key" ~ '^[A-Za-z0-9._:-]{1,128}$'
    and "channels"."slack_receipts"."action" in ('grantGroup','grantMember','issueNonce','revokeGroup','revokeMember'))
);
--> statement-breakpoint
ALTER TABLE "channels"."slack_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "channels"."slack_bindings" ADD CONSTRAINT "slack_bindings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels"."slack_bindings" ADD CONSTRAINT "slack_binding_group" FOREIGN KEY ("company_id","group_id") REFERENCES "channels"."slack_groups"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels"."slack_groups" ADD CONSTRAINT "slack_groups_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels"."slack_inbox" ADD CONSTRAINT "slack_inbox_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels"."slack_inbox" ADD CONSTRAINT "slack_origin" FOREIGN KEY ("company_id","binding_id") REFERENCES "channels"."slack_bindings"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels"."slack_receipts" ADD CONSTRAINT "slack_receipts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_internal_member" ON "channels"."slack_bindings" USING btree ("company_id","group_id","user_id") WHERE "channels"."slack_bindings"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_external_member" ON "channels"."slack_bindings" USING btree ("company_id","group_id","user_hash") WHERE "channels"."slack_bindings"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "slack_member_grants" ON "channels"."slack_bindings" USING btree ("company_id","user_id","membership_generation","group_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_group_active" ON "channels"."slack_groups" USING btree ("company_id","channel_hash") WHERE "channels"."slack_groups"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "slack_hourly" ON "channels"."slack_inbox" USING btree ("company_id","received_at","binding_id") WHERE "channels"."slack_inbox"."binding_id" is not null;--> statement-breakpoint
CREATE INDEX "slack_rejected_expiry" ON "channels"."slack_inbox" USING btree ("company_id","signed_at") WHERE "channels"."slack_inbox"."binding_id" is null;
--> statement-breakpoint
-- No grants in public or in P2. The migration owner operates under FORCE RLS
-- inside private guards and the one fixed-purpose, write-only ingress function.
REVOKE ALL ON SCHEMA channels FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA channels FROM PUBLIC;
--> statement-breakpoint
DO $roles$
DECLARE
  relation regclass;
BEGIN
  FOR relation IN SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'channels' AND c.relkind = 'r'
  LOOP
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY internal ON %s TO CURRENT_USER USING (true) WITH CHECK (true)', relation);
  END LOOP;
END
$roles$;
--> statement-breakpoint
-- Frozen generations are compared, not foreign keys: changing a role must
-- invalidate a grant immediately without preventing the membership update.
CREATE FUNCTION channels.lock_member(tenant uuid, principal text, generation uuid, owner_only boolean)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  PERFORM 1 FROM public.company_memberships m JOIN public."user" u ON u.id = m.principal_id
    WHERE m.company_id = tenant AND m.principal_type = 'user' AND m.principal_id = principal
      AND m.quote_access_generation = generation AND m.status = 'active' AND u.id <> 'local-board'
      AND m.membership_role IN ('owner','admin','member','operator')
      AND (NOT owner_only OR m.membership_role = 'owner') FOR SHARE OF m, u;
  RETURN FOUND;
END
$f$;
--> statement-breakpoint
-- INSERT cannot pre-confirm an identity. The app can only advance the version
-- while revoking or rotating its own code. All scope columns are insert-only.
CREATE FUNCTION channels.guard_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  parent channels.slack_groups;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := clock_timestamp();
    IF NEW.version <> 1 OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid channel grant' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF OLD.revoked_at IS NOT NULL OR NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'Stale channel grant' USING ERRCODE = '42501';
    END IF;
    IF NEW.revoked_at IS NOT NULL THEN
      IF TG_TABLE_NAME = 'slack_bindings' THEN
        NEW.nonce_hash := NULL;
        NEW.nonce_expires_at := NULL;
      END IF;
      RETURN NEW;
    END IF;
    -- Only accept_slack can update bound_at. A todo changes last_received_at
    -- alone, leaving the version available for a pending revocation.
    IF TG_TABLE_NAME = 'slack_bindings' THEN
      IF OLD.bound_at IS NULL AND NEW.bound_at IS NOT NULL THEN RETURN NEW; END IF;
    ELSE
      RAISE EXCEPTION 'Group scope is immutable' USING ERRCODE = '42501';
    END IF;
  END IF;

  PERFORM 1 FROM public.companies WHERE id = NEW.company_id AND status = 'active' FOR SHARE;
  IF NOT FOUND OR NOT channels.lock_member(NEW.company_id, NEW.granted_by_user_id, NEW.granted_by_generation, true) THEN
    RAISE EXCEPTION 'Inactive company or grantor' USING ERRCODE = '42501';
  END IF;
  IF TG_TABLE_NAME = 'slack_bindings' THEN
    SELECT * INTO parent FROM channels.slack_groups g
      WHERE g.company_id = NEW.company_id AND g.id = NEW.group_id AND g.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND OR NEW.expires_at > parent.expires_at
       OR NOT channels.lock_member(NEW.company_id, parent.granted_by_user_id, parent.granted_by_generation, true)
       OR NOT channels.lock_member(NEW.company_id, NEW.user_id, NEW.membership_generation, false)
       OR NEW.bound_at IS NOT NULL OR NEW.last_received_at IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid channel membership' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.nonce_hash IS NOT NULL THEN RAISE EXCEPTION 'Unexpected binding code' USING ERRCODE = '42501'; END IF;
    ELSIF NEW.user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
       OR NEW.membership_generation IS DISTINCT FROM coordination.generation(NEW.company_id)
       OR NEW.nonce_hash IS NULL OR NEW.nonce_hash IS NOT DISTINCT FROM OLD.nonce_hash
       OR NEW.nonce_expires_at <= clock_timestamp() OR NEW.nonce_expires_at > clock_timestamp() + interval '5 minutes' THEN
      RAISE EXCEPTION 'Invalid binding code scope' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'Expired channel grant' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER group_guard BEFORE INSERT OR UPDATE ON channels.slack_groups
  FOR EACH ROW EXECUTE FUNCTION channels.guard_grant();
--> statement-breakpoint
CREATE TRIGGER binding_guard BEFORE INSERT OR UPDATE OF version, revoked_at, nonce_hash, nonce_expires_at
  ON channels.slack_bindings FOR EACH ROW EXECUTE FUNCTION channels.guard_grant();
--> statement-breakpoint
CREATE FUNCTION channels.revoke_bindings() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  UPDATE channels.slack_bindings SET revoked_at = NEW.revoked_at, version = version + 1
    WHERE company_id = NEW.company_id AND group_id = NEW.id AND revoked_at IS NULL;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER revoke_children AFTER UPDATE OF revoked_at ON channels.slack_groups
  FOR EACH ROW EXECUTE FUNCTION channels.revoke_bindings();
--> statement-breakpoint
-- P2 receipts have a closed set of actions. A private append-only receipt for
-- the exact changed revision is required even if a caller skips the service.
CREATE FUNCTION channels.verify_grant_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  command text;
BEGIN
  IF TG_TABLE_NAME = 'slack_groups' THEN
    command := CASE WHEN TG_OP = 'INSERT' THEN 'grantGroup' ELSE 'revokeGroup' END;
  ELSIF TG_OP = 'INSERT' THEN
    command := 'grantMember';
  ELSIF NEW.revoked_at IS NOT NULL THEN
    -- A cascade is covered by the parent's revokeGroup receipt.
    IF EXISTS (SELECT FROM channels.slack_groups g WHERE g.company_id = NEW.company_id
      AND g.id = NEW.group_id AND g.revoked_at = NEW.revoked_at) THEN RETURN NULL; END IF;
    command := 'revokeMember';
  ELSIF NEW.bound_at IS NOT NULL THEN
    -- The signed bind has its own inbox receipt.
    RETURN NULL;
  ELSE
    command := 'issueNonce';
  END IF;
  IF NOT EXISTS (
    SELECT FROM channels.slack_receipts r WHERE r.company_id = NEW.company_id AND r.target_id = NEW.id
      AND r.version = NEW.version AND r.action = command AND r.actor_user_id = current_setting('bproject.user_id', true)
      AND r.membership_generation = coordination.generation(NEW.company_id)
  ) THEN RAISE EXCEPTION 'Missing channel receipt' USING ERRCODE = '42501'; END IF;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER group_receipt AFTER INSERT OR UPDATE ON channels.slack_groups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION channels.verify_grant_receipt();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER binding_receipt AFTER INSERT OR UPDATE OF version ON channels.slack_bindings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION channels.verify_grant_receipt();
--> statement-breakpoint
-- Called only after Slack verification and a locked recheck of the approved
-- installation/secret version. No session is created. The only result is
-- whether this transaction admitted a first, in-scope command.
CREATE FUNCTION channels.accept_slack(
  tenant uuid, installation_revision text, channel_hash text, user_hash text, trigger_hash text,
  request_hash text, kind text, nonce_hash text, signed_at timestamptz, install_expires_at timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  g channels.slack_groups;
  b channels.slack_bindings;
  cutoff timestamptz := nullif(current_setting('bproject.slack_command_deadline', true), '')::timestamptz;
  received timestamptz := clock_timestamp();
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed'
     OR nullif(current_setting('bproject.session_id', true), '') IS NOT NULL
     OR nullif(current_setting('bproject.user_id', true), '') IS NOT NULL
     OR nullif(current_setting('bproject.company_id', true), '') IS NOT NULL
     OR num_nulls(tenant, installation_revision, channel_hash, user_hash, trigger_hash, request_hash,
         kind, signed_at, install_expires_at, cutoff) > 0
     OR installation_revision !~ '^[0-9a-f]{64}$' OR channel_hash !~ '^[0-9a-f]{64}$'
     OR user_hash !~ '^[0-9a-f]{64}$' OR trigger_hash !~ '^[0-9a-f]{64}$' OR request_hash !~ '^[0-9a-f]{64}$'
     OR kind NOT IN ('bind','todo') OR (kind = 'bind') <> (nonce_hash IS NOT NULL)
     OR (nonce_hash IS NOT NULL AND nonce_hash !~ '^[0-9a-f]{64}$') OR NOT isfinite(install_expires_at)
     OR install_expires_at <= received OR cutoff NOT BETWEEN received AND received + interval '3 seconds'
     OR signed_at <= received - interval '5 minutes' OR signed_at >= received + interval '5 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.companies WHERE id = tenant AND status = 'active' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  cutoff := least(cutoff, install_expires_at, signed_at + interval '5 minutes');

  -- Reserve even denied triggers through their entire signature window.
  -- Cleanup is incremental, tenant-scoped and never touches an accepted row.
  PERFORM pg_advisory_xact_lock(hashtextextended('channels.slack:' || tenant::text || trigger_hash, 0));
  DELETE FROM channels.slack_inbox i WHERE i.company_id = tenant AND i.binding_id IS NULL AND i.trigger_hash IN (
    SELECT stale.trigger_hash FROM channels.slack_inbox stale WHERE stale.company_id = tenant
      AND stale.binding_id IS NULL AND stale.signed_at < received - interval '5 minutes'
      ORDER BY stale.signed_at LIMIT 32 FOR UPDATE SKIP LOCKED
  );
  INSERT INTO channels.slack_inbox(company_id, trigger_hash, signed_at, received_at)
    VALUES (tenant, trigger_hash, signed_at, received) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;

  -- One group row serializes all admissions with revocation and each other.
  -- Under READ COMMITTED the rolling count below sees the last lock holder's
  -- commit, including admissions on an earlier grant of this same channel.
  SELECT * INTO g FROM channels.slack_groups s
    WHERE s.company_id = tenant AND s.installation_revision = accept_slack.installation_revision
      AND s.channel_hash = accept_slack.channel_hash AND s.revoked_at IS NULL
      AND s.direction = 'inbound_ephemeral' AND s.message_type = 'slash_command' FOR UPDATE;
  IF NOT FOUND OR g.expires_at <= received THEN RETURN false; END IF;
  SELECT * INTO b FROM channels.slack_bindings m
    WHERE m.company_id = tenant AND m.group_id = g.id AND m.user_hash = accept_slack.user_hash
      AND m.revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR b.expires_at <= received THEN RETURN false; END IF;
  IF NOT channels.lock_member(tenant, g.granted_by_user_id, g.granted_by_generation, true)
     OR NOT channels.lock_member(tenant, b.granted_by_user_id, b.granted_by_generation, true)
     OR NOT channels.lock_member(tenant, b.user_id, b.membership_generation, false) THEN RETURN false; END IF;

  cutoff := least(cutoff, g.expires_at, b.expires_at);
  IF kind = 'bind' THEN
    IF b.bound_at IS NOT NULL OR b.nonce_hash IS DISTINCT FROM nonce_hash OR b.nonce_expires_at IS NULL
       OR NOT EXISTS (SELECT FROM channels.slack_receipts r WHERE r.company_id = tenant
         AND r.action = 'issueNonce' AND r.target_id = b.id AND r.version = b.version
         AND r.actor_user_id = b.user_id AND r.membership_generation = b.membership_generation) THEN
      RETURN false;
    END IF;
    cutoff := least(cutoff, b.nonce_expires_at);
  ELSIF b.bound_at IS NULL OR signed_at < date_trunc('second', b.bound_at) THEN
    RETURN false;
  END IF;
  received := clock_timestamp();
  IF received >= cutoff OR (
    SELECT count(*) FROM channels.slack_inbox i
    JOIN channels.slack_bindings m ON m.company_id = i.company_id AND m.id = i.binding_id
    JOIN channels.slack_groups s ON s.company_id = m.company_id AND s.id = m.group_id
    WHERE i.company_id = tenant AND i.binding_id IS NOT NULL AND i.received_at > received - interval '1 hour'
      AND s.channel_hash = g.channel_hash
  ) >= g.hourly_limit THEN RETURN false; END IF;

  IF kind = 'bind' THEN
    UPDATE channels.slack_bindings SET bound_at = received, last_received_at = received,
      nonce_hash = NULL, nonce_expires_at = NULL, version = b.version + 1
      WHERE company_id = tenant AND id = b.id;
  ELSE
    UPDATE channels.slack_bindings SET last_received_at = received WHERE company_id = tenant AND id = b.id;
  END IF;
  -- The pre-command binding version points to the exact nonce receipt for
  -- bind, or to the confirmed binding for todo. Response target = sender,
  -- same channel, ephemeral only. Intake is never delivery confirmation.
  UPDATE channels.slack_inbox i SET binding_id = b.id, binding_version = b.version, received_at = received,
      kind = accept_slack.kind, request_hash = accept_slack.request_hash, deadline = cutoff
    WHERE i.company_id = tenant AND i.trigger_hash = accept_slack.trigger_hash AND i.binding_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing intake reservation'; END IF;
  RETURN true;
END
$f$;
--> statement-breakpoint
CREATE FUNCTION channels.check_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF clock_timestamp() >= NEW.deadline THEN
    RAISE EXCEPTION 'Channel admission expired' USING ERRCODE = '57014';
  END IF;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER inbox_deadline AFTER UPDATE ON channels.slack_inbox
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.binding_id IS NOT NULL)
  EXECUTE FUNCTION channels.check_deadline();
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA channels FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')) THEN
    RETURN; -- Upstream installations without B-Project roles receive no grants.
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.member
      WHERE r.rolname IN ('bproject_app','bproject_pricing')
  ) THEN RAISE EXCEPTION 'Invalid channel role' USING ERRCODE = '42501'; END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'channels' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = current_user::regrole AND c.relrowsecurity
        AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 4 THEN
    RAISE EXCEPTION 'Channel row security is inactive' USING ERRCODE = '42501';
  END IF;

  REVOKE ALL ON SCHEMA channels FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL TABLES IN SCHEMA channels FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA channels FROM bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA channels TO bproject_app;
  GRANT EXECUTE ON FUNCTION channels.accept_slack(uuid,text,text,text,text,text,text,text,timestamptz,timestamptz)
    TO bproject_app;
  GRANT SELECT, INSERT ON channels.slack_receipts TO bproject_app;
  GRANT INSERT ON channels.slack_groups, channels.slack_bindings TO bproject_app;
  GRANT SELECT(company_id,id,version,granted_by_user_id,granted_by_generation,expires_at,revoked_at,
      installation_revision,channel_hint,direction,message_type,hourly_limit) ON channels.slack_groups TO bproject_app;
  GRANT SELECT(company_id,id,version,granted_by_user_id,granted_by_generation,expires_at,revoked_at,
      group_id,user_id,membership_generation,user_hint,nonce_expires_at,bound_at,last_received_at)
    ON channels.slack_bindings TO bproject_app;
  GRANT UPDATE(version,revoked_at) ON channels.slack_groups TO bproject_app;
  GRANT UPDATE(version,revoked_at,nonce_hash,nonce_expires_at) ON channels.slack_bindings TO bproject_app;

  -- USING also permits locking a visible group FOR SHARE before its binding.
  -- No UPDATE may change the grantor, scope, target or installation.
  CREATE POLICY group_access ON channels.slack_groups TO bproject_app USING (
    coordination.generation(company_id, ARRAY['owner']) IS NOT NULL OR EXISTS (
      SELECT FROM channels.slack_bindings b WHERE b.company_id = slack_groups.company_id AND b.group_id = slack_groups.id
        AND b.user_id = current_setting('bproject.user_id', true)
        AND b.membership_generation = coordination.generation(b.company_id)
    )
  ) WITH CHECK (
    coordination.generation(company_id, ARRAY['owner']) IS NOT NULL AND (
      revoked_at IS NOT NULL OR (granted_by_user_id = current_setting('bproject.user_id', true)
        AND granted_by_generation = coordination.generation(company_id, ARRAY['owner']))
    )
  );

  CREATE POLICY binding_read ON channels.slack_bindings FOR SELECT TO bproject_app USING (
    coordination.generation(company_id, ARRAY['owner']) IS NOT NULL OR (
      user_id = current_setting('bproject.user_id', true) AND membership_generation = coordination.generation(company_id)
    )
  );
  CREATE POLICY binding_grant ON channels.slack_bindings FOR INSERT TO bproject_app WITH CHECK (
    granted_by_user_id = current_setting('bproject.user_id', true)
      AND granted_by_generation = coordination.generation(company_id, ARRAY['owner'])
  );
  CREATE POLICY binding_change ON channels.slack_bindings FOR UPDATE TO bproject_app USING (
    coordination.generation(company_id, ARRAY['owner']) IS NOT NULL OR (
      user_id = current_setting('bproject.user_id', true)
        AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
    )
  ) WITH CHECK (
    (revoked_at IS NOT NULL AND coordination.generation(company_id, ARRAY['owner']) IS NOT NULL) OR (
      user_id = current_setting('bproject.user_id', true)
        AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
    )
  );
  CREATE POLICY receipt_read ON channels.slack_receipts FOR SELECT TO bproject_app USING (
    actor_user_id = current_setting('bproject.user_id', true) AND coordination.generation(company_id) IS NOT NULL
  );
  -- The change precedes the receipt in the same transaction. Do not allow
  -- a detached receipt to reserve a future revision or another user's code.
  CREATE POLICY receipt_write ON channels.slack_receipts FOR INSERT TO bproject_app WITH CHECK (
    actor_user_id = current_setting('bproject.user_id', true)
      AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
      AND idempotency_key ~ '^[0-9a-f]{64}$'
      AND (action IN ('revokeMember','issueNonce') OR coordination.generation(company_id, ARRAY['owner']) IS NOT NULL)
      AND CASE WHEN action IN ('grantGroup','revokeGroup') THEN EXISTS (
        SELECT FROM channels.slack_groups g
        WHERE g.company_id = slack_receipts.company_id AND g.id = slack_receipts.target_id
          AND g.version = slack_receipts.version AND (
            (action = 'grantGroup' AND g.version = 1 AND g.granted_by_user_id = actor_user_id)
            OR (action = 'revokeGroup' AND g.revoked_at IS NOT NULL)
          )
      ) ELSE EXISTS (
        SELECT FROM channels.slack_bindings b
        WHERE b.company_id = slack_receipts.company_id AND b.id = slack_receipts.target_id
          AND b.version = slack_receipts.version AND (
            (action = 'grantMember' AND b.version = 1 AND b.granted_by_user_id = actor_user_id)
            OR (action = 'issueNonce' AND b.user_id = actor_user_id AND b.nonce_expires_at > clock_timestamp())
            OR (action = 'revokeMember' AND b.revoked_at IS NOT NULL AND EXISTS (
              SELECT FROM channels.slack_groups g WHERE g.company_id = b.company_id AND g.id = b.group_id
                AND g.revoked_at IS NULL
            ))
          )
      ) END
  );
END
$roles$;
