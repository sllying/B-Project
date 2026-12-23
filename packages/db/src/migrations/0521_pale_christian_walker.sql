-- paperclip:migration-compat online_compatible: Adds quote tables and a defaulted UUID on the small membership table. One-time membership rewrite on initial deployment, no change to legacy insert shapes or unlinked issues.
CREATE SCHEMA IF NOT EXISTS "restricted";
--> statement-breakpoint
CREATE TABLE "quote_command_receipts" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"actor_user_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"action" text NOT NULL,
	"quote_version" integer NOT NULL,
	"grant" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_command_receipts_company_id_quote_id_id_pk" PRIMARY KEY("company_id","quote_id","id"),
	CONSTRAINT "quote_command_receipts_actor_key_uq" UNIQUE("company_id","actor_user_id","idempotency_key"),
	CONSTRAINT "quote_command_receipts_action_check" CHECK (
    "quote_command_receipts"."quote_version" > 0 and "quote_command_receipts"."action" in ('create','price','decide','supplement','quantity','grant','finalize','export')
  )
);
--> statement-breakpoint
CREATE TABLE "quote_grants" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"membership_generation" uuid,
	"permissions" text[] NOT NULL,
	"expires_at" timestamp with time zone,
	"granted_by_user_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_grants_company_id_quote_id_user_id_pk" PRIMARY KEY("company_id","quote_id","user_id"),
	CONSTRAINT "quote_grants_permissions_check" CHECK (
    "quote_grants"."permissions" <@ array['read','price','decide','supplement','quantity','export','finalize']::text[]
    and ((cardinality("quote_grants"."permissions") = 0 and "quote_grants"."membership_generation" is null) or
      ("quote_grants"."permissions" @> array['read']::text[] and "quote_grants"."expires_at" is not null and "quote_grants"."membership_generation" is not null))
  )
);
--> statement-breakpoint
CREATE TABLE "quote_line_history" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"line_version" integer NOT NULL,
	"receipt_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"evidence" jsonb,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_line_history_company_id_quote_id_line_id_line_version_pk" PRIMARY KEY("company_id","quote_id","line_id","line_version"),
	CONSTRAINT "quote_line_history_no_pricing" CHECK (
    jsonb_typeof("quote_line_history"."snapshot") = 'object' and not ("quote_line_history"."snapshot" ?| array[
      'pricing','baseCents','packagingCents','freightCents','previousUnitCents','landedUnitCents',
      'basis','tierEvidence','freightEvidence','minimumQuantity','comparable'
    ])
  )
);
--> statement-breakpoint
CREATE TABLE "quote_lines" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"line_no" integer NOT NULL,
	"source" jsonb NOT NULL,
	"sku" text NOT NULL,
	"quantity" integer,
	"unit" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"first_decision" text,
	"decision" text,
	"reason" text,
	"correction" text,
	"requirement" text,
	"responder_user_id" text,
	"supplement" jsonb,
	"pricing_version" integer,
	"pricing_valid_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_lines_company_id_quote_id_id_pk" PRIMARY KEY("company_id","quote_id","id"),
	CONSTRAINT "quote_lines_number_uq" UNIQUE("company_id","quote_id","line_no"),
	CONSTRAINT "quote_lines_input_check" CHECK (
    "quote_lines"."line_no" > 0 and "quote_lines"."version" > 0 and ("quote_lines"."quantity" is null or "quote_lines"."quantity" > 0)
  ),
	CONSTRAINT "quote_lines_status_check" CHECK (
    "quote_lines"."status" in ('pending', 'priced', 'accepted', 'corrected', 'returned', 'requested')
  ),
	CONSTRAINT "quote_lines_price_check" CHECK (
    ("quote_lines"."pricing_version" is null) = ("quote_lines"."pricing_valid_until" is null)
    and ("quote_lines"."pricing_version" is not null) = ("quote_lines"."status" in ('priced','accepted','corrected'))
    and ("quote_lines"."pricing_version" is null or ("quote_lines"."quantity" is not null and "quote_lines"."pricing_version" between 1 and "quote_lines"."version"))
  )
);
--> statement-breakpoint
CREATE TABLE "restricted"."quote_terms" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"line_version" integer NOT NULL,
	"priced_by_user_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"minimum_quantity" integer NOT NULL,
	"base_cents" bigint NOT NULL,
	"packaging_cents" bigint NOT NULL,
	"freight_cents" bigint NOT NULL,
	"previous_unit_cents" bigint,
	"landed_unit_cents" bigint NOT NULL,
	"basis" text NOT NULL,
	"comparable" boolean NOT NULL,
	"evidence" jsonb NOT NULL,
	"tier_evidence" jsonb NOT NULL,
	"freight_evidence" jsonb NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_terms_company_id_quote_id_line_id_line_version_pk" PRIMARY KEY("company_id","quote_id","line_id","line_version"),
	CONSTRAINT "quote_terms_quantity_check" CHECK (
    "restricted"."quote_terms"."line_version" > 0 and "restricted"."quote_terms"."comparable" and "restricted"."quote_terms"."quantity" >= "restricted"."quote_terms"."minimum_quantity" and "restricted"."quote_terms"."minimum_quantity" > 0
  ),
	CONSTRAINT "quote_terms_amount_check" CHECK (
    "restricted"."quote_terms"."base_cents" between 1 and 1000000000000 and "restricted"."quote_terms"."packaging_cents" between 0 and 1000000000000
    and "restricted"."quote_terms"."freight_cents" between 0 and 1000000000000
    and ("restricted"."quote_terms"."previous_unit_cents" is null or "restricted"."quote_terms"."previous_unit_cents" between 0 and 1000000000000)
    and "restricted"."quote_terms"."landed_unit_cents" = "restricted"."quote_terms"."base_cents" + "restricted"."quote_terms"."packaging_cents" + ("restricted"."quote_terms"."freight_cents" + "restricted"."quote_terms"."quantity" / 2) / "restricted"."quote_terms"."quantity"
  )
);
--> statement-breakpoint
ALTER TABLE "restricted"."quote_terms" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "quotes" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"issue_id" uuid NOT NULL,
	"customer" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" text NOT NULL,
	"creator_generation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"finalized_at" timestamp with time zone,
	"finalized_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quotes_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "quotes_company_issue_uq" UNIQUE("company_id","issue_id"),
	CONSTRAINT "quotes_version_check" CHECK ("quotes"."version" > 0),
	CONSTRAINT "quotes_status_check" CHECK (
    ("quotes"."status" = 'open' and "quotes"."finalized_at" is null and "quotes"."finalized_by_user_id" is null) or
    ("quotes"."status" = 'finalized' and "quotes"."finalized_at" is not null and "quotes"."finalized_by_user_id" is not null)
  )
);
--> statement-breakpoint
ALTER TABLE "company_memberships" ADD COLUMN "quote_access_generation" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "quote_command_receipts" ADD CONSTRAINT "quote_command_receipts_quote_fk" FOREIGN KEY ("company_id","quote_id") REFERENCES "public"."quotes"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_grants" ADD CONSTRAINT "quote_grants_quote_fk" FOREIGN KEY ("company_id","quote_id") REFERENCES "public"."quotes"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_line_history" ADD CONSTRAINT "quote_line_history_line_fk" FOREIGN KEY ("company_id","quote_id","line_id") REFERENCES "public"."quote_lines"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_line_history" ADD CONSTRAINT "quote_line_history_receipt_fk" FOREIGN KEY ("company_id","quote_id","receipt_id") REFERENCES "public"."quote_command_receipts"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_lines" ADD CONSTRAINT "quote_lines_quote_fk" FOREIGN KEY ("company_id","quote_id") REFERENCES "public"."quotes"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restricted"."quote_terms" ADD CONSTRAINT "quote_terms_line_fk" FOREIGN KEY ("company_id","quote_id","line_id") REFERENCES "public"."quote_lines"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_company_issue_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "quote_command_receipts_version_uq" ON "quote_command_receipts" USING btree ("company_id","quote_id","quote_version") WHERE "quote_command_receipts"."action" <> 'export';--> statement-breakpoint
CREATE INDEX "quote_grants_user_idx" ON "quote_grants" USING btree ("company_id","user_id");--> statement-breakpoint
CREATE INDEX "quotes_company_updated_idx" ON "quotes" USING btree ("company_id","updated_at");
--> statement-breakpoint
-- The service sets both GUCs transaction-locally from the verified board session.
-- Keep the table closed even to its owner. An ordinary Paperclip install
-- without any B-Project roles gets no pricing policy or runtime grants.
ALTER TABLE restricted.quote_terms FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON restricted.quote_terms, public.quotes, public.quote_lines, public.quote_grants,
  public.quote_command_receipts, public.quote_line_history FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname IN ('bproject_migrator', 'bproject_app', 'bproject_pricing')
  ) THEN
    RETURN;
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_catalog.pg_roles
    WHERE rolname IN ('bproject_migrator', 'bproject_app', 'bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members a JOIN pg_catalog.pg_roles r ON r.oid = a.member
    WHERE r.rolname IN ('bproject_pricing', 'bproject_app')
  ) THEN
    RAISE EXCEPTION 'Invalid B-Project migration or runtime role' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace
    WHERE nspname = 'restricted' AND nspowner = current_user::regrole
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'restricted.quote_terms'::regclass
      AND oid >= 16384 AND relowner = current_user::regrole AND relrowsecurity AND relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Invalid B-Project pricing schema or RLS configuration' USING ERRCODE = '42501';
  END IF;
  REVOKE ALL ON restricted.quote_terms FROM bproject_app, bproject_pricing;
  REVOKE ALL ON SCHEMA restricted FROM PUBLIC, bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA restricted TO bproject_pricing;
  GRANT SELECT, INSERT ON restricted.quote_terms TO bproject_pricing;

  -- USING also supplies the INSERT check. Neither the GUCs alone nor an
  -- instance-admin/company-admin identity conveys a pricing entitlement.
  CREATE POLICY quote_terms_access ON restricted.quote_terms
    FOR ALL TO bproject_pricing
    USING (
      current_user = 'bproject_pricing'
      AND quote_terms.company_id::text = current_setting('bproject.company_id', true)
      AND EXISTS (
        SELECT 1 FROM public.company_memberships m
        JOIN public."user" u ON u.id = m.principal_id
        JOIN public.quotes q ON q.company_id = m.company_id AND q.id = quote_terms.quote_id
        JOIN public.issues i ON i.company_id = q.company_id AND i.id = q.issue_id
        WHERE m.company_id = quote_terms.company_id AND m.principal_type = 'user'
          AND m.principal_id = nullif(current_setting('bproject.user_id', true), '')
          AND m.principal_id <> 'local-board' AND m.status = 'active'
          AND i.scope = 'board' AND i.hidden_at IS NULL
          AND i.harness_kind IS NULL AND i.conversation_agent_id IS NULL
          -- Mirror the native board predicates in responsibility-privacy.ts
          -- and authorization.ts. Even owners must pass the issue privacy gate.
          AND (i.origin_kind NOT IN ('responsibility_dashboard', 'responsibility_bar',
              'responsibility_status_update', 'automation_conversation')
            OR (CASE WHEN i.origin_kind = 'responsibility_dashboard' THEN i.origin_id
                     ELSE i.responsible_user_id END) = m.principal_id)
          AND EXISTS (
            WITH RECURSIVE private_channel AS (
              SELECT (ch.created_by_user_id = m.principal_id OR EXISTS (
                SELECT 1 FROM public.channel_access_members cm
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
                SELECT 1 FROM public.projects pp
                WHERE pp.company_id = p.company_id AND pp.id = p.project_id AND pp.visibility = 'private'
              )
            ), boundary AS (
              SELECT n.*, EXISTS (
                SELECT 1 FROM public.projects pp
                WHERE pp.company_id = i.company_id AND pp.id = n.project_id AND pp.visibility = 'private'
              ) AS private_project FROM ancestors n
            )
            SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM private_channel WHERE allowed IS NOT TRUE)
              AND (NOT EXISTS (SELECT 1 FROM boundary WHERE visibility = 'private' OR private_project)
                OR EXISTS (
                  SELECT 1 FROM boundary n
                  WHERE m.principal_id IN (n.responsible_user_id, n.created_by_user_id, n.assignee_user_id)
                    OR EXISTS (
                      SELECT 1 FROM public.issue_access_grants ig
                      WHERE ig.issue_id = n.id AND ig.subject_type = 'user'
                        AND ig.subject_id = m.principal_id AND ig.revoked_at IS NULL
                    )
                    OR (n.private_project AND EXISTS (
                      SELECT 1 FROM public.project_access_members pm
                      WHERE pm.company_id = i.company_id AND pm.project_id = n.project_id
                        AND pm.subject_type = 'user' AND pm.subject_id = m.principal_id
                    ))
                    OR (n.id = i.id AND NOT n.private_project AND EXISTS (SELECT 1 FROM private_channel)
                      AND NOT EXISTS (SELECT 1 FROM boundary WHERE id <> i.id))
                ))
          )
          AND (m.membership_role = 'owner' OR (
            m.membership_role IN ('operator', 'member', 'admin') AND EXISTS (
              SELECT 1 FROM public.quote_grants g
              WHERE g.company_id = q.company_id AND g.quote_id = q.id AND g.user_id = m.principal_id
                AND g.expires_at > clock_timestamp()
                AND g.membership_generation = m.quote_access_generation
                AND g.permissions @> ARRAY['read','price']::text[]
            )
          ))
      )
    );
  CREATE POLICY quote_terms_insert ON restricted.quote_terms
    AS RESTRICTIVE FOR INSERT TO bproject_pricing
    WITH CHECK (
      priced_by_user_id = current_setting('bproject.user_id', true)
      AND valid_until > clock_timestamp()
      AND EXISTS (
        SELECT 1 FROM public.quote_lines l
        JOIN public.quotes q ON q.company_id = l.company_id AND q.id = l.quote_id
        WHERE l.company_id = quote_terms.company_id AND l.quote_id = quote_terms.quote_id
          AND l.id = quote_terms.line_id AND l.version = quote_terms.line_version - 1
          AND l.quantity = quote_terms.quantity AND q.status = 'open'
      )
    );
END
$roles$;
--> statement-breakpoint
-- The application replaces (or empties) a grant. A pricing connection must
-- never turn a delegated price permission into the ability to delegate it.
CREATE FUNCTION public.bproject_check_quote_grant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF TG_OP = 'DELETE' OR
     (TG_OP = 'UPDATE' AND (OLD.company_id, OLD.quote_id, OLD.user_id)
         IS DISTINCT FROM (NEW.company_id, NEW.quote_id, NEW.user_id)) OR
     NEW.company_id::text IS DISTINCT FROM current_setting('bproject.company_id', true) OR
     NEW.granted_by_user_id IS DISTINCT FROM current_setting('bproject.user_id', true) OR
     NOT EXISTS (
       SELECT 1 FROM public.company_memberships m JOIN public."user" u ON u.id = m.principal_id
       WHERE m.company_id = NEW.company_id AND m.principal_type = 'user'
         AND m.principal_id = NEW.granted_by_user_id AND m.principal_id <> 'local-board'
         AND m.status = 'active' AND m.membership_role = 'owner'
     ) THEN
    RAISE EXCEPTION 'Invalid grant authority' USING ERRCODE = '42501';
  END IF;
  -- The target may be gone. Keep a tombstone so creator access cannot reappear.
  IF cardinality(NEW.permissions) = 0 THEN
    NEW.membership_generation := NULL;
    NEW.expires_at := NULL;
    RETURN NEW;
  END IF;
  -- Both paths of INSERT ... ON CONFLICT DO UPDATE use the locked, current
  -- membership. A client-supplied generation is never authoritative.
  SELECT m.quote_access_generation INTO NEW.membership_generation
  FROM public.company_memberships m JOIN public."user" u ON u.id = m.principal_id
  WHERE m.company_id = NEW.company_id AND m.principal_type = 'user' AND m.principal_id = NEW.user_id
    AND m.status = 'active' AND m.principal_id <> 'local-board'
    AND (m.membership_role IN ('operator','member','admin')
      OR (m.membership_role = 'viewer' AND NEW.permissions = ARRAY['read']::text[]))
  FOR SHARE OF m;
  IF NOT FOUND OR NEW.membership_generation IS NULL THEN
    RAISE EXCEPTION 'Invalid grant target' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
CREATE TRIGGER quote_grant_authority BEFORE INSERT OR UPDATE OR DELETE ON public.quote_grants
FOR EACH ROW EXECUTE FUNCTION public.bproject_check_quote_grant();
--> statement-breakpoint
-- Issue a fresh identity on every insert, even if an old ID and generation
-- are supplied. A permissions-only update must not revoke a document grant.
CREATE FUNCTION public.bproject_stamp_quote_membership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF TG_OP = 'INSERT' OR
     (OLD.id, OLD.company_id, OLD.principal_type, OLD.principal_id, OLD.status, OLD.membership_role)
     IS DISTINCT FROM
     (NEW.id, NEW.company_id, NEW.principal_type, NEW.principal_id, NEW.status, NEW.membership_role) THEN
    NEW.quote_access_generation := gen_random_uuid();
  ELSE
    NEW.quote_access_generation := OLD.quote_access_generation;
  END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.bproject_stamp_quote_membership() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER quote_membership_version
BEFORE INSERT OR UPDATE ON public.company_memberships
FOR EACH ROW
EXECUTE FUNCTION public.bproject_stamp_quote_membership();
--> statement-breakpoint
-- Defend audit records even if a later deployment grants broad public-schema DML.
CREATE FUNCTION public.bproject_keep_quote_record() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  RAISE EXCEPTION 'Immutable quote record' USING ERRCODE = '23514', CONSTRAINT = 'quote_record_immutable';
END
$guard$;
--> statement-breakpoint
CREATE TRIGGER quote_receipt_immutable BEFORE UPDATE OR DELETE ON public.quote_command_receipts
FOR EACH ROW EXECUTE FUNCTION public.bproject_keep_quote_record();
--> statement-breakpoint
CREATE TRIGGER quote_history_immutable BEFORE UPDATE OR DELETE ON public.quote_line_history
FOR EACH ROW EXECUTE FUNCTION public.bproject_keep_quote_record();
--> statement-breakpoint
CREATE TRIGGER quote_terms_immutable BEFORE UPDATE OR DELETE ON restricted.quote_terms
FOR EACH ROW EXECUTE FUNCTION public.bproject_keep_quote_record();
--> statement-breakpoint
-- The issue row is always the first lock. Write a new tuple when attaching a
-- quote so even a concurrent REPEATABLE READ closer with an earlier snapshot
-- has to retry. No business field, assignment or native status version changes.
CREATE FUNCTION public.bproject_bind_quote() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.issues i SET id = i.id
      WHERE i.company_id = NEW.company_id AND i.id = NEW.issue_id
        AND i.scope = 'board' AND i.hidden_at IS NULL
        AND i.harness_kind IS NULL AND i.conversation_agent_id IS NULL
        AND i.status IN ('backlog','todo','in_progress','in_review','blocked');
    IF NOT FOUND OR NEW.status <> 'open' OR NEW.version <> 1 THEN
      RAISE EXCEPTION 'Ineligible quote issue' USING ERRCODE = '23514', CONSTRAINT = 'quote_issue_guard';
    END IF;
    SELECT m.quote_access_generation INTO NEW.creator_generation
    FROM public.company_memberships m JOIN public."user" u ON u.id = m.principal_id
    WHERE m.company_id = NEW.company_id AND m.principal_type = 'user'
      AND m.principal_id = NEW.created_by_user_id AND m.principal_id <> 'local-board'
      AND m.status = 'active' AND m.membership_role IN ('owner','operator','member')
      AND m.company_id::text = current_setting('bproject.company_id', true)
      AND m.principal_id = current_setting('bproject.user_id', true)
    FOR SHARE OF m;
    IF NOT FOUND OR NEW.creator_generation IS NULL THEN
      RAISE EXCEPTION 'Invalid quote creator' USING ERRCODE = '42501';
    END IF;
  ELSIF TG_OP = 'DELETE' OR NEW.version <> OLD.version + 1 OR
    (OLD.company_id, OLD.id, OLD.issue_id, OLD.created_by_user_id, OLD.creator_generation, OLD.created_at, OLD.customer)
      IS DISTINCT FROM
    (NEW.company_id, NEW.id, NEW.issue_id, NEW.created_by_user_id, NEW.creator_generation, NEW.created_at, NEW.customer)
    OR (OLD.status = 'finalized' AND
      (OLD.status, OLD.finalized_at, OLD.finalized_by_user_id)
        IS DISTINCT FROM (NEW.status, NEW.finalized_at, NEW.finalized_by_user_id)) THEN
    RAISE EXCEPTION 'Immutable quote binding' USING ERRCODE = '23514', CONSTRAINT = 'quote_issue_guard';
  END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
CREATE TRIGGER quote_binding BEFORE INSERT OR UPDATE OR DELETE ON public.quotes
FOR EACH ROW EXECUTE FUNCTION public.bproject_bind_quote();
--> statement-breakpoint
-- Only a newly priced revision needs the restricted connection. A signer can
-- use the verified expiry and version but cannot extend them or read the cost.
CREATE FUNCTION public.bproject_check_quote_line() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF TG_OP = 'DELETE' OR NOT EXISTS (
      SELECT 1 FROM public.quotes q
      WHERE q.company_id = NEW.company_id AND q.id = NEW.quote_id AND q.status = 'open'
      FOR SHARE
    ) OR (TG_OP = 'INSERT' AND (NEW.version <> 1 OR NEW.status <> 'pending' OR NEW.first_decision IS NOT NULL))
    OR (TG_OP = 'UPDATE' AND (
      NEW.version <> OLD.version + 1
      OR (OLD.company_id, OLD.quote_id, OLD.id, OLD.line_no, OLD.source, OLD.sku, OLD.unit)
        IS DISTINCT FROM (NEW.company_id, NEW.quote_id, NEW.id, NEW.line_no, NEW.source, NEW.sku, NEW.unit)
      OR (OLD.first_decision IS NOT NULL AND NEW.first_decision IS DISTINCT FROM OLD.first_decision)
    )) THEN
    RAISE EXCEPTION 'Invalid quote line change' USING ERRCODE = '23514', CONSTRAINT = 'quote_line_guard';
  END IF;
  IF NEW.status = 'priced' THEN
    IF NEW.pricing_version <> NEW.version OR NOT EXISTS (
      SELECT 1 FROM restricted.quote_terms t
      WHERE t.company_id = NEW.company_id AND t.quote_id = NEW.quote_id AND t.line_id = NEW.id
        AND t.line_version = NEW.version AND t.quantity = NEW.quantity
        AND t.valid_until = NEW.pricing_valid_until AND t.valid_until > clock_timestamp()
        AND t.priced_by_user_id = current_setting('bproject.user_id', true)
    ) THEN
      RAISE EXCEPTION 'Missing price revision' USING ERRCODE = '23514', CONSTRAINT = 'quote_line_guard';
    END IF;
  ELSIF NEW.status IN ('accepted','corrected') AND (
    OLD.status <> 'priced' OR NEW.first_decision IS NULL OR NEW.pricing_valid_until <= clock_timestamp()
    OR NEW.decision IS DISTINCT FROM (CASE WHEN NEW.status = 'accepted' THEN 'accept' ELSE 'correct' END)
    OR (OLD.quantity, OLD.pricing_version, OLD.pricing_valid_until)
      IS DISTINCT FROM (NEW.quantity, NEW.pricing_version, NEW.pricing_valid_until)
  ) THEN
    RAISE EXCEPTION 'Invalid signed revision' USING ERRCODE = '23514', CONSTRAINT = 'quote_line_guard';
  END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
CREATE TRIGGER quote_line_guard BEFORE INSERT OR UPDATE OR DELETE ON public.quote_lines
FOR EACH ROW EXECUTE FUNCTION public.bproject_check_quote_line();
--> statement-breakpoint
-- The service writes the command receipt after updating the header. Check
-- that exact receipt and all signed lines at commit, including expiry.
CREATE FUNCTION public.bproject_check_finalization() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF NEW.finalized_by_user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
    OR NEW.company_id::text IS DISTINCT FROM current_setting('bproject.company_id', true)
    OR NOT EXISTS (
      SELECT 1 FROM public.quote_command_receipts r
      WHERE r.company_id = NEW.company_id AND r.quote_id = NEW.id AND r.quote_version = NEW.version
        AND r.action = 'finalize' AND r.actor_user_id = NEW.finalized_by_user_id
    ) OR NOT EXISTS (
      SELECT 1 FROM public.quote_lines l
      WHERE l.company_id = NEW.company_id AND l.quote_id = NEW.id
      HAVING count(*) > 0 AND count(*) = max(l.line_no)
        AND bool_and(l.status IN ('accepted','corrected') AND l.pricing_valid_until > clock_timestamp())
    ) THEN
    RAISE EXCEPTION 'Incomplete quote' USING ERRCODE = '23514', CONSTRAINT = 'quote_issue_guard';
  END IF;
  RETURN NULL;
END
$guard$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER quote_finalization AFTER UPDATE OF status ON public.quotes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.status = 'open' AND NEW.status = 'finalized')
EXECUTE FUNCTION public.bproject_check_finalization();
--> statement-breakpoint
-- Native issue mutations also run outside quote sessions. This narrow definer
-- check needs only the public link and does not expose a quote to those callers.
CREATE FUNCTION public.bproject_guard_quote_issue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IN ('backlog','todo','in_progress','in_review','blocked')
     AND NEW.hidden_at IS NULL AND NEW.scope = 'board'
     AND NEW.harness_kind IS NULL AND NEW.conversation_agent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.quotes q WHERE q.company_id = OLD.company_id AND q.issue_id = OLD.id
      AND (TG_OP = 'DELETE' OR q.status <> 'finalized' OR NEW.scope <> 'board'
           OR NEW.harness_kind IS NOT NULL OR NEW.conversation_agent_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'Linked quote prevents this issue change'
      USING ERRCODE = '23514', CONSTRAINT = 'quote_issue_guard';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$guard$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.bproject_guard_quote_issue() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER quote_issue_guard
BEFORE UPDATE OF status, hidden_at, scope, harness_kind, conversation_agent_id OR DELETE ON public.issues
FOR EACH ROW EXECUTE FUNCTION public.bproject_guard_quote_issue();
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.bproject_check_quote_grant(), public.bproject_keep_quote_record(),
  public.bproject_bind_quote(), public.bproject_check_quote_line(), public.bproject_check_finalization()
  FROM PUBLIC;
