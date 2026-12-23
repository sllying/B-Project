-- paperclip:migration-compat online_compatible: New industry schema only. No changes or backfill to P1, P2 or native tables. All triggers are installed on new tables.
CREATE SCHEMA "industry";
--> statement-breakpoint
CREATE TABLE "industry"."arrivals" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"line_id" uuid NOT NULL,
	"document" jsonb NOT NULL,
	"effect_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"quantity" integer NOT NULL,
	CONSTRAINT "arrivals_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "industry_arrival_scope" UNIQUE("company_id","quote_id","batch_id","line_id","id"),
	CONSTRAINT "industry_arrival_effect" UNIQUE("company_id","effect_key"),
	CONSTRAINT "industry_arrival_quantity" CHECK ("industry"."arrivals"."quantity" > 0)
);
--> statement-breakpoint
ALTER TABLE "industry"."arrivals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "industry"."assignments" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"role" text NOT NULL,
	"user_id" text,
	"membership_generation" uuid,
	"expires_at" timestamp with time zone,
	CONSTRAINT "assignments_company_id_batch_id_role_batch_version_pk" PRIMARY KEY("company_id","batch_id","role","batch_version"),
	CONSTRAINT "industry_assignment_check" CHECK (
    "industry"."assignments"."role" in ('follow','receive','inspect','review') and
    (("industry"."assignments"."user_id" is null and "industry"."assignments"."membership_generation" is null and "industry"."assignments"."expires_at" is null) or
      ("industry"."assignments"."user_id" is not null and "industry"."assignments"."membership_generation" is not null and "industry"."assignments"."expires_at" is not null
        and "industry"."assignments"."expires_at" > "industry"."assignments"."created_at"))
  )
);
--> statement-breakpoint
ALTER TABLE "industry"."assignments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "industry"."batches" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"issue_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"quote_version" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"digest" text NOT NULL,
	"schedule" jsonb NOT NULL,
	"created_by_user_id" text NOT NULL,
	"creator_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "batches_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "industry_batch_scope" UNIQUE("company_id","quote_id","id"),
	CONSTRAINT "industry_batch_check" CHECK ("industry"."batches"."version" > 0 and "industry"."batches"."quote_version" > 0 and "industry"."batches"."digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "industry"."batches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "industry"."inspections" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"line_id" uuid NOT NULL,
	"document" jsonb NOT NULL,
	"effect_key" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"arrival_id" uuid NOT NULL,
	"qualified" integer NOT NULL,
	"rejected" integer NOT NULL,
	CONSTRAINT "inspections_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "industry_inspection_effect" UNIQUE("company_id","effect_key"),
	CONSTRAINT "industry_inspected_quantity" CHECK (
    "industry"."inspections"."qualified" >= 0 and "industry"."inspections"."rejected" >= 0 and "industry"."inspections"."qualified"::bigint + "industry"."inspections"."rejected" between 1 and 2147483647
  )
);
--> statement-breakpoint
ALTER TABLE "industry"."inspections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "industry"."line_history" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"line_id" uuid NOT NULL,
	"document" jsonb NOT NULL,
	"effect_key" text NOT NULL,
	"line_version" integer NOT NULL,
	"line_no" integer NOT NULL,
	"source" jsonb NOT NULL,
	"original_sku" text,
	"sku" text NOT NULL,
	"quantity" integer NOT NULL,
	"accepted_quantity" integer NOT NULL,
	"unit" text NOT NULL,
	"outcome" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"evidence" jsonb,
	"digest" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "line_history_company_id_quote_id_batch_id_line_id_batch_version_pk" PRIMARY KEY("company_id","quote_id","batch_id","line_id","batch_version")
);
--> statement-breakpoint
ALTER TABLE "industry"."line_history" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "industry"."lines" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"line_id" uuid NOT NULL,
	"document" jsonb NOT NULL,
	"effect_key" text NOT NULL,
	"line_version" integer NOT NULL,
	"line_no" integer NOT NULL,
	"source" jsonb NOT NULL,
	"original_sku" text,
	"sku" text NOT NULL,
	"quantity" integer NOT NULL,
	"accepted_quantity" integer NOT NULL,
	"unit" text NOT NULL,
	"outcome" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"evidence" jsonb,
	"digest" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lines_company_id_quote_id_batch_id_line_id_pk" PRIMARY KEY("company_id","quote_id","batch_id","line_id"),
	CONSTRAINT "industry_purchase_check" CHECK (
    "industry"."lines"."quantity" > 0 and "industry"."lines"."accepted_quantity" > 0 and "industry"."lines"."outcome" in ('verified','unknown')
    and "industry"."lines"."digest" ~ '^[0-9a-f]{64}$' and "industry"."lines"."status" in ('registered','unknown','failed')
    and ("industry"."lines"."status" = 'failed' or ("industry"."lines"."quantity" <= "industry"."lines"."accepted_quantity" and "industry"."lines"."original_sku" is not null))
  )
);
--> statement-breakpoint
ALTER TABLE "industry"."lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "industry"."receipts" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"action" text NOT NULL,
	CONSTRAINT "receipts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "industry_receipt_key" UNIQUE("company_id","actor_user_id","idempotency_key"),
	CONSTRAINT "industry_receipt_version" UNIQUE("company_id","batch_id","batch_version"),
	CONSTRAINT "industry_receipt_check" CHECK (
    "industry"."receipts"."action" in ('confirm','retry','reconcile','assign','receive','inspect','submitReport','reviewReport')
    and "industry"."receipts"."request_hash" ~ '^[0-9a-f]{64}$' and "industry"."receipts"."idempotency_key" ~ '^[A-Za-z0-9._:-]{1,128}$'
  )
);
--> statement-breakpoint
ALTER TABLE "industry"."receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "industry"."reports" (
	"company_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_version" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"minutes" integer,
	"correction" text,
	"reason" text,
	"evidence" jsonb,
	"snapshot" jsonb NOT NULL,
	CONSTRAINT "reports_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "industry_report_version" UNIQUE("company_id","batch_id","batch_version"),
	CONSTRAINT "industry_report_check" CHECK (
    ("industry"."reports"."status" = 'submitted' and "industry"."reports"."minutes" is not null and "industry"."reports"."minutes" between 0 and 10080
      and "industry"."reports"."reason" is null and ("industry"."reports"."correction" is null or ("industry"."reports"."correction" in ('missing','quantity','document','quality')
        and "industry"."reports"."evidence" is not null)))
    or ("industry"."reports"."minutes" is null and "industry"."reports"."correction" is null and "industry"."reports"."evidence" is null and
      (("industry"."reports"."status" = 'accepted' and "industry"."reports"."reason" is null)
        or ("industry"."reports"."status" = 'returned' and "industry"."reports"."reason" is not null and "industry"."reports"."reason" in ('missing','quantity','document','quality'))))
  )
);
--> statement-breakpoint
ALTER TABLE "industry"."reports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "industry"."arrivals" ADD CONSTRAINT "industry_arrival_line_fk" FOREIGN KEY ("company_id","quote_id","batch_id","line_id") REFERENCES "industry"."lines"("company_id","quote_id","batch_id","line_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."assignments" ADD CONSTRAINT "industry_assignment_batch_fk" FOREIGN KEY ("company_id","quote_id","batch_id") REFERENCES "industry"."batches"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."batches" ADD CONSTRAINT "industry_batch_quote_fk" FOREIGN KEY ("company_id","quote_id") REFERENCES "public"."quotes"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."batches" ADD CONSTRAINT "industry_batch_issue_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."quotes"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."inspections" ADD CONSTRAINT "industry_inspection_arrival_fk" FOREIGN KEY ("company_id","quote_id","batch_id","line_id","arrival_id") REFERENCES "industry"."arrivals"("company_id","quote_id","batch_id","line_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."line_history" ADD CONSTRAINT "industry_line_history_fk" FOREIGN KEY ("company_id","quote_id","batch_id","line_id") REFERENCES "industry"."lines"("company_id","quote_id","batch_id","line_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."lines" ADD CONSTRAINT "industry_line_batch_fk" FOREIGN KEY ("company_id","quote_id","batch_id") REFERENCES "industry"."batches"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."lines" ADD CONSTRAINT "industry_source_line_fk" FOREIGN KEY ("company_id","quote_id","line_id") REFERENCES "public"."quote_lines"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."lines" ADD CONSTRAINT "industry_signed_version_fk" FOREIGN KEY ("company_id","quote_id","line_id","line_version") REFERENCES "public"."quote_line_history"("company_id","quote_id","line_id","line_version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."receipts" ADD CONSTRAINT "industry_receipt_batch_fk" FOREIGN KEY ("company_id","quote_id","batch_id") REFERENCES "industry"."batches"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."reports" ADD CONSTRAINT "industry_report_batch_fk" FOREIGN KEY ("company_id","quote_id","batch_id") REFERENCES "industry"."batches"("company_id","quote_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "industry_assignments_user" ON "industry"."assignments" USING btree ("company_id","user_id","batch_id");--> statement-breakpoint
CREATE INDEX "industry_inspection_scope" ON "industry"."inspections" USING btree ("company_id","batch_id","arrival_id");--> statement-breakpoint
CREATE INDEX "industry_source_allocations" ON "industry"."lines" USING btree ("company_id","quote_id","line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "industry_purchase_effect" ON "industry"."lines" USING btree ("company_id","effect_key") WHERE "industry"."lines"."status" <> 'failed';--> statement-breakpoint
CREATE INDEX "industry_report_period" ON "industry"."reports" USING btree ("company_id","batch_id","due_at","batch_version");
--> statement-breakpoint
-- Nothing in this schema participates in public table grants or the pricing connection.
REVOKE ALL ON SCHEMA industry FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA industry FROM PUBLIC;
--> statement-breakpoint
-- The migration role can read in narrowly scoped definer functions. FORCE also
-- applies to the owner. Only the history trigger needs a definer insert policy.
DO $force$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['batches','assignments','lines','line_history','arrivals','inspections','reports','receipts']
  LOOP
    EXECUTE format('ALTER TABLE industry.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY guard_read ON industry.%I FOR SELECT TO CURRENT_USER USING (
      company_id::text = current_setting(''bproject.company_id'', true))', relation);
  END LOOP;
END
$force$;
--> statement-breakpoint
CREATE POLICY archive_line ON industry.line_history FOR INSERT TO CURRENT_USER WITH CHECK (
  company_id::text = current_setting('bproject.company_id', true)
);
--> statement-breakpoint
-- The latest event per role wins even if revoked, expired, reassigned or
-- from a previous membership. Never filter by user until after that choice.
CREATE FUNCTION industry.roles(tenant uuid, target uuid) RETURNS text[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  generation uuid := coordination.generation(tenant, ARRAY['owner','admin','member','operator']);
  result text[] := '{}';
  parent uuid;
BEGIN
  IF generation IS NULL THEN RETURN result; END IF;
  SELECT b.issue_id INTO parent FROM industry.batches b WHERE b.company_id = tenant AND b.id = target;
  IF NOT FOUND OR NOT coordination.visible_issue(tenant, parent) THEN RETURN result; END IF;
  IF coordination.generation(tenant, ARRAY['owner']) IS NOT NULL THEN result := ARRAY['owner']; END IF;
  RETURN result || ARRAY(
    SELECT current_role_event.role FROM (
      SELECT DISTINCT ON (a.role) a.role, a.user_id, a.membership_generation, a.expires_at
      FROM industry.assignments a WHERE a.company_id = tenant AND a.batch_id = target
      ORDER BY a.role, a.batch_version DESC
    ) current_role_event
    WHERE current_role_event.user_id = current_setting('bproject.user_id', true)
      AND current_role_event.membership_generation = generation AND current_role_event.expires_at > clock_timestamp()
  );
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION industry.assignment_visible(tenant uuid, target uuid, duty text, revision integer) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  scope text[] := industry.roles(tenant, target);
BEGIN
  RETURN 'owner' = ANY(scope) OR (duty = ANY(scope) AND revision = (
    SELECT max(a.batch_version) FROM industry.assignments a
    WHERE a.company_id = tenant AND a.batch_id = target AND a.role = duty
  ));
END
$fn$;
--> statement-breakpoint
-- A conflict is a single boolean. Do not return any other Issue, parcel,
-- request, operator or document identity even to a caller who owns this quote.
CREATE FUNCTION industry.purchase_taken(tenant uuid, source_quote uuid, effect text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF coordination.generation(tenant, ARRAY['owner']) IS NULL OR NOT EXISTS (
    SELECT FROM public.quotes q WHERE q.company_id = tenant AND q.id = source_quote
      AND q.status = 'finalized' AND coordination.visible_issue(tenant, q.issue_id)
  ) THEN RETURN NULL; END IF;
  RETURN EXISTS (SELECT FROM industry.lines l WHERE l.company_id = tenant
    AND l.effect_key = effect AND l.status <> 'failed');
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION industry.receipt_taken(tenant uuid, request_key text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT coordination.generation(tenant) IS NOT NULL AND EXISTS (
    SELECT FROM industry.receipts r WHERE r.company_id = tenant
      AND r.actor_user_id = current_setting('bproject.user_id', true) AND r.idempotency_key = request_key
  )
$fn$;
--> statement-breakpoint
-- The authorized summary is also the only material projection available to
-- a reviewer without a separate operational duty. Aggregate each fact once.
CREATE FUNCTION industry.summary(tenant uuid, target uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  source_quote uuid;
BEGIN
  IF cardinality(industry.roles(tenant, target)) = 0 THEN RETURN NULL; END IF;
  -- Resolve the approved quote inside the authorized batch. Both purchase and
  -- arrival indexes begin with (company_id, quote_id, batch_id).
  SELECT b.quote_id INTO source_quote FROM industry.batches b WHERE b.company_id = tenant AND b.id = target;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN (
    WITH purchases AS (
      SELECT l.line_id, l.unit, l.quantity, l.status FROM industry.lines l
      WHERE l.company_id = tenant AND l.quote_id = source_quote AND l.batch_id = target
    ), arrived AS (
      SELECT a.line_id, sum(a.quantity) AS received FROM industry.arrivals a
      WHERE a.company_id = tenant AND a.quote_id = source_quote AND a.batch_id = target GROUP BY a.line_id
    ), inspected AS (
      SELECT i.line_id, sum(i.qualified) AS qualified, sum(i.rejected) AS rejected FROM industry.inspections i
      WHERE i.company_id = tenant AND i.batch_id = target GROUP BY i.line_id
    ), totals AS (
      SELECT p.unit, sum(p.quantity) AS ordered, coalesce(sum(a.received), 0) AS received,
        coalesce(sum(i.qualified), 0) AS qualified, coalesce(sum(i.rejected), 0) AS rejected
      FROM purchases p LEFT JOIN arrived a USING (line_id) LEFT JOIN inspected i USING (line_id)
      WHERE p.status = 'registered' GROUP BY p.unit
    )
    SELECT jsonb_build_object(
      'registered', count(*) FILTER (WHERE status = 'registered'),
      'unknown', count(*) FILTER (WHERE status = 'unknown'),
      'failed', count(*) FILTER (WHERE status = 'failed'),
      'totals', coalesce((SELECT jsonb_agg(to_jsonb(t) || jsonb_build_object(
        'pending', t.received - t.qualified - t.rejected, 'outstanding', t.ordered - t.received
      ) ORDER BY t.unit COLLATE "C") FROM totals t), '[]'::jsonb)
    ) FROM purchases
  );
END
$fn$;
--> statement-breakpoint
-- Common identifier syntax is deliberately narrower than a free text field.
CREATE FUNCTION industry.valid_evidence(ref jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT ref = jsonb_build_object('source', ref->>'source', 'version', ref->>'version')
    AND (ref->>'source') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$'
    AND (ref->>'version') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$'
$fn$;
--> statement-breakpoint
-- Mirrors industryDocumentIdentity. Derive and verify the external key so even
-- a changed request key, document revision or batch cannot bypass uniqueness.
CREATE FUNCTION industry.document_key(doc jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  part text;
  parts text[] := '{}';
BEGIN
  IF industry.valid_evidence(doc->'evidence') IS NOT TRUE OR doc IS DISTINCT FROM jsonb_build_object(
    'system', doc->>'system', 'number', doc->>'number', 'position', doc->>'position', 'evidence', doc->'evidence'
  ) THEN RETURN NULL; END IF;
  FOREACH part IN ARRAY ARRAY[doc->>'system', doc->>'number', doc->>'position'] LOOP
    IF part IS NULL OR part COLLATE "C" !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$' THEN RETURN NULL; END IF;
    IF part ~ '^[0-9]+$' THEN part := coalesce(nullif(ltrim(part, '0'), ''), '0'); END IF;
    parts := array_append(parts, upper(part COLLATE "C"));
  END LOOP;
  RETURN encode(sha256(convert_to(array_to_json(parts)::text, 'UTF8')), 'hex');
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION industry.guard_batch() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- P1 has independent unique keys for (company,id) and (company,issue).
    -- Pin the matching pair and approved version under the same row lock.
    IF NEW.version <> 1 OR NOT EXISTS (
      SELECT FROM public.quotes q WHERE q.company_id = NEW.company_id AND q.id = NEW.quote_id
        AND q.issue_id = NEW.issue_id AND q.status = 'finalized' AND q.version = NEW.quote_version FOR SHARE
    ) OR NEW.schedule IS DISTINCT FROM jsonb_build_object(
      'timeZone', NEW.schedule->>'timeZone', 'template', NEW.schedule->>'template', 'endsAt', NEW.schedule->>'endsAt',
      'weekday', (NEW.schedule->>'weekday')::integer, 'hour', (NEW.schedule->>'hour')::integer,
      'minute', (NEW.schedule->>'minute')::integer, 'escalateAfterHours', (NEW.schedule->>'escalateAfterHours')::integer
    ) OR (NEW.schedule->>'timeZone' COLLATE "C" ~ '^[A-Za-z0-9_+/-]{1,80}$') IS NOT TRUE
      OR (NEW.schedule->>'template' IN ('outstanding','quality')) IS NOT TRUE
      OR ((NEW.schedule->>'weekday')::integer BETWEEN 0 AND 6
        AND (NEW.schedule->>'hour')::integer BETWEEN 0 AND 23
        AND (NEW.schedule->>'minute')::integer BETWEEN 0 AND 59
        AND (NEW.schedule->>'escalateAfterHours')::integer BETWEEN 0 AND 168
        AND (NEW.schedule->>'endsAt')::timestamptz > NEW.created_at
        AND (NEW.schedule->>'endsAt')::timestamptz <= NEW.created_at + interval '8784 hours') IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid industry scope' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.version <> OLD.version + 1 OR
    (to_jsonb(NEW) - ARRAY['version','updated_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['version','updated_at']) THEN
    RAISE EXCEPTION 'Immutable industry scope' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER batch_scope BEFORE INSERT OR UPDATE ON industry.batches
FOR EACH ROW EXECUTE FUNCTION industry.guard_batch();
--> statement-breakpoint
-- Runs under a definer so aggregate limits include every conflicting row.
-- No user-supplied SQL, caller override or unrestricted result is accepted.
CREATE FUNCTION industry.guard_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  b industry.batches%ROWTYPE;
  previous industry.reports%ROWTYPE;
  scope text[] := industry.roles(NEW.company_id, NEW.batch_id);
  allowed boolean := false;
BEGIN
  IF cardinality(scope) = 0 OR NEW.actor_user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
    OR NEW.actor_generation IS DISTINCT FROM coordination.generation(NEW.company_id) THEN
    RAISE EXCEPTION 'Industry access denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO b FROM industry.batches
    WHERE company_id = NEW.company_id AND id = NEW.batch_id AND quote_id = NEW.quote_id;
  IF NOT FOUND OR b.version <> NEW.batch_version OR EXISTS (
    SELECT FROM industry.receipts r WHERE r.company_id = b.company_id AND r.batch_id = b.id AND r.batch_version = b.version
  ) THEN
    RAISE EXCEPTION 'Sealed industry revision' USING ERRCODE = '23514';
  END IF;

  IF TG_TABLE_NAME IN ('lines','arrivals','inspections') THEN
    IF NEW.effect_key IS DISTINCT FROM industry.document_key(NEW.document) THEN
      RAISE EXCEPTION 'Invalid industry document' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_TABLE_NAME IN ('lines','reports') THEN
    IF NEW.evidence IS NOT NULL AND industry.valid_evidence(NEW.evidence) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid industry evidence' USING ERRCODE = '23514';
    END IF;
  END IF;

  CASE TG_TABLE_NAME
    WHEN 'assignments' THEN
      allowed := 'owner' = ANY(scope) AND ((NEW.user_id IS NULL AND b.version > 1) OR (
        NEW.expires_at > clock_timestamp() AND EXISTS (
          SELECT FROM public.company_memberships m WHERE m.company_id = b.company_id
            AND m.principal_type = 'user' AND m.principal_id = NEW.user_id AND m.status = 'active'
            AND m.quote_access_generation = NEW.membership_generation
            AND m.membership_role IN ('owner','admin','member','operator')
            AND coordination.issue_visible_to(b.company_id, b.issue_id, NEW.user_id, NEW.membership_generation)
        )
      ));
    WHEN 'lines' THEN
      -- A signed line is immutable in P1. Its revision is also a composite FK.
      -- Lock it before checking any reservations made by other batches.
      IF NOT EXISTS (
        SELECT FROM public.quote_lines q WHERE q.company_id = b.company_id AND q.quote_id = b.quote_id
          AND q.id = NEW.line_id AND q.version = NEW.line_version AND q.line_no = NEW.line_no
          AND q.status IN ('accepted','corrected') AND q.quantity = NEW.accepted_quantity
          AND q.sku = NEW.sku AND q.unit = NEW.unit
          AND NEW.source = jsonb_build_object('source', q.source->>'source', 'version', q.source->>'version')
          AND (q.source->>'originalSku' IS NULL OR NEW.original_sku = q.source->>'originalSku')
        FOR UPDATE
      ) THEN RAISE EXCEPTION 'Invalid industry source' USING ERRCODE = '23514'; END IF;

      IF TG_OP = 'INSERT' OR OLD.status = 'failed' THEN
        allowed := 'owner' = ANY(scope) AND NEW.evidence IS NULL
          AND (NEW.status = 'failed' OR (NEW.status = 'registered') = (NEW.outcome = 'verified'))
          AND ((TG_OP = 'INSERT' AND b.version = 1 AND b.digest = NEW.digest)
            OR (TG_OP = 'UPDATE' AND NEW.status <> 'failed' AND NEW.batch_version > OLD.batch_version));
      ELSIF OLD.status = 'unknown' THEN
        allowed := 'follow' = ANY(scope) AND NEW.status IN ('registered','failed')
          AND NEW.evidence IS NOT NULL AND NEW.evidence <> OLD.document->'evidence'
          AND NEW.batch_version > OLD.batch_version AND
          (NEW.document, NEW.original_sku, NEW.quantity, NEW.outcome, NEW.digest) IS NOT DISTINCT FROM
          (OLD.document, OLD.original_sku, OLD.quantity, OLD.outcome, OLD.digest);
      END IF;
      IF NEW.status <> 'failed' AND (
        NEW.quantity + (SELECT coalesce(sum(l.quantity),0) FROM industry.lines l
          WHERE l.company_id = b.company_id AND l.quote_id = b.quote_id AND l.line_id = NEW.line_id
            AND l.batch_id <> b.id AND l.status <> 'failed') > NEW.accepted_quantity
        OR EXISTS (
          SELECT FROM industry.lines l WHERE l.company_id = b.company_id AND l.quote_id = b.quote_id
            AND l.line_id = NEW.line_id AND l.batch_id <> b.id AND l.status <> 'failed'
            AND (l.status = 'unknown' OR l.original_sku IS DISTINCT FROM NEW.original_sku)
        )
      ) THEN allowed := false; END IF;

      -- A follower can reconcile this batch without seeing a previous one.
      -- Only compare references after authorizing the transition. A failed
      -- preflight row carries no new proof and must not block its siblings.
      IF allowed AND (NEW.status <> 'failed' OR NEW.evidence IS NOT NULL) THEN
        IF EXISTS (
          SELECT FROM industry.line_history h
          CROSS JOIN LATERAL (VALUES (h.document->'evidence'), (h.evidence)) AS prior(ref)
          CROSS JOIN (VALUES (NEW.document->'evidence'), (NEW.evidence)) AS submitted(ref)
          WHERE h.company_id = b.company_id AND h.quote_id = b.quote_id
            AND h.status = 'failed' AND h.evidence IS NOT NULL
            AND (h.line_id = NEW.line_id OR h.effect_key = NEW.effect_key)
            AND submitted.ref IS NOT NULL
            -- Match comparableEvidence on the ASCII identifiers accepted by valid_evidence.
            AND regexp_replace(lower((prior.ref->>'source') COLLATE "C"), '^0+(?=[0-9]+$)', '') =
                regexp_replace(lower((submitted.ref->>'source') COLLATE "C"), '^0+(?=[0-9]+$)', '')
            AND regexp_replace(lower((prior.ref->>'version') COLLATE "C"), '^0+(?=[0-9]+$)', '') =
                regexp_replace(lower((submitted.ref->>'version') COLLATE "C"), '^0+(?=[0-9]+$)', '')
        ) THEN
          RAISE EXCEPTION 'Invalid industry transaction' USING ERRCODE = '23514', CONSTRAINT = 'industry_evidence_guard';
        END IF;
      END IF;
    WHEN 'arrivals' THEN
      allowed := 'receive' = ANY(scope) AND EXISTS (
        SELECT FROM industry.lines l WHERE l.company_id = b.company_id AND l.quote_id = b.quote_id
          AND l.batch_id = b.id AND l.line_id = NEW.line_id AND l.status = 'registered' AND l.batch_version < b.version
          AND NEW.quantity + (SELECT coalesce(sum(a.quantity),0) FROM industry.arrivals a
            WHERE a.company_id = b.company_id AND a.quote_id = b.quote_id AND a.batch_id = b.id AND a.line_id = l.line_id)
            <= l.quantity
      );
    WHEN 'inspections' THEN
      allowed := 'inspect' = ANY(scope) AND EXISTS (
        SELECT FROM industry.arrivals a WHERE a.company_id = b.company_id AND a.quote_id = b.quote_id
          AND a.batch_id = b.id AND a.line_id = NEW.line_id AND a.id = NEW.arrival_id AND a.batch_version < b.version
          AND NEW.qualified::bigint + NEW.rejected + (SELECT coalesce(sum(i.qualified::bigint + i.rejected),0)
            FROM industry.inspections i WHERE i.company_id = b.company_id AND i.batch_id = b.id AND i.arrival_id = a.id)
            <= a.quantity
      );
    WHEN 'reports' THEN
      SELECT * INTO previous FROM industry.reports r WHERE r.company_id = b.company_id AND r.batch_id = b.id
        AND r.due_at = NEW.due_at ORDER BY r.batch_version DESC LIMIT 1;
      IF NEW.status = 'submitted' THEN
        allowed := 'follow' = ANY(scope) AND (previous.status IS NULL OR previous.status = 'returned');
      ELSE
        allowed := 'review' = ANY(scope) AND previous.status = 'submitted'
          AND (NEW.status = 'returned' OR NEW.snapshot = previous.snapshot)
          AND NOT EXISTS (SELECT FROM industry.reports r WHERE r.company_id = b.company_id AND r.batch_id = b.id
            AND r.due_at = NEW.due_at AND r.status = 'submitted' AND r.actor_user_id = NEW.actor_user_id);
      END IF;
      allowed := allowed AND NEW.due_at > b.created_at AND NEW.due_at <= (b.schedule->>'endsAt')::timestamptz
        AND NEW.snapshot = industry.summary(b.company_id, b.id);
    WHEN 'receipts' THEN
      allowed := true; -- Role and the exact operation are checked again by the deferred seal.
  END CASE;
  IF allowed IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid industry transaction' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
DO $events$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['assignments','lines','arrivals','inspections','reports','receipts']
  LOOP
    EXECUTE format('CREATE TRIGGER revision_guard BEFORE INSERT OR UPDATE ON industry.%I
      FOR EACH ROW EXECUTE FUNCTION industry.guard_event()', relation);
  END LOOP;
END
$events$;
--> statement-breakpoint
CREATE FUNCTION industry.record_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO industry.line_history SELECT NEW.*;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER purchase_history AFTER INSERT OR UPDATE ON industry.lines
FOR EACH ROW EXECUTE FUNCTION industry.record_line();
--> statement-breakpoint
-- Receipts and business records are committed together. An unsealed version
-- cannot be filled later, and a sealed version cannot acquire extra events.
CREATE FUNCTION industry.check_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  receipt industry.receipts%ROWTYPE;
  changes integer;
  matching integer;
BEGIN
  SELECT * INTO receipt FROM industry.receipts r
    WHERE r.company_id = NEW.company_id AND r.batch_id = NEW.id AND r.batch_version = NEW.version;
  IF NOT FOUND OR receipt.actor_user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
    OR receipt.actor_generation IS DISTINCT FROM coordination.generation(NEW.company_id) THEN
    RAISE EXCEPTION 'Missing industry receipt' USING ERRCODE = '23514';
  END IF;
  WITH events AS (
    SELECT actor_user_id, actor_generation, CASE WHEN batch_version = 1 THEN 'confirm' ELSE 'assign' END AS action
      FROM industry.assignments WHERE company_id = NEW.company_id AND batch_id = NEW.id AND batch_version = NEW.version
    UNION ALL
    SELECT actor_user_id, actor_generation,
      CASE WHEN batch_version = 1 THEN 'confirm' WHEN evidence IS NOT NULL THEN 'reconcile' ELSE 'retry' END
      FROM industry.line_history WHERE company_id = NEW.company_id AND quote_id = NEW.quote_id
        AND batch_id = NEW.id AND batch_version = NEW.version
    UNION ALL
    SELECT actor_user_id, actor_generation, 'receive' FROM industry.arrivals
      WHERE company_id = NEW.company_id AND quote_id = NEW.quote_id AND batch_id = NEW.id AND batch_version = NEW.version
    UNION ALL
    SELECT actor_user_id, actor_generation, 'inspect' FROM industry.inspections
      WHERE company_id = NEW.company_id AND batch_id = NEW.id AND batch_version = NEW.version
    UNION ALL
    SELECT actor_user_id, actor_generation, CASE WHEN status = 'submitted' THEN 'submitReport' ELSE 'reviewReport' END
      FROM industry.reports WHERE company_id = NEW.company_id AND batch_id = NEW.id AND batch_version = NEW.version
  )
  SELECT count(*), count(*) FILTER (WHERE e.action = receipt.action AND e.actor_user_id = receipt.actor_user_id
    AND e.actor_generation = receipt.actor_generation) INTO changes, matching FROM events e;
  IF changes <> matching OR (CASE WHEN NEW.version = 1 THEN
    changes NOT BETWEEN 5 AND 504 OR (SELECT count(*) FROM industry.assignments a
      WHERE a.company_id = NEW.company_id AND a.batch_id = NEW.id AND a.batch_version = 1) <> 4
    OR NOT EXISTS (SELECT FROM industry.line_history l WHERE l.company_id = NEW.company_id
      AND l.quote_id = NEW.quote_id AND l.batch_id = NEW.id AND l.batch_version = 1 AND l.status <> 'failed')
    ELSE changes <> 1 END) THEN
    RAISE EXCEPTION 'Industry receipt does not match changes' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sealed_batch AFTER INSERT OR UPDATE ON industry.batches
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION industry.check_revision();
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA industry FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')) THEN
    RETURN; -- No runtime grants in an unconfigured upstream installation.
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.member
      WHERE r.rolname IN ('bproject_app','bproject_pricing')
  ) THEN RAISE EXCEPTION 'Invalid industry role' USING ERRCODE = '42501'; END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'industry' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = current_user::regrole AND c.relrowsecurity
        AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 8 THEN
    RAISE EXCEPTION 'Industry row security is inactive' USING ERRCODE = '42501';
  END IF;

  REVOKE ALL ON SCHEMA industry FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL TABLES IN SCHEMA industry FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA industry FROM bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA industry TO bproject_app;
  GRANT EXECUTE ON FUNCTION industry.roles(uuid,uuid), industry.assignment_visible(uuid,uuid,text,integer),
    industry.summary(uuid,uuid), industry.purchase_taken(uuid,uuid,text), industry.receipt_taken(uuid,text) TO bproject_app;
  GRANT SELECT, INSERT ON industry.batches, industry.assignments, industry.lines,
    industry.arrivals, industry.inspections, industry.reports, industry.receipts TO bproject_app;
  GRANT SELECT ON industry.line_history TO bproject_app;
  GRANT UPDATE(version, updated_at) ON industry.batches TO bproject_app;
  GRANT UPDATE(batch_version, actor_user_id, actor_generation, updated_at, original_sku, document, effect_key,
    quantity, outcome, status, reason, evidence, digest) ON industry.lines TO bproject_app;

  -- During INSERT RETURNING the batch itself is not yet visible to a nested
  -- query. Owner discovery therefore uses the immutable bound Issue directly.
  CREATE POLICY batch_access ON industry.batches FOR SELECT TO bproject_app USING (
    (coordination.generation(company_id, ARRAY['owner']) IS NOT NULL AND coordination.visible_issue(company_id, issue_id))
    OR cardinality(industry.roles(company_id, id)) > 0
  );
  CREATE POLICY batch_confirm ON industry.batches FOR INSERT TO bproject_app WITH CHECK (
    created_by_user_id = current_setting('bproject.user_id', true)
    AND creator_generation = coordination.generation(company_id, ARRAY['owner'])
    AND coordination.visible_issue(company_id, issue_id)
  );
  CREATE POLICY batch_revision ON industry.batches FOR UPDATE TO bproject_app USING (
    cardinality(industry.roles(company_id, id)) > 0
  );
  CREATE POLICY own_assignment ON industry.assignments FOR SELECT TO bproject_app USING (
    industry.assignment_visible(company_id, batch_id, role, batch_version)
  );
  CREATE POLICY assign_duty ON industry.assignments FOR INSERT TO bproject_app WITH CHECK (
    'owner' = ANY(industry.roles(company_id, batch_id))
  );

  CREATE POLICY purchase_read ON industry.lines FOR SELECT TO bproject_app USING (
    industry.roles(company_id, batch_id) && ARRAY['owner','follow','receive','inspect']
  );
  CREATE POLICY history_read ON industry.line_history FOR SELECT TO bproject_app USING (
    industry.roles(company_id, batch_id) && ARRAY['owner','follow','receive','inspect']
  );
  CREATE POLICY purchase_confirm ON industry.lines FOR INSERT TO bproject_app WITH CHECK (
    'owner' = ANY(industry.roles(company_id, batch_id))
  );
  CREATE POLICY purchase_resolution ON industry.lines FOR UPDATE TO bproject_app USING (
    (status = 'failed' AND 'owner' = ANY(industry.roles(company_id, batch_id))) OR
    (status = 'unknown' AND 'follow' = ANY(industry.roles(company_id, batch_id)))
  ) WITH CHECK (industry.roles(company_id, batch_id) && ARRAY['owner','follow']);

  CREATE POLICY arrival_read ON industry.arrivals FOR SELECT TO bproject_app USING (
    industry.roles(company_id, batch_id) && ARRAY['owner','follow','receive','inspect']
  );
  CREATE POLICY arrival_entry ON industry.arrivals FOR INSERT TO bproject_app WITH CHECK (
    'receive' = ANY(industry.roles(company_id, batch_id))
  );
  CREATE POLICY inspection_read ON industry.inspections FOR SELECT TO bproject_app USING (
    industry.roles(company_id, batch_id) && ARRAY['owner','follow','receive','inspect']
  );
  CREATE POLICY inspection_entry ON industry.inspections FOR INSERT TO bproject_app WITH CHECK (
    'inspect' = ANY(industry.roles(company_id, batch_id))
  );
  CREATE POLICY report_read ON industry.reports FOR SELECT TO bproject_app USING (
    industry.roles(company_id, batch_id) && ARRAY['owner','follow','review']
  );
  CREATE POLICY report_entry ON industry.reports FOR INSERT TO bproject_app WITH CHECK (
    (CASE WHEN status = 'submitted' THEN 'follow' ELSE 'review' END) = ANY(industry.roles(company_id, batch_id))
  );
  CREATE POLICY own_receipt ON industry.receipts TO bproject_app USING (
    actor_user_id = current_setting('bproject.user_id', true) AND actor_generation = coordination.generation(company_id)
    AND (CASE action WHEN 'submitReport' THEN 'follow' WHEN 'reconcile' THEN 'follow' WHEN 'reviewReport' THEN 'review'
      WHEN 'receive' THEN 'receive' WHEN 'inspect' THEN 'inspect' ELSE 'owner' END)
      = ANY(industry.roles(company_id, batch_id))
  );
END
$roles$;
