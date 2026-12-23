-- paperclip:migration-compat online_compatible: No backfill. The small Goal table already has an id PK, so indexing (company_id,id) cannot reject a legacy write. The Issue guard is dormant until an explicit card approval.
-- Drizzle emits this composite key after the referencing foreign keys. Install it first.
ALTER TABLE "goals" ADD CONSTRAINT "goals_company_id_uq" UNIQUE("company_id","id");
--> statement-breakpoint
CREATE SCHEMA "coordination";
--> statement-breakpoint
CREATE TABLE "coordination"."bindings" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"position" text NOT NULL,
	"role" text NOT NULL,
	"agent_id" uuid,
	"issue_id" uuid,
	"granted_by_user_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "bindings_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "bindings_agent_uq" UNIQUE("company_id","id","user_id","agent_id","membership_generation"),
	CONSTRAINT "bindings_role_check" CHECK ("coordination"."bindings"."role" in ('primary','backup','owner','supervisor','manage','use','assist')),
	CONSTRAINT "bindings_version_check" CHECK ("coordination"."bindings"."version" > 0 and "coordination"."bindings"."expires_at" > "coordination"."bindings"."created_at")
);
--> statement-breakpoint
ALTER TABLE "coordination"."bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coordination"."cards" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issue_id" uuid NOT NULL,
	"goal_id" uuid NOT NULL,
	"spec" jsonb NOT NULL,
	"generations" jsonb NOT NULL,
	"status" text DEFAULT 'assigned' NOT NULL,
	"executor_user_id" text NOT NULL,
	"claimed_at" timestamp with time zone,
	"last_progress_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"spent_baseline_cents" bigint DEFAULT 0 NOT NULL,
	"delivery" jsonb,
	"first_decision" jsonb,
	"decision" jsonb,
	"wait" jsonb,
	"paused_from" text,
	"takeover" jsonb,
	"follow_ups" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"progress_evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "cards_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "cards_issue_uq" UNIQUE("company_id","issue_id"),
	CONSTRAINT "cards_status_check" CHECK ("coordination"."cards"."version" > 0 and "coordination"."cards"."status" in
    ('assigned','active','waiting','paused','submitted','accepted','completed','archived')),
	CONSTRAINT "cards_completion_check" CHECK (
    ("coordination"."cards"."status" <> 'completed' or "coordination"."cards"."completed_at" is not null)
    and ("coordination"."cards"."completed_at" is null or "coordination"."cards"."status" in ('completed','archived'))
  ),
	CONSTRAINT "cards_cost_check" CHECK (
    "coordination"."cards"."spent_baseline_cents" between 0 and ("coordination"."cards"."spec"->>'budgetCents')::bigint
    and ("coordination"."cards"."delivery" is null or
      ("coordination"."cards"."delivery"->>'spentCents')::bigint between "coordination"."cards"."spent_baseline_cents" and ("coordination"."cards"."spec"->>'budgetCents')::bigint)
  ),
	CONSTRAINT "cards_delivery_check" CHECK (
    ("coordination"."cards"."status" not in ('submitted','accepted','completed') or "coordination"."cards"."delivery" is not null)
    and ("coordination"."cards"."status" not in ('accepted','completed') or
      ("coordination"."cards"."first_decision" is not null and "coordination"."cards"."decision"->>'decision' is not distinct from 'accept'))
  )
);
--> statement-breakpoint
ALTER TABLE "coordination"."cards" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coordination"."deliveries" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issue_id" uuid NOT NULL,
	"card_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"generations" jsonb NOT NULL,
	"delivery" jsonb,
	"decision" jsonb,
	CONSTRAINT "deliveries_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "deliveries_card_version_uq" UNIQUE("company_id","issue_id","card_version"),
	CONSTRAINT "deliveries_event_check" CHECK ("coordination"."deliveries"."card_version" > 0 and ("coordination"."deliveries"."delivery" is not null or "coordination"."deliveries"."decision" is not null))
);
--> statement-breakpoint
ALTER TABLE "coordination"."deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coordination"."facts" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issue_id" uuid NOT NULL,
	"card_version" integer NOT NULL,
	"note_id" uuid,
	"request_id" uuid,
	"line_id" text NOT NULL,
	"line_version" integer NOT NULL,
	"author_user_id" text NOT NULL,
	"generations" jsonb NOT NULL,
	"fact" text NOT NULL,
	"audience_user_ids" text[] NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reviewed_by_user_id" text,
	"reviewed_at" timestamp with time zone,
	"reason" text,
	CONSTRAINT "facts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "facts_source_check" CHECK (
    "coordination"."facts"."version" > 0 and "coordination"."facts"."card_version" > 0 and "coordination"."facts"."line_version" > 0
    and ("coordination"."facts"."note_id" is null) <> ("coordination"."facts"."request_id" is null) and cardinality("coordination"."facts"."audience_user_ids") > 0
  ),
	CONSTRAINT "facts_review_check" CHECK (
    ("coordination"."facts"."status" = 'pending' and "coordination"."facts"."reviewed_by_user_id" is null and "coordination"."facts"."reviewed_at" is null and "coordination"."facts"."reason" is null)
    or ("coordination"."facts"."status" in ('verified','returned') and "coordination"."facts"."reviewed_by_user_id" is not null
      and "coordination"."facts"."reviewed_at" is not null and "coordination"."facts"."reason" is not null)
  )
);
--> statement-breakpoint
ALTER TABLE "coordination"."facts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coordination"."notes" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" text NOT NULL,
	"membership_generation" uuid NOT NULL,
	"agent_id" uuid,
	"binding_id" uuid,
	"conversation_id" uuid NOT NULL,
	"content" text NOT NULL,
	"remind_at" timestamp with time zone,
	CONSTRAINT "notes_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "notes_author_uq" UNIQUE("company_id","id","user_id"),
	CONSTRAINT "notes_identity_check" CHECK (("coordination"."notes"."binding_id" is null) = ("coordination"."notes"."agent_id" is null) and "coordination"."notes"."version" = 1)
);
--> statement-breakpoint
ALTER TABLE "coordination"."notes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coordination"."proposals" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issue_id" uuid NOT NULL,
	"goal_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"expected_version" integer NOT NULL,
	"issue_version" bigint NOT NULL,
	"proposer_user_id" text NOT NULL,
	"approver_user_id" text NOT NULL,
	"generations" jsonb NOT NULL,
	"before_spec" jsonb,
	"spec" jsonb,
	"impact" jsonb NOT NULL,
	"digest" text NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	CONSTRAINT "proposals_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "proposals_frozen_check" CHECK (
    "coordination"."proposals"."kind" in ('create','modify','complete','delete') and "coordination"."proposals"."version" > 0 and "coordination"."proposals"."issue_version" >= 0
    and "coordination"."proposals"."expected_version" >= 0 and ("coordination"."proposals"."expected_version" = 0) = ("coordination"."proposals"."kind" = 'create')
    and ("coordination"."proposals"."before_spec" is null) = ("coordination"."proposals"."kind" = 'create') and "coordination"."proposals"."digest" ~ '^[0-9a-f]{64}$'
    and ("coordination"."proposals"."spec" is null) = ("coordination"."proposals"."kind" in ('complete','delete'))
    and "coordination"."proposals"."expires_at" > "coordination"."proposals"."created_at"
  ),
	CONSTRAINT "proposals_status_check" CHECK ("coordination"."proposals"."status" in ('pending','approved','returned','expired','superseded')
    and ("coordination"."proposals"."status" not in ('approved','returned') or
      ("coordination"."proposals"."decided_at" is not null and "coordination"."proposals"."decided_at" < "coordination"."proposals"."expires_at" and "coordination"."proposals"."decision_reason" is not null)))
);
--> statement-breakpoint
ALTER TABLE "coordination"."proposals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coordination"."receipts" (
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
	CONSTRAINT "receipts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "receipts_command_uq" UNIQUE("company_id","actor_user_id","idempotency_key"),
	CONSTRAINT "receipts_command_check" CHECK (
    "coordination"."receipts"."version" > 0 and "coordination"."receipts"."request_hash" ~ '^[0-9a-f]{64}$' and "coordination"."receipts"."idempotency_key" ~ '^[A-Za-z0-9._:-]{1,128}$'
    and "coordination"."receipts"."action" in ('bind','revokeBinding','addNote','proposeFact','reviewFact','propose','decideProposal',
      'claim','transfer','acceptTransfer','declineTransfer','ask','answer','verify','resumeHelp','wait',
      'resumeWait','followUp','takeover','resume','submit','review')
  )
);
--> statement-breakpoint
ALTER TABLE "coordination"."receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "coordination"."requests" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issue_id" uuid NOT NULL,
	"issue_version" bigint NOT NULL,
	"card_version" integer NOT NULL,
	"kind" text NOT NULL,
	"requester_user_id" text NOT NULL,
	"responder_user_id" text NOT NULL,
	"generations" jsonb NOT NULL,
	"line_id" text,
	"line_version" integer,
	"question" text NOT NULL,
	"answer" text,
	"evidence" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"answered_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"resumed_at" timestamp with time zone,
	CONSTRAINT "requests_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "requests_source_uq" UNIQUE("company_id","issue_id","id","line_id","line_version"),
	CONSTRAINT "requests_input_check" CHECK (
    "coordination"."requests"."version" > 0 and "coordination"."requests"."card_version" > 0 and "coordination"."requests"."issue_version" >= 0 and "coordination"."requests"."requester_user_id" <> "coordination"."requests"."responder_user_id"
    and (("coordination"."requests"."kind" = 'transfer' and "coordination"."requests"."line_id" is null and "coordination"."requests"."line_version" is null
          and "coordination"."requests"."status" in ('pending','accepted','declined','cancelled'))
      or ("coordination"."requests"."kind" = 'help' and "coordination"."requests"."line_id" is not null and "coordination"."requests"."line_version" is not null and "coordination"."requests"."line_version" > 0
          and "coordination"."requests"."status" in ('pending','answered','verified','resumed','cancelled')))
  ),
	CONSTRAINT "requests_evidence_check" CHECK (
    ("coordination"."requests"."status" not in ('answered','verified','resumed') or
      ("coordination"."requests"."answer" is not null and "coordination"."requests"."evidence" is not null and "coordination"."requests"."answered_at" is not null))
    and ("coordination"."requests"."status" not in ('verified','resumed') or "coordination"."requests"."verified_at" is not null)
    and ("coordination"."requests"."status" <> 'resumed' or "coordination"."requests"."resumed_at" is not null)
  )
);
--> statement-breakpoint
ALTER TABLE "coordination"."requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "coordination"."bindings" ADD CONSTRAINT "bindings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."bindings" ADD CONSTRAINT "bindings_company_id_issue_id_issues_company_id_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."bindings" ADD CONSTRAINT "bindings_company_id_agent_id_agents_company_id_id_fk" FOREIGN KEY ("company_id","agent_id") REFERENCES "public"."agents"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."cards" ADD CONSTRAINT "cards_company_id_issue_id_issues_company_id_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."cards" ADD CONSTRAINT "cards_company_id_goal_id_goals_company_id_id_fk" FOREIGN KEY ("company_id","goal_id") REFERENCES "public"."goals"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."deliveries" ADD CONSTRAINT "deliveries_company_id_issue_id_cards_company_id_issue_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "coordination"."cards"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."facts" ADD CONSTRAINT "facts_company_id_issue_id_cards_company_id_issue_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "coordination"."cards"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."facts" ADD CONSTRAINT "facts_note_author_fk" FOREIGN KEY ("company_id","note_id","author_user_id") REFERENCES "coordination"."notes"("company_id","id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."facts" ADD CONSTRAINT "facts_request_source_fk" FOREIGN KEY ("company_id","issue_id","request_id","line_id","line_version") REFERENCES "coordination"."requests"("company_id","issue_id","id","line_id","line_version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."notes" ADD CONSTRAINT "notes_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."notes" ADD CONSTRAINT "notes_agent_binding_fk" FOREIGN KEY ("company_id","binding_id","user_id","agent_id","membership_generation") REFERENCES "coordination"."bindings"("company_id","id","user_id","agent_id","membership_generation") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."proposals" ADD CONSTRAINT "proposals_company_id_issue_id_issues_company_id_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."proposals" ADD CONSTRAINT "proposals_company_id_goal_id_goals_company_id_id_fk" FOREIGN KEY ("company_id","goal_id") REFERENCES "public"."goals"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."receipts" ADD CONSTRAINT "receipts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coordination"."requests" ADD CONSTRAINT "requests_company_id_issue_id_cards_company_id_issue_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "coordination"."cards"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bindings_member_idx" ON "coordination"."bindings" USING btree ("company_id","user_id","expires_at");--> statement-breakpoint
CREATE INDEX "cards_goal_idx" ON "coordination"."cards" USING btree ("company_id","goal_id");--> statement-breakpoint
CREATE INDEX "facts_issue_idx" ON "coordination"."facts" USING btree ("company_id","issue_id","status");--> statement-breakpoint
CREATE INDEX "notes_conversation_idx" ON "coordination"."notes" USING btree ("company_id","user_id","membership_generation","agent_id","conversation_id");--> statement-breakpoint
CREATE INDEX "proposals_issue_idx" ON "coordination"."proposals" USING btree ("company_id","issue_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "proposals_pending_uq" ON "coordination"."proposals" USING btree ("company_id","issue_id") WHERE "coordination"."proposals"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "proposals_approved_uq" ON "coordination"."proposals" USING btree ("company_id","issue_id","expected_version") WHERE "coordination"."proposals"."status" = 'approved';--> statement-breakpoint
CREATE INDEX "requests_responder_idx" ON "coordination"."requests" USING btree ("company_id","responder_user_id","status");--> statement-breakpoint
ALTER TABLE coordination.bindings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coordination.cards FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coordination.deliveries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coordination.facts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coordination.notes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coordination.proposals FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coordination.receipts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE coordination.requests FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON SCHEMA coordination FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA coordination FROM PUBLIC;
--> statement-breakpoint
-- Neither a company GUC by itself nor an instance administrator is a principal.
-- All caller settings are local to the same transaction as the service locks.
CREATE FUNCTION coordination.generation(tenant uuid, roles text[] DEFAULT NULL) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT m.quote_access_generation
  FROM public.company_memberships m
  JOIN public."user" u ON u.id = m.principal_id
  JOIN public."session" s ON s.user_id = u.id
  WHERE current_user IN ('bproject_app','bproject_migrator')
    AND m.company_id = tenant AND tenant::text = current_setting('bproject.company_id', true)
    AND m.principal_type = 'user' AND m.status = 'active'
    AND m.membership_role IN ('owner','admin','operator','member','viewer')
    AND (roles IS NULL OR m.membership_role = ANY(roles))
    AND u.id = nullif(current_setting('bproject.user_id', true), '') AND u.id <> 'local-board'
    AND s.id = nullif(current_setting('bproject.session_id', true), '') AND s.expires_at > clock_timestamp()
$fn$;
--> statement-breakpoint
-- Mirror the native board privacy boundary used in 0521, including nested
-- private projects, private channels and explicit grants. A P1 header adds its
-- own read gate. No query here has any need for restricted.quote_terms.
-- Only the migration owner can evaluate a frozen participant. This checks
-- their current entitlement, never opens or impersonates their session.
CREATE FUNCTION coordination.issue_visible_to(tenant uuid, target uuid, member_id text, member_generation uuid)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT FROM public.issues i
    JOIN public.company_memberships m ON m.company_id = i.company_id AND m.principal_type = 'user'
      AND m.principal_id = member_id AND m.principal_id <> 'local-board' AND m.status = 'active'
      AND m.membership_role IN ('owner','admin','member','operator','viewer')
    JOIN public."user" u ON u.id = m.principal_id
    WHERE current_user = 'bproject_migrator' AND tenant::text = current_setting('bproject.company_id', true)
      AND i.company_id = tenant AND i.id = target AND m.quote_access_generation = member_generation
      AND i.scope = 'board' AND i.hidden_at IS NULL AND i.harness_kind IS NULL AND i.conversation_agent_id IS NULL
      AND (i.origin_kind NOT IN ('responsibility_dashboard', 'responsibility_bar',
            'responsibility_status_update', 'automation_conversation')
        OR (CASE WHEN i.origin_kind = 'responsibility_dashboard' THEN i.origin_id
                 ELSE i.responsible_user_id END) = m.principal_id)
      AND EXISTS (
        WITH RECURSIVE private_channel AS (
          SELECT (ch.created_by_user_id = m.principal_id OR EXISTS (
            SELECT FROM public.channel_access_members cm
            WHERE cm.company_id = ch.company_id AND cm.channel_id = ch.id
              AND cm.subject_type = 'user' AND cm.subject_id = m.principal_id
          )) AS allowed
          FROM public.channels ch
          WHERE ch.id = i.channel_id AND ch.company_id = i.company_id AND ch.visibility = 'private'
        ), ancestors AS (
          SELECT i.id, i.privacy_parent_issue_id, i.project_id, i.visibility,
            i.responsible_user_id, i.created_by_user_id, i.assignee_user_id
          UNION
          SELECT p.id, p.privacy_parent_issue_id, p.project_id, p.visibility,
            p.responsible_user_id, p.created_by_user_id, p.assignee_user_id
          FROM ancestors n JOIN public.issues p
            ON p.company_id = i.company_id AND p.id = n.privacy_parent_issue_id
          WHERE p.visibility = 'private' OR EXISTS (
            SELECT FROM public.projects pp
            WHERE pp.company_id = p.company_id AND pp.id = p.project_id AND pp.visibility = 'private'
          )
        ), boundary AS (
          SELECT n.*, EXISTS (
            SELECT FROM public.projects pp
            WHERE pp.company_id = i.company_id AND pp.id = n.project_id AND pp.visibility = 'private'
          ) AS private_project FROM ancestors n
        )
        SELECT 1 WHERE NOT EXISTS (SELECT FROM private_channel WHERE allowed IS NOT TRUE)
          AND (NOT EXISTS (SELECT FROM boundary WHERE visibility = 'private' OR private_project)
            OR EXISTS (
              SELECT FROM boundary n
              WHERE m.principal_id IN (n.responsible_user_id, n.created_by_user_id, n.assignee_user_id)
                OR EXISTS (
                  SELECT FROM public.issue_access_grants ig
                  WHERE ig.issue_id = n.id AND ig.subject_type = 'user'
                    AND ig.subject_id = m.principal_id AND ig.revoked_at IS NULL
                )
                OR (n.private_project AND EXISTS (
                  SELECT FROM public.project_access_members pm
                  WHERE pm.company_id = i.company_id AND pm.project_id = n.project_id
                    AND pm.subject_type = 'user' AND pm.subject_id = m.principal_id
                ))
                OR (n.id = i.id AND NOT n.private_project AND EXISTS (SELECT FROM private_channel)
                  AND NOT EXISTS (SELECT FROM boundary WHERE id <> i.id))
            ))
      )
      AND NOT EXISTS (
        SELECT FROM public.quotes q
        LEFT JOIN public.quote_grants g ON g.company_id = q.company_id AND g.quote_id = q.id
          AND g.user_id = m.principal_id
        WHERE q.company_id = tenant AND q.issue_id = target AND m.membership_role <> 'owner'
          AND ((g.user_id IS NULL AND q.created_by_user_id = m.principal_id
                AND q.creator_generation = m.quote_access_generation)
            OR (g.expires_at > clock_timestamp() AND g.membership_generation = m.quote_access_generation
                AND 'read' = ANY(g.permissions))) IS NOT TRUE
      )
  )
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.issue_visible_to(uuid, uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
-- The public signature accepts no identity. Derive it exclusively from the
-- authenticated, active session under this company before checking the issue.
CREATE FUNCTION coordination.visible_issue(tenant uuid, target uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  current_generation uuid := coordination.generation(tenant);
BEGIN
  IF current_generation IS NULL THEN RETURN false; END IF;
  RETURN coordination.issue_visible_to(tenant, target, current_setting('bproject.user_id', true), current_generation);
END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.generation(uuid, text[]), coordination.visible_issue(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
-- FORCE also subjects the definer to RLS. Only the migration owner gets this
-- read policy, so an ordinary Issue update can never see an empty result just
-- because there is no coordination session. No runtime role inherits it.
CREATE POLICY native_issue_guard ON coordination.cards FOR SELECT TO CURRENT_USER USING (true);
--> statement-breakpoint
-- Only the definer triggers/functions use these policies. Neither runtime
-- role can switch to the migrator or read another audience's pending facts.
CREATE POLICY native_pending_cleanup ON coordination.proposals FOR ALL TO CURRENT_USER USING (
  status IN ('pending','expired','superseded') AND company_id::text = current_setting('bproject.company_id', true)
  AND coordination.visible_issue(company_id, issue_id)
) WITH CHECK (
  status IN ('expired','superseded') AND company_id::text = current_setting('bproject.company_id', true)
  AND coordination.visible_issue(company_id, issue_id)
);
--> statement-breakpoint
CREATE POLICY pending_conflict_guard ON coordination.facts FOR SELECT TO CURRENT_USER USING (
  request_id IS NOT NULL AND status = 'pending' AND company_id::text = current_setting('bproject.company_id', true)
);
--> statement-breakpoint
CREATE POLICY conflict_binding_guard ON coordination.bindings FOR SELECT TO CURRENT_USER USING (
  user_id = current_setting('bproject.user_id', true)
  AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
  AND revoked_at IS NULL AND expires_at > clock_timestamp()
);
--> statement-breakpoint
-- Never equate an RLS-filtered SELECT with proof of absence. These helpers
-- recheck the *target* issue and return no identifiers or upstream details.
CREATE FUNCTION coordination.has_card(tenant uuid, target uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE WHEN coordination.visible_issue(tenant, target) THEN EXISTS (
    SELECT FROM coordination.cards c WHERE c.company_id = tenant AND c.issue_id = target
  ) END
$fn$;
--> statement-breakpoint
CREATE FUNCTION coordination.has_open_dependencies(tenant uuid, target uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE WHEN coordination.visible_issue(tenant, target) THEN EXISTS (
    SELECT FROM public.issue_relations r
    JOIN coordination.cards c ON c.company_id = r.company_id AND c.issue_id = r.issue_id
    JOIN public.issues i ON i.company_id = c.company_id AND i.id = c.issue_id
    WHERE r.company_id = tenant AND r.related_issue_id = target AND r.type = 'blocks'
      AND NOT (c.status IN ('completed','archived') AND c.completed_at IS NOT NULL AND i.status = 'done')
  ) END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.has_card(uuid, uuid), coordination.has_open_dependencies(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
-- An earlier conflicting answer survives a change of executor or card
-- version. Return only a boolean, or NULL for a caller without card access.
CREATE FUNCTION coordination.has_pending_conflict(tenant uuid, target uuid, request_id uuid DEFAULT NULL) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT CASE WHEN coordination.visible_issue(tenant, target) AND EXISTS (
    SELECT FROM coordination.cards c
    JOIN public.company_memberships m ON m.company_id = c.company_id AND m.principal_type = 'user'
      AND m.principal_id = current_setting('bproject.user_id', true)
      AND m.quote_access_generation = coordination.generation(tenant)
    WHERE c.company_id = tenant AND c.issue_id = target AND (
      (m.membership_role = 'owner' AND NOT (c.generations ? m.principal_id))
      OR (c.generations ->> m.principal_id = m.quote_access_generation::text AND (
        m.membership_role = 'owner' OR (m.principal_id = c.spec ->> 'ownerUserId' AND m.membership_role <> 'viewer')
        OR CASE
          WHEN m.principal_id = c.spec ->> 'executorUserId' AND c.spec ->> 'bindingId' IS NULL THEN true
          WHEN m.principal_id NOT IN (c.spec ->> 'executorUserId', c.executor_user_id)
            AND (m.principal_id = c.spec ->> 'reviewerUserId' OR (c.spec -> 'audienceUserIds') ? m.principal_id) THEN true
          ELSE EXISTS (
            SELECT FROM coordination.bindings b WHERE b.company_id = tenant
              AND b.user_id = m.principal_id AND b.membership_generation = m.quote_access_generation
              AND (b.issue_id IS NULL OR b.issue_id = target) AND b.agent_id::text IS NOT DISTINCT FROM c.spec ->> 'agentId'
              AND CASE WHEN m.principal_id = c.spec ->> 'executorUserId'
                THEN b.id::text = c.spec ->> 'bindingId' AND b.role IN ('primary','use')
                ELSE b.id::text = c.spec ->> 'backupBindingId' AND b.role = 'backup' END
              AND (b.agent_id IS NULL OR EXISTS (SELECT FROM public.agents a
                WHERE a.company_id = tenant AND a.id = b.agent_id AND a.lifecycle_state = 'ready'
                  AND a.status IN ('active','idle','running')))
          ) END
      ))
    )
  ) THEN EXISTS (
    SELECT FROM coordination.facts f WHERE f.company_id = tenant AND f.issue_id = target
      AND f.status = 'pending' AND f.request_id IS NOT NULL AND ($3 IS NULL OR f.request_id = $3)
  ) END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.has_pending_conflict(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
-- Retirement and the permission-filtered projection must agree on exactly
-- which pending rows still occupy the unique slot. Never compare two applicants'
-- submissions. Goal, dependency and quote content changes require a return.
CREATE FUNCTION coordination.proposal_stale(candidate coordination.proposals) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT candidate.expires_at <= clock_timestamp()
    OR EXISTS (
      SELECT FROM public.issues i WHERE i.company_id = candidate.company_id AND i.id = candidate.issue_id
        AND (i.status_version <> candidate.issue_version
          -- The native timestamp has microseconds. The frozen ISO value comes from a JS Date.
          OR date_trunc('milliseconds', i.updated_at) <> (candidate.impact ->> 'issueUpdatedAt')::timestamptz)
    )
    OR candidate.expected_version <> coalesce((SELECT c.version FROM coordination.cards c
      WHERE c.company_id = candidate.company_id AND c.issue_id = candidate.issue_id), 0)
    OR EXISTS (
      SELECT FROM jsonb_each_text(candidate.generations) participant
      WHERE (participant.key IN (candidate.proposer_user_id, candidate.approver_user_id)
          OR candidate.kind IN ('create','modify'))
        AND NOT EXISTS (
          SELECT FROM public.company_memberships m WHERE m.company_id = candidate.company_id
            AND m.principal_type = 'user' AND m.principal_id = participant.key AND m.status = 'active'
            AND m.quote_access_generation::text = participant.value
            AND (participant.key <> candidate.approver_user_id OR m.membership_role = 'owner')
            AND (participant.key <> candidate.proposer_user_id OR m.membership_role <> 'viewer')
            AND (participant.key NOT IN (candidate.proposer_user_id, candidate.approver_user_id)
              OR coordination.issue_visible_to(candidate.company_id, candidate.issue_id,
                m.principal_id, m.quote_access_generation))
        )
    )
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.proposal_stale(coordination.proposals) FROM PUBLIC;
--> statement-breakpoint
-- Never expose the frozen identities, the reason for retirement or even the
-- existence of a proposal outside the caller's own current management scope.
CREATE FUNCTION coordination.proposal_blocks(tenant uuid, proposal_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT NOT coordination.proposal_stale(p)
  FROM coordination.proposals p
  JOIN public.issues i ON i.company_id = p.company_id AND i.id = p.issue_id
  JOIN public.company_memberships m ON m.company_id = p.company_id AND m.principal_type = 'user'
    AND m.principal_id = current_setting('bproject.user_id', true)
    AND m.quote_access_generation = coordination.generation(tenant, ARRAY['owner','admin','member','operator'])
  LEFT JOIN coordination.cards c ON c.company_id = p.company_id AND c.issue_id = p.issue_id
  WHERE p.company_id = tenant AND p.id = proposal_id AND p.status = 'pending'
    AND coordination.visible_issue(tenant, p.issue_id)
    AND p.generations ->> m.principal_id = m.quote_access_generation::text
    AND (m.principal_id = p.proposer_user_id OR (m.principal_id = p.approver_user_id AND m.membership_role = 'owner'))
    AND CASE WHEN c.id IS NULL THEN p.kind = 'create' AND (m.membership_role = 'owner'
        OR m.principal_id = coalesce(i.responsible_user_id, i.assignee_user_id, i.created_by_user_id))
      ELSE (m.membership_role = 'owner' AND NOT (c.generations ? m.principal_id))
        OR (c.generations ->> m.principal_id = m.quote_access_generation::text
          AND (m.membership_role = 'owner' OR m.principal_id = c.spec ->> 'ownerUserId'))
    END
$fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.proposal_blocks(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')) THEN
    RETURN; -- Unconfigured upstream installs have no access to the feature.
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles
    WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.member
    WHERE r.rolname IN ('bproject_app','bproject_pricing')
  ) THEN
    RAISE EXCEPTION 'Invalid B-Project migration or runtime role' USING ERRCODE = '42501';
  END IF;
  -- A bootstrap/single-user cluster can allocate system-range OIDs. FORCE
  -- flags alone do not prove that the backend will enforce the policies.
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'coordination' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = current_user::regrole AND c.relrowsecurity
        AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 8 THEN
    RAISE EXCEPTION 'Coordination row security is inactive' USING ERRCODE = '42501';
  END IF;

  REVOKE ALL ON SCHEMA coordination FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL TABLES IN SCHEMA coordination FROM bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA coordination TO bproject_app;
  GRANT EXECUTE ON FUNCTION coordination.generation(uuid, text[]), coordination.visible_issue(uuid, uuid)
    TO bproject_app;
  GRANT EXECUTE ON FUNCTION coordination.has_card(uuid, uuid), coordination.has_open_dependencies(uuid, uuid)
    TO bproject_app;
  GRANT EXECUTE ON FUNCTION coordination.has_pending_conflict(uuid, uuid, uuid) TO bproject_app;
  GRANT EXECUTE ON FUNCTION coordination.proposal_blocks(uuid, uuid) TO bproject_app;
  GRANT SELECT, INSERT ON coordination.notes, coordination.receipts, coordination.deliveries TO bproject_app;
  GRANT SELECT, INSERT, UPDATE ON coordination.bindings, coordination.cards, coordination.facts,
    coordination.proposals, coordination.requests TO bproject_app;

  -- USING is also the WITH CHECK predicate unless explicitly narrowed below.
  -- Keep USING suitable for FOR SHARE and FOR UPDATE by service readers.
  CREATE POLICY bindings_access ON coordination.bindings TO bproject_app USING (
    coordination.generation(company_id) IS NOT NULL AND (issue_id IS NULL OR coordination.visible_issue(company_id, issue_id))
  ) WITH CHECK (
    coordination.generation(company_id, ARRAY['admin','owner']) IS NOT NULL
    AND (issue_id IS NULL OR coordination.visible_issue(company_id, issue_id))
  );
  CREATE POLICY private_notes ON coordination.notes TO bproject_app USING (
    user_id = current_setting('bproject.user_id', true) AND membership_generation = coordination.generation(company_id)
    AND (binding_id IS NULL OR EXISTS (
      SELECT FROM coordination.bindings b JOIN public.agents a ON a.id = b.agent_id AND a.company_id = b.company_id
      WHERE b.company_id = notes.company_id AND b.id = notes.binding_id AND b.user_id = notes.user_id
        AND b.agent_id = notes.agent_id AND b.membership_generation = notes.membership_generation
        AND b.revoked_at IS NULL AND b.expires_at > clock_timestamp() AND b.role IN ('primary','use')
        AND a.lifecycle_state = 'ready' AND a.status IN ('active','idle','running')
    ))
  );
  CREATE POLICY receipts_read ON coordination.receipts FOR SELECT TO bproject_app USING (
    actor_user_id = current_setting('bproject.user_id', true) AND coordination.generation(company_id) IS NOT NULL
  );
  CREATE POLICY receipts_write ON coordination.receipts FOR INSERT TO bproject_app WITH CHECK (
    actor_user_id = current_setting('bproject.user_id', true)
    AND membership_generation = coordination.generation(company_id, ARRAY['owner','admin','operator','member'])
  );
  CREATE POLICY cards_access ON coordination.cards TO bproject_app USING (
    coordination.visible_issue(company_id, issue_id) AND (
      generations ->> current_setting('bproject.user_id', true) = coordination.generation(company_id)::text
      OR (NOT (generations ? current_setting('bproject.user_id', true))
        AND coordination.generation(company_id, ARRAY['owner']) IS NOT NULL)
    )
  );
  CREATE POLICY proposals_access ON coordination.proposals TO bproject_app USING (
    coordination.visible_issue(company_id, issue_id)
    AND generations ->> current_setting('bproject.user_id', true) = coordination.generation(company_id)::text
    AND (proposer_user_id = current_setting('bproject.user_id', true)
      OR (approver_user_id = current_setting('bproject.user_id', true)
        AND coordination.generation(company_id, ARRAY['owner']) IS NOT NULL))
  );
  CREATE POLICY requests_access ON coordination.requests TO bproject_app USING (
    EXISTS (SELECT FROM coordination.cards c WHERE c.company_id = requests.company_id AND c.issue_id = requests.issue_id
      AND (current_setting('bproject.user_id', true) IN (c.spec ->> 'ownerUserId', c.spec ->> 'reviewerUserId')
        OR requests.generations ->> current_setting('bproject.user_id', true) = coordination.generation(c.company_id)::text))
  );
  CREATE POLICY deliveries_access ON coordination.deliveries TO bproject_app USING (
    -- A participant may manage an expired execution assignment without
    -- inheriting its delivery history. The signed baseline lives on the card.
    EXISTS (SELECT FROM coordination.cards c WHERE c.company_id = deliveries.company_id AND c.issue_id = deliveries.issue_id
      AND (current_setting('bproject.user_id', true) NOT IN (c.executor_user_id, c.spec ->> 'executorUserId')
        OR (current_setting('bproject.user_id', true) = c.spec ->> 'executorUserId' AND c.spec ->> 'bindingId' IS NULL)
        OR EXISTS (
          SELECT FROM coordination.bindings b WHERE b.company_id = c.company_id
            AND b.user_id = current_setting('bproject.user_id', true)
            AND b.membership_generation = coordination.generation(c.company_id, ARRAY['owner','admin','member','operator'])
            AND b.revoked_at IS NULL AND b.expires_at > clock_timestamp()
            AND (b.issue_id IS NULL OR b.issue_id = c.issue_id)
            AND b.agent_id::text IS NOT DISTINCT FROM c.spec ->> 'agentId'
            AND CASE WHEN b.user_id = c.spec ->> 'executorUserId'
              THEN b.id::text = c.spec ->> 'bindingId' AND b.role IN ('primary','use')
              ELSE b.id::text = c.spec ->> 'backupBindingId' AND b.role = 'backup' END
        )))
    AND (generations ->> current_setting('bproject.user_id', true) = coordination.generation(company_id)::text
      OR (NOT (generations ? current_setting('bproject.user_id', true)) AND generations - actor_user_id <> '{}'::jsonb
        AND coordination.generation(company_id, ARRAY['owner']) IS NOT NULL))
  ) WITH CHECK (
    actor_user_id = current_setting('bproject.user_id', true)
    AND EXISTS (SELECT FROM coordination.cards c
      WHERE c.company_id = deliveries.company_id AND c.issue_id = deliveries.issue_id
        AND c.version = deliveries.card_version AND c.generations = deliveries.generations
        AND c.delivery = deliveries.delivery AND c.decision IS NOT DISTINCT FROM deliveries.decision
        AND (CASE WHEN c.decision IS NULL THEN c.executor_user_id ELSE c.spec ->> 'reviewerUserId' END)
          = deliveries.actor_user_id)
  );
  CREATE POLICY facts_access ON coordination.facts TO bproject_app USING (
    (author_user_id = current_setting('bproject.user_id', true)
      OR current_setting('bproject.user_id', true) = ANY(audience_user_ids))
    AND generations ->> current_setting('bproject.user_id', true) = coordination.generation(company_id)::text
    AND EXISTS (SELECT FROM coordination.cards c WHERE c.company_id = facts.company_id AND c.issue_id = facts.issue_id)
  );
END
$roles$;
--> statement-breakpoint
-- The native Issue remains the only task. Do not require coordination GUCs
-- on native writes (including pricing transactions). Reject terminal shortcuts,
-- hiding, deletion and changing the identity of an approved board scope.
CREATE FUNCTION coordination.guard_issue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $guard$
DECLARE
  state text;
  goal uuid;
  completed timestamptz;
BEGIN
  SELECT c.status, c.goal_id, c.completed_at INTO state, goal, completed FROM coordination.cards c
    WHERE c.company_id = OLD.company_id AND c.issue_id = OLD.id;
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR NEW.scope <> 'board' OR NEW.harness_kind IS NOT NULL
     OR NEW.conversation_agent_id IS NOT NULL OR (NEW.goal_id IS NOT NULL AND NEW.goal_id <> goal)
     OR (OLD.goal_id IS NOT NULL AND NEW.goal_id IS DISTINCT FROM OLD.goal_id)
     OR (NEW.hidden_at IS NOT NULL AND state <> 'archived')
     OR (NEW.status = 'done' AND state <> 'completed'
         AND NOT (state = 'archived' AND completed IS NOT NULL AND OLD.status = 'done'))
     OR (NEW.status = 'cancelled' AND state <> 'archived')
     OR (OLD.status IN ('done','cancelled') AND NEW.status NOT IN ('done','cancelled'))
     OR NEW.status NOT IN ('backlog','todo','in_progress','in_review','blocked','done','cancelled') THEN
    RAISE EXCEPTION 'Coordination authorization required' USING ERRCODE = '23514', CONSTRAINT = 'coordination_issue_guard';
  END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.guard_issue() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER coordination_issue_guard
BEFORE UPDATE OF status, hidden_at, scope, harness_kind, conversation_agent_id, goal_id OR DELETE ON public.issues
FOR EACH ROW EXECUTE FUNCTION coordination.guard_issue();
--> statement-breakpoint
-- Only the reviewed columns can change. Guard transitions even if later
-- deployment grants expand. The service owns the detailed workflow and locks.
CREATE FUNCTION coordination.guard_change() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $guard$
DECLARE
  actor text := current_setting('bproject.user_id', true);
  generation uuid;
  unresolved boolean;
  allowed boolean := false;
BEGIN
  generation := coordination.generation(NEW.company_id, ARRAY['owner','admin','member','operator']);
  IF generation IS NULL THEN RAISE EXCEPTION 'Coordination access denied' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 THEN RAISE EXCEPTION 'Invalid initial version' USING ERRCODE = '23514'; END IF;
  ELSIF (NEW.company_id, NEW.id, NEW.created_at, NEW.version) IS DISTINCT FROM
        (OLD.company_id, OLD.id, OLD.created_at, OLD.version + 1) THEN
    RAISE EXCEPTION 'Stale coordination version' USING ERRCODE = '23514', CONSTRAINT = 'coordination_issue_guard';
  END IF;

  CASE TG_TABLE_NAME
    WHEN 'bindings' THEN
      IF TG_OP = 'INSERT' THEN
        allowed := NEW.granted_by_user_id = actor AND NEW.revoked_at IS NULL AND NEW.expires_at > clock_timestamp()
          AND EXISTS (SELECT FROM public.company_memberships m WHERE m.company_id = NEW.company_id
            AND m.principal_type = 'user' AND m.principal_id = NEW.user_id AND m.status = 'active'
            AND m.principal_id <> 'local-board' AND m.membership_role IN ('owner','admin','operator','member')
            AND m.quote_access_generation = NEW.membership_generation);
      ELSE
        allowed := OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND
          (to_jsonb(NEW) - ARRAY['version','updated_at','revoked_at']) =
          (to_jsonb(OLD) - ARRAY['version','updated_at','revoked_at']);
      END IF;
    WHEN 'notes' THEN
      allowed := TG_OP = 'INSERT' AND NEW.user_id = actor AND NEW.membership_generation = generation;
    WHEN 'facts' THEN
      IF TG_OP = 'INSERT' THEN
        allowed := NEW.author_user_id = actor AND NEW.status = 'pending'
          AND (NEW.note_id IS NULL OR EXISTS (SELECT FROM coordination.notes n
            WHERE n.company_id = NEW.company_id AND n.id = NEW.note_id))
          AND (NEW.request_id IS NULL OR EXISTS (SELECT FROM coordination.requests r
            WHERE r.company_id = NEW.company_id AND r.issue_id = NEW.issue_id
              AND r.id = NEW.request_id AND r.responder_user_id = actor));
      ELSE
        allowed := OLD.status = 'pending' AND NEW.status IN ('verified','returned')
          AND NEW.author_user_id <> actor AND NEW.reviewed_by_user_id = actor
          AND (to_jsonb(NEW) - ARRAY['version','updated_at','reviewed_by_user_id','reviewed_at','reason','status']) =
              (to_jsonb(OLD) - ARRAY['version','updated_at','reviewed_by_user_id','reviewed_at','reason','status']);
      END IF;
      -- Archiving a disputed card must leave its unanswered conflict intact.
      IF NEW.request_id IS NOT NULL THEN
        allowed := allowed AND EXISTS (SELECT FROM coordination.cards c
          WHERE c.company_id = NEW.company_id AND c.issue_id = NEW.issue_id
            AND c.status NOT IN ('completed','archived'));
      END IF;
    WHEN 'requests' THEN
      IF TG_OP = 'INSERT' THEN
        allowed := NEW.requester_user_id = actor AND NEW.status = 'pending'
          AND NEW.generations ->> actor = generation::text AND NEW.answer IS NULL AND NEW.evidence IS NULL
          AND (NEW.kind <> 'transfer' OR EXISTS (
            SELECT FROM coordination.cards c JOIN coordination.bindings b ON b.company_id = c.company_id
              AND b.id::text = c.spec ->> 'backupBindingId' AND b.role = 'backup'
            WHERE c.company_id = NEW.company_id AND c.issue_id = NEW.issue_id AND c.executor_user_id = actor
              AND b.user_id = NEW.responder_user_id AND b.user_id <> c.spec ->> 'reviewerUserId'
              AND b.membership_generation::text = c.generations ->> b.user_id
              AND b.revoked_at IS NULL AND b.expires_at > clock_timestamp()
          ));
      ELSE
        allowed := NEW.card_version = OLD.card_version + 1 AND
          (NEW.issue_id, NEW.issue_version, NEW.kind, NEW.requester_user_id, NEW.responder_user_id,
            NEW.generations, NEW.question, NEW.line_id, NEW.line_version)
          IS NOT DISTINCT FROM
          (OLD.issue_id, OLD.issue_version, OLD.kind, OLD.requester_user_id, OLD.responder_user_id,
            OLD.generations, OLD.question, OLD.line_id, OLD.line_version)
          AND (OLD.status = 'pending' OR
            (NEW.answer, NEW.evidence, NEW.answered_at) IS NOT DISTINCT FROM (OLD.answer, OLD.evidence, OLD.answered_at))
          AND (
            (NEW.status = OLD.status AND OLD.status IN ('pending','answered','verified') AND
              (to_jsonb(NEW) - ARRAY['version','card_version','updated_at']) =
              (to_jsonb(OLD) - ARRAY['version','card_version','updated_at']))
            OR (OLD.status = 'pending' AND NEW.status IN ('answered','accepted','declined')
              AND NEW.responder_user_id = actor AND NEW.generations ->> actor = generation::text)
            OR (OLD.status IN ('pending','answered','verified') AND NEW.status = 'cancelled'
              AND (NEW.answer, NEW.evidence, NEW.answered_at, NEW.verified_at, NEW.resumed_at)
                IS NOT DISTINCT FROM (OLD.answer, OLD.evidence, OLD.answered_at, OLD.verified_at, OLD.resumed_at)
              AND EXISTS (SELECT FROM coordination.cards c
                WHERE c.company_id = NEW.company_id AND c.issue_id = NEW.issue_id AND c.status = 'paused'
                  AND c.version = OLD.card_version AND c.spec ->> 'ownerUserId' = actor
                  AND c.generations ->> actor = generation::text)
              AND coordination.has_pending_conflict(NEW.company_id, NEW.issue_id, NEW.id) IS FALSE)
            OR (NEW.requester_user_id = actor AND NEW.generations ->> actor = generation::text AND
              coordination.has_pending_conflict(NEW.company_id, NEW.issue_id, NEW.id) IS FALSE AND
              ((OLD.status = 'answered' AND NEW.status = 'verified')
                OR (OLD.status = 'verified' AND NEW.status = 'resumed')))
          );
      END IF;
    WHEN 'proposals' THEN
      IF TG_OP = 'INSERT' THEN
        allowed := NEW.proposer_user_id = actor AND NEW.generations ->> actor = generation::text
          AND NEW.status = 'pending' AND NEW.decided_at IS NULL AND NEW.decision_reason IS NULL
          AND NEW.created_at <= clock_timestamp() AND NEW.expires_at > clock_timestamp()
          AND NEW.expires_at <= NEW.created_at + interval '168 hours'
          AND coordination.has_card(NEW.company_id, NEW.issue_id) = (NEW.kind <> 'create');
      ELSE
        allowed := OLD.status = 'pending' AND
          (to_jsonb(NEW) - ARRAY['version','updated_at','status','decided_at','decision_reason']) =
          (to_jsonb(OLD) - ARRAY['version','updated_at','status','decided_at','decision_reason'])
          AND ((current_user = 'bproject_migrator' AND NEW.status IN ('expired','superseded')
              AND NEW.decided_at IS NULL AND NEW.decision_reason IS NULL)
            OR (NEW.status IN ('approved','returned') AND NEW.expires_at > clock_timestamp()
              AND NEW.approver_user_id = actor
              AND NEW.generations ->> actor = coordination.generation(NEW.company_id, ARRAY['owner'])::text));
      END IF;
      -- A conflict authorizes no execution. Only a separate owner proposal
      -- to archive can carry it forward unresolved, with both reasons signed.
      IF NEW.status IN ('pending','approved') THEN
        allowed := allowed AND EXISTS (
          SELECT FROM public.company_memberships m WHERE m.company_id = NEW.company_id
            AND m.principal_type = 'user' AND m.principal_id = NEW.approver_user_id AND m.status = 'active'
            AND m.membership_role = 'owner' AND m.principal_id <> 'local-board'
            AND m.quote_access_generation::text = NEW.generations ->> m.principal_id
        );
        IF NEW.kind = 'complete' THEN
          allowed := allowed AND EXISTS (SELECT FROM coordination.cards c
            WHERE c.company_id = NEW.company_id AND c.issue_id = NEW.issue_id
              AND (c.executor_user_id <> c.spec ->> 'reviewerUserId' OR c.executor_user_id = NEW.approver_user_id));
        END IF;
        unresolved := CASE WHEN NEW.kind = 'create' THEN false
          ELSE coordination.has_pending_conflict(NEW.company_id, NEW.issue_id) END;
        allowed := allowed AND NEW.impact -> 'hasPendingConflict' = to_jsonb(unresolved)
          AND (NOT unresolved OR (NEW.kind = 'delete' AND btrim(NEW.reason) <> ''
            AND (NEW.status = 'pending' OR btrim(NEW.decision_reason) <> '')
            AND EXISTS (SELECT FROM public.company_memberships m
              WHERE m.company_id = NEW.company_id AND m.principal_type = 'user' AND m.status = 'active'
                AND m.principal_id = NEW.proposer_user_id AND m.membership_role = 'owner'
                AND m.quote_access_generation::text = NEW.generations ->> m.principal_id)));
        IF NEW.status = 'approved' THEN
          allowed := allowed AND coordination.proposal_blocks(NEW.company_id, NEW.id) IS TRUE;
        END IF;
      END IF;
      -- A return remains possible after a dependency, binding or participant
      -- changes. Positive authorization must still match the elected owner.
      IF NEW.status IN ('pending','approved') AND NEW.kind IN ('create','modify') THEN
        allowed := allowed AND CASE WHEN NEW.spec ->> 'executorUserId' = NEW.spec ->> 'reviewerUserId' THEN
          NEW.spec ->> 'ownerUserId' = NEW.approver_user_id AND NEW.spec ->> 'executorUserId' = NEW.approver_user_id
          AND NEW.spec -> 'audienceUserIds' = jsonb_build_array(NEW.approver_user_id)
          AND NEW.spec ->> 'agentId' IS NULL AND NEW.spec ->> 'bindingId' IS NULL
          AND NEW.spec ->> 'backupBindingId' IS NULL
        ELSE NEW.spec ->> 'executorUserId' <> NEW.spec ->> 'reviewerUserId' AND (
          NEW.spec ->> 'backupBindingId' IS NULL OR EXISTS (
            SELECT FROM coordination.bindings b WHERE b.company_id = NEW.company_id
              AND b.id::text = NEW.spec ->> 'backupBindingId' AND b.role = 'backup'
              AND b.user_id NOT IN (NEW.spec ->> 'executorUserId', NEW.spec ->> 'reviewerUserId')
              AND b.membership_generation::text = NEW.generations ->> b.user_id
              AND (b.issue_id IS NULL OR b.issue_id = NEW.issue_id)
              AND b.agent_id::text IS NOT DISTINCT FROM NEW.spec ->> 'agentId'
              AND b.revoked_at IS NULL AND b.expires_at > clock_timestamp()
          )
        ) END;
      END IF;
  END CASE;
  IF allowed IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid coordination transition' USING ERRCODE = '23514', CONSTRAINT = 'coordination_issue_guard';
  END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.guard_change() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER binding_change BEFORE INSERT OR UPDATE ON coordination.bindings
FOR EACH ROW EXECUTE FUNCTION coordination.guard_change();
--> statement-breakpoint
CREATE TRIGGER note_change BEFORE INSERT ON coordination.notes
FOR EACH ROW EXECUTE FUNCTION coordination.guard_change();
--> statement-breakpoint
CREATE TRIGGER fact_change BEFORE INSERT OR UPDATE ON coordination.facts
FOR EACH ROW EXECUTE FUNCTION coordination.guard_change();
--> statement-breakpoint
CREATE TRIGGER request_change BEFORE INSERT OR UPDATE ON coordination.requests
FOR EACH ROW EXECUTE FUNCTION coordination.guard_change();
--> statement-breakpoint
CREATE TRIGGER proposal_change BEFORE INSERT OR UPDATE ON coordination.proposals
FOR EACH ROW EXECUTE FUNCTION coordination.guard_change();
--> statement-breakpoint
-- Runs after proposal_change, under the same Issue lock as the application.
-- Never compare with caller-supplied versions to evict a different applicant.
-- The partial unique index remains authoritative across RLS audiences.
CREATE FUNCTION coordination.cleanup_pending() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF coordination.visible_issue(NEW.company_id, NEW.issue_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Coordination access denied' USING ERRCODE = '42501';
  END IF;
  UPDATE coordination.proposals p SET
    status = CASE WHEN p.expires_at <= clock_timestamp() THEN 'expired' ELSE 'superseded' END,
    version = p.version + 1, updated_at = clock_timestamp()
  WHERE p.company_id = NEW.company_id AND p.issue_id = NEW.issue_id AND p.status = 'pending'
    AND coordination.proposal_stale(p);
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.cleanup_pending() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER proposal_pending_cleanup BEFORE INSERT ON coordination.proposals
FOR EACH ROW EXECUTE FUNCTION coordination.cleanup_pending();
--> statement-breakpoint
-- Authorization is consumed on the card in the same transaction. The native
-- approval tables and generic Issue status are never consulted as authority.
CREATE FUNCTION coordination.guard_card() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $guard$
DECLARE
  actor text := current_setting('bproject.user_id', true);
  generation uuid;
  operation text;
  previous jsonb;
  unresolved boolean;
  spent bigint := 0;
  valid boolean := false;
BEGIN
  generation := coordination.generation(NEW.company_id, ARRAY['owner','admin','member','operator']);
  IF generation IS NULL THEN RAISE EXCEPTION 'Coordination access denied' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    -- Change the tuple version, as in 0521, to serialize even repeatable-read
    -- native terminal writes against the first binding. No status change.
    UPDATE public.issues i SET id = i.id
      WHERE i.company_id = NEW.company_id AND i.id = NEW.issue_id AND i.scope = 'board'
        AND i.hidden_at IS NULL AND i.harness_kind IS NULL AND i.conversation_agent_id IS NULL
        AND (i.goal_id IS NULL OR i.goal_id = NEW.goal_id)
        AND i.status IN ('backlog','todo','in_progress','in_review','blocked');
    IF FOUND AND NEW.version = 1 AND NEW.first_decision IS NULL AND NEW.completed_at IS NULL THEN
      operation := 'create';
    END IF;
  ELSE
    IF (NEW.company_id, NEW.id, NEW.created_at, NEW.issue_id, NEW.goal_id)
         IS DISTINCT FROM (OLD.company_id, OLD.id, OLD.created_at, OLD.issue_id, OLD.goal_id)
       OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
       OR (OLD.first_decision IS NOT NULL AND NEW.first_decision IS DISTINCT FROM OLD.first_decision)
       OR OLD.status = 'archived' OR (OLD.status = 'completed' AND NEW.status <> 'archived') THEN
      RAISE EXCEPTION 'Immutable coordination scope' USING ERRCODE = '23514', CONSTRAINT = 'coordination_issue_guard';
    END IF;
    previous := OLD.spec;
    spent := greatest(OLD.spent_baseline_cents, (OLD.delivery ->> 'spentCents')::bigint);
    IF NEW.version = OLD.version THEN
      -- A reminder cannot advance its own checkpoint or change any other fact.
      valid := (to_jsonb(NEW) - ARRAY['updated_at','follow_ups']) =
               (to_jsonb(OLD) - ARRAY['updated_at','follow_ups'])
        AND jsonb_array_length(NEW.follow_ups) = jsonb_array_length(OLD.follow_ups) + 1
        AND NEW.follow_ups - (-1) = OLD.follow_ups AND actor IN (OLD.executor_user_id, OLD.spec ->> 'ownerUserId')
        AND OLD.generations ->> actor = generation::text;
    ELSIF NEW.version = OLD.version + 1 THEN
      IF NEW.spec IS DISTINCT FROM OLD.spec OR NEW.generations IS DISTINCT FROM OLD.generations THEN
        IF OLD.status <> 'completed' THEN operation := 'modify'; END IF;
      ELSIF NEW.status IN ('completed','archived') THEN
        IF (to_jsonb(NEW) - ARRAY['version','status','updated_at']) =
            (to_jsonb(OLD) - ARRAY['version','status','updated_at']) THEN
          IF NEW.status = 'archived' THEN
            operation := 'delete';
          ELSIF OLD.status = 'accepted' AND OLD.wait IS NULL AND OLD.paused_from IS NULL
            AND (OLD.executor_user_id <> OLD.spec ->> 'reviewerUserId' OR OLD.executor_user_id = actor)
            AND coordination.has_open_dependencies(NEW.company_id, NEW.issue_id) IS FALSE
            AND NOT EXISTS (SELECT FROM public.quotes q WHERE q.company_id = NEW.company_id
              AND q.issue_id = NEW.issue_id AND q.status <> 'finalized')
            AND EXISTS (SELECT FROM coordination.deliveries d WHERE d.company_id = NEW.company_id
              AND d.issue_id = NEW.issue_id AND d.card_version = OLD.version AND d.decision = OLD.decision
              AND d.delivery = OLD.delivery AND d.actor_user_id = OLD.spec ->> 'reviewerUserId') THEN
            operation := 'complete';
          END IF;
        END IF;
      ELSIF OLD.generations ->> actor = generation::text AND NEW.spent_baseline_cents = OLD.spent_baseline_cents THEN
        IF OLD.status = 'submitted' THEN
          valid := actor = OLD.spec ->> 'reviewerUserId' AND NEW.executor_user_id = OLD.executor_user_id
            AND coordination.has_pending_conflict(NEW.company_id, NEW.issue_id) IS FALSE
            AND NEW.decision ->> 'reviewerUserId' = actor AND NEW.delivery = OLD.delivery
            AND NEW.first_decision = coalesce(OLD.first_decision, NEW.decision)
            AND ((NEW.status = 'accepted' AND NEW.decision ->> 'decision' = 'accept')
              OR (NEW.status = 'active' AND NEW.decision ->> 'decision' = 'return'));
        ELSIF NEW.status = 'submitted' THEN
          valid := OLD.status = 'active' AND OLD.claimed_at IS NOT NULL AND OLD.executor_user_id = actor
            AND NEW.executor_user_id = actor AND NEW.decision IS NULL
            AND (NEW.delivery ->> 'spentCents')::bigint >= spent
            AND coordination.has_pending_conflict(NEW.company_id, NEW.issue_id) IS FALSE
            AND NEW.first_decision IS NOT DISTINCT FROM OLD.first_decision;
        ELSE
          valid := OLD.status IN ('assigned','active','paused','waiting')
            AND NEW.status IN ('assigned','active','paused','waiting')
            AND (NEW.delivery, NEW.first_decision, NEW.decision)
              IS NOT DISTINCT FROM (OLD.delivery, OLD.first_decision, OLD.decision)
            AND (NEW.executor_user_id = OLD.executor_user_id OR
              (NEW.executor_user_id = actor AND actor <> OLD.spec ->> 'reviewerUserId' AND EXISTS (
                SELECT FROM coordination.requests r
                JOIN coordination.bindings b ON b.company_id = r.company_id AND b.id::text = OLD.spec ->> 'backupBindingId'
                JOIN public.issues i ON i.company_id = r.company_id AND i.id = r.issue_id
                WHERE r.company_id = NEW.company_id AND r.issue_id = NEW.issue_id
                  AND r.card_version = NEW.version AND r.kind = 'transfer' AND r.status = 'accepted'
                  AND r.requester_user_id = OLD.executor_user_id AND r.responder_user_id = actor
                  AND r.issue_version = i.status_version AND r.generations ->> actor = generation::text
                  AND b.user_id = actor AND b.membership_generation = generation AND b.role = 'backup'
                  AND b.revoked_at IS NULL AND b.expires_at > clock_timestamp()
                  AND (b.issue_id IS NULL OR b.issue_id = r.issue_id)
                  AND b.agent_id::text IS NOT DISTINCT FROM OLD.spec ->> 'agentId'
              )));
        END IF;
      END IF;
    END IF;
  END IF;

  IF operation IS NOT NULL THEN
    unresolved := CASE WHEN operation = 'create' THEN false
      ELSE coordination.has_pending_conflict(NEW.company_id, NEW.issue_id) END;
    valid := coordination.generation(NEW.company_id, ARRAY['owner']) = generation
      AND (NOT unresolved OR (operation = 'delete' AND NEW.completed_at IS NULL))
      AND EXISTS (
      SELECT FROM coordination.proposals p JOIN public.issues i ON i.company_id = p.company_id AND i.id = p.issue_id
      WHERE p.company_id = NEW.company_id AND p.goal_id = NEW.goal_id AND p.issue_id = NEW.issue_id
        AND p.expected_version = NEW.version - 1 AND p.issue_version = i.status_version
        AND p.kind = operation AND p.status = 'approved' AND p.expires_at > clock_timestamp()
        AND p.impact -> 'hasPendingConflict' = to_jsonb(unresolved)
        AND p.approver_user_id = actor AND p.generations ->> actor = generation::text
        AND p.before_spec IS NOT DISTINCT FROM previous AND (p.impact ->> 'spentCents')::bigint = spent
        AND (operation IN ('complete','delete') OR (NEW.status = 'assigned' AND p.spec = NEW.spec
          AND p.generations @> NEW.generations AND NEW.executor_user_id = NEW.spec ->> 'executorUserId'
          AND NEW.spent_baseline_cents = spent
          AND (NEW.executor_user_id <> NEW.spec ->> 'reviewerUserId'
            OR (NEW.executor_user_id = actor AND NEW.generations = jsonb_build_object(actor, generation::text)))
          AND NEW.delivery IS NULL AND NEW.decision IS NULL AND NEW.claimed_at IS NULL))
    );
    IF operation = 'complete' THEN NEW.completed_at := clock_timestamp(); END IF;
  ELSIF valid THEN
    IF NEW.executor_user_id = NEW.spec ->> 'reviewerUserId' THEN
      valid := actor = NEW.executor_user_id AND coordination.generation(NEW.company_id, ARRAY['owner']) = generation;
    ELSIF actor IN (OLD.executor_user_id, OLD.spec ->> 'executorUserId') THEN
      valid := (actor = OLD.spec ->> 'executorUserId' AND OLD.spec ->> 'bindingId' IS NULL)
        OR EXISTS (
          SELECT FROM coordination.bindings b WHERE b.company_id = OLD.company_id AND b.user_id = actor
            AND b.membership_generation = generation AND b.revoked_at IS NULL AND b.expires_at > clock_timestamp()
            AND (b.issue_id IS NULL OR b.issue_id = OLD.issue_id)
            AND b.agent_id::text IS NOT DISTINCT FROM OLD.spec ->> 'agentId'
            AND CASE WHEN actor = OLD.spec ->> 'executorUserId'
              THEN b.id::text = OLD.spec ->> 'bindingId' AND b.role IN ('primary','use')
              ELSE b.id::text = OLD.spec ->> 'backupBindingId' AND b.role = 'backup' END
        );
    END IF;
  END IF;
  IF valid IS NOT TRUE THEN
    RAISE EXCEPTION 'Card authorization required' USING ERRCODE = '23514', CONSTRAINT = 'coordination_issue_guard';
  END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.guard_card() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER approved_card BEFORE INSERT OR UPDATE ON coordination.cards
FOR EACH ROW EXECUTE FUNCTION coordination.guard_card();
--> statement-breakpoint
-- An approved change must not survive alone, be held for later consumption,
-- or commit without the signer's immutable command receipt.
CREATE FUNCTION coordination.check_approval() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF NEW.expires_at <= clock_timestamp() OR NOT EXISTS (
    SELECT FROM coordination.receipts r
    WHERE r.company_id = NEW.company_id AND r.actor_user_id = NEW.approver_user_id
      AND r.action = 'decideProposal' AND r.target_id = NEW.id AND r.version = NEW.version
      AND r.membership_generation::text = NEW.generations ->> NEW.approver_user_id
  ) OR NOT EXISTS (
    SELECT FROM coordination.cards c WHERE c.company_id = NEW.company_id AND c.issue_id = NEW.issue_id
      AND c.goal_id = NEW.goal_id AND c.version = NEW.expected_version + 1
      AND CASE NEW.kind
        WHEN 'complete' THEN c.status = 'completed'
        WHEN 'delete' THEN c.status = 'archived'
        ELSE c.status = 'assigned' AND c.spec = NEW.spec
      END
  ) THEN
    RAISE EXCEPTION 'Incomplete card authorization' USING ERRCODE = '23514', CONSTRAINT = 'coordination_issue_guard';
  END IF;
  RETURN NULL;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION coordination.check_approval() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER coordination_approval AFTER UPDATE OF status ON coordination.proposals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = 'approved')
EXECUTE FUNCTION coordination.check_approval();
