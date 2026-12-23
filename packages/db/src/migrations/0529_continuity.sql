-- paperclip:migration-compat requires_staging: Install tenant write guards during a stopped-writer maintenance window and update trigger verification before resuming.
CREATE SCHEMA "continuity";
--> statement-breakpoint
CREATE TABLE "continuity"."closures" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"operation_id" uuid NOT NULL,
	"issuer_user_id" text NOT NULL,
	"issuer_role_id" uuid NOT NULL,
	"owner_user_id" text NOT NULL,
	"owner_generation" uuid NOT NULL,
	"evidence_hash" text NOT NULL,
	"owner_approval_hash" text NOT NULL,
	"approved_hash" text NOT NULL,
	"payload_hash" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"subscription_id" uuid NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"read_only_until" timestamp with time zone NOT NULL,
	"retain_until" timestamp with time zone NOT NULL,
	"backup_rotate_at" timestamp with time zone NOT NULL,
	"points_policy" text NOT NULL,
	CONSTRAINT "closure_proof" CHECK (issuer_user_id <> owner_user_id and evidence_hash <> owner_approval_hash
  and evidence_hash ~ '^[0-9a-f]{64}$' and owner_approval_hash ~ '^[0-9a-f]{64}$'
  and approved_hash ~ '^[0-9a-f]{64}$' and payload_hash ~ '^[0-9a-f]{64}$'
  and issued_at >= timestamptz '0001-01-01 00:00:00+00'
  and issued_at <= created_at and created_at < expires_at
  and expires_at < timestamptz '10000-01-01 00:00:00+00'),
	CONSTRAINT "closure_policy" CHECK (points_policy = 'manual_review'
    and effective_at >= timestamptz '0001-01-01 00:00:00+00'
    and effective_at <= created_at and created_at < read_only_until
    and read_only_until <= retain_until and retain_until <= backup_rotate_at
    and backup_rotate_at < timestamptz '10000-01-01 00:00:00+00')
);
--> statement-breakpoint
ALTER TABLE "continuity"."closures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "continuity"."suspensions" (
	"company_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"issuer_user_id" text NOT NULL,
	"issuer_role_id" uuid NOT NULL,
	"owner_user_id" text NOT NULL,
	"owner_generation" uuid NOT NULL,
	"evidence_hash" text NOT NULL,
	"owner_approval_hash" text NOT NULL,
	"approved_hash" text NOT NULL,
	"payload_hash" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"target_user_id" text NOT NULL,
	"target_generation" uuid NOT NULL,
	CONSTRAINT "suspensions_company_id_operation_id_pk" PRIMARY KEY("company_id","operation_id"),
	CONSTRAINT "suspension_evidence" UNIQUE("company_id","evidence_hash"),
	CONSTRAINT "suspension_approval" UNIQUE("company_id","owner_approval_hash"),
	CONSTRAINT "suspension_target" UNIQUE("company_id","target_user_id","target_generation"),
	CONSTRAINT "suspension_proof" CHECK (issuer_user_id <> owner_user_id and evidence_hash <> owner_approval_hash
  and evidence_hash ~ '^[0-9a-f]{64}$' and owner_approval_hash ~ '^[0-9a-f]{64}$'
  and approved_hash ~ '^[0-9a-f]{64}$' and payload_hash ~ '^[0-9a-f]{64}$'
  and issued_at >= timestamptz '0001-01-01 00:00:00+00'
  and issued_at <= created_at and created_at < expires_at
  and expires_at < timestamptz '10000-01-01 00:00:00+00'),
	CONSTRAINT "suspension_target_distinct" CHECK (target_user_id not in (issuer_user_id, owner_user_id, 'local-board'))
);
--> statement-breakpoint
ALTER TABLE "continuity"."suspensions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "continuity"."closures" ADD CONSTRAINT "closures_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuity"."closures" ADD CONSTRAINT "closure_subscription" FOREIGN KEY ("company_id","subscription_id") REFERENCES "metering"."subscriptions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "continuity"."suspensions" ADD CONSTRAINT "suspensions_company_id_closures_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "continuity"."closures"("company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- Receipts are not user data projections. Only the migration owner and the
-- fixed definer functions below may look them up. The write policy alone
-- never suffices to issue a receipt, even with a forged company setting.
ALTER TABLE continuity.closures FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE continuity.suspensions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY internal ON continuity.closures FOR SELECT TO CURRENT_USER USING (true);
--> statement-breakpoint
CREATE POLICY internal ON continuity.suspensions FOR SELECT TO CURRENT_USER USING (true);
--> statement-breakpoint
CREATE POLICY authorize ON continuity.closures FOR INSERT TO CURRENT_USER WITH CHECK (
  current_user = 'bproject_migrator' AND session_user = current_user
  AND company_id::text = current_setting('bproject.company_id', true)
);
--> statement-breakpoint
CREATE POLICY authorize ON continuity.suspensions FOR INSERT TO CURRENT_USER WITH CHECK (
  current_user = 'bproject_migrator' AND session_user = current_user
  AND company_id::text = current_setting('bproject.company_id', true)
);
--> statement-breakpoint
-- P3 operator lock order. The private terminal first drains writers, checks
-- external work and revocations, then archives the locked company. The
-- archive alone never authorizes or marks an exit.
CREATE FUNCTION continuity.verify_closure() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $verify$
BEGIN
  IF TG_OP <> 'INSERT' OR current_user <> 'bproject_migrator' OR session_user <> current_user THEN
    RAISE EXCEPTION 'Immutable continuity receipt' USING ERRCODE = '42501';
  END IF;
  IF NEW.company_id::text IS DISTINCT FROM current_setting('bproject.company_id', true)
    OR nullif(current_setting('bproject.user_id', true), '') IS NOT NULL
    OR nullif(current_setting('bproject.session_id', true), '') IS NOT NULL
    OR current_setting('row_security') <> 'on' OR current_setting('session_replication_role') <> 'origin'
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = current_user AND rolcanlogin
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) THEN
    RAISE EXCEPTION 'Invalid continuity scope' USING ERRCODE = '42501';
  END IF;
  -- A writer can hold KEY SHARE without changing the company tuple. As in
  -- the operator, take a fresh snapshot after waiting for those writers.
  IF TG_TABLE_NAME = 'closures' AND current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Fresh closure snapshot required' USING ERRCODE = '40001';
  END IF;
  PERFORM FROM public.companies WHERE id = NEW.company_id AND status = 'archived' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company not prepared for closure' USING ERRCODE = '42501';
  END IF;

  -- Pin both the actual role assignment and the current owner generation.
  -- Rejoining or promotion after approval invalidates the signed request.
  PERFORM FROM public.company_memberships m
    JOIN public."user" principal ON principal.id = m.principal_id
    JOIN public.instance_user_roles r ON r.id = NEW.issuer_role_id
    JOIN public."user" issuer ON issuer.id = r.user_id
    WHERE m.company_id = NEW.company_id AND m.principal_type = 'user' AND m.status = 'active'
      AND m.membership_role = 'owner' AND m.quote_access_generation = NEW.owner_generation
      AND principal.id = NEW.owner_user_id AND r.role = 'instance_admin' AND issuer.id = NEW.issuer_user_id
      AND issuer.id <> principal.id AND issuer.id <> 'local-board' AND principal.id <> 'local-board'
      AND greatest(m.created_at,m.updated_at,r.created_at,r.updated_at,principal.created_at,issuer.created_at) <= NEW.issued_at
      AND NOT EXISTS (SELECT FROM public.company_memberships x WHERE x.company_id = NEW.company_id
        AND x.principal_type = 'user' AND x.principal_id = issuer.id AND x.status = 'active')
    FOR SHARE OF m, principal, r, issuer;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid continuity authority' USING ERRCODE = '42501';
  END IF;

  -- The operator looks up an uncertain outcome before inserting. A second
  -- write may not reuse either side of an earlier approval as new evidence.
  IF EXISTS (SELECT FROM metering.operations o WHERE o.company_id = NEW.company_id
      AND (o.id = NEW.operation_id OR o.evidence_hash IN (NEW.evidence_hash, NEW.owner_approval_hash)
        OR o.details->>'ownerApprovalHash' IN (NEW.evidence_hash, NEW.owner_approval_hash)))
    OR EXISTS (SELECT FROM continuity.suspensions s WHERE s.company_id = NEW.company_id
      AND (s.operation_id = NEW.operation_id OR s.evidence_hash IN (NEW.evidence_hash, NEW.owner_approval_hash)
        OR s.owner_approval_hash IN (NEW.evidence_hash, NEW.owner_approval_hash))) THEN
    RAISE EXCEPTION 'Continuity receipt conflict' USING ERRCODE = '42501';
  END IF;

  IF TG_TABLE_NAME = 'closures' THEN
    -- FORCE RLS applies even to the migration owner. An empty result only
    -- proves absence with the unconditional internal policy from 0524-0527.
    IF EXISTS (
      SELECT FROM unnest(ARRAY[
        'devices.bindings', 'devices.jobs', 'channels.slack_groups', 'channels.slack_bindings',
        'assistant_handoffs.handoffs', 'metering.effects', 'metering.ledger', 'metering.operations',
        'metering.subscriptions'
      ]::regclass[]) AS required(rel)
      WHERE NOT row_security_active(rel)
        OR NOT EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = rel AND p.polname = 'internal'
          AND p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[current_user::regrole::oid]
          AND pg_get_expr(p.polqual, p.polrelid) = 'true')
        OR EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = rel
          AND NOT p.polpermissive AND p.polcmd IN ('*','r'))
    ) THEN
      RAISE EXCEPTION 'Incomplete closure visibility' USING ERRCODE = '42501';
    END IF;

    -- Include future versions. A pause, exhausted credits or the expiry of
    -- a superseded subscription is not evidence that this contract ended.
    PERFORM FROM metering.subscriptions s JOIN metering.operations o
        ON o.company_id = s.company_id AND o.id = s.operation_id AND o.kind = 'subscribe'
      WHERE s.company_id = NEW.company_id AND s.id = NEW.subscription_id AND s.id = s.operation_id
        AND greatest(s.created_at, o.created_at) <= NEW.issued_at
        AND (CASE WHEN s.enabled THEN s.expires_at ELSE s.valid_from END) <= NEW.effective_at
        AND NOT EXISTS (SELECT FROM metering.subscriptions later
          WHERE later.company_id = s.company_id AND later.version > s.version)
      FOR SHARE OF s, o;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid termination evidence' USING ERRCODE = '42501';
    END IF;
    -- FOR UPDATE drains writers, but a lock alone leaves no new tuple for
    -- older repeatable-read snapshots. Fence even a direct migrator insert
    -- on a prior archive, as in 0524. The company guard still runs before
    -- this receipt is visible. Do not replay the archive or change its time.
    UPDATE public.companies c SET created_at = c.created_at WHERE c.id = NEW.company_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Missing closure fence' USING ERRCODE = '42501';
    END IF;
  ELSE
    PERFORM FROM continuity.closures c WHERE c.company_id = NEW.company_id
      AND c.operation_id <> NEW.operation_id
      AND c.evidence_hash NOT IN (NEW.evidence_hash, NEW.owner_approval_hash)
      AND c.owner_approval_hash NOT IN (NEW.evidence_hash, NEW.owner_approval_hash)
      AND c.created_at <= NEW.issued_at AND clock_timestamp() < c.read_only_until;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid suspension authority' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- CHECK constraints evaluate the signed time windows against this instant.
  NEW.created_at := clock_timestamp();
  IF TG_TABLE_NAME = 'closures' THEN
    -- Match continuity-history at the exact recorded cutover. The company
    -- lock excludes guarded writers, so never lock child rows in reverse order.
    IF EXISTS (SELECT FROM devices.bindings WHERE company_id = NEW.company_id
               AND expires_at > NEW.created_at AND (revoked_at IS NULL OR revoked_at > NEW.created_at))
      OR EXISTS (SELECT FROM devices.jobs WHERE company_id = NEW.company_id
                 AND (status IN ('waiting','leased') OR lease_expires_at IS NOT NULL))
      OR EXISTS (SELECT FROM channels.slack_groups WHERE company_id = NEW.company_id
                 AND expires_at > NEW.created_at AND (revoked_at IS NULL OR revoked_at > NEW.created_at))
      OR EXISTS (SELECT FROM channels.slack_bindings WHERE company_id = NEW.company_id
                 AND expires_at > NEW.created_at AND (revoked_at IS NULL OR revoked_at > NEW.created_at))
      OR EXISTS (SELECT FROM assistant_handoffs.handoffs WHERE company_id = NEW.company_id
                 AND status NOT IN ('rejected','revoked') AND expires_at > NEW.created_at)
      OR EXISTS (SELECT FROM metering.effects WHERE company_id = NEW.company_id AND
                 (settlement = 'held' OR status IN ('running','unknown')
                   OR (status IN ('requested','approved') AND expires_at > NEW.created_at)))
      OR EXISTS (SELECT FROM metering.ledger WHERE company_id = NEW.company_id AND created_at > NEW.created_at)
      OR EXISTS (SELECT FROM metering.operations WHERE company_id = NEW.company_id AND created_at > NEW.created_at)
    THEN
      RAISE EXCEPTION 'Unresolved closure obligations' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$verify$;
--> statement-breakpoint
CREATE TRIGGER closure_authority BEFORE INSERT OR UPDATE OR DELETE ON continuity.closures
FOR EACH ROW EXECUTE FUNCTION continuity.verify_closure();
--> statement-breakpoint
CREATE TRIGGER suspension_authority BEFORE INSERT OR UPDATE OR DELETE ON continuity.suspensions
FOR EACH ROW EXECUTE FUNCTION continuity.verify_closure();
--> statement-breakpoint
CREATE TRIGGER continuity_no_truncate BEFORE TRUNCATE ON continuity.closures
FOR EACH STATEMENT EXECUTE FUNCTION continuity.verify_closure();
--> statement-breakpoint
CREATE TRIGGER continuity_no_truncate BEFORE TRUNCATE ON continuity.suspensions
FOR EACH STATEMENT EXECUTE FUNCTION continuity.verify_closure();
--> statement-breakpoint
-- Run only after successful insertion. ON CONFLICT DO NOTHING must never
-- change membership. 0521 rotates the generation and preserves the tombstone.
CREATE FUNCTION continuity.apply_suspension() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $suspend$
DECLARE
  rotated uuid;
BEGIN
  UPDATE public.company_memberships m SET status = 'suspended', updated_at = clock_timestamp()
    FROM public."user" u
    WHERE m.company_id = NEW.company_id AND m.principal_type = 'user'
      AND m.principal_id = NEW.target_user_id AND m.principal_id = u.id AND m.status = 'active'
      AND m.quote_access_generation = NEW.target_generation
      AND greatest(m.created_at, m.updated_at, u.created_at) <= NEW.issued_at
    RETURNING m.quote_access_generation INTO rotated;
  IF rotated IS NULL OR rotated = NEW.target_generation OR clock_timestamp() >= NEW.expires_at
    OR NOT EXISTS (SELECT FROM continuity.closures c WHERE c.company_id = NEW.company_id
      AND clock_timestamp() < c.read_only_until) THEN
    RAISE EXCEPTION 'Invalid or expired suspension' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$suspend$;
--> statement-breakpoint
CREATE TRIGGER apply_suspension AFTER INSERT ON continuity.suspensions
FOR EACH ROW EXECUTE FUNCTION continuity.apply_suspension();
--> statement-breakpoint
-- The native request fence also protects requests with no company session.
-- This boolean never distinguishes an expired closure from a readable one.
CREATE FUNCTION continuity.is_closed(company_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $closed$
  SELECT EXISTS (SELECT FROM continuity.closures c WHERE c.company_id = $1)
$closed$;
--> statement-breakpoint
-- One row for an authorized human. Missing session, missing membership and
-- lookup errors must not be interpreted by callers as an active contract.
CREATE FUNCTION continuity.status(tenant uuid)
RETURNS TABLE(state text, effective_at timestamptz, read_only_until timestamptz,
  retain_until timestamptz, backup_rotate_at timestamptz, points_policy text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $status$
DECLARE
  policy record;
BEGIN
  IF coordination.generation(tenant) IS NULL THEN
    RAISE EXCEPTION 'Invalid continuity viewer' USING ERRCODE = '42501';
  END IF;
  SELECT c.effective_at, c.read_only_until, c.retain_until, c.backup_rotate_at, c.points_policy
    INTO policy FROM continuity.closures c WHERE c.company_id = tenant;
  IF NOT FOUND THEN
    state := 'active';
  ELSIF clock_timestamp() >= policy.read_only_until THEN
    state := 'expired';
  ELSE
    state := 'read_only';
    effective_at := policy.effective_at;
    read_only_until := policy.read_only_until;
    retain_until := policy.retain_until;
    backup_rotate_at := policy.backup_rotate_at;
    points_policy := policy.points_policy;
  END IF;
  RETURN NEXT;
END
$status$;
--> statement-breakpoint
-- Resolve both sides of moves. Do not serialize NEW/OLD (which can contain
-- credentials, file bytes or restricted terms) to discover the tenant.
CREATE FUNCTION continuity.guard_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $guard$
DECLARE
  tenants uuid[];
  scope record;
  scoped_id uuid;
  scope_whitespace text;
  tenant uuid;
BEGIN
  -- The image service and plugin host both apply String.trim to company IDs.
  IF TG_TABLE_NAME IN ('environment_custom_image_setup_sessions', 'environment_custom_image_templates',
      'plugin_state', 'plugin_entities') THEN
    scope_whitespace := E' \t\n\r\f' || chr(11) ||
      CASE WHEN getdatabaseencoding() = 'UTF8' THEN
        chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) ||
        chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) ||
        chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)
      ELSE '' END;
  END IF;

  IF TG_TABLE_SCHEMA <> 'public' THEN
    tenants := ARRAY[OLD.company_id, NEW.company_id];
  ELSIF TG_TABLE_NAME = 'companies' THEN
    tenants := ARRAY[OLD.id, NEW.id];
  ELSIF TG_TABLE_NAME = 'issue_access_grants' THEN
    tenants := ARRAY(SELECT company_id FROM public.issues WHERE id IN (OLD.issue_id, NEW.issue_id));
  ELSIF TG_TABLE_NAME = 'company_secret_versions' THEN
    tenants := ARRAY(SELECT company_id FROM public.company_secrets WHERE id IN (OLD.secret_id, NEW.secret_id));
  ELSIF TG_TABLE_NAME = 'decision_effect_executions' THEN
    tenants := ARRAY(
      SELECT company_id FROM public.decisions WHERE id IN (OLD.decision_id, NEW.decision_id)
      UNION ALL SELECT company_id FROM public.issues WHERE id IN (OLD.target_issue_id, NEW.target_issue_id)
    );
  ELSIF TG_TABLE_NAME IN ('pipeline_stages', 'pipeline_transitions') THEN
    tenants := ARRAY(SELECT company_id FROM public.pipelines WHERE id IN (OLD.pipeline_id, NEW.pipeline_id));
  ELSIF TG_TABLE_NAME = 'status_card_updates' THEN
    tenants := ARRAY(SELECT company_id FROM public.status_cards WHERE id IN (OLD.card_id, NEW.card_id));
  ELSIF TG_TABLE_NAME = 'cli_auth_challenges' THEN
    tenants := ARRAY[OLD.requested_company_id, NEW.requested_company_id] || ARRAY(
      SELECT company_id FROM public.agents WHERE id IN (OLD.approved_agent_id, NEW.approved_agent_id)
      UNION ALL SELECT company_id FROM public.board_api_keys WHERE id IN (OLD.board_api_key_id, NEW.board_api_key_id)
    );
  ELSIF TG_TABLE_NAME IN ('environment_custom_image_setup_sessions', 'environment_custom_image_templates') THEN
    IF TG_TABLE_NAME = 'environment_custom_image_setup_sessions' THEN
      tenants := ARRAY(
        SELECT company_id FROM public.environment_leases WHERE id IN (OLD.environment_lease_id, NEW.environment_lease_id)
        UNION ALL SELECT company_id FROM public.agents WHERE id IN (OLD.started_by_agent_id, NEW.started_by_agent_id)
        UNION ALL SELECT a.company_id FROM public.environment_custom_image_templates t
          JOIN public.agents a ON a.id = t.created_by_agent_id
          WHERE t.id IN (OLD.template_id, NEW.template_id, OLD.promoted_template_id, NEW.promoted_template_id)
      );
    ELSE
      tenants := ARRAY(SELECT company_id FROM public.agents WHERE id IN (OLD.created_by_agent_id, NEW.created_by_agent_id));
    END IF;
    -- Board captures can lack an agent and a lease. Only the row being
    -- written supplies RPC scope, never a shared template it references.
    tenants := tenants || ARRAY(
      SELECT CASE WHEN pg_input_is_valid(rpc.id, 'uuid') THEN rpc.id::uuid END
        FROM (VALUES
          (CASE WHEN jsonb_typeof(OLD.metadata->'setupRpcCompanyId') = 'string'
            THEN btrim(OLD.metadata->>'setupRpcCompanyId', scope_whitespace) END),
          (CASE WHEN jsonb_typeof(NEW.metadata->'setupRpcCompanyId') = 'string'
            THEN btrim(NEW.metadata->>'setupRpcCompanyId', scope_whitespace) END)
        ) AS rpc(id)
    );
  ELSIF TG_TABLE_NAME = 'mcp_event_deliveries' THEN
    tenants := ARRAY(SELECT company_id FROM public.mcp_event_subscriptions WHERE id IN (OLD.subscription_id, NEW.subscription_id));
  ELSIF TG_TABLE_NAME = 'mcp_oauth_tokens' THEN
    tenants := ARRAY(SELECT company_id FROM public.mcp_oauth_grants WHERE id IN (OLD.grant_id, NEW.grant_id));
  ELSIF TG_TABLE_NAME IN ('mcp_oauth_requests', 'mcp_oauth_device_requests') THEN
    tenants := ARRAY[OLD.requested_company_id, NEW.requested_company_id] || ARRAY(
      SELECT company_id FROM public.mcp_oauth_grants WHERE id IN (OLD.grant_id, NEW.grant_id)
    );
  ELSIF TG_TABLE_NAME = 'plugin_lifecycle_acknowledgments' THEN
    tenants := ARRAY(SELECT company_id FROM public.resource_lifecycle_events WHERE id IN (OLD.event_id, NEW.event_id));
  ELSIF TG_TABLE_NAME IN ('plugin_state', 'plugin_entities') THEN
    -- Entity mappings can omit company_id or point to a different company
    -- through their scope. Neither reference takes precedence over the other.
    IF TG_TABLE_NAME = 'plugin_entities' THEN
      tenants := ARRAY[OLD.company_id, NEW.company_id];
    ELSE
      tenants := ARRAY[]::uuid[];
    END IF;
    FOR scope IN SELECT * FROM (VALUES (OLD.scope_kind, OLD.scope_id), (NEW.scope_kind, NEW.scope_id)) s(kind, id)
    LOOP
      IF scope.kind = 'instance' OR scope.id IS NULL THEN CONTINUE; END IF;
      IF scope.kind = 'company' THEN
        scope.id := btrim(scope.id, scope_whitespace);
      END IF;
      IF NOT pg_input_is_valid(scope.id, 'uuid') THEN CONTINUE; END IF;
      scoped_id := scope.id::uuid;
      CASE scope.kind
        WHEN 'company' THEN tenant := scoped_id;
        WHEN 'project' THEN SELECT company_id INTO tenant FROM public.projects WHERE id = scoped_id;
        WHEN 'project_workspace' THEN SELECT company_id INTO tenant FROM public.project_workspaces WHERE id = scoped_id;
        WHEN 'agent' THEN SELECT company_id INTO tenant FROM public.agents WHERE id = scoped_id;
        WHEN 'issue' THEN SELECT company_id INTO tenant FROM public.issues WHERE id = scoped_id;
        WHEN 'goal' THEN SELECT company_id INTO tenant FROM public.goals WHERE id = scoped_id;
        WHEN 'run' THEN SELECT company_id INTO tenant FROM public.heartbeat_runs WHERE id = scoped_id;
        ELSE CONTINUE;
      END CASE;
      tenants := array_append(tenants, tenant);
    END LOOP;
  ELSE
    tenants := ARRAY[OLD.company_id, NEW.company_id];
  END IF;

  -- Pair with verify_closure's FOR UPDATE and company tuple change. Shared key
  -- locks coexist for ordinary writers. At READ COMMITTED the subsequent
  -- lookup sees a closure that committed while waiting. An older repeatable
  -- read snapshot fails serialization on that changed company tuple.
  IF TG_TABLE_NAME <> 'companies' THEN
    PERFORM FROM public.companies WHERE id = ANY(tenants) ORDER BY id FOR KEY SHARE;
  END IF;
  IF EXISTS (SELECT FROM continuity.closures c WHERE c.company_id = ANY(tenants)) THEN
    -- Applying a shared image stamps both timestamps with the same instant.
    -- Skip that write entirely so another company can still use the image.
    IF TG_TABLE_SCHEMA = 'public' AND TG_TABLE_NAME = 'environment_custom_image_templates' AND TG_OP = 'UPDATE' THEN
      IF NEW.last_used_at = NEW.updated_at AND NEW.last_used_at IS DISTINCT FROM OLD.last_used_at THEN
        NEW.last_used_at := OLD.last_used_at;
        NEW.updated_at := OLD.updated_at;
        IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
      END IF;
    END IF;
    -- No DELETE, even of grants: losing a deny/tombstone can restore implicit
    -- access. Only the exact transition from a just-inserted receipt is safe.
    IF TG_TABLE_SCHEMA = 'public' AND TG_TABLE_NAME = 'company_memberships' AND TG_OP = 'UPDATE'
      AND session_user = 'bproject_migrator' AND pg_trigger_depth() = 2 THEN
      IF OLD.company_id::text = current_setting('bproject.company_id', true)
        AND OLD.principal_type = 'user' AND OLD.status = 'active' AND NEW.status = 'suspended'
        AND (to_jsonb(OLD) - ARRAY['status','updated_at']) = (to_jsonb(NEW) - ARRAY['status','updated_at'])
        AND EXISTS (SELECT FROM continuity.suspensions s
          WHERE s.company_id = OLD.company_id AND s.target_user_id = OLD.principal_id
            AND s.target_generation = OLD.quote_access_generation AND s.expires_at > clock_timestamp()) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Company is read-only' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON SCHEMA continuity FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA continuity FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA continuity FROM PUBLIC;
--> statement-breakpoint
DO $roles$
DECLARE
  target record;
BEGIN
  -- No native guards or runtime grants on ordinary Paperclip installations.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')) THEN
    RETURN;
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.member
      WHERE r.rolname IN ('bproject_app','bproject_pricing')
  ) THEN RAISE EXCEPTION 'Invalid continuity roles' USING ERRCODE = '42501'; END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'continuity' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = current_user::regrole AND c.relrowsecurity
        AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 2 THEN
    RAISE EXCEPTION 'Continuity row security inactive' USING ERRCODE = '42501';
  END IF;
  REVOKE ALL ON SCHEMA continuity FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL TABLES IN SCHEMA continuity FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA continuity FROM bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA continuity TO bproject_app;
  GRANT EXECUTE ON FUNCTION continuity.is_closed(uuid), continuity.status(uuid) TO bproject_app;

  -- No table rewrites or RLS changes on existing domains. Future migrations
  -- introducing tenant tables must install the same guard before runtime DML.
  FOR target IN
    SELECT n.nspname, c.relname, c.relowner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname IN ('public','restricted','coordination','industry',
        'metering','channels','devices','assistant_handoffs','knowledge')
      AND (EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
            AND NOT a.attisdropped AND a.attname = 'company_id' AND a.atttypid = 'uuid'::regtype)
        OR (n.nspname = 'public' AND c.relname IN (
          'companies','cli_auth_challenges','company_secret_versions','decision_effect_executions',
          'environment_custom_image_setup_sessions','environment_custom_image_templates','issue_access_grants',
          'pipeline_stages','pipeline_transitions','plugin_lifecycle_acknowledgments','plugin_state',
          'status_card_updates','mcp_event_deliveries','mcp_oauth_device_requests','mcp_oauth_requests','mcp_oauth_tokens'
        )))
      ORDER BY n.nspname, c.relname
  LOOP
    IF target.relowner <> current_user::regrole THEN
      RAISE EXCEPTION 'Invalid company table owner' USING ERRCODE = '42501';
    END IF;
    EXECUTE format('CREATE TRIGGER a00_continuity_write_guard BEFORE INSERT OR UPDATE OR DELETE
      ON %I.%I FOR EACH ROW EXECUTE FUNCTION continuity.guard_write()', target.nspname, target.relname);
  END LOOP;
END
$roles$;
