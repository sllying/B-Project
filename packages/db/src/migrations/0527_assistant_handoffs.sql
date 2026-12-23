-- paperclip:migration-compat online_compatible: Adds only empty private tables and scoped guards. No native data or grants change.
CREATE SCHEMA "assistant_handoffs";
--> statement-breakpoint
CREATE TABLE "assistant_handoffs"."receipts" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"session_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"actor_user_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"action" text NOT NULL,
	"target_id" uuid NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "receipts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "assistant_request_once" UNIQUE("company_id","actor_user_id","idempotency_key"),
	CONSTRAINT "assistant_transition_once" UNIQUE("company_id","target_id","version"),
	CONSTRAINT "assistant_receipt_scope" CHECK (
    "assistant_handoffs"."receipts"."idempotency_key" ~ '^[0-9a-f]{64}$' and "assistant_handoffs"."receipts"."request_hash" ~ '^[0-9a-f]{64}$'
    and "assistant_handoffs"."receipts"."action" in ('issue','import','confirm','reject','revoke') and "assistant_handoffs"."receipts"."version" between 1 and 4)
);
--> statement-breakpoint
ALTER TABLE "assistant_handoffs"."receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assistant_handoffs"."handoffs" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"session_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"user_id" text NOT NULL,
	"viewer_revision" text NOT NULL,
	"issue_id" uuid NOT NULL,
	"card_version" integer NOT NULL,
	"delegation_id" uuid NOT NULL,
	"selection" jsonb NOT NULL,
	"package_digest" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"artifact" jsonb,
	"artifact_digest" text,
	CONSTRAINT "handoffs_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "assistant_delegation" UNIQUE("company_id","delegation_id"),
	CONSTRAINT "assistant_scope" CHECK (
    "assistant_handoffs"."handoffs"."card_version" > 0 and "assistant_handoffs"."handoffs"."viewer_revision" ~ '^[0-9a-f]{64}$' and "assistant_handoffs"."handoffs"."package_digest" ~ '^[0-9a-f]{64}$'
    and "assistant_handoffs"."handoffs"."delegation_id"::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    and "assistant_handoffs"."handoffs"."delegation_id" not in ("assistant_handoffs"."handoffs"."id", "assistant_handoffs"."handoffs"."company_id", "assistant_handoffs"."handoffs"."issue_id", "assistant_handoffs"."handoffs"."membership_generation")
    and isfinite("assistant_handoffs"."handoffs"."created_at") and "assistant_handoffs"."handoffs"."expires_at" > "assistant_handoffs"."handoffs"."created_at"
    and "assistant_handoffs"."handoffs"."expires_at" <= "assistant_handoffs"."handoffs"."created_at" + interval '60 minutes'),
	CONSTRAINT "assistant_selection" CHECK ((
    "assistant_handoffs"."handoffs"."selection" - array['template','checks'] = '{}'::jsonb
    and jsonb_typeof("assistant_handoffs"."handoffs"."selection"->'checks') = 'array'
    and jsonb_array_length("assistant_handoffs"."handoffs"."selection"->'checks') between 1 and 3
    and (("assistant_handoffs"."handoffs"."selection"->>'template' = 'csv_import'
        and "assistant_handoffs"."handoffs"."selection"->'checks' <@ '["headers","rows","formulas"]'::jsonb)
      or ("assistant_handoffs"."handoffs"."selection"->>'template' = 'purchase_arrival'
        and "assistant_handoffs"."handoffs"."selection"->'checks' <@ '["batches","quantities","inspection"]'::jsonb))
    and "assistant_handoffs"."handoffs"."selection"#>>'{checks,0}' is distinct from "assistant_handoffs"."handoffs"."selection"#>>'{checks,1}'
    and "assistant_handoffs"."handoffs"."selection"#>>'{checks,0}' is distinct from "assistant_handoffs"."handoffs"."selection"#>>'{checks,2}'
    and (jsonb_array_length("assistant_handoffs"."handoffs"."selection"->'checks') < 3 or "assistant_handoffs"."handoffs"."selection"#>>'{checks,1}' <> "assistant_handoffs"."handoffs"."selection"#>>'{checks,2}')
  ) is true),
	CONSTRAINT "assistant_state" CHECK (
    (("assistant_handoffs"."handoffs"."status" = 'pending' and "assistant_handoffs"."handoffs"."version" = 1)
      or ("assistant_handoffs"."handoffs"."status" = 'imported' and "assistant_handoffs"."handoffs"."version" = 2)
      or ("assistant_handoffs"."handoffs"."status" in ('confirmed','rejected') and "assistant_handoffs"."handoffs"."version" = 3)
      or ("assistant_handoffs"."handoffs"."status" = 'revoked' and "assistant_handoffs"."handoffs"."version" between 2 and 4))
    and ("assistant_handoffs"."handoffs"."artifact" is not null) = ("assistant_handoffs"."handoffs"."status" in ('imported','confirmed'))
    and ("assistant_handoffs"."handoffs"."artifact_digest" is not null) = ("assistant_handoffs"."handoffs"."status" in ('imported','confirmed','rejected') or "assistant_handoffs"."handoffs"."version" >= 3)
    and ("assistant_handoffs"."handoffs"."artifact_digest" is null or "assistant_handoffs"."handoffs"."artifact_digest" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "assistant_candidate" CHECK ("assistant_handoffs"."handoffs"."artifact" is null or (
    "assistant_handoffs"."handoffs"."artifact" - array['version','delegationId','packageDigest','fileName','content','diff','toolName','toolVersion','evidence'] = '{}'::jsonb
    and "assistant_handoffs"."handoffs"."artifact" @> jsonb_build_object('version',1,'delegationId',"assistant_handoffs"."handoffs"."delegation_id",
      'packageDigest',"assistant_handoffs"."handoffs"."package_digest",'fileName','candidate.txt')
    and jsonb_typeof("assistant_handoffs"."handoffs"."artifact"->'content') = 'string' and octet_length("assistant_handoffs"."handoffs"."artifact"->>'content') between 1 and 16384
    and (not ("assistant_handoffs"."handoffs"."artifact" ? 'diff') or (jsonb_typeof("assistant_handoffs"."handoffs"."artifact"->'diff') = 'string'
      and octet_length("assistant_handoffs"."handoffs"."artifact"->>'diff') between 1 and 8192))
    and jsonb_typeof("assistant_handoffs"."handoffs"."artifact"->'toolName') = 'string' and octet_length("assistant_handoffs"."handoffs"."artifact"->>'toolName') between 1 and 64
    and jsonb_typeof("assistant_handoffs"."handoffs"."artifact"->'toolVersion') = 'string' and octet_length("assistant_handoffs"."handoffs"."artifact"->>'toolVersion') between 1 and 32
    and jsonb_typeof("assistant_handoffs"."handoffs"."artifact"->'evidence') = 'array' and jsonb_array_length("assistant_handoffs"."handoffs"."artifact"->'evidence') between 1 and 8
  ) is true)
);
--> statement-breakpoint
ALTER TABLE "assistant_handoffs"."handoffs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assistant_handoffs"."receipts" ADD CONSTRAINT "receipts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_handoffs"."receipts" ADD CONSTRAINT "assistant_receipt_target_fk" FOREIGN KEY ("company_id","target_id") REFERENCES "assistant_handoffs"."handoffs"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_handoffs"."handoffs" ADD CONSTRAINT "handoffs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_handoffs"."handoffs" ADD CONSTRAINT "assistant_card_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "coordination"."cards"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_session" ON "assistant_handoffs"."handoffs" USING btree ("company_id","user_id","session_id","created_at");--> statement-breakpoint
CREATE INDEX "assistant_pending" ON "assistant_handoffs"."handoffs" USING btree ("company_id","issue_id","user_id","expires_at") WHERE "assistant_handoffs"."handoffs"."status" in ('pending','imported');
--> statement-breakpoint
-- The migration role alone can cross sessions in the narrow functions below.
-- No key, file payload or candidate is ever copied to a public table.
REVOKE ALL ON SCHEMA assistant_handoffs FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA assistant_handoffs FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE assistant_handoffs.handoffs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE assistant_handoffs.receipts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY internal ON assistant_handoffs.handoffs TO CURRENT_USER USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY internal ON assistant_handoffs.receipts TO CURRENT_USER USING (true) WITH CHECK (true);
--> statement-breakpoint
-- P2 owns session and generation checks. Verify the signed-in viewer revision
-- and re-read the P1 grant at PG precision. The service also locks the Issue
-- and applies native issue:mutate and P2 execution policy before every use.
CREATE FUNCTION assistant_handoffs.eligible(h assistant_handoffs.handoffs) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  SELECT EXISTS (
    SELECT FROM coordination.cards c
      JOIN public.companies co ON co.id = c.company_id AND co.status = 'active'
      JOIN public.issues i ON i.company_id = c.company_id AND i.id = c.issue_id
      JOIN public.goals g ON g.company_id = c.company_id AND g.id = c.goal_id
      JOIN public."session" s ON s.id = h.session_id AND s.user_id = h.user_id
    WHERE h.company_id = c.company_id AND h.issue_id = c.issue_id AND h.card_version = c.version
      AND h.user_id = current_setting('bproject.user_id', true)
      AND h.session_id = current_setting('bproject.session_id', true)
      AND h.membership_generation = coordination.generation(h.company_id, ARRAY['owner','admin','member','operator'])
      AND h.viewer_revision = encode(sha256(convert_to('["coordination",' || to_json(h.company_id)::text ||
        ',' || to_json(h.user_id)::text || ',' || to_json(h.session_id)::text ||
        ',' || to_json(h.membership_generation)::text || ']', 'UTF8')), 'hex')
      AND h.expires_at > clock_timestamp() AND h.expires_at <= s.expires_at
      AND h.expires_at <= (c.spec->>'finalDeadlineAt')::timestamptz
      AND c.executor_user_id = h.user_id AND c.generations->>h.user_id = h.membership_generation::text
      AND c.status = 'active' AND c.claimed_at IS NOT NULL AND c.wait IS NULL
      AND c.paused_from IS NULL AND c.completed_at IS NULL
      AND i.status IN ('backlog','todo','in_progress','in_review','blocked')
      AND i.checkout_run_id IS NULL AND i.execution_run_id IS NULL AND i.claim_token_hash IS NULL
      AND (i.goal_id IS NULL OR i.goal_id = c.goal_id) AND g.status IN ('active','planned')
      AND coordination.visible_issue(c.company_id, c.issue_id)
      AND coordination.has_pending_conflict(c.company_id, c.issue_id) IS FALSE
      AND (coordination.generation(h.company_id, ARRAY['owner']) IS NOT NULL OR NOT EXISTS (
        SELECT FROM public.quotes q JOIN public.quote_grants p ON p.company_id = q.company_id AND p.quote_id = q.id
        WHERE q.company_id = h.company_id AND q.issue_id = h.issue_id AND p.user_id = h.user_id
          AND (p.updated_at > h.created_at OR p.expires_at < h.expires_at)
      ))
      AND NOT EXISTS (
        SELECT FROM public.quotes q CROSS JOIN LATERAL jsonb_array_elements(c.spec->'inputs') line
        WHERE q.company_id = h.company_id AND q.issue_id = h.issue_id AND NOT EXISTS (
          SELECT FROM public.quote_lines l WHERE l.company_id = q.company_id AND l.quote_id = q.id
            AND l.id::text = line->>'lineId' AND l.version::text = line->>'version'
        )
      )
      AND ((h.user_id = c.spec->>'executorUserId' AND c.spec->>'bindingId' IS NULL AND c.spec->>'agentId' IS NULL)
        OR EXISTS (
          SELECT FROM coordination.bindings d WHERE d.company_id = h.company_id AND d.user_id = h.user_id
            AND d.membership_generation = h.membership_generation AND d.revoked_at IS NULL AND d.expires_at >= h.expires_at
            AND (d.issue_id IS NULL OR d.issue_id = h.issue_id) AND d.agent_id::text IS NOT DISTINCT FROM c.spec->>'agentId'
            AND CASE WHEN h.user_id = c.spec->>'executorUserId'
              THEN d.id::text = c.spec->>'bindingId' AND d.role IN ('primary','use')
              ELSE d.id::text = c.spec->>'backupBindingId' AND d.role = 'backup' END
            AND (d.agent_id IS NULL OR EXISTS (SELECT FROM public.agents a WHERE a.company_id = h.company_id
              AND a.id = d.agent_id AND a.lifecycle_state = 'ready' AND a.status IN ('active','idle','running')))
        ))
  )
$f$;
--> statement-breakpoint
CREATE FUNCTION assistant_handoffs.active_handoff(tenant uuid, target uuid, expected integer) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT EXISTS (
    SELECT FROM assistant_handoffs.handoffs h WHERE h.company_id = tenant AND h.id = target AND h.version = expected
      AND h.status IN ('pending','imported','confirmed') AND assistant_handoffs.eligible(h)
  )
$f$;
--> statement-breakpoint
CREATE FUNCTION assistant_handoffs.read_artifact(tenant uuid, target uuid, expected integer) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT h.artifact FROM assistant_handoffs.handoffs h
    WHERE h.company_id = tenant AND h.id = target AND h.version = expected
      AND h.status IN ('imported','confirmed') AND assistant_handoffs.eligible(h)
$f$;
--> statement-breakpoint
-- An active owner, or the same account after a different login or role
-- change, can withdraw without recovering the old session, card or files.
CREATE FUNCTION assistant_handoffs.other_handoffs(tenant uuid)
RETURNS TABLE(id uuid, version integer, status text, expires_at timestamptz, mine boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT h.id, h.version, h.status, h.expires_at, h.user_id = current_setting('bproject.user_id', true)
    FROM assistant_handoffs.handoffs h
    WHERE h.company_id = tenant AND coordination.generation(tenant) IS NOT NULL
      AND (h.user_id = current_setting('bproject.user_id', true) OR coordination.generation(tenant, ARRAY['owner']) IS NOT NULL)
      AND (h.user_id, h.session_id, h.membership_generation) IS DISTINCT FROM
        (current_setting('bproject.user_id', true), current_setting('bproject.session_id', true), coordination.generation(tenant))
    ORDER BY (h.status IN ('pending','imported','confirmed') AND h.expires_at > statement_timestamp()) DESC,
      h.created_at DESC, h.id LIMIT 100
$f$;
--> statement-breakpoint
CREATE FUNCTION assistant_handoffs.revoke(tenant uuid, target uuid, expected integer) RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  UPDATE assistant_handoffs.handoffs h SET status = 'revoked', version = h.version + 1, artifact = NULL
    WHERE h.company_id = tenant AND h.id = target AND h.version = expected
      AND h.status IN ('pending','imported','confirmed') AND coordination.generation(tenant) IS NOT NULL
      AND (h.user_id = current_setting('bproject.user_id', true) OR coordination.generation(tenant, ARRAY['owner']) IS NOT NULL)
    RETURNING h.version
$f$;
--> statement-breakpoint
-- Issue writes serialize on the same row as P1, P2 and device admissions.
-- Compare JSONB arrays as sets across old sessions and generations. A
-- different idempotency key cannot create a duplicate in-flight package.
CREATE FUNCTION assistant_handoffs.guard_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := clock_timestamp();
    IF NEW.status <> 'pending' OR NEW.version <> 1 OR NOT assistant_handoffs.eligible(NEW) THEN
      RAISE EXCEPTION 'Invalid assistant handoff' USING ERRCODE = '42501';
    END IF;
    PERFORM FROM public.issues i WHERE i.company_id = NEW.company_id AND i.id = NEW.issue_id FOR UPDATE;
    IF EXISTS (
      SELECT FROM assistant_handoffs.handoffs h
        WHERE h.company_id = NEW.company_id AND h.issue_id = NEW.issue_id AND h.user_id = NEW.user_id
          AND h.status IN ('pending','imported') AND h.expires_at > clock_timestamp()
          AND h.selection @> NEW.selection AND h.selection <@ NEW.selection
    ) THEN
      RAISE EXCEPTION 'Pending assistant handoff' USING ERRCODE = '23505', CONSTRAINT = 'assistant_pending_once';
    END IF;
    RETURN NEW;
  END IF;

  -- Only these four columns have UPDATE grants. Decisions never substitute
  -- a different artifact, digest or scope. Withdrawal is a separate definer
  -- operation and remains possible after the original authority is lost.
  IF NEW.version <> OLD.version + 1 OR OLD.status IN ('rejected','revoked') THEN
    RAISE EXCEPTION 'Invalid assistant version' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'revoked' THEN
    IF coordination.generation(OLD.company_id) IS NULL OR
       (OLD.user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
        AND coordination.generation(OLD.company_id, ARRAY['owner']) IS NULL) THEN
      RAISE EXCEPTION 'Invalid assistant withdrawal' USING ERRCODE = '42501';
    END IF;
    NEW.artifact := NULL;
    NEW.artifact_digest := OLD.artifact_digest;
  ELSIF NOT assistant_handoffs.eligible(OLD) THEN
    RAISE EXCEPTION 'Stale assistant handoff' USING ERRCODE = '42501';
  ELSIF OLD.status = 'pending' AND NEW.status = 'imported' THEN
    IF EXISTS (SELECT FROM jsonb_array_elements(NEW.artifact->'evidence') e
      WHERE jsonb_typeof(e) <> 'string' OR octet_length(e #>> '{}') NOT BETWEEN 1 AND 512) THEN
      RAISE EXCEPTION 'Invalid assistant evidence' USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.status = 'imported' AND NEW.status IN ('confirmed','rejected')
    AND NEW.artifact_digest IS NOT DISTINCT FROM OLD.artifact_digest
    AND NEW.artifact IS NOT DISTINCT FROM (CASE WHEN NEW.status = 'confirmed' THEN OLD.artifact ELSE NULL END) THEN
    RETURN NEW;
  ELSE
    RAISE EXCEPTION 'Invalid assistant decision' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER assistant_change BEFORE INSERT OR UPDATE ON assistant_handoffs.handoffs
  FOR EACH ROW EXECUTE FUNCTION assistant_handoffs.guard_transition();
--> statement-breakpoint
-- Every version has exactly one receipt. A caller cannot append a receipt
-- for a version that has not been reached or assign it to another session.
CREATE FUNCTION assistant_handoffs.guard_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  NEW.created_at := clock_timestamp();
  IF NOT EXISTS (
    SELECT FROM assistant_handoffs.handoffs h WHERE h.company_id = NEW.company_id AND h.id = NEW.target_id
      AND h.version = NEW.version
      AND NEW.action = CASE h.status WHEN 'pending' THEN 'issue' WHEN 'imported' THEN 'import'
        WHEN 'confirmed' THEN 'confirm' WHEN 'rejected' THEN 'reject' WHEN 'revoked' THEN 'revoke' END
      AND (h.status = 'revoked' OR (h.user_id, h.session_id, h.membership_generation) =
        (NEW.actor_user_id, NEW.session_id, NEW.membership_generation))
  ) THEN
    RAISE EXCEPTION 'Invalid assistant receipt' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER assistant_receipt_target BEFORE INSERT ON assistant_handoffs.receipts
  FOR EACH ROW EXECUTE FUNCTION assistant_handoffs.guard_receipt();
--> statement-breakpoint
-- Recheck the deadline at commit, including time spent waiting on locks.
-- The withdrawal actor can be a new session or an owner. Check that the
-- session committing the transition is also the one on the audit record.
CREATE FUNCTION assistant_handoffs.verify_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF (NEW.status <> 'revoked' AND NOT assistant_handoffs.eligible(NEW))
    OR (NEW.status = 'revoked' AND NEW.user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
        AND coordination.generation(NEW.company_id, ARRAY['owner']) IS NULL)
    OR NOT EXISTS (
      SELECT FROM assistant_handoffs.receipts r WHERE r.company_id = NEW.company_id
        AND r.target_id = NEW.id AND r.version = NEW.version
        AND r.actor_user_id = current_setting('bproject.user_id', true)
        AND r.session_id = current_setting('bproject.session_id', true)
        AND r.membership_generation = coordination.generation(NEW.company_id)
    ) THEN
    RAISE EXCEPTION 'Missing or expired assistant authority or receipt' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER assistant_transition_receipt AFTER INSERT OR UPDATE ON assistant_handoffs.handoffs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assistant_handoffs.verify_transition();
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant_handoffs FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')) THEN
    RETURN; -- No runtime grants for ordinary Paperclip installations.
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.member
      WHERE r.rolname IN ('bproject_app','bproject_pricing')
  ) THEN RAISE EXCEPTION 'Invalid assistant handoff roles' USING ERRCODE = '42501'; END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'assistant_handoffs' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = current_user::regrole AND c.relrowsecurity
        AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 2 THEN
    RAISE EXCEPTION 'Assistant handoff row security inactive' USING ERRCODE = '42501';
  END IF;
  REVOKE ALL ON SCHEMA assistant_handoffs FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL TABLES IN SCHEMA assistant_handoffs FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant_handoffs FROM bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA assistant_handoffs TO bproject_app;
  GRANT EXECUTE ON FUNCTION assistant_handoffs.active_handoff(uuid,uuid,integer),
    assistant_handoffs.read_artifact(uuid,uuid,integer), assistant_handoffs.other_handoffs(uuid),
    assistant_handoffs.revoke(uuid,uuid,integer) TO bproject_app;

  -- Drizzle names every column, including DEFAULTs, on INSERT. List them
  -- explicitly so later fields stay private. Only empty pending rows pass.
  GRANT INSERT(company_id,id,created_at,session_id,membership_generation,user_id,viewer_revision,issue_id,
    card_version,delegation_id,selection,package_digest,expires_at,version,status,artifact,artifact_digest)
    ON assistant_handoffs.handoffs TO bproject_app;
  GRANT SELECT(company_id,id,created_at,session_id,membership_generation,user_id,viewer_revision,issue_id,
    card_version,delegation_id,selection,package_digest,expires_at,version,status,artifact_digest)
    ON assistant_handoffs.handoffs TO bproject_app;
  GRANT UPDATE(version,status,artifact,artifact_digest) ON assistant_handoffs.handoffs TO bproject_app;
  GRANT SELECT(company_id,id,created_at,session_id,membership_generation,actor_user_id,
    idempotency_key,request_hash,action,target_id,version),
    INSERT(company_id,id,created_at,session_id,membership_generation,actor_user_id,
    idempotency_key,request_hash,action,target_id,version) ON assistant_handoffs.receipts TO bproject_app;

  CREATE POLICY original_session ON assistant_handoffs.handoffs TO bproject_app USING (
    user_id = current_setting('bproject.user_id', true) AND session_id = current_setting('bproject.session_id', true)
    AND membership_generation = coordination.generation(company_id)
  ) WITH CHECK (
    user_id = current_setting('bproject.user_id', true) AND session_id = current_setting('bproject.session_id', true)
    AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
    AND status <> 'revoked'
  );
  CREATE POLICY own_receipt ON assistant_handoffs.receipts TO bproject_app USING (
    actor_user_id = current_setting('bproject.user_id', true) AND session_id = current_setting('bproject.session_id', true)
    AND membership_generation = coordination.generation(company_id)
  );
END
$roles$;
