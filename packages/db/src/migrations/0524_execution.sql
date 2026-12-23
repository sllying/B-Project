-- paperclip:migration-compat online_compatible: New metering schema and empty tables only. Short trigger installation on native memberships, agents and decision invocations, no scans or backfills. Existing companies without subscriptions are exempt.
CREATE SCHEMA "metering";
--> statement-breakpoint
CREATE TABLE "metering"."allocations" (
	"company_id" uuid NOT NULL,
	"effect_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"held_units" bigint NOT NULL,
	"spent_units" bigint DEFAULT 0 NOT NULL,
	"released_units" bigint DEFAULT 0 NOT NULL,
	"reversed_units" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "allocations_company_id_effect_id_batch_id_pk" PRIMARY KEY("company_id","effect_id","batch_id"),
	CONSTRAINT "allocation_balanced" CHECK (held_units > 0 and spent_units >= 0 and released_units >= 0
    and reversed_units between 0 and spent_units and spent_units + released_units in (0,held_units))
);
--> statement-breakpoint
ALTER TABLE "metering"."allocations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."batches" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"subscription_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"entitlement_key" text NOT NULL,
	"period_key" text NOT NULL,
	"source" text NOT NULL,
	"purpose" text NOT NULL,
	"cancellation_policy" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"issued_units" bigint NOT NULL,
	"available_units" bigint NOT NULL,
	"held_units" bigint DEFAULT 0 NOT NULL,
	"spent_units" bigint DEFAULT 0 NOT NULL,
	"expired_units" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "batches_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "batches_grant_uq" UNIQUE("company_id","operation_id"),
	CONSTRAINT "batches_period_uq" UNIQUE("company_id","entitlement_key","period_key"),
	CONSTRAINT "batches_balanced" CHECK (issued_units > 0 and available_units >= 0 and held_units >= 0
    and spent_units >= 0 and expired_units >= 0 and issued_units = available_units + held_units + spent_units + expired_units),
	CONSTRAINT "batches_valid" CHECK (purpose = 'card_risk' and valid_from < expires_at and length(trim(entitlement_key)) > 0
    and length(trim(period_key)) > 0 and length(trim(source)) > 0 and length(trim(cancellation_policy)) > 0)
);
--> statement-breakpoint
ALTER TABLE "metering"."batches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."budgets" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"receipt_id" uuid NOT NULL,
	"limit_units" bigint NOT NULL,
	"held_units" bigint DEFAULT 0 NOT NULL,
	"spent_units" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "budgets_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "budgets_scope_uq" UNIQUE("company_id","scope","scope_id"),
	CONSTRAINT "budget_limits" CHECK (version > 0 and scope in ('company','member','department','role','goal','group','task')
    and length(trim(scope_id)) > 0 and held_units >= 0 and spent_units >= 0 and limit_units >= 0)
);
--> statement-breakpoint
ALTER TABLE "metering"."budgets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."effects" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issue_id" uuid NOT NULL,
	"card_version" integer NOT NULL,
	"user_id" text NOT NULL,
	"generation" uuid NOT NULL,
	"actor_revision" text NOT NULL,
	"effect_key" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"preview" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"subscription_id" uuid NOT NULL,
	"rate_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"approval_receipt_id" uuid,
	"consume_receipt_id" uuid,
	"review_receipt_id" uuid,
	"approver_user_id" text,
	"approver_generation" uuid,
	"approver_revision" text,
	"approved_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"invocation_id" uuid,
	"initiator_department_id" uuid NOT NULL,
	"executor_department_id" uuid NOT NULL,
	"cost_department_id" uuid NOT NULL,
	"budget_scopes" jsonb NOT NULL,
	"estimated_units" bigint NOT NULL,
	"max_units" bigint NOT NULL,
	"max_cost_cents" numeric(24, 7) NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"settlement" text DEFAULT 'none' NOT NULL,
	"charged_units" bigint,
	"reconcile_by" timestamp with time zone,
	"candidate" jsonb,
	"decision" text,
	"reviewer_user_id" text,
	"reviewed_at" timestamp with time zone,
	CONSTRAINT "effects_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "effect_call_uq" UNIQUE("company_id","id","invocation_id"),
	CONSTRAINT "effect_invocation_uq" UNIQUE("invocation_id"),
	CONSTRAINT "effect_authorization" CHECK (version > 0 and card_version > 0 and expires_at > created_at
    and effect_key ~ '^[0-9a-f]{64}$' and actor_revision ~ '^[0-9a-f]{64}$'
    and num_nonnulls(approved_at, approver_user_id, approver_generation, approver_revision, approval_receipt_id) in (0,5)
    and (approved_at is null or (approved_at < expires_at and approver_revision ~ '^[0-9a-f]{64}$'))
    and (status in ('cancelled','expired') or (approved_at is null) = (status = 'requested'))
    and (consume_receipt_id is null or approved_at is not null)
    and (consumed_at is null or (consume_receipt_id is not null and consumed_at < expires_at and reconcile_by > consumed_at))),
	CONSTRAINT "effect_accounting" CHECK (estimated_units >= 0 and max_units > 0 and estimated_units <= max_units
    and max_cost_cents > 0 and max_cost_cents <> 'NaN' and jsonb_typeof(budget_scopes) = 'array'
    and num_nonnulls(consumed_at, invocation_id, reconcile_by) in (0,3)
    and (consumed_at is null) = (settlement = 'none')
    and ((status in ('requested','approved','cancelled','expired') and settlement = 'none' and charged_units is null)
      or (status in ('running','unknown') and settlement = 'held' and charged_units is null)
      or (status = 'failed' and settlement = 'released' and charged_units is not null and charged_units = 0)
      or (status = 'succeeded' and settlement in ('settled','reversed') and charged_units is not null
        and charged_units between 0 and max_units and input_tokens is not null and output_tokens is not null))),
	CONSTRAINT "effect_review" CHECK ((status = 'succeeded') = (candidate is not null)
    and num_nonnulls(decision, reviewed_at, reviewer_user_id, review_receipt_id) in (0,4)
    and (decision is null or (decision in ('verify','return') and candidate is not null)))
);
--> statement-breakpoint
ALTER TABLE "metering"."effects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."ledger" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"batch_id" uuid NOT NULL,
	"effect_id" uuid,
	"invocation_id" uuid,
	"receipt_id" uuid,
	"operation_id" uuid,
	"original_id" uuid,
	"business_key" text NOT NULL,
	"kind" text NOT NULL,
	"units" bigint NOT NULL,
	CONSTRAINT "ledger_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "ledger_business_uq" UNIQUE("company_id","batch_id","business_key","kind"),
	CONSTRAINT "ledger_batch_entry_uq" UNIQUE("company_id","batch_id","id"),
	CONSTRAINT "ledger_operation_uq" UNIQUE("company_id","operation_id"),
	CONSTRAINT "ledger_movement" CHECK (units > 0 and kind in ('grant','hold','settle','release','expire','reverse')
    and (kind = 'grant') = (original_id is null) and (kind in ('grant','reverse')) = (operation_id is not null)
    and num_nonnulls(effect_id, invocation_id, receipt_id) in (0,3)
    and (kind = 'expire' or (kind = 'grant') = (effect_id is null)))
);
--> statement-breakpoint
ALTER TABLE "metering"."ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."operations" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"issuer_user_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"evidence_hash" text NOT NULL,
	"payload_hash" text NOT NULL,
	"details" jsonb NOT NULL,
	CONSTRAINT "operations_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "operations_evidence_uq" UNIQUE("company_id","evidence_hash"),
	CONSTRAINT "operations_proof" CHECK (kind in ('subscribe','rate','grant','reverse','bill') and issuer_user_id <> owner_user_id
    and evidence_hash ~ '^[0-9a-f]{64}$' and payload_hash ~ '^[0-9a-f]{64}$' and jsonb_typeof(details) = 'object')
);
--> statement-breakpoint
ALTER TABLE "metering"."operations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."rates" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"operation_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"enabled" boolean NOT NULL,
	"connection_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"recipient" text NOT NULL,
	"processing_location" text NOT NULL,
	"reconciliation_seconds" integer NOT NULL,
	"max_cost_cents" numeric(24, 7) NOT NULL,
	"pricing" jsonb NOT NULL,
	CONSTRAINT "rates_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "rates_version_uq" UNIQUE("company_id","version"),
	CONSTRAINT "rates_operation_uq" UNIQUE("company_id","operation_id"),
	CONSTRAINT "rates_valid" CHECK (version > 0 and valid_from < expires_at and reconciliation_seconds > 0
    and max_cost_cents > 0 and max_cost_cents <> 'NaN' and jsonb_typeof(pricing) = 'object'
    and pricing @> '{"usage":"decision_totals","rounding":"ceil"}'::jsonb)
);
--> statement-breakpoint
ALTER TABLE "metering"."rates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."receipts" (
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
	"issue_id" uuid,
	CONSTRAINT "receipts_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "execution_receipt_key_uq" UNIQUE("company_id","actor_user_id","idempotency_key"),
	CONSTRAINT "execution_receipt_action_uq" UNIQUE("company_id","target_id","version"),
	CONSTRAINT "execution_command_valid" CHECK (version > 0 and request_hash ~ '^[0-9a-f]{64}$'
    and idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$' and (issue_id is null) = (action = 'setBudget')
    and action in ('authorize','approve','cancel','execute','review','setBudget'))
);
--> statement-breakpoint
ALTER TABLE "metering"."receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."subscriptions" (
	"company_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"operation_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"enabled" boolean NOT NULL,
	"plan" text NOT NULL,
	"period_key" text NOT NULL,
	"member_limit" integer NOT NULL,
	"agent_limit" integer NOT NULL,
	"risk_limit_cents" numeric(24, 7) NOT NULL,
	"terms" jsonb NOT NULL,
	"department_by_user_id" jsonb NOT NULL,
	CONSTRAINT "subscriptions_company_id_id_pk" PRIMARY KEY("company_id","id"),
	CONSTRAINT "subscriptions_version_uq" UNIQUE("company_id","version"),
	CONSTRAINT "subscriptions_operation_uq" UNIQUE("company_id","operation_id"),
	CONSTRAINT "subscriptions_valid" CHECK (version > 0 and valid_from < expires_at and length(trim(period_key)) > 0
    and length(trim(plan)) > 0 and member_limit >= 0 and agent_limit >= 0 and risk_limit_cents >= 0
    and risk_limit_cents <> 'NaN' and jsonb_typeof(department_by_user_id) = 'object' and jsonb_typeof(terms) = 'object')
);
--> statement-breakpoint
ALTER TABLE "metering"."subscriptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metering"."wallets" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "metering"."wallets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "metering"."allocations" ADD CONSTRAINT "allocations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."allocations" ADD CONSTRAINT "allocation_effect_fk" FOREIGN KEY ("company_id","effect_id") REFERENCES "metering"."effects"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."allocations" ADD CONSTRAINT "allocation_batch_fk" FOREIGN KEY ("company_id","batch_id") REFERENCES "metering"."batches"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."batches" ADD CONSTRAINT "batches_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."batches" ADD CONSTRAINT "batches_company_id_wallets_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "metering"."wallets"("company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."batches" ADD CONSTRAINT "batches_subscription_fk" FOREIGN KEY ("company_id","subscription_id") REFERENCES "metering"."subscriptions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."batches" ADD CONSTRAINT "batches_company_id_operation_id_operations_company_id_id_fk" FOREIGN KEY ("company_id","operation_id") REFERENCES "metering"."operations"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."budgets" ADD CONSTRAINT "budgets_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."budgets" ADD CONSTRAINT "budgets_receipt_fk" FOREIGN KEY ("company_id","receipt_id") REFERENCES "metering"."receipts"("company_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effects_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effects_invocation_id_decision_invocations_id_fk" FOREIGN KEY ("invocation_id") REFERENCES "public"."decision_invocations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_card_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "coordination"."cards"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_subscription_fk" FOREIGN KEY ("company_id","subscription_id") REFERENCES "metering"."subscriptions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_rate_fk" FOREIGN KEY ("company_id","rate_id") REFERENCES "metering"."rates"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_receipt_id_fk" FOREIGN KEY ("company_id","receipt_id") REFERENCES "metering"."receipts"("company_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_approval_receipt_id_fk" FOREIGN KEY ("company_id","approval_receipt_id") REFERENCES "metering"."receipts"("company_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_consume_receipt_id_fk" FOREIGN KEY ("company_id","consume_receipt_id") REFERENCES "metering"."receipts"("company_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_review_receipt_id_fk" FOREIGN KEY ("company_id","review_receipt_id") REFERENCES "metering"."receipts"("company_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_initiator_department_id_fk" FOREIGN KEY ("company_id","initiator_department_id") REFERENCES "public"."projects"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_executor_department_id_fk" FOREIGN KEY ("company_id","executor_department_id") REFERENCES "public"."projects"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."effects" ADD CONSTRAINT "effect_cost_department_id_fk" FOREIGN KEY ("company_id","cost_department_id") REFERENCES "public"."projects"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."ledger" ADD CONSTRAINT "ledger_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."ledger" ADD CONSTRAINT "ledger_batch_fk" FOREIGN KEY ("company_id","batch_id") REFERENCES "metering"."batches"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."ledger" ADD CONSTRAINT "ledger_original_fk" FOREIGN KEY ("company_id","batch_id","original_id") REFERENCES "metering"."ledger"("company_id","batch_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."ledger" ADD CONSTRAINT "ledger_allocation_fk" FOREIGN KEY ("company_id","effect_id","batch_id") REFERENCES "metering"."allocations"("company_id","effect_id","batch_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."ledger" ADD CONSTRAINT "ledger_call_fk" FOREIGN KEY ("company_id","effect_id","invocation_id") REFERENCES "metering"."effects"("company_id","id","invocation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."ledger" ADD CONSTRAINT "ledger_receipt_fk" FOREIGN KEY ("company_id","receipt_id") REFERENCES "metering"."receipts"("company_id","id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "metering"."ledger" ADD CONSTRAINT "ledger_operation_fk" FOREIGN KEY ("company_id","operation_id") REFERENCES "metering"."operations"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."operations" ADD CONSTRAINT "operations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."rates" ADD CONSTRAINT "rates_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."rates" ADD CONSTRAINT "rates_company_id_operation_id_operations_company_id_id_fk" FOREIGN KEY ("company_id","operation_id") REFERENCES "metering"."operations"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."receipts" ADD CONSTRAINT "receipts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."receipts" ADD CONSTRAINT "receipts_company_id_issue_id_cards_company_id_issue_id_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "coordination"."cards"("company_id","issue_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."subscriptions" ADD CONSTRAINT "subscriptions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."subscriptions" ADD CONSTRAINT "subscriptions_company_id_operation_id_operations_company_id_id_fk" FOREIGN KEY ("company_id","operation_id") REFERENCES "metering"."operations"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metering"."wallets" ADD CONSTRAINT "wallets_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "batches_fefo_idx" ON "metering"."batches" USING btree ("company_id","expires_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "effect_card_once" ON "metering"."effects" USING btree ("company_id","issue_id","card_version") WHERE status not in ('cancelled','expired') or consumed_at is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "effect_key_once" ON "metering"."effects" USING btree ("company_id","effect_key") WHERE status not in ('cancelled','expired') or consumed_at is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "effect_pending_once" ON "metering"."effects" USING btree ("company_id","issue_id") WHERE settlement = 'held';--> statement-breakpoint
CREATE INDEX "effect_due_idx" ON "metering"."effects" USING btree ("reconcile_by","id") WHERE settlement = 'held';--> statement-breakpoint
CREATE INDEX "ledger_history_idx" ON "metering"."ledger" USING btree ("company_id","created_at","id");
--> statement-breakpoint
-- Even an upstream instance without any B-Project roles installs closed.
REVOKE ALL ON SCHEMA metering FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA metering FROM PUBLIC;
--> statement-breakpoint
DO $roles$
DECLARE
  relation regclass;
BEGIN
  FOR relation IN SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'metering' AND c.relkind = 'r'
  LOOP
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', relation);
    -- Private functions are owned by the migration role. Only those functions
    -- can operate on a bound invocation in the absence of a human session.
    EXECUTE format('CREATE POLICY internal ON %s TO CURRENT_USER USING (true) WITH CHECK (true)', relation);
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app')) THEN RETURN; END IF;
  IF current_user <> 'bproject_migrator' OR (
    SELECT count(*) FROM pg_roles WHERE rolname IN ('bproject_migrator','bproject_app')
      AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) <> 2 OR EXISTS (SELECT FROM pg_auth_members WHERE member = 'bproject_app'::regrole)
    OR (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'metering' AND n.nspowner = current_user::regrole AND c.relkind = 'r'
      AND c.relowner = current_user::regrole AND c.oid >= 16384 AND c.relrowsecurity
      AND c.relforcerowsecurity AND row_security_active(c.oid)) <> 10 THEN
    RAISE EXCEPTION 'Invalid metering migration or runtime role' USING ERRCODE = '42501';
  END IF;
  REVOKE ALL ON ALL TABLES IN SCHEMA metering FROM bproject_app;
  REVOKE ALL ON SCHEMA metering FROM bproject_app;
  GRANT USAGE ON SCHEMA metering TO bproject_app;
  GRANT SELECT ON metering.rates, metering.subscriptions, metering.wallets, metering.batches, metering.ledger TO bproject_app;
  GRANT SELECT, INSERT ON metering.receipts, metering.effects, metering.budgets TO bproject_app;
  GRANT UPDATE (limit_units, receipt_id, version, updated_at) ON metering.budgets TO bproject_app;
  GRANT UPDATE (status, version, updated_at, approved_at, approver_user_id, approver_generation,
    approver_revision, approval_receipt_id, consume_receipt_id, review_receipt_id, consumed_at, invocation_id,
    settlement, reconcile_by, decision, reviewer_user_id, reviewed_at) ON metering.effects TO bproject_app;

  CREATE POLICY subscription_read ON metering.subscriptions FOR SELECT TO bproject_app
    USING (coordination.generation(company_id) IS NOT NULL);
  CREATE POLICY rate_read ON metering.rates FOR SELECT TO bproject_app
    USING (coordination.generation(company_id, ARRAY['owner','admin','member','operator']) IS NOT NULL);
  CREATE POLICY wallet_read ON metering.wallets FOR SELECT TO bproject_app
    USING (coordination.generation(company_id, ARRAY['owner']) IS NOT NULL);
  CREATE POLICY batch_read ON metering.batches FOR SELECT TO bproject_app
    USING (coordination.generation(company_id, ARRAY['owner']) IS NOT NULL);
  CREATE POLICY ledger_read ON metering.ledger FOR SELECT TO bproject_app
    USING (coordination.generation(company_id, ARRAY['owner']) IS NOT NULL);
  CREATE POLICY manage_budget ON metering.budgets TO bproject_app
    USING (coordination.generation(company_id, ARRAY['owner']) IS NOT NULL);
  CREATE POLICY receipt_read ON metering.receipts FOR SELECT TO bproject_app USING (
    actor_user_id = current_setting('bproject.user_id', true) AND coordination.generation(company_id) IS NOT NULL
  );
  CREATE POLICY receipt_write ON metering.receipts FOR INSERT TO bproject_app WITH CHECK (
    actor_user_id = current_setting('bproject.user_id', true) AND
    membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])
  );
  -- An owner must still pass P1 and P2 visibility. P2 additionally enforces
  -- the caller's current generation on the underlying card.
  CREATE POLICY effect_access ON metering.effects TO bproject_app USING (
    coordination.generation(company_id, ARRAY['owner','admin','member','operator']) IS NOT NULL AND EXISTS (
      SELECT FROM coordination.cards c WHERE c.company_id = effects.company_id AND c.issue_id = effects.issue_id
        AND c.version = effects.card_version AND c.executor_user_id = effects.user_id
        AND c.generations ->> c.executor_user_id = effects.generation::text
        AND (current_setting('bproject.user_id', true) IN (c.executor_user_id, c.spec->>'reviewerUserId')
          OR coordination.generation(c.company_id, ARRAY['owner']) IS NOT NULL)
    )
  );
END
$roles$;
--> statement-breakpoint
CREATE FUNCTION metering.current_term(tenant uuid) RETURNS metering.subscriptions
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  SELECT * FROM metering.subscriptions WHERE company_id = tenant AND valid_from <= clock_timestamp()
  ORDER BY version DESC LIMIT 1
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.count_seats(tenant uuid) RETURNS TABLE(member_count integer, agent_count integer)
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  SELECT (SELECT count(*)::integer FROM public.company_memberships m JOIN public."user" u ON u.id = m.principal_id
          WHERE m.company_id = tenant AND m.principal_type = 'user' AND m.status = 'active' AND u.id <> 'local-board'),
         (SELECT count(*)::integer FROM public.agents a WHERE a.company_id = tenant
          AND a.status NOT IN ('paused','terminated','pending_approval'))
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.seats(tenant uuid) RETURNS TABLE(member_count integer, agent_count integer)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT * FROM metering.count_seats(tenant)
  WHERE coordination.generation(tenant) IS NOT NULL OR
    (session_user = 'bproject_migrator' AND tenant::text = current_setting('bproject.company_id', true))
$f$;
--> statement-breakpoint
-- The native activation (including reactivation) is the race boundary.
-- Seat removal, emergency revocation and automatic budget pauses always work.
-- All activations and subscription changes write the same first version,
-- even across a scheduled change of term. A stale REPEATABLE READ writer
-- then fails serialization instead of using old counts or old limits.
CREATE FUNCTION metering.guard_seats() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  s metering.subscriptions;
  seats record;
BEGIN
  IF TG_TABLE_NAME = 'agents' THEN
    IF NEW.status IN ('paused','terminated','pending_approval') THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND NEW.company_id = OLD.company_id
      AND OLD.status NOT IN ('paused','terminated','pending_approval') THEN RETURN NEW; END IF;
  ELSE
    IF NEW.principal_type <> 'user' OR NEW.status <> 'active' OR NEW.principal_id = 'local-board' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND (NEW.company_id, NEW.principal_type, NEW.principal_id, NEW.status)
      = (OLD.company_id, OLD.principal_type, OLD.principal_id, OLD.status) THEN RETURN NEW; END IF;
  END IF;
  IF NOT EXISTS (SELECT FROM metering.subscriptions WHERE company_id = NEW.company_id AND version = 1) THEN
    -- The first subscription has no predecessor to lock. Pair with the
    -- single company tuple change in verify_terms, then probe again under
    -- READ COMMITTED. No contract is required for initial manual setup.
    PERFORM FROM public.companies WHERE id = NEW.company_id FOR SHARE;
  END IF;
  UPDATE metering.subscriptions SET id = id WHERE company_id = NEW.company_id AND version = 1;
  IF NOT FOUND THEN RETURN NEW; END IF;
  s := metering.current_term(NEW.company_id);
  IF s.id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'company_memberships' THEN
    IF NOT EXISTS (SELECT FROM public."user" u WHERE u.id = NEW.principal_id) THEN
      RAISE EXCEPTION 'Unknown subscription member' USING ERRCODE = '23514', CONSTRAINT = 'execution_seat_limit';
    END IF;
  END IF;
  SELECT * INTO seats FROM metering.count_seats(NEW.company_id);
  IF NOT s.enabled OR s.expires_at <= clock_timestamp() OR seats.member_count > s.member_limit
    OR seats.agent_count > s.agent_limit THEN
    RAISE EXCEPTION 'Subscription activation limit reached' USING ERRCODE = '23514', CONSTRAINT = 'execution_seat_limit';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER execution_member_limit AFTER INSERT OR UPDATE OF company_id, principal_type, principal_id, status
  ON public.company_memberships FOR EACH ROW EXECUTE FUNCTION metering.guard_seats();
--> statement-breakpoint
CREATE TRIGGER execution_agent_limit AFTER INSERT OR UPDATE OF company_id, status
  ON public.agents FOR EACH ROW EXECUTE FUNCTION metering.guard_seats();
--> statement-breakpoint
-- Only the isolated, explicitly scoped operator may register commercial facts.
CREATE FUNCTION metering.verify_operation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF (current_user = 'bproject_migrator' AND session_user = current_user
    AND NEW.company_id::text = current_setting('bproject.company_id', true)
    AND NEW.details @> '{"schemaVersion":1,"purpose":"card_risk"}'::jsonb
    AND NEW.details->>'ownerApprovalHash' ~ '^[0-9a-f]{64}$'
    AND NEW.details->>'approvedHash' ~ '^[0-9a-f]{64}$'
    AND NEW.details->>'source' = CASE NEW.kind WHEN 'subscribe' THEN 'contract' WHEN 'grant' THEN 'entitlement'
      WHEN 'rate' THEN 'tariff' WHEN 'reverse' THEN 'correction' WHEN 'bill' THEN 'provider_invoice' END
    AND (NEW.details->>'issuedAt')::timestamptz <= clock_timestamp()
    AND (NEW.details->>'expiresAt')::timestamptz > clock_timestamp()
    AND EXISTS (SELECT FROM public.instance_user_roles r JOIN public."user" u ON u.id = r.user_id
      WHERE r.role = 'instance_admin' AND r.user_id = NEW.issuer_user_id AND r.user_id <> 'local-board')
    AND NOT EXISTS (SELECT FROM public.company_memberships m WHERE m.company_id = NEW.company_id
      AND m.principal_type = 'user' AND m.principal_id = NEW.issuer_user_id AND m.status = 'active')
    AND EXISTS (SELECT FROM public.company_memberships m JOIN public."user" u ON u.id = m.principal_id
      WHERE m.company_id = NEW.company_id AND m.principal_type = 'user' AND m.principal_id = NEW.owner_user_id
        AND m.status = 'active' AND m.membership_role = 'owner' AND u.id <> 'local-board')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Unverified commercial operation' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER operation_authority BEFORE INSERT ON metering.operations FOR EACH ROW EXECUTE FUNCTION metering.verify_operation();
--> statement-breakpoint
CREATE FUNCTION metering.immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'subscriptions' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Immutable metering history' USING ERRCODE = '23514';
END
$f$;
--> statement-breakpoint
DO $triggers$
DECLARE
  rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['subscriptions','rates','operations','ledger','receipts','wallets'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON metering.%I
      FOR EACH ROW EXECUTE FUNCTION metering.immutable()', rel);
  END LOOP;
END
$triggers$;
--> statement-breakpoint
-- Use div with numeric intermediates. Numeric division followed by ceil
-- can lose the fractional remainder for a sufficiently large numerator.
CREATE FUNCTION metering.price(p jsonb, incoming integer, outgoing integer) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $f$
  SELECT div(incoming::numeric * (p->>'inputUnitsPerMillion')::numeric
    + outgoing::numeric * (p->>'outputUnitsPerMillion')::numeric + 999999, 1000000)::bigint
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.verify_terms() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  op metering.operations;
  prior integer;
  started_at timestamptz;
  terms jsonb;
  bucket text;
BEGIN
  -- The operator already holds the company and policy locks. Serialize with
  -- returns and expiry too, before deciding whether a schedule is still future.
  PERFORM FROM public.companies WHERE id = NEW.company_id FOR NO KEY UPDATE;
  IF TG_TABLE_NAME = 'subscriptions' THEN
    UPDATE metering.subscriptions SET id = id WHERE company_id = NEW.company_id AND version = 1;
    IF NOT FOUND THEN
      -- As with P2's first card binding, create one new tuple so a snapshot
      -- predating enrollment cannot miss it. Change no company fields and
      -- never replay a native membership, agent or budget mutation.
      UPDATE public.companies c SET created_at = c.created_at WHERE c.id = NEW.company_id;
    END IF;
    PERFORM FROM metering.wallets WHERE company_id = NEW.company_id FOR UPDATE;
  END IF;
  NEW.created_at := clock_timestamp();
  SELECT * INTO STRICT op FROM metering.operations WHERE company_id = NEW.company_id AND id = NEW.operation_id;
  IF (current_user = 'bproject_migrator' AND current_user = session_user
    AND op.company_id::text = current_setting('bproject.company_id', true)
    AND (op.details->>'expiresAt')::timestamptz > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Missing operator approval' USING ERRCODE = '42501';
  END IF;
  terms := op.details->(CASE WHEN TG_TABLE_NAME = 'subscriptions' THEN 'subscription' ELSE 'rate' END);
  IF (NEW.id = op.id AND NEW.version = (terms->>'version')::integer
    AND NEW.valid_from = (terms->>'validFrom')::timestamptz AND NEW.expires_at = (terms->>'expiresAt')::timestamptz)
    IS NOT TRUE THEN RAISE EXCEPTION 'Invalid commercial version' USING ERRCODE = '23514'; END IF;
  -- A later version may replace a future schedule, even at the same instant.
  -- Never let it rewrite a start that has already passed, including a stop.
  IF TG_TABLE_NAME = 'subscriptions' THEN
    SELECT coalesce(max(version),0), max(valid_from) FILTER (WHERE valid_from <= NEW.created_at)
      INTO prior, started_at FROM metering.subscriptions WHERE company_id = NEW.company_id;
  ELSE
    SELECT coalesce(max(version),0), max(valid_from) FILTER (WHERE valid_from <= NEW.created_at)
      INTO prior, started_at FROM metering.rates WHERE company_id = NEW.company_id;
  END IF;
  IF NEW.version <> prior+1 OR NEW.valid_from <= started_at OR NEW.expires_at <= NEW.created_at
    OR (prior = 0 AND NOT NEW.enabled) THEN
    RAISE EXCEPTION 'Invalid commercial timeline' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'subscriptions' THEN
    IF (op.kind = 'subscribe' AND NEW.risk_limit_cents > 0 AND NEW.plan = terms->>'plan'
      AND jsonb_array_length(NEW.terms->'fees') > 0 AND NEW.terms - 'departmentGenerationByUserId' = terms->'terms'
      AND NEW.department_by_user_id = op.details->'subscription'->'departmentByUserId'
      AND NEW.member_limit = (op.details->'subscription'->>'memberLimit')::integer
      AND NEW.agent_limit = (op.details->'subscription'->>'agentLimit')::integer
      AND NEW.risk_limit_cents = (op.details->'subscription'->>'riskLimitCents')::numeric
      AND NEW.period_key = op.details->'subscription'->>'periodKey'
      AND NEW.enabled = (op.details->'subscription'->>'enabled')::boolean) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid subscription' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (op.kind = 'rate' AND NEW.pricing = terms->'pricing'
      AND NEW.recipient = terms->>'recipient' AND NEW.processing_location = terms->>'processingLocation'
      AND NEW.reconciliation_seconds = (terms->>'reconciliationSeconds')::integer
      AND NEW.max_cost_cents = (op.details->'rate'->>'maxCostCents')::numeric
      AND NEW.model = op.details->'rate'->>'model' AND NEW.provider = op.details->'rate'->>'provider'
      AND NEW.connection_id = (op.details->'rate'->>'connectionId')::uuid
      AND NEW.grant_id = (op.details->'rate'->>'grantId')::uuid
      AND NEW.enabled = (op.details->'rate'->>'enabled')::boolean
      AND (NEW.pricing->>'estimatedInputTokens')::integer BETWEEN 1 AND (NEW.pricing->>'maxInputTokens')::integer
      AND (NEW.pricing->>'estimatedOutputTokens')::integer BETWEEN 1 AND (NEW.pricing->>'maxOutputTokens')::integer
      AND metering.price(NEW.pricing,(NEW.pricing->>'maxInputTokens')::integer,
        (NEW.pricing->>'maxOutputTokens')::integer) > 0) IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid tariff' USING ERRCODE = '23514';
    END IF;
    FOREACH bucket IN ARRAY ARRAY['inputUnitsPerMillion','outputUnitsPerMillion'] LOOP
      IF (jsonb_typeof(NEW.pricing->bucket) = 'string' AND NEW.pricing->>bucket ~ '^[1-9][0-9]{0,18}$'
          AND (NEW.pricing->>bucket)::bigint > 0) IS NOT TRUE THEN
        RAISE EXCEPTION 'Missing tariff bucket' USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER authorize_terms BEFORE INSERT ON metering.subscriptions FOR EACH ROW EXECUTE FUNCTION metering.verify_terms();
--> statement-breakpoint
CREATE TRIGGER authorize_rate BEFORE INSERT ON metering.rates FOR EACH ROW EXECUTE FUNCTION metering.verify_terms();
--> statement-breakpoint
-- Compute a deadline, not a balance. Only a replacement recorded before
-- the scheduled cancellation can displace it. Once reached, that deadline
-- survives every renewal. Readers compare with their statement snapshot;
-- writers compare with the wall clock after waiting for all funds locks.
CREATE FUNCTION metering.batch_expiry(b metering.batches) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT least(b.expires_at, min(s.valid_from))
  FROM metering.subscriptions s JOIN metering.subscriptions issued
    ON issued.company_id = s.company_id AND issued.id = b.subscription_id
  WHERE b.cancellation_policy = 'forfeit_on_cancel' AND s.company_id = b.company_id AND NOT s.enabled
    AND s.version > issued.version
    AND NOT EXISTS (SELECT FROM metering.subscriptions newer WHERE newer.company_id = s.company_id
      AND newer.version > s.version AND newer.created_at < s.valid_from AND newer.valid_from <= s.valid_from)
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.grant_batch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  s metering.subscriptions;
  proof jsonb;
BEGIN
  PERFORM FROM metering.wallets WHERE company_id = NEW.company_id FOR UPDATE;
  s := metering.current_term(NEW.company_id);
  SELECT details->'grant' INTO proof FROM metering.operations WHERE company_id = NEW.company_id
    AND id = NEW.operation_id AND kind = 'grant' AND (details->>'expiresAt')::timestamptz > clock_timestamp();
  IF (current_user = 'bproject_migrator' AND current_user = session_user
    AND NEW.company_id::text = current_setting('bproject.company_id', true)
    AND s.enabled AND s.id = NEW.subscription_id AND s.period_key = NEW.period_key
    AND s.expires_at > clock_timestamp() AND NEW.valid_from <= clock_timestamp() AND NEW.expires_at > clock_timestamp()
    AND NEW.issued_units = NEW.available_units AND NEW.expires_at <= s.expires_at
    AND proof->>'entitlementKey' = NEW.entitlement_key AND proof->>'periodKey' = NEW.period_key
    AND proof->>'subscriptionId' = s.id::text AND proof->>'issuedUnits' = NEW.issued_units::text
    AND proof->>'source' = NEW.source AND proof->>'cancellationPolicy' = NEW.cancellation_policy
    AND (proof->>'validFrom')::timestamptz = NEW.valid_from AND (proof->>'expiresAt')::timestamptz = NEW.expires_at
    AND s.terms->'grants' @> jsonb_build_array(proof - ARRAY['periodKey','subscriptionId'])
    AND (SELECT sum(issued_units) FROM metering.batches WHERE company_id = NEW.company_id) <= 9223372036854775807
  ) IS NOT TRUE THEN RAISE EXCEPTION 'Invalid credit entitlement' USING ERRCODE = '42501'; END IF;
  INSERT INTO metering.ledger(company_id,batch_id,business_key,kind,operation_id,units)
    VALUES(NEW.company_id,NEW.id,NEW.operation_id::text,'grant',NEW.operation_id,NEW.issued_units);
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER grant_batch AFTER INSERT ON metering.batches FOR EACH ROW EXECUTE FUNCTION metering.grant_batch();
--> statement-breakpoint
CREATE FUNCTION metering.lock_wallet(tenant uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF coordination.generation(tenant, ARRAY['owner']) IS NULL THEN
    RAISE EXCEPTION 'Owner required' USING ERRCODE = '42501';
  END IF;
  PERFORM FROM metering.wallets WHERE company_id = tenant FOR UPDATE;
END
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.guard_budget() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  s metering.subscriptions;
  target jsonb;
  seats record;
BEGIN
  s := metering.current_term(NEW.company_id);
  IF coordination.generation(NEW.company_id, ARRAY['owner']) IS NULL OR s.id IS NULL
    OR NOT s.enabled OR s.expires_at <= clock_timestamp() OR NEW.version <> (CASE WHEN TG_OP = 'INSERT' THEN 1 ELSE OLD.version+1 END) THEN
    RAISE EXCEPTION 'Invalid budget authority' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO seats FROM metering.count_seats(NEW.company_id);
  IF (seats.member_count > s.member_limit OR seats.agent_count > s.agent_limit)
    AND NEW.limit_units > (CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.limit_units END) THEN
    RAISE EXCEPTION 'Subscription activation limit reached' USING ERRCODE = '23514', CONSTRAINT = 'execution_seat_limit';
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM metering.lock_wallet(NEW.company_id);
    target := jsonb_build_array(jsonb_build_object('scope', NEW.scope, 'scopeId', NEW.scope_id));
    SELECT coalesce(sum(max_units) FILTER (WHERE settlement = 'held'),0), coalesce(sum(charged_units),0)
      INTO NEW.held_units, NEW.spent_units FROM metering.effects
      WHERE company_id = NEW.company_id AND budget_scopes @> target;
  END IF;
  RETURN NEW;
END
$f$;
--> statement-breakpoint
CREATE TRIGGER guard_budget BEFORE INSERT OR UPDATE OF limit_units, receipt_id, version, updated_at ON metering.budgets
  FOR EACH ROW EXECUTE FUNCTION metering.guard_budget();
--> statement-breakpoint
-- Owners only approve the frozen request. No board actor can produce a
-- candidate, change the payload, settle credits or alter an approval in place.
CREATE FUNCTION metering.guard_effect() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  actor text := current_setting('bproject.user_id', true);
  generation uuid;
  allowed text[];
BEGIN
  IF current_user = 'bproject_migrator' THEN RETURN NEW; END IF;
  generation := coordination.generation(NEW.company_id, ARRAY['owner','admin','member','operator']);
  IF generation IS NULL THEN RAISE EXCEPTION 'Active member required' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF (NEW.version = 1 AND NEW.user_id = actor AND NEW.generation = generation AND NEW.status = 'requested'
      AND NEW.expires_at > clock_timestamp() AND NEW.expires_at <= clock_timestamp() + interval '15 minutes'
      AND NEW.expires_at = (NEW.preview->>'expiresAt')::timestamptz AND NEW.preview->>'purpose' = 'card_risk'
      AND NEW.preview->>'digest' ~ '^[0-9a-f]{64}$' AND NEW.input_tokens IS NULL AND NEW.output_tokens IS NULL
      AND NEW.preview->>'maxUnits' = NEW.max_units::text AND NEW.preview->>'estimatedUnits' = NEW.estimated_units::text
    ) IS TRUE THEN RETURN NEW; END IF;
  ELSIF NEW.version = OLD.version+1 THEN
    IF OLD.status IN ('requested','approved') AND (NEW.status = 'cancelled'
      OR (NEW.status = 'expired' AND OLD.expires_at <= clock_timestamp())) THEN
      allowed := ARRAY['status'];
    ELSIF OLD.status = 'requested' AND NEW.status = 'approved' AND OLD.expires_at > clock_timestamp()
      AND actor = NEW.approver_user_id AND coordination.generation(NEW.company_id, ARRAY['owner']) = NEW.approver_generation THEN
      allowed := ARRAY['status','approver_user_id','approver_generation','approver_revision','approved_at','approval_receipt_id'];
    ELSIF OLD.status = 'approved' AND actor = OLD.user_id AND generation = OLD.generation AND OLD.expires_at > clock_timestamp() THEN
      IF OLD.consume_receipt_id IS NULL AND NEW.consume_receipt_id IS NOT NULL AND NEW.status = 'approved' THEN
        allowed := ARRAY['consume_receipt_id'];
      ELSIF OLD.consume_receipt_id IS NOT NULL AND NEW.status = 'running' AND NEW.consumed_at IS NOT NULL
        AND NEW.reconcile_by = NEW.consumed_at + make_interval(secs => (OLD.preview->>'reconciliationSeconds')::integer) THEN
        allowed := ARRAY['status','invocation_id','consumed_at','reconcile_by','settlement'];
      END IF;
    ELSIF OLD.status = 'succeeded' AND OLD.decision IS NULL AND NEW.decision IS NOT NULL AND NEW.reviewer_user_id = actor THEN
      allowed := ARRAY['reviewer_user_id','decision','reviewed_at','review_receipt_id'];
    END IF;
    IF allowed IS NOT NULL AND (to_jsonb(NEW) - allowed - ARRAY['version','updated_at'])
      = (to_jsonb(OLD) - allowed - ARRAY['version','updated_at']) THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Invalid suggestion transition' USING ERRCODE = '42501';
END
$f$;
--> statement-breakpoint
CREATE TRIGGER guard_effect BEFORE INSERT OR UPDATE ON metering.effects FOR EACH ROW EXECUTE FUNCTION metering.guard_effect();
--> statement-breakpoint
-- These constraints run after the command writes its receipt. A change of
-- company, effect, version, actor or action invalidates the association.
CREATE FUNCTION metering.verify_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  key uuid;
  verb text;
  actor text;
  member_generation uuid;
  issue uuid;
BEGIN
  IF TG_TABLE_NAME = 'budgets' THEN
    key := NEW.receipt_id;
    verb := 'setBudget';
    actor := current_setting('bproject.user_id', true);
    member_generation := coordination.generation(NEW.company_id, ARRAY['owner']);
  ELSE
    issue := NEW.issue_id;
    IF TG_OP = 'INSERT' THEN
      key := NEW.receipt_id;
      verb := 'authorize';
      actor := NEW.user_id;
      member_generation := NEW.generation;
    ELSIF NEW.approval_receipt_id IS DISTINCT FROM OLD.approval_receipt_id THEN
      key := NEW.approval_receipt_id;
      verb := 'approve';
      actor := NEW.approver_user_id;
      member_generation := NEW.approver_generation;
    ELSIF NEW.consume_receipt_id IS DISTINCT FROM OLD.consume_receipt_id THEN
      key := NEW.consume_receipt_id;
      verb := 'execute';
      actor := NEW.user_id;
      member_generation := NEW.generation;
    ELSIF NEW.review_receipt_id IS DISTINCT FROM OLD.review_receipt_id THEN
      key := NEW.review_receipt_id;
      verb := 'review';
      actor := NEW.reviewer_user_id;
      member_generation := coordination.generation(NEW.company_id);
    ELSIF NEW.invocation_id IS DISTINCT FROM OLD.invocation_id THEN
      IF NEW.expires_at <= clock_timestamp() OR
        (SELECT sum(a.held_units) FROM metering.allocations a
          WHERE a.company_id = NEW.company_id AND a.effect_id = NEW.id) IS DISTINCT FROM NEW.max_units THEN
        RAISE EXCEPTION 'Missing or expired reservation' USING ERRCODE = '23514';
      END IF;
      RETURN NULL;
    ELSE RETURN NULL;
    END IF;
  END IF;
  IF NOT EXISTS (SELECT FROM metering.receipts r WHERE r.company_id = NEW.company_id AND r.id = key
    AND r.actor_user_id = actor AND r.membership_generation = member_generation AND r.action = verb
    AND r.target_id = NEW.id AND r.version = NEW.version AND r.issue_id IS NOT DISTINCT FROM issue) THEN
    RAISE EXCEPTION 'Mismatched command receipt' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER effect_receipt AFTER INSERT OR UPDATE ON metering.effects
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION metering.verify_receipt();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER budget_receipt AFTER INSERT OR UPDATE OF receipt_id, version ON metering.budgets
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION metering.verify_receipt();
--> statement-breakpoint
-- Derive the same group and dimensions as budget-scopes.ts. No fallback
-- root for a cycle, no use of a member's stale department mapping.
CREATE FUNCTION metering.scopes(tenant uuid, issue uuid, term metering.subscriptions) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  WITH RECURSIVE tree AS (
    SELECT i.id, i.parent_id FROM public.issues i WHERE i.company_id = tenant AND i.id = issue
    UNION
    SELECT p.id, p.parent_id FROM tree t JOIN public.issues p ON p.company_id = tenant AND p.id = t.parent_id
  ), card AS (
    SELECT c.goal_id, m.id, m.membership_role, i.project_id, root.id AS root,
      term.department_by_user_id->>(c.spec->>'ownerUserId') AS initiator,
      term.department_by_user_id->>c.executor_user_id AS executor
    FROM coordination.cards c JOIN public.issues i ON i.company_id = c.company_id AND i.id = c.issue_id
    JOIN public.company_memberships m ON m.company_id = c.company_id AND m.principal_type = 'user'
      AND m.status = 'active' AND m.principal_id = c.executor_user_id
    JOIN public.company_memberships o ON o.company_id = c.company_id AND o.principal_type = 'user'
      AND o.status = 'active' AND o.principal_id = c.spec->>'ownerUserId'
    JOIN tree root ON root.parent_id IS NULL
    WHERE c.company_id = tenant AND c.issue_id = issue AND term.company_id = tenant
      AND c.generations->>m.principal_id = m.quote_access_generation::text
      AND c.generations->>o.principal_id = o.quote_access_generation::text
      AND term.terms->'departmentGenerationByUserId'->>m.principal_id = m.quote_access_generation::text
      AND term.terms->'departmentGenerationByUserId'->>o.principal_id = o.quote_access_generation::text
  )
  SELECT jsonb_agg(jsonb_build_object('scope',kind,'scopeId',target) ORDER BY kind COLLATE "C", target COLLATE "C")
  FROM (SELECT DISTINCT kind,target FROM card, LATERAL (VALUES
    ('company',tenant::text), ('group',card.root::text), ('goal',card.goal_id::text), ('task',issue::text),
    ('member',card.id::text), ('role',card.membership_role), ('department',card.initiator),
    ('department',card.executor), ('department',card.project_id::text)) v(kind,target)) dimensions
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.capacity_check(tenant uuid, scopes jsonb, units bigint, risk numeric, admission uuid) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  s metering.subscriptions;
  seats record;
  task uuid;
  committed numeric;
BEGIN
  s := metering.current_term(tenant);
  IF s.id IS NULL OR NOT s.enabled OR s.expires_at <= clock_timestamp() THEN RETURN 'subscription'; END IF;
  SELECT * INTO seats FROM metering.count_seats(tenant);
  IF seats.member_count > s.member_limit OR seats.agent_count > s.agent_limit THEN RETURN 'subscription'; END IF;
  SELECT (x->>'scopeId')::uuid INTO task FROM jsonb_array_elements(scopes) x WHERE x->>'scope' = 'task' LIMIT 1;
  IF task IS NULL OR units IS NULL OR units <= 0 OR coordination.visible_issue(tenant, task) IS NOT TRUE
    OR NOT EXISTS (SELECT FROM coordination.cards c WHERE c.company_id = tenant AND c.issue_id = task
      AND (c.executor_user_id = current_setting('bproject.user_id', true)
        OR c.spec->>'reviewerUserId' = current_setting('bproject.user_id', true)
        OR coordination.generation(tenant, ARRAY['owner']) IS NOT NULL))
    OR scopes IS DISTINCT FROM metering.scopes(tenant, task, s) THEN RETURN 'budget'; END IF;
  IF EXISTS (SELECT FROM metering.effects e WHERE e.company_id = tenant AND e.issue_id = task
    AND e.settlement = 'held' AND e.id IS DISTINCT FROM admission) THEN RETURN 'unknown'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(scopes) x LEFT JOIN metering.budgets b
      ON b.company_id = tenant AND b.scope = x->>'scope' AND b.scope_id = x->>'scopeId'
    WHERE (b.id IS NULL AND x->>'scope' IN ('company','group','task'))
      OR b.limit_units - b.spent_units - b.held_units < units) THEN RETURN 'budget'; END IF;
  -- Risk is native USD cents. Never exchange it for customer credits. Unknown
  -- costs keep their worst-case exposure, including after a credit release.
  SELECT coalesce(sum(CASE WHEN d.error_code = 'not_dispatched' THEN 0
    WHEN c.cost_status IN ('reported','estimated') THEN c.cost_cents
    ELSE e.max_cost_cents END),0) INTO committed
    FROM metering.effects e JOIN metering.subscriptions previous
      ON previous.company_id = tenant AND previous.id = e.subscription_id
    JOIN public.decision_invocations d ON d.id = e.invocation_id AND d.company_id = tenant
    LEFT JOIN public.cost_events c ON c.company_id = tenant AND c.id = d.cost_event_id
    WHERE e.company_id = tenant AND e.id IS DISTINCT FROM admission
      AND (previous.period_key = s.period_key OR e.settlement = 'held');
  IF risk IS NULL OR risk <= 0 OR committed + risk > s.risk_limit_cents THEN RETURN 'risk'; END IF;
  IF (SELECT coalesce(sum(b.available_units),0) FROM metering.batches b WHERE b.company_id = tenant
      AND b.purpose = 'card_risk' AND b.valid_from <= clock_timestamp() AND metering.batch_expiry(b) > clock_timestamp()) < units
    THEN RETURN 'wallet'; END IF;
  RETURN 'ok';
END
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.capacity(tenant uuid, scopes jsonb, units bigint, risk numeric) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF coordination.generation(tenant, ARRAY['owner','admin','member','operator']) IS NULL THEN
    RAISE EXCEPTION 'Active member required' USING ERRCODE = '42501';
  END IF;
  RETURN metering.capacity_check(tenant, scopes, units, risk, NULL);
END
$f$;
--> statement-breakpoint
-- Native company, policy and invocation locks are held by the service.
-- All credit transitions use the same order, never SKIP LOCKED.
CREATE FUNCTION metering.lock_funds(tenant uuid, scopes jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  PERFORM FROM metering.wallets WHERE company_id = tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'No wallet' USING ERRCODE = '23514'; END IF;
  PERFORM FROM metering.budgets b WHERE b.company_id = tenant
    AND scopes @> jsonb_build_array(jsonb_build_object('scope',b.scope,'scopeId',b.scope_id))
    ORDER BY b.scope COLLATE "C", b.scope_id COLLATE "C", b.id FOR UPDATE;
  PERFORM FROM metering.batches b WHERE b.company_id = tenant ORDER BY metering.batch_expiry(b), b.id FOR UPDATE;
END
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.expire_free(tenant uuid) RETURNS void
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  WITH expired AS (
    UPDATE metering.batches b SET available_units = 0, expired_units = b.expired_units + b.available_units
      FROM metering.ledger l WHERE b.company_id = tenant AND b.available_units > 0
        AND metering.batch_expiry(b) <= clock_timestamp() AND l.company_id = tenant AND l.batch_id = b.id AND l.kind = 'grant'
      RETURNING b.id, l.id AS original, b.expired_units
  )
  INSERT INTO metering.ledger(company_id,batch_id,business_key,kind,original_id,units)
    SELECT tenant, e.id, e.original::text, 'expire', e.original, e.expired_units -
      coalesce((SELECT sum(l.units) FROM metering.ledger l WHERE l.company_id = tenant AND l.batch_id = e.id AND l.kind = 'expire'),0)
    FROM expired e
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.expire(tenant uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF (coordination.generation(tenant, ARRAY['owner']) IS NOT NULL OR
    (session_user = 'bproject_migrator' AND tenant::text = current_setting('bproject.company_id', true))) IS NOT TRUE THEN
    RAISE EXCEPTION 'Expiry access denied' USING ERRCODE = '42501';
  END IF;
  PERFORM metering.lock_funds(tenant,'[]');
  PERFORM metering.expire_free(tenant);
END
$f$;
--> statement-breakpoint
-- Recheck both personal session revisions without exposing a session id
-- or saving one in the customer ledger. This mirrors P2 viewerRevision.
CREATE FUNCTION metering.valid_signer(tenant uuid, issue uuid, principal text, generation uuid,
  revision text, payer boolean) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  SELECT coordination.issue_visible_to(tenant, issue, principal, generation) AND EXISTS (
    SELECT FROM public.company_memberships m JOIN public."session" s ON s.user_id = m.principal_id
    WHERE m.company_id = tenant AND m.principal_id = principal AND m.principal_type = 'user' AND m.status = 'active'
      AND m.membership_role IN ('owner','member','operator','admin') AND (NOT payer OR m.membership_role = 'owner')
      AND m.quote_access_generation = generation AND s.expires_at > clock_timestamp()
      AND (payer OR s.id = current_setting('bproject.session_id', true))
      AND encode(sha256(convert_to('["coordination",' || to_json(tenant)::text || ',' || to_json(principal)::text ||
        ',' || to_json(s.id)::text || ',' || to_json(generation)::text || ']', 'UTF8')), 'hex') = revision
  )
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.valid_grant(e metering.effects) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $f$
  SELECT e.user_id = current_setting('bproject.user_id', true)
    AND metering.valid_signer(e.company_id,e.issue_id,e.user_id,e.generation,e.actor_revision,false)
    AND metering.valid_signer(e.company_id,e.issue_id,e.approver_user_id,e.approver_generation,e.approver_revision,true)
    AND e.expires_at > clock_timestamp() AND EXISTS (
      SELECT FROM coordination.cards c
      JOIN public.issues i ON i.company_id = c.company_id AND i.id = c.issue_id
      JOIN public.goals g ON g.company_id = c.company_id AND g.id = c.goal_id
      JOIN metering.subscriptions s ON s.company_id = c.company_id AND s.id = e.subscription_id
      JOIN metering.rates r ON r.company_id = c.company_id AND r.id = e.rate_id
      WHERE c.company_id = e.company_id AND c.issue_id = e.issue_id AND c.version = e.card_version
        AND c.executor_user_id = e.user_id AND c.generations->>e.user_id = e.generation::text
        AND c.status IN ('assigned','active','waiting','submitted') AND c.completed_at IS NULL
        AND g.status IN ('active','planned') AND (i.goal_id IS NULL OR i.goal_id = c.goal_id)
        AND i.status IN ('backlog','todo','in_progress','in_review','blocked')
        AND i.project_id = e.cost_department_id AND e.preview->'input'->>'status' = c.status
        AND e.preview->'input'->>'followUpCount' = jsonb_array_length(c.follow_ups)::text
        AND e.preview->'input'->>'inputCount' = jsonb_array_length(c.spec->'inputs')::text
        AND s.department_by_user_id->>e.user_id = e.executor_department_id::text
        AND s.department_by_user_id->>(c.spec->>'ownerUserId') = e.initiator_department_id::text
        AND s.enabled AND s.expires_at > clock_timestamp() AND s.id = (metering.current_term(e.company_id)).id
        AND r.enabled AND r.valid_from <= clock_timestamp() AND r.expires_at > clock_timestamp()
        AND NOT EXISTS (SELECT FROM metering.rates newer WHERE newer.company_id = r.company_id
          AND newer.version > r.version AND newer.valid_from <= clock_timestamp())
        AND e.budget_scopes = metering.scopes(e.company_id, e.issue_id, s)
    )
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.hold(tenant uuid, effect uuid, invocation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  e metering.effects;
  r metering.rates;
  batch record;
  need bigint;
  take bigint;
BEGIN
  IF coordination.generation(tenant) IS NULL THEN RAISE EXCEPTION 'Missing grant' USING ERRCODE = '42501'; END IF;
  SELECT * INTO STRICT e FROM metering.effects WHERE company_id = tenant AND id = effect
    AND invocation_id = invocation AND status = 'running' AND settlement = 'held'
    AND user_id = current_setting('bproject.user_id', true) FOR UPDATE;
  SELECT * INTO STRICT r FROM metering.rates WHERE company_id = tenant AND valid_from <= clock_timestamp()
    ORDER BY version DESC LIMIT 1;
  IF NOT EXISTS (
    SELECT FROM public.decision_invocations d
    JOIN public.budget_reservations b ON b.company_id = d.company_id AND b.decision_invocation_id = d.id
    JOIN public.company_decision_models cfg ON cfg.company_id = d.company_id AND cfg.enabled
    WHERE d.id = invocation AND d.company_id = tenant AND d.feature = 'execution.card_risk'
      AND d.actor_type = 'system' AND d.actor_id = 'paperclip-decisions' AND d.issue_id IS NULL
      AND d.responsible_user_id IS NULL AND d.status = 'running' AND d.project_id = e.cost_department_id
      AND b.state = 'held' AND b.amount_cents >= e.max_cost_cents AND b.project_id = d.project_id
      AND (d.connection_id,d.grant_id,d.provider,d.model) = (r.connection_id,r.grant_id,r.provider,r.model)
      AND (cfg.connection_id,cfg.grant_id,cfg.provider,cfg.model) = (r.connection_id,r.grant_id,r.provider,r.model)
  ) OR EXISTS (SELECT FROM metering.allocations WHERE company_id = tenant AND effect_id = e.id) THEN
    RAISE EXCEPTION 'Missing or duplicate native reservation' USING ERRCODE = '23514';
  END IF;
  PERFORM metering.lock_funds(tenant,e.budget_scopes);
  IF (metering.valid_grant(e) AND r.enabled AND r.id = e.rate_id AND r.expires_at >= e.expires_at
    AND e.preview @> jsonb_build_object('provider',r.provider,'model',r.model,'recipient',r.recipient,
      'processingLocation',r.processing_location,'reconciliationSeconds',r.reconciliation_seconds,'rateVersion',r.version)
    AND e.max_cost_cents = r.max_cost_cents AND e.max_units = metering.price(r.pricing,
      (r.pricing->>'maxInputTokens')::integer,(r.pricing->>'maxOutputTokens')::integer)
    AND e.estimated_units = metering.price(r.pricing,
      (r.pricing->>'estimatedInputTokens')::integer,(r.pricing->>'estimatedOutputTokens')::integer)
    AND metering.capacity_check(tenant,e.budget_scopes,e.max_units,e.max_cost_cents,e.id) = 'ok'
  ) IS NOT TRUE THEN RAISE EXCEPTION 'Invalid reservation' USING ERRCODE = '23514'; END IF;
  PERFORM metering.expire_free(tenant);
  UPDATE metering.budgets b SET held_units = held_units + e.max_units WHERE b.company_id = tenant
    AND e.budget_scopes @> jsonb_build_array(jsonb_build_object('scope',b.scope,'scopeId',b.scope_id));
  need := e.max_units;
  FOR batch IN SELECT b.*, l.id AS original FROM metering.batches b JOIN metering.ledger l
      ON l.company_id = b.company_id AND l.batch_id = b.id AND l.kind = 'grant'
    WHERE b.company_id = tenant AND b.purpose = 'card_risk' AND b.available_units > 0
      AND b.valid_from <= clock_timestamp() AND metering.batch_expiry(b) > clock_timestamp()
    ORDER BY metering.batch_expiry(b),b.id
  LOOP
    take := least(need,batch.available_units);
    UPDATE metering.batches SET available_units = available_units - take, held_units = held_units + take
      WHERE company_id = tenant AND id = batch.id;
    INSERT INTO metering.allocations(company_id,effect_id,batch_id,held_units) VALUES(tenant,e.id,batch.id,take);
    INSERT INTO metering.ledger(company_id,batch_id,business_key,kind,units,effect_id,invocation_id,receipt_id,original_id)
      VALUES(tenant,batch.id,e.id::text,'hold',take,e.id,invocation,e.consume_receipt_id,batch.original);
    need := need - take;
    EXIT WHEN need = 0;
  END LOOP;
  IF need <> 0 THEN RAISE EXCEPTION 'Insufficient eligible credits' USING ERRCODE = '23514'; END IF;
END
$f$;
--> statement-breakpoint
-- This private helper handles both unused holds and refunds. Account for
-- the return even if it immediately expires. Never resurrect an expired lot.
CREATE FUNCTION metering.return_units(e metering.effects, batch uuid, original uuid, amount bigint, operation uuid)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  returned uuid;
  expired boolean;
BEGIN
  SELECT b.expired_units > 0 OR metering.batch_expiry(b) <= clock_timestamp() INTO STRICT expired FROM metering.batches b
    WHERE company_id = e.company_id AND id = batch;
  INSERT INTO metering.ledger(company_id,batch_id,business_key,kind,units,effect_id,invocation_id,receipt_id,original_id,operation_id)
    VALUES(e.company_id,batch,coalesce(operation,e.id)::text,CASE WHEN operation IS NULL THEN 'release' ELSE 'reverse' END,
      amount,e.id,e.invocation_id,e.consume_receipt_id,original,operation) RETURNING id INTO returned;
  IF expired THEN
    INSERT INTO metering.ledger(company_id,batch_id,business_key,kind,units,effect_id,invocation_id,receipt_id,original_id)
      VALUES(e.company_id,batch,returned::text,'expire',amount,e.id,e.invocation_id,e.consume_receipt_id,returned);
  END IF;
  UPDATE metering.batches SET
    held_units = held_units - CASE WHEN operation IS NULL THEN amount ELSE 0 END,
    spent_units = spent_units - CASE WHEN operation IS NOT NULL THEN amount ELSE 0 END,
    available_units = available_units + CASE WHEN expired THEN 0 ELSE amount END,
    expired_units = expired_units + CASE WHEN expired THEN amount ELSE 0 END
    WHERE company_id = e.company_id AND id = batch;
END
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.close_hold(e metering.effects, charge bigint, result jsonb, incoming integer, outgoing integer)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  a record;
  remaining bigint := charge;
  held bigint := 0;
  debit bigint;
BEGIN
  IF charge NOT BETWEEN 0 AND e.max_units OR e.settlement <> 'held' OR (charge > 0) <> (result IS NOT NULL) THEN
    RAISE EXCEPTION 'Invalid settlement' USING ERRCODE = '23514';
  END IF;
  UPDATE metering.budgets b SET held_units = held_units - e.max_units, spent_units = spent_units + charge
    WHERE b.company_id = e.company_id
      AND e.budget_scopes @> jsonb_build_array(jsonb_build_object('scope',b.scope,'scopeId',b.scope_id));
  FOR a IN SELECT b.id, l.id AS original, l.units FROM metering.ledger l JOIN metering.batches b
    ON b.company_id = l.company_id AND b.id = l.batch_id
    WHERE l.company_id = e.company_id AND l.effect_id = e.id AND l.kind = 'hold' ORDER BY metering.batch_expiry(b),b.id
  LOOP
    held := held + a.units;
    debit := least(remaining,a.units);
    remaining := remaining - debit;
    UPDATE metering.allocations SET spent_units = debit, released_units = a.units - debit
      WHERE company_id = e.company_id AND effect_id = e.id AND batch_id = a.id;
    IF debit > 0 THEN
      UPDATE metering.batches SET held_units = held_units - debit, spent_units = spent_units + debit
        WHERE company_id = e.company_id AND id = a.id;
      INSERT INTO metering.ledger(company_id,batch_id,business_key,kind,units,effect_id,invocation_id,receipt_id,original_id)
        VALUES(e.company_id,a.id,e.id::text,'settle',debit,e.id,e.invocation_id,e.consume_receipt_id,a.original);
    END IF;
    IF debit < a.units THEN PERFORM metering.return_units(e,a.id,a.original,a.units-debit,NULL); END IF;
  END LOOP;
  IF held <> e.max_units OR remaining <> 0 THEN RAISE EXCEPTION 'Allocation mismatch' USING ERRCODE = '23514'; END IF;
  UPDATE metering.effects SET status = CASE WHEN charge > 0 THEN 'succeeded' ELSE 'failed' END,
    settlement = CASE WHEN charge > 0 THEN 'settled' ELSE 'released' END, charged_units = charge,
    candidate = result, input_tokens = incoming, output_tokens = outgoing, version = version+1, updated_at = clock_timestamp()
    WHERE company_id = e.company_id AND id = e.id AND settlement = 'held';
  IF NOT FOUND THEN RAISE EXCEPTION 'Reservation closed' USING ERRCODE = '23514'; END IF;
END
$f$;
--> statement-breakpoint
-- Native accounting owns the outcome and usage. No parameters for price,
-- charge, success, failure, a free pass, or a customer-selected deadline.
-- The native service writes a provisional result in this transaction. A
-- controlled success means delivery, not merely a successful provider call.
-- Keep the provider event, usage and native reservation independent even
-- when the final grant check fails. The boolean reports a state transition.
CREATE FUNCTION metering.finish(tenant uuid, invocation uuid, result jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  d public.decision_invocations;
  e metering.effects;
  p jsonb;
  debit bigint;
  rejection text;
BEGIN
  SELECT * INTO STRICT d FROM public.decision_invocations WHERE company_id = tenant AND id = invocation
    AND feature = 'execution.card_risk' FOR UPDATE;
  SELECT * INTO STRICT e FROM metering.effects WHERE company_id = tenant AND invocation_id = invocation FOR UPDATE;
  IF e.settlement <> 'held' THEN
    -- A late receipt may correct provider accounting, never reopen a release.
    IF e.settlement = 'released' AND d.status = 'succeeded' THEN
      UPDATE public.decision_invocations SET status = 'failed', error_code = 'reconciliation_expired'
        WHERE company_id = tenant AND id = invocation;
      RETURN true;
    END IF;
    RETURN false;
  END IF;
  PERFORM metering.lock_funds(tenant,e.budget_scopes);
  IF d.status = 'failed' THEN
    rejection := coalesce(d.error_code,'invalid_response');
  ELSIF e.reconcile_by <= clock_timestamp() THEN
    rejection := 'reconciliation_expired';
  ELSIF d.status = 'running' THEN
    RETURN false;
  ELSIF d.status = 'succeeded' OR (d.status = 'unknown' AND d.error_code = 'incomplete_receipt') THEN
    SELECT pricing INTO STRICT p FROM metering.rates WHERE company_id = tenant AND id = e.rate_id;
    -- One known bucket beyond its cap is conclusive even when the other
    -- bucket or the provider's cost receipt has not yet been reported.
    IF d.input_tokens > (p->>'maxInputTokens')::integer OR d.output_tokens > (p->>'maxOutputTokens')::integer THEN
      rejection := 'usage_exceeded';
    END IF;
  END IF;
  IF d.status = 'succeeded' AND rejection IS NULL THEN
    IF (result = jsonb_build_object('risk',result->>'risk','nextStep',result->>'nextStep')
      AND result->>'risk' IN ('low','medium','high') AND result->>'nextStep' IN
        ('check_inputs','resolve_blockers','follow_up','request_help','review_progress','prepare_review')) IS NOT TRUE THEN
      rejection := 'invalid_response';
    ELSIF metering.valid_grant(e) IS NOT TRUE THEN
      rejection := 'authorization_changed';
    ELSIF d.input_tokens > 0 AND d.output_tokens >= 0
      AND EXISTS (SELECT FROM public.cost_events c WHERE c.company_id = tenant AND c.id = d.cost_event_id
        AND c.idempotency_key = 'decision:' || d.id::text AND c.usage_kind = 'decision'
        AND c.cost_status IN ('reported','estimated') AND c.cost_cents > 0 AND c.cost_cents <> 'NaN'
        AND c.biller = d.provider AND c.model = d.model
        AND c.input_tokens = d.input_tokens AND c.output_tokens = d.output_tokens)
    THEN
      debit := metering.price(p,d.input_tokens,d.output_tokens);
      IF (debit BETWEEN 1 AND e.max_units) IS NOT TRUE THEN
        rejection := 'usage_exceeded';
      ELSIF e.reconcile_by <= clock_timestamp() THEN
        rejection := 'reconciliation_expired';
      ELSIF e.expires_at <= clock_timestamp() THEN
        rejection := 'authorization_changed';
      ELSE
        PERFORM metering.close_hold(e,debit,result,d.input_tokens,d.output_tokens);
        RETURN true;
      END IF;
    END IF;
  END IF;
  IF d.status = 'succeeded' OR (d.status = 'unknown' AND rejection = 'usage_exceeded') THEN
    UPDATE public.decision_invocations
      SET status = CASE WHEN rejection IS NULL THEN 'unknown' ELSE 'failed' END,
          error_code = coalesce(rejection,'incomplete_receipt')
      WHERE company_id = tenant AND id = invocation;
  END IF;
  IF rejection IS NOT NULL THEN
    PERFORM metering.close_hold(e,0,NULL,d.input_tokens,d.output_tokens);
    RETURN true;
  END IF;
  -- No reliable receipt yet. Keep the original hold and its fixed deadline.
  IF e.status = 'unknown' THEN RETURN d.status = 'succeeded'; END IF;
  UPDATE metering.effects SET status = 'unknown', version = version+1, updated_at = clock_timestamp()
    WHERE company_id = tenant AND id = e.id;
  RETURN true;
END
$f$;
--> statement-breakpoint
-- The accounting wakeup can only see bound identifiers and deadlines.
-- An interruption can make a hold unknown but never resubmit a call.
CREATE FUNCTION metering.recovery_due(batch_size integer)
RETURNS TABLE(company_id uuid, effect_id uuid, invocation_id uuid, reconcile_by timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT e.company_id, e.id, e.invocation_id, e.reconcile_by
    FROM metering.effects e JOIN public.decision_invocations d ON d.id = e.invocation_id AND d.company_id = e.company_id
    WHERE e.settlement = 'held' AND d.feature = 'execution.card_risk'
      AND (e.reconcile_by <= clock_timestamp() OR d.status = 'failed' OR (e.status = 'running' AND d.status = 'unknown'))
    ORDER BY e.reconcile_by, e.id LIMIT greatest(0, least(100, batch_size))
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.next_recovery() RETURNS timestamptz
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  SELECT min(reconcile_by) FROM metering.effects WHERE settlement = 'held'
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.recover(tenant uuid, effect uuid, invocation uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF NOT EXISTS (SELECT FROM metering.effects e JOIN public.decision_invocations d
    ON d.company_id = e.company_id AND d.id = e.invocation_id
    WHERE e.company_id = tenant AND e.id = effect AND e.invocation_id = invocation
      AND d.feature = 'execution.card_risk' AND e.settlement = 'held'
      AND (e.reconcile_by <= clock_timestamp() OR d.status IN ('failed','unknown'))) THEN RETURN false; END IF;
  RETURN metering.finish(tenant,invocation,NULL);
END
$f$;
--> statement-breakpoint
CREATE FUNCTION metering.reverse(tenant uuid, operation uuid, original uuid, amount bigint) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
DECLARE
  movement metering.ledger;
  prior metering.ledger;
  e metering.effects;
  authorized_until timestamptz;
BEGIN
  SELECT (o.details->>'expiresAt')::timestamptz INTO authorized_until
    FROM metering.operations o WHERE o.company_id = tenant AND o.id = operation AND o.kind = 'reverse'
      AND o.details->'reverse' = jsonb_build_object('settleLedgerId',original,'units',amount::text);
  IF (current_user = 'bproject_migrator' AND session_user = current_user AND amount > 0
    AND tenant::text = current_setting('bproject.company_id', true) AND authorized_until IS NOT NULL) IS NOT TRUE THEN
    RAISE EXCEPTION 'Missing reversal authority' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO STRICT movement FROM metering.ledger WHERE company_id = tenant AND id = original AND kind = 'settle';
  SELECT * INTO STRICT e FROM metering.effects WHERE company_id = tenant AND id = movement.effect_id
    AND settlement IN ('settled','reversed') FOR UPDATE;
  -- The immutable approval pins an operation to one original settlement.
  -- Its effect serializes retries before any wallet or balance row is locked.
  SELECT * INTO prior FROM metering.ledger WHERE company_id = tenant AND operation_id = operation;
  IF FOUND THEN
    IF (prior.kind,prior.effect_id,prior.batch_id,prior.original_id,prior.units)
        IS DISTINCT FROM ('reverse',e.id,movement.batch_id,original,amount) THEN
      RAISE EXCEPTION 'Conflicting reversal' USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;
  PERFORM metering.lock_funds(tenant,e.budget_scopes);
  IF authorized_until <= clock_timestamp() THEN
    RAISE EXCEPTION 'Expired reversal authority' USING ERRCODE = '42501';
  END IF;
  UPDATE metering.allocations SET reversed_units = reversed_units + amount
    WHERE company_id = tenant AND effect_id = e.id AND batch_id = movement.batch_id
      AND spent_units - reversed_units >= amount;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reversal exceeds debit' USING ERRCODE = '23514'; END IF;
  UPDATE metering.budgets b SET spent_units = spent_units - amount WHERE b.company_id = tenant
    AND e.budget_scopes @> jsonb_build_array(jsonb_build_object('scope',b.scope,'scopeId',b.scope_id));
  PERFORM metering.return_units(e,movement.batch_id,original,amount,operation);
  UPDATE metering.effects SET settlement = 'reversed', charged_units = charged_units - amount,
    version = version+1, updated_at = clock_timestamp() WHERE company_id = tenant AND id = e.id;
END
$f$;
--> statement-breakpoint
-- The native ledger identifies calls by a global id. Avoid rebuilding its
-- indexes in a live deployment. Require the exact company and frozen route
-- at commit and prevent later reassignment of a controlled invocation.
CREATE FUNCTION metering.guard_invocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.feature <> NEW.feature OR OLD.company_id <> NEW.company_id
      OR OLD.cost_event_id IS NOT NULL AND NEW.cost_event_id IS DISTINCT FROM OLD.cost_event_id THEN
      RAISE EXCEPTION 'Immutable suggestion invocation' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.issue_id IS NOT NULL OR NEW.responsible_user_id IS NOT NULL OR NEW.agent_id IS NOT NULL
    OR NEW.run_id IS NOT NULL OR NEW.identity_context_id IS NOT NULL
    OR NEW.actor_type <> 'system' OR NEW.actor_id <> 'paperclip-decisions'
    -- Deferred events include intermediate updates. Read the final pair,
    -- including any correction made by finish, before allowing commit.
    OR NOT EXISTS (SELECT FROM metering.effects e JOIN metering.rates r
      ON r.company_id = e.company_id AND r.id = e.rate_id
      JOIN public.decision_invocations d ON d.company_id = e.company_id AND d.id = e.invocation_id
      WHERE e.company_id = NEW.company_id AND e.invocation_id = NEW.id AND e.cost_department_id = NEW.project_id
        AND (d.status = 'succeeded') = (e.status = 'succeeded' AND e.candidate IS NOT NULL
          AND e.settlement IN ('settled','reversed'))
        AND (d.status <> 'succeeded' OR d.cost_event_id IS NOT NULL)
        AND (d.status <> 'failed' OR e.settlement = 'released')
        AND (r.connection_id,r.grant_id,r.provider,r.model) = (NEW.connection_id,NEW.grant_id,NEW.provider,NEW.model))
    OR (NEW.cost_event_id IS NOT NULL AND NOT EXISTS (SELECT FROM public.cost_events c
      WHERE c.company_id = NEW.company_id AND c.id = NEW.cost_event_id AND c.usage_kind = 'decision'
        AND c.idempotency_key = 'decision:' || NEW.id::text AND c.issue_id IS NULL AND c.responsible_user_id IS NULL)) THEN
    RAISE EXCEPTION 'Unbound suggestion invocation' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER execution_native_call AFTER INSERT ON public.decision_invocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.feature = 'execution.card_risk')
  EXECUTE FUNCTION metering.guard_invocation();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER execution_native_receipt AFTER UPDATE ON public.decision_invocations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.feature = 'execution.card_risk' OR NEW.feature = 'execution.card_risk')
  EXECUTE FUNCTION metering.guard_invocation();
--> statement-breakpoint
CREATE FUNCTION metering.receipt_target() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF NEW.action = 'setBudget' THEN
    IF EXISTS (SELECT FROM metering.budgets b WHERE b.company_id = NEW.company_id AND b.id = NEW.target_id
      AND b.version = NEW.version AND b.receipt_id = NEW.id) THEN RETURN NULL; END IF;
  ELSIF EXISTS (SELECT FROM metering.effects e WHERE e.company_id = NEW.company_id AND e.id = NEW.target_id
    AND e.issue_id = NEW.issue_id AND e.version = NEW.version AND CASE NEW.action
      WHEN 'authorize' THEN e.receipt_id = NEW.id
      WHEN 'approve' THEN e.approval_receipt_id = NEW.id
      WHEN 'execute' THEN e.consume_receipt_id = NEW.id
      WHEN 'review' THEN e.review_receipt_id = NEW.id
      WHEN 'cancel' THEN e.status = 'cancelled'
      ELSE false END) THEN RETURN NULL;
  END IF;
  RAISE EXCEPTION 'Unbound command receipt' USING ERRCODE = '23514';
END
$f$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER receipt_target AFTER INSERT ON metering.receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION metering.receipt_target();
--> statement-breakpoint
-- Explicit allowlist. No application role gets access to operator records,
-- allocations, grant creation, mutable balances or reversal primitives.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA metering FROM PUBLIC;
--> statement-breakpoint
DO $roles$
BEGIN
  IF current_user = 'bproject_migrator' THEN
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA metering FROM bproject_app;
    GRANT EXECUTE ON FUNCTION metering.capacity(uuid,jsonb,bigint,numeric), metering.seats(uuid),
      metering.lock_wallet(uuid), metering.batch_expiry(metering.batches), metering.expire(uuid),
      metering.hold(uuid,uuid,uuid), metering.finish(uuid,uuid,jsonb), metering.recovery_due(integer),
      metering.next_recovery(), metering.recover(uuid,uuid,uuid) TO bproject_app;
  END IF;
END
$roles$;
