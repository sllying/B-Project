-- paperclip:migration-compat online_compatible: Adds an empty private schema with guards on new tables only. No native writes, backfill or role changes.
CREATE SCHEMA "knowledge";
--> statement-breakpoint
CREATE TABLE "knowledge"."candidates" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"quote_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"line_version" integer NOT NULL,
	"evidence_version_digest" text NOT NULL,
	"evidence_digest" text NOT NULL,
	"product" text NOT NULL,
	"unit" text NOT NULL,
	"customer_digest" text,
	"min_quantity" integer NOT NULL,
	"max_quantity" integer NOT NULL,
	"outcome" text NOT NULL,
	"effective_from" timestamp (3) with time zone NOT NULL,
	"effective_until" timestamp (3) with time zone,
	"supersedes_version_id" uuid,
	"proposer_user_id" text NOT NULL,
	"proposer_generation" uuid NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"decided_by_user_id" text,
	"decided_generation" uuid,
	"decided_at" timestamp (3) with time zone,
	CONSTRAINT "candidates_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "knowledge_candidate_evidence" CHECK (line_version > 0 and evidence_version_digest ~ '^[0-9a-f]{64}$' and evidence_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "knowledge_candidate_rule" CHECK (
  length(product) between 1 and 256 and length(unit) between 1 and 256
  and (customer_digest is null or customer_digest ~ '^[0-9a-f]{64}$')
  and min_quantity > 0 and max_quantity >= min_quantity
  and outcome in ('allow','hold') and supersedes_version_id is distinct from id
  and effective_from >= timestamptz '0001-01-01 00:00:00+00'
  and effective_from < timestamptz '10000-01-01 00:00:00+00'
  and (effective_until is null or (effective_until > effective_from and effective_until < timestamptz '10000-01-01 00:00:00+00'))),
	CONSTRAINT "knowledge_candidate_state" CHECK (
    (status = 'pending' and version = 1 and decided_by_user_id is null and decided_generation is null and decided_at is null)
    or (version = 2 and decided_by_user_id is not null and decided_generation is not null
      and decided_at is not null and decided_at >= created_at and
      ((status in ('approved','rejected') and decided_by_user_id <> proposer_user_id)
       or (status = 'withdrawn' and decided_by_user_id = proposer_user_id and decided_generation = proposer_generation))))
);
--> statement-breakpoint
ALTER TABLE "knowledge"."candidates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "knowledge"."decisions" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"quote_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"line_version" integer NOT NULL,
	"evidence_version_digest" text NOT NULL,
	"evidence_digest" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"preview_digest" text NOT NULL,
	"previewed_at" timestamp (3) with time zone NOT NULL,
	"version_ids" uuid[] NOT NULL,
	"effective_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL,
	"known_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "decisions_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "knowledge_preview_once" UNIQUE("company_id","preview_digest"),
	CONSTRAINT "knowledge_decision_evidence" CHECK (line_version > 0 and evidence_version_digest ~ '^[0-9a-f]{64}$' and evidence_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "knowledge_positive_check" CHECK (
    preview_digest ~ '^[0-9a-f]{64}$' and cardinality(version_ids) between 1 and 1024
    and array_ndims(version_ids) = 1 and array_position(version_ids, null) is null
    and effective_at = known_at and isfinite(known_at)
    and previewed_at <= known_at and known_at < previewed_at + interval '5 minutes')
);
--> statement-breakpoint
ALTER TABLE "knowledge"."decisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "knowledge"."receipts" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"quote_id" uuid NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_generation" uuid NOT NULL,
	"session_digest" text DEFAULT '' NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"action" text NOT NULL,
	"target_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "receipts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "knowledge_request_once" UNIQUE("company_id","actor_user_id","idempotency_key"),
	CONSTRAINT "knowledge_transition_once" UNIQUE("company_id","target_id","version"),
	CONSTRAINT "knowledge_receipt_scope" CHECK (
    session_digest ~ '^[0-9a-f]{64}$' and idempotency_key ~ '^[0-9a-f]{64}$' and request_hash ~ '^[0-9a-f]{64}$'
    and ((version = 1 and action in ('propose','confirm'))
      or (version = 2 and action in ('approve','reject','withdraw')) or (version = 3 and action = 'revoke')))
);
--> statement-breakpoint
ALTER TABLE "knowledge"."receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "knowledge"."versions" (
	"company_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"rule_type" text DEFAULT 'purchase_commitment' NOT NULL,
	"domain" text DEFAULT 'procurement' NOT NULL,
	"authority" integer DEFAULT 2 NOT NULL,
	"product" text NOT NULL,
	"unit" text NOT NULL,
	"customer_digest" text,
	"min_quantity" integer NOT NULL,
	"max_quantity" integer NOT NULL,
	"outcome" text NOT NULL,
	"effective_from" timestamp (3) with time zone NOT NULL,
	"effective_until" timestamp (3) with time zone,
	"supersedes_version_id" uuid,
	"known_from" timestamp (3) with time zone NOT NULL,
	"known_until" timestamp (3) with time zone,
	"revoked_by_user_id" text,
	"revoked_generation" uuid,
	CONSTRAINT "versions_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "knowledge_version_rule" CHECK (
  length(product) between 1 and 256 and length(unit) between 1 and 256
  and (customer_digest is null or customer_digest ~ '^[0-9a-f]{64}$')
  and min_quantity > 0 and max_quantity >= min_quantity
  and outcome in ('allow','hold') and supersedes_version_id is distinct from id
  and effective_from >= timestamptz '0001-01-01 00:00:00+00'
  and effective_from < timestamptz '10000-01-01 00:00:00+00'
  and (effective_until is null or (effective_until > effective_from and effective_until < timestamptz '10000-01-01 00:00:00+00'))),
	CONSTRAINT "knowledge_version_type" CHECK (rule_type = 'purchase_commitment' and domain = 'procurement' and authority = 2),
	CONSTRAINT "knowledge_recognition" CHECK (
    isfinite(known_from) and ((known_until is null and revoked_by_user_id is null and revoked_generation is null)
      or (known_until is not null and isfinite(known_until) and known_until > known_from
        and revoked_by_user_id is not null and revoked_generation is not null)))
);
--> statement-breakpoint
ALTER TABLE "knowledge"."versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "knowledge"."candidates" ADD CONSTRAINT "knowledge_candidate_source" FOREIGN KEY ("company_id","quote_id","line_id","line_version") REFERENCES "public"."quote_line_history"("company_id","quote_id","line_id","line_version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge"."decisions" ADD CONSTRAINT "knowledge_decision_source" FOREIGN KEY ("company_id","quote_id","line_id","line_version") REFERENCES "public"."quote_line_history"("company_id","quote_id","line_id","line_version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge"."receipts" ADD CONSTRAINT "knowledge_receipt_quote" FOREIGN KEY ("company_id","quote_id") REFERENCES "public"."quotes"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge"."versions" ADD CONSTRAINT "knowledge_publication" FOREIGN KEY ("company_id","id") REFERENCES "knowledge"."candidates"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge"."versions" ADD CONSTRAINT "knowledge_replacement" FOREIGN KEY ("company_id","supersedes_version_id") REFERENCES "knowledge"."versions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_candidates_quote" ON "knowledge"."candidates" USING btree ("company_id","quote_id","created_at","id");--> statement-breakpoint
CREATE INDEX "knowledge_decision_history" ON "knowledge"."decisions" USING btree ("company_id","quote_id","line_id","known_at");--> statement-breakpoint
CREATE INDEX "knowledge_decision_clock" ON "knowledge"."decisions" USING btree ("company_id","known_at");--> statement-breakpoint
CREATE INDEX "knowledge_active_graph" ON "knowledge"."versions" USING btree ("company_id","rule_type","known_until","effective_from");--> statement-breakpoint
CREATE INDEX "knowledge_published" ON "knowledge"."versions" USING btree ("company_id","known_from");--> statement-breakpoint
CREATE INDEX "knowledge_revoked" ON "knowledge"."versions" USING btree ("company_id","known_until");
--> statement-breakpoint
REVOKE ALL ON SCHEMA knowledge FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA knowledge FROM PUBLIC;
--> statement-breakpoint
-- The migration owner also obeys FORCE. Definer routines can see the tenant
-- slice for conflict checks but only publication needs a definer write.
DO $force$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['candidates','versions','decisions','receipts']
  LOOP
    EXECUTE format('ALTER TABLE knowledge.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY guard_read ON knowledge.%I FOR SELECT TO CURRENT_USER
      USING (company_id::text = current_setting(''bproject.company_id'', true))', relation);
  END LOOP;
END
$force$;
--> statement-breakpoint
CREATE POLICY publish ON knowledge.versions FOR INSERT TO CURRENT_USER WITH CHECK (
  company_id::text = current_setting('bproject.company_id', true)
  AND coordination.generation(company_id, ARRAY['owner']) IS NOT NULL
);
--> statement-breakpoint
-- Same lock for reads and writes. The service takes this after the receipt
-- key, before Issue/quote locks. Guards retake it before their graph reads.
-- A stale repeatable-read snapshot after a lock wait is unsafe here.
CREATE FUNCTION knowledge.lock_company(tenant uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF coordination.generation(tenant, ARRAY['owner','admin','member','operator']) IS NULL THEN
    RAISE EXCEPTION 'Missing knowledge authority' USING ERRCODE = '42501';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Fresh knowledge snapshot required' USING ERRCODE = '40001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('knowledge.purchase_commitment:' || tenant::text, 0));
END
$f$;
--> statement-breakpoint
-- Decisions and recognition boundaries are persisted at JS Date precision.
-- Two events at the same millisecond could silently change a past replay.
-- Read wall time after the lock, allow one clock tick, never invent a future
-- timestamp or accept a caller's known_from / known_until.
CREATE FUNCTION knowledge.current_time(tenant uuid) RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  previous timestamptz;
  instant timestamptz;
BEGIN
  PERFORM knowledge.lock_company(tenant);
  SELECT greatest(
    (SELECT max(known_from) FROM knowledge.versions WHERE company_id = tenant),
    (SELECT max(known_until) FROM knowledge.versions WHERE company_id = tenant),
    (SELECT max(known_at) FROM knowledge.decisions WHERE company_id = tenant)
  ) INTO previous;
  instant := date_trunc('milliseconds', clock_timestamp());
  IF instant = previous THEN
    PERFORM pg_sleep(0.001);
    instant := date_trunc('milliseconds', clock_timestamp());
  END IF;
  IF instant <= previous THEN
    RAISE EXCEPTION 'Non-monotonic knowledge clock' USING ERRCODE = '40001';
  END IF;
  RETURN instant;
END
$f$;
--> statement-breakpoint
-- Like P1 accessFor, read or implicit creator status alone cannot finalize.
-- The internal form also verifies a proposer's frozen membership generation
-- without ever changing the logged-in user or opening a second session.
CREATE FUNCTION knowledge.can_finalize(tenant uuid, source_quote uuid, member_id text, generation uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT EXISTS (
    SELECT FROM public.quotes q
    JOIN public.company_memberships m ON m.company_id = q.company_id
      AND m.principal_type = 'user' AND m.principal_id = member_id
      AND m.status = 'active' AND m.quote_access_generation = generation
    WHERE q.company_id = tenant AND q.id = source_quote AND q.status = 'finalized'
      AND coordination.issue_visible_to(tenant, q.issue_id, member_id, generation)
      AND (m.membership_role = 'owner' OR (m.membership_role IN ('admin','member','operator') AND EXISTS (
        SELECT FROM public.quote_grants g WHERE g.company_id = tenant AND g.quote_id = q.id
          AND g.user_id = member_id AND g.membership_generation = generation
          AND g.permissions @> ARRAY['read','finalize']::text[] AND g.expires_at > clock_timestamp()
      )))
  )
$f$;
--> statement-breakpoint
CREATE FUNCTION knowledge.source_visible(tenant uuid, source_quote uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT knowledge.can_finalize(tenant, source_quote, current_setting('bproject.user_id', true),
    coordination.generation(tenant, ARRAY['owner','admin','member','operator']))
$f$;
--> statement-breakpoint
-- All digest inputs are strings. array_to_json emits compact JSON, matching
-- JSON.stringify(parts) in knowledge/sources.ts, including escaped labels.
CREATE FUNCTION knowledge.digest(VARIADIC parts text[]) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT encode(sha256(convert_to(array_to_json(parts)::text, 'UTF8')), 'hex')
$f$;
--> statement-breakpoint
-- P1 already validates and trims these labels. Match ECMAScript trim on
-- older rows too. Do not normalize the evidence itself before hashing.
CREATE FUNCTION knowledge.selector(label text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT pg_catalog.normalize(btrim(label,
    E' \t\n\r\f' || chr(11) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) ||
    chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) ||
    chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)), 'NFC')
$f$;
--> statement-breakpoint
-- The FK locks the exact immutable history revision. Also require the live
-- signed line, finalized parent and both source digests. Never read terms,
-- corrections, supplements or a client-supplied customer identifier.
CREATE FUNCTION knowledge.signed_line(tenant uuid, source_quote uuid, source_line uuid, revision integer,
  version_digest text, evidence_digest text)
RETURNS TABLE(product text, unit text, customer_digest text, quantity integer)
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT knowledge.selector(l.sku), knowledge.selector(l.unit),
    knowledge.digest('bproject.knowledge.customer.v1', tenant::text, knowledge.selector(q.customer)), l.quantity
  FROM public.quotes q JOIN public.quote_lines l ON l.company_id = q.company_id AND l.quote_id = q.id
  WHERE q.company_id = tenant AND q.id = source_quote AND q.status = 'finalized'
    AND l.id = source_line AND l.version = revision AND l.status IN ('accepted','corrected') AND l.quantity > 0
    AND knowledge.selector(l.sku) <> '' AND knowledge.selector(l.unit) <> '' AND knowledge.selector(q.customer) <> ''
    AND jsonb_typeof(l.source->'version') = 'string' AND jsonb_typeof(l.source->'source') = 'string'
    AND knowledge.selector(l.source->>'version') <> '' AND knowledge.selector(l.source->>'source') <> ''
    AND version_digest = knowledge.digest('bproject.knowledge.evidence.version.v1', tenant::text, source_quote::text,
      source_line::text, revision::text, l.source->>'version')
    AND evidence_digest = knowledge.digest('bproject.knowledge.evidence.v1', tenant::text, source_quote::text,
      source_line::text, revision::text, l.source->>'version', l.source->>'source', coalesce(l.source->>'originalSku',''))
  FOR SHARE OF q, l
$f$;
--> statement-breakpoint
-- Claim/scope intersection is checked at proposal and again at publication.
-- A newly published vertex can point only to an earlier open vertex, so no
-- cycle is possible. This edge never shortens a predecessor's whole interval.
CREATE FUNCTION knowledge.check_target(proposal knowledge.candidates) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF proposal.supersedes_version_id IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT FROM knowledge.versions v JOIN knowledge.candidates c
      ON c.company_id = v.company_id AND c.id = v.id
    WHERE v.company_id = proposal.company_id AND v.id = proposal.supersedes_version_id
      AND c.status = 'approved' AND v.known_until IS NULL AND v.rule_type = 'purchase_commitment'
      AND knowledge.source_visible(c.company_id, c.quote_id)
      AND (coordination.generation(c.company_id, ARRAY['owner']) IS NOT NULL OR
        (c.proposer_user_id = current_setting('bproject.user_id', true)
          AND c.proposer_generation = coordination.generation(c.company_id) AND c.quote_id = proposal.quote_id))
      AND v.product = proposal.product AND v.unit = proposal.unit
      AND (v.customer_digest IS NULL OR proposal.customer_digest IS NULL OR v.customer_digest = proposal.customer_digest)
      AND v.min_quantity <= proposal.max_quantity AND v.max_quantity >= proposal.min_quantity
      AND (proposal.effective_until IS NULL OR v.effective_from < proposal.effective_until)
      AND (v.effective_until IS NULL OR v.effective_until > proposal.effective_from)
  ) THEN
    RAISE EXCEPTION 'Invalid knowledge replacement' USING ERRCODE = '23514';
  END IF;
END
$f$;
--> statement-breakpoint
CREATE FUNCTION knowledge.guard_candidate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  actor text := current_setting('bproject.user_id', true);
  generation uuid;
BEGIN
  PERFORM knowledge.lock_company(NEW.company_id);
  generation := coordination.generation(NEW.company_id, ARRAY['owner','admin','member','operator']);
  IF generation IS NULL OR NOT knowledge.can_finalize(NEW.company_id, NEW.quote_id, actor, generation) THEN
    RAISE EXCEPTION 'Knowledge source unavailable' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending' OR NEW.version IS DISTINCT FROM 1
      OR NEW.proposer_user_id IS DISTINCT FROM actor OR NEW.proposer_generation IS DISTINCT FROM generation THEN
      RAISE EXCEPTION 'Invalid knowledge proposer' USING ERRCODE = '42501';
    END IF;
    NEW.created_at := date_trunc('milliseconds', clock_timestamp());
  ELSE
    IF OLD.status <> 'pending' OR NEW.status NOT IN ('approved','rejected','withdrawn')
      OR (to_jsonb(OLD) - 'status') IS DISTINCT FROM (to_jsonb(NEW) - 'status') THEN
      RAISE EXCEPTION 'Immutable knowledge candidate' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'withdrawn' THEN
      IF OLD.proposer_user_id <> actor OR OLD.proposer_generation <> generation THEN
        RAISE EXCEPTION 'Invalid knowledge withdrawal' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD.proposer_user_id = actor OR coordination.generation(OLD.company_id, ARRAY['owner']) IS NULL THEN
      RAISE EXCEPTION 'Independent owner required' USING ERRCODE = '42501';
    END IF;
    NEW.decided_by_user_id := actor;
    NEW.decided_generation := generation;
    NEW.version := 2;
    NEW.decided_at := knowledge.current_time(OLD.company_id);
  END IF;
  -- Losing a grant blocks publication but does not prevent an owner from
  -- rejecting a stale proposal. No replacement check on reject/withdraw.
  IF NEW.status IN ('pending','approved') THEN
    IF NOT knowledge.can_finalize(NEW.company_id, NEW.quote_id, NEW.proposer_user_id, NEW.proposer_generation)
      OR NOT EXISTS (
        SELECT FROM knowledge.signed_line(NEW.company_id, NEW.quote_id, NEW.line_id, NEW.line_version,
          NEW.evidence_version_digest, NEW.evidence_digest) s
        WHERE NEW.product = s.product AND NEW.unit = s.unit
          AND (NEW.customer_digest IS NULL OR NEW.customer_digest = s.customer_digest)
      ) THEN
      RAISE EXCEPTION 'Invalid knowledge basis' USING ERRCODE = '42501';
    END IF;
    PERFORM knowledge.check_target(NEW);
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER candidate_guard BEFORE INSERT OR UPDATE ON knowledge.candidates
FOR EACH ROW EXECUTE FUNCTION knowledge.guard_candidate();
--> statement-breakpoint
-- Sweep only the proposed business window, across ALL selectors. Aggregate
-- starts and ends at the same instant to honor half-open intervals. At any
-- peak of 1024 existing versions this publication would be the 1025th.
CREATE FUNCTION knowledge.publish_candidate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF EXISTS (
    WITH changes AS (
      SELECT e.boundary, sum(e.delta) AS change
      FROM knowledge.versions v
      CROSS JOIN LATERAL (VALUES
        (greatest(v.effective_from, NEW.effective_from), 1), (v.effective_until, -1)
      ) e(boundary, delta)
      WHERE v.company_id = NEW.company_id AND v.rule_type = 'purchase_commitment' AND v.known_until IS NULL
        AND (v.effective_until IS NULL OR v.effective_until > NEW.effective_from)
        AND (NEW.effective_until IS NULL OR v.effective_from < NEW.effective_until)
        AND e.boundary IS NOT NULL
      GROUP BY e.boundary
    )
    SELECT FROM (SELECT sum(change) OVER (ORDER BY boundary) AS active FROM changes) tally
    WHERE tally.active >= 1024
  ) THEN
    RAISE EXCEPTION 'Knowledge graph capacity exceeded' USING ERRCODE = '54000';
  END IF;
  INSERT INTO knowledge.versions (company_id, id, product, unit, customer_digest, min_quantity, max_quantity,
    outcome, effective_from, effective_until, supersedes_version_id, known_from)
  VALUES (NEW.company_id, NEW.id, NEW.product, NEW.unit, NEW.customer_digest, NEW.min_quantity, NEW.max_quantity,
    NEW.outcome, NEW.effective_from, NEW.effective_until, NEW.supersedes_version_id, NEW.decided_at);
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER candidate_publish AFTER UPDATE ON knowledge.candidates
FOR EACH ROW WHEN (NEW.status = 'approved') EXECUTE FUNCTION knowledge.publish_candidate();
--> statement-breakpoint
CREATE FUNCTION knowledge.close_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  PERFORM knowledge.lock_company(OLD.company_id);
  IF OLD.known_until IS NOT NULL OR NEW.known_until IS NULL
    OR (to_jsonb(OLD) - 'known_until') IS DISTINCT FROM (to_jsonb(NEW) - 'known_until') THEN
    RAISE EXCEPTION 'Immutable knowledge version' USING ERRCODE = '23514';
  END IF;
  NEW.revoked_by_user_id := current_setting('bproject.user_id', true);
  NEW.revoked_generation := coordination.generation(OLD.company_id, ARRAY['owner']);
  IF NEW.revoked_generation IS NULL OR NOT EXISTS (
    SELECT FROM knowledge.candidates c WHERE c.company_id = OLD.company_id AND c.id = OLD.id
      AND c.status = 'approved' AND knowledge.source_visible(c.company_id, c.quote_id)
  ) THEN
    RAISE EXCEPTION 'Owner and source required to revoke' USING ERRCODE = '42501';
  END IF;
  NEW.known_until := knowledge.current_time(OLD.company_id);
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER version_close BEFORE UPDATE ON knowledge.versions
FOR EACH ROW EXECUTE FUNCTION knowledge.close_version();
--> statement-breakpoint
-- Storage invariant for a positive point check, specialized to a single
-- domain/authority and null region. Keep scope.ts as the application solver.
-- Materialize the complete company/type slice BEFORE selecting a point.
-- The 1025th vertex is an error, never a partial answer.
CREATE FUNCTION knowledge.allow_inputs(tenant uuid, instant timestamptz, sku text, uom text,
  customer_key text, amount integer, claimed uuid[]) RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  graph_size integer;
  inputs uuid[];
  winners uuid[];
  positive boolean;
BEGIN
  WITH graph AS MATERIALIZED (
    SELECT v.id, v.supersedes_version_id, v.product, v.unit, v.customer_digest, v.min_quantity, v.max_quantity, v.outcome
    FROM knowledge.versions v
    WHERE v.company_id = tenant AND v.rule_type = 'purchase_commitment'
      AND v.known_from <= instant AND (v.known_until IS NULL OR instant < v.known_until)
      AND v.effective_from <= instant AND (v.effective_until IS NULL OR instant < v.effective_until)
    LIMIT 1025
  ), matches AS MATERIALIZED (
    SELECT * FROM graph WHERE product = sku AND unit = uom AND (customer_digest IS NULL OR customer_digest = customer_key)
      AND amount BETWEEN min_quantity AND max_quantity
  ), peers AS MATERIALIZED (
    -- Direct edges remove all replaced peers in one pass, including chains.
    SELECT * FROM matches m WHERE NOT EXISTS (SELECT FROM matches n WHERE n.supersedes_version_id = m.id)
  ), winning AS (
    SELECT * FROM peers p WHERE NOT EXISTS (
      SELECT FROM peers n WHERE (p.customer_digest IS NULL OR p.customer_digest = n.customer_digest)
        AND n.min_quantity >= p.min_quantity AND n.max_quantity <= p.max_quantity
        AND (n.customer_digest IS DISTINCT FROM p.customer_digest OR n.min_quantity > p.min_quantity
          OR n.max_quantity < p.max_quantity)
    )
  )
  SELECT (SELECT count(*) FROM graph), ARRAY(SELECT id FROM matches ORDER BY id),
    array_agg(id ORDER BY id), bool_and(outcome = 'allow')
  INTO graph_size, inputs, winners, positive FROM winning;
  IF graph_size > 1024 THEN
    RAISE EXCEPTION 'Knowledge graph capacity exceeded' USING ERRCODE = '54000';
  END IF;
  IF positive IS NOT TRUE OR winners IS DISTINCT FROM claimed THEN
    RAISE EXCEPTION 'No verified positive rule set' USING ERRCODE = '23514';
  END IF;
  RETURN inputs;
END
$f$;
--> statement-breakpoint
CREATE FUNCTION knowledge.guard_decision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  basis record;
  inputs uuid[];
BEGIN
  NEW.known_at := knowledge.current_time(NEW.company_id);
  NEW.effective_at := NEW.known_at;
  IF NEW.actor_user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
    OR NEW.actor_generation IS DISTINCT FROM coordination.generation(NEW.company_id, ARRAY['owner'])
    OR NOT knowledge.source_visible(NEW.company_id, NEW.quote_id) THEN
    RAISE EXCEPTION 'Knowledge decision denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO basis FROM knowledge.signed_line(NEW.company_id, NEW.quote_id, NEW.line_id, NEW.line_version,
    NEW.evidence_version_digest, NEW.evidence_digest);
  IF NOT FOUND OR NEW.previewed_at IS NULL OR NEW.previewed_at > NEW.known_at
    OR NEW.known_at >= NEW.previewed_at + interval '5 minutes'
    OR cardinality(NEW.version_ids) NOT BETWEEN 1 AND 1024 THEN
    RAISE EXCEPTION 'Stale knowledge preview' USING ERRCODE = '23514';
  END IF;
  -- The service verifies the session-bound preview digest. Recheck both
  -- clocks and every applicable input here, including hidden predecessors.
  inputs := knowledge.allow_inputs(NEW.company_id, NEW.known_at, basis.product, basis.unit,
    basis.customer_digest, basis.quantity, NEW.version_ids);
  IF inputs IS DISTINCT FROM knowledge.allow_inputs(NEW.company_id, NEW.previewed_at, basis.product, basis.unit,
      basis.customer_digest, basis.quantity, NEW.version_ids) OR EXISTS (
    SELECT FROM knowledge.candidates c WHERE c.company_id = NEW.company_id AND c.id = ANY(inputs)
      AND NOT knowledge.source_visible(c.company_id, c.quote_id)
  ) THEN
    RAISE EXCEPTION 'Knowledge preview inputs changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER decision_guard BEFORE INSERT ON knowledge.decisions
FOR EACH ROW EXECUTE FUNCTION knowledge.guard_decision();
--> statement-breakpoint
-- Only the caller's own key namespace. A hidden receipt stays spent across
-- membership and session changes without revealing its target or result.
CREATE FUNCTION knowledge.receipt_taken(tenant uuid, request_key text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT coordination.generation(tenant, ARRAY['owner','admin','member','operator']) IS NOT NULL AND EXISTS (
    SELECT FROM knowledge.receipts r WHERE r.company_id = tenant
      AND r.actor_user_id = current_setting('bproject.user_id', true) AND r.idempotency_key = request_key
  )
$f$;
--> statement-breakpoint
CREATE FUNCTION knowledge.session_digest(tenant uuid) RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT CASE WHEN coordination.generation(tenant) IS NOT NULL THEN
    knowledge.digest('bproject.knowledge.session.v1', tenant::text, current_setting('bproject.session_id', true)) END
$f$;
--> statement-breakpoint
-- A receipt cannot reserve a fictitious event. Conversely every committed
-- change must have its single matching actor, generation, session and action.
CREATE FUNCTION knowledge.guard_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  valid boolean;
BEGIN
  PERFORM knowledge.lock_company(NEW.company_id);
  NEW.session_digest := knowledge.session_digest(NEW.company_id);
  NEW.created_at := date_trunc('milliseconds', clock_timestamp());
  IF NEW.actor_user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
    OR NEW.actor_generation IS DISTINCT FROM coordination.generation(NEW.company_id)
    OR NOT knowledge.source_visible(NEW.company_id, NEW.quote_id) THEN
    RAISE EXCEPTION 'Knowledge receipt denied' USING ERRCODE = '42501';
  END IF;
  IF NEW.action = 'confirm' THEN
    SELECT EXISTS (
      SELECT FROM knowledge.decisions d WHERE d.company_id = NEW.company_id AND d.id = NEW.target_id
        AND d.quote_id = NEW.quote_id AND d.actor_user_id = NEW.actor_user_id AND d.actor_generation = NEW.actor_generation
    ) INTO valid;
  ELSE
    SELECT CASE NEW.action
      WHEN 'propose' THEN c.status = 'pending'
        AND c.proposer_user_id = NEW.actor_user_id AND c.proposer_generation = NEW.actor_generation
      WHEN 'revoke' THEN c.status = 'approved'
        AND v.revoked_by_user_id = NEW.actor_user_id AND v.revoked_generation = NEW.actor_generation
      ELSE c.decided_by_user_id = NEW.actor_user_id AND c.decided_generation = NEW.actor_generation
        AND ((NEW.action = 'approve' AND c.status = 'approved' AND v.known_from = c.decided_at AND v.known_until IS NULL)
          OR (NEW.action = 'reject' AND c.status = 'rejected') OR (NEW.action = 'withdraw' AND c.status = 'withdrawn'))
      END INTO valid
    FROM knowledge.candidates c LEFT JOIN knowledge.versions v ON v.company_id = c.company_id AND v.id = c.id
    WHERE c.company_id = NEW.company_id AND c.quote_id = NEW.quote_id AND c.id = NEW.target_id;
  END IF;
  IF valid IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid knowledge receipt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER receipt_guard BEFORE INSERT ON knowledge.receipts
FOR EACH ROW EXECUTE FUNCTION knowledge.guard_receipt();
--> statement-breakpoint
CREATE FUNCTION knowledge.seal_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  source_quote uuid;
  expected_action text;
  revision integer;
  receipt knowledge.receipts%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'versions' THEN
    SELECT c.quote_id INTO source_quote FROM knowledge.candidates c WHERE c.company_id = NEW.company_id AND c.id = NEW.id;
    expected_action := 'revoke';
    revision := 3;
  ELSIF TG_TABLE_NAME = 'decisions' THEN
    source_quote := NEW.quote_id;
    expected_action := 'confirm';
    revision := 1;
  ELSE
    source_quote := NEW.quote_id;
    expected_action := CASE NEW.status WHEN 'pending' THEN 'propose' WHEN 'approved' THEN 'approve'
      WHEN 'rejected' THEN 'reject' WHEN 'withdrawn' THEN 'withdraw' END;
    revision := NEW.version;
    IF NEW.status = 'approved' AND NOT knowledge.can_finalize(NEW.company_id, NEW.quote_id,
      NEW.proposer_user_id, NEW.proposer_generation) THEN
      RAISE EXCEPTION 'Knowledge proposer authority expired' USING ERRCODE = '42501';
    END IF;
  END IF;
  SELECT * INTO receipt FROM knowledge.receipts r WHERE r.company_id = NEW.company_id
    AND r.quote_id = source_quote AND r.target_id = NEW.id AND r.version = revision AND r.action = expected_action;
  IF NOT FOUND OR receipt.actor_user_id IS DISTINCT FROM current_setting('bproject.user_id', true)
    OR receipt.actor_generation IS DISTINCT FROM coordination.generation(NEW.company_id)
    OR receipt.session_digest IS DISTINCT FROM knowledge.session_digest(NEW.company_id)
    OR (expected_action NOT IN ('propose','withdraw') AND coordination.generation(NEW.company_id, ARRAY['owner']) IS NULL)
    OR NOT knowledge.source_visible(NEW.company_id, source_quote) THEN
    RAISE EXCEPTION 'Missing or expired knowledge receipt' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER candidate_receipt AFTER INSERT OR UPDATE ON knowledge.candidates
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION knowledge.seal_transition();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER revocation_receipt AFTER UPDATE ON knowledge.versions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION knowledge.seal_transition();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER decision_receipt AFTER INSERT ON knowledge.decisions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION knowledge.seal_transition();
--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA knowledge FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')) THEN
    RETURN; -- No runtime grants for unconfigured upstream installations.
  END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app','bproject_pricing')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 3 OR EXISTS (
    SELECT FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.member
      WHERE r.rolname IN ('bproject_app','bproject_pricing')
  ) THEN RAISE EXCEPTION 'Invalid knowledge roles' USING ERRCODE = '42501'; END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'knowledge' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = current_user::regrole AND c.relrowsecurity
        AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 4 THEN
    RAISE EXCEPTION 'Knowledge row security inactive' USING ERRCODE = '42501';
  END IF;
  REVOKE ALL ON SCHEMA knowledge FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL TABLES IN SCHEMA knowledge FROM bproject_app, bproject_pricing;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA knowledge FROM bproject_app, bproject_pricing;
  GRANT USAGE ON SCHEMA knowledge TO bproject_app;
  GRANT EXECUTE ON FUNCTION knowledge.lock_company(uuid), knowledge.current_time(uuid),
    knowledge.source_visible(uuid,uuid), knowledge.receipt_taken(uuid,text), knowledge.session_digest(uuid)
    TO bproject_app;
  -- Drizzle names every column even for DEFAULT. Enumerate today's columns
  -- only. Guards enforce initial values and overwrite all database clocks.
  GRANT SELECT(company_id,id,quote_id,line_id,line_version,evidence_version_digest,evidence_digest,
    product,unit,customer_digest,min_quantity,max_quantity,outcome,effective_from,effective_until,supersedes_version_id,
    proposer_user_id,proposer_generation,created_at,status,version,decided_by_user_id,decided_generation,decided_at),
    INSERT(company_id,id,quote_id,line_id,line_version,evidence_version_digest,evidence_digest,
    product,unit,customer_digest,min_quantity,max_quantity,outcome,effective_from,effective_until,supersedes_version_id,
    proposer_user_id,proposer_generation,created_at,status,version,decided_by_user_id,decided_generation,decided_at),
    UPDATE(status) ON knowledge.candidates TO bproject_app;
  GRANT SELECT(company_id,id,rule_type,domain,authority,product,unit,customer_digest,min_quantity,max_quantity,outcome,
    effective_from,effective_until,supersedes_version_id,known_from,known_until,revoked_by_user_id,revoked_generation),
    UPDATE(known_until) ON knowledge.versions TO bproject_app;
  GRANT SELECT(company_id,id,quote_id,line_id,line_version,evidence_version_digest,evidence_digest,actor_user_id,
    actor_generation,preview_digest,previewed_at,version_ids,effective_at,known_at),
    INSERT(company_id,id,quote_id,line_id,line_version,evidence_version_digest,evidence_digest,actor_user_id,
    actor_generation,preview_digest,previewed_at,version_ids,effective_at,known_at) ON knowledge.decisions TO bproject_app;
  GRANT SELECT(company_id,id,quote_id,actor_user_id,actor_generation,session_digest,idempotency_key,request_hash,
    action,target_id,version,created_at),
    INSERT(company_id,id,quote_id,actor_user_id,actor_generation,session_digest,idempotency_key,request_hash,
    action,target_id,version,created_at) ON knowledge.receipts TO bproject_app;
  -- Only pending candidates can be locked for a transition. Revocation
  -- reads the approved candidate and closes its version separately.
  CREATE POLICY candidate_read ON knowledge.candidates FOR SELECT TO bproject_app USING (
    (coordination.generation(company_id, ARRAY['owner']) IS NOT NULL OR
      (proposer_user_id = current_setting('bproject.user_id', true) AND proposer_generation = coordination.generation(company_id)))
    AND knowledge.source_visible(company_id, quote_id)
  );
  CREATE POLICY candidate_propose ON knowledge.candidates FOR INSERT TO bproject_app WITH CHECK (
    status = 'pending' AND version = 1 AND proposer_user_id = current_setting('bproject.user_id', true)
    AND proposer_generation = coordination.generation(company_id) AND knowledge.source_visible(company_id, quote_id)
  );
  CREATE POLICY candidate_decide ON knowledge.candidates FOR UPDATE TO bproject_app USING (
    status = 'pending' AND (coordination.generation(company_id, ARRAY['owner']) IS NOT NULL OR
      (proposer_user_id = current_setting('bproject.user_id', true) AND proposer_generation = coordination.generation(company_id)))
    AND knowledge.source_visible(company_id, quote_id)
  ) WITH CHECK (
    status <> 'pending' AND decided_by_user_id = current_setting('bproject.user_id', true)
    AND decided_generation = coordination.generation(company_id) AND knowledge.source_visible(company_id, quote_id)
  );
  -- The internal owner solver needs the entire graph, even if a private
  -- Issue conceals an origin. Only the candidate supplies a source link.
  CREATE POLICY version_read ON knowledge.versions FOR SELECT TO bproject_app USING (
    coordination.generation(company_id, ARRAY['owner']) IS NOT NULL OR EXISTS (
      SELECT FROM knowledge.candidates c WHERE c.company_id = versions.company_id AND c.id = versions.id
        AND c.proposer_user_id = current_setting('bproject.user_id', true)
        AND c.proposer_generation = coordination.generation(c.company_id) AND c.status = 'approved'
    )
  );
  CREATE POLICY version_revoke ON knowledge.versions FOR UPDATE TO bproject_app USING (
    known_until IS NULL AND coordination.generation(company_id, ARRAY['owner']) IS NOT NULL
      AND EXISTS (SELECT FROM knowledge.candidates c WHERE c.company_id = versions.company_id AND c.id = versions.id)
  ) WITH CHECK (
    known_until IS NOT NULL AND revoked_by_user_id = current_setting('bproject.user_id', true)
      AND revoked_generation = coordination.generation(company_id, ARRAY['owner'])
  );
  CREATE POLICY decision_read ON knowledge.decisions FOR SELECT TO bproject_app USING (
    coordination.generation(company_id, ARRAY['owner']) IS NOT NULL AND knowledge.source_visible(company_id, quote_id)
  );
  CREATE POLICY decision_confirm ON knowledge.decisions FOR INSERT TO bproject_app WITH CHECK (
    actor_user_id = current_setting('bproject.user_id', true)
    AND actor_generation = coordination.generation(company_id, ARRAY['owner']) AND knowledge.source_visible(company_id, quote_id)
  );
  CREATE POLICY own_receipt ON knowledge.receipts TO bproject_app USING (
    actor_user_id = current_setting('bproject.user_id', true) AND actor_generation = coordination.generation(company_id)
    AND session_digest = knowledge.session_digest(company_id) AND knowledge.source_visible(company_id, quote_id)
    AND (action IN ('propose','withdraw') OR coordination.generation(company_id, ARRAY['owner']) IS NOT NULL)
  );
END
$roles$;
