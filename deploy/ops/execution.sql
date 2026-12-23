-- 0524 owns the grants. Used unchanged by the PG peer and real application
-- login, including in an empty installation. Never call privileged helpers.
DO $execution$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  relations constant text[] := ARRAY[
    'operations','subscriptions','rates','wallets','budgets','batches','effects','receipts','allocations','ledger'
  ];
  member_scope constant text := $p$(coordination.generation(company_id, ARRAY['owner','admin','member','operator']) IS NOT NULL)$p$;
  owner_scope constant text := $p$(coordination.generation(company_id, ARRAY['owner']) IS NOT NULL)$p$;
  once_scope constant text := $p$((status <> ALL (ARRAY['cancelled'::text, 'expired'::text])) OR (consumed_at IS NOT NULL))$p$;
  schema_id oid;
  target oid;
  relation_name text;
  writable text[];
BEGIN
  SELECT oid INTO schema_id FROM pg_namespace WHERE nspname = 'metering' AND nspowner = owner_id;
  IF schema_id IS NULL OR current_setting('server_version_num')::int / 10000 <> 17
    OR current_setting('session_replication_role') <> 'origin' OR current_setting('row_security') <> 'on'
    OR (SELECT count(*) FROM pg_roles WHERE oid IN (app_id,pricing_id,owner_id)
        AND rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)) <> 3
    OR EXISTS (SELECT FROM pg_auth_members WHERE member IN (app_id,pricing_id,owner_id)
               OR roleid IN (app_id,pricing_id,owner_id))
    OR NOT has_schema_privilege(app_id,schema_id,'USAGE') OR has_schema_privilege(app_id,schema_id,'CREATE')
    OR has_schema_privilege(pricing_id,schema_id,'USAGE,CREATE')
    OR EXISTS (
      SELECT FROM pg_namespace n, aclexplode(n.nspacl) g
      WHERE n.oid = schema_id AND g.grantee <> owner_id AND (g.grantee <> app_id OR g.is_grantable)
    )
    OR (SELECT count(*) FROM pg_class WHERE relnamespace = schema_id AND relkind <> 'i') <> cardinality(relations)
  THEN RAISE EXCEPTION 'Invalid metering schema or roles' USING ERRCODE = '42501'; END IF;

  FOREACH relation_name IN ARRAY relations LOOP
    SELECT oid INTO target FROM pg_class WHERE relnamespace = schema_id AND relname = relation_name
      AND relkind = 'r' AND oid >= 16384 AND relowner = owner_id AND relrowsecurity AND relforcerowsecurity;
    writable := CASE relation_name
      WHEN 'budgets' THEN ARRAY['limit_units','receipt_id','updated_at','version']
      WHEN 'effects' THEN ARRAY[
        'approval_receipt_id','approved_at','approver_generation','approver_revision','approver_user_id',
        'consume_receipt_id','consumed_at','decision','invocation_id','reconcile_by','review_receipt_id',
        'reviewed_at','reviewer_user_id','settlement','status','updated_at','version'
      ]
      ELSE ARRAY[]::text[]
    END;
    IF target IS NULL
      OR has_table_privilege(app_id,target,'SELECT') <> (relation_name NOT IN ('operations','allocations'))
      OR has_table_privilege(app_id,target,'INSERT') <> (relation_name IN ('budgets','effects','receipts'))
      OR has_table_privilege(app_id,target,'UPDATE,DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR has_any_column_privilege(app_id,target,'REFERENCES')
      OR has_any_column_privilege(pricing_id,target,'SELECT,INSERT,UPDATE,REFERENCES')
      OR has_table_privilege(pricing_id,target,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR ARRAY(
        SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = target AND a.attnum > 0
          AND NOT a.attisdropped AND has_column_privilege(app_id,target,a.attnum,'UPDATE')
        ORDER BY a.attname::text COLLATE "C"
      ) IS DISTINCT FROM writable
      OR EXISTS (
        SELECT FROM pg_class c, aclexplode(c.relacl) g WHERE c.oid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT'))
      )
      OR EXISTS (
        SELECT FROM pg_attribute a, aclexplode(a.attacl) g WHERE a.attrelid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type <> 'UPDATE')
      )
      OR NOT EXISTS (
        SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polname = 'internal' AND p.polpermissive
          AND p.polcmd = '*' AND p.polroles = ARRAY[owner_id] AND pg_get_expr(p.polqual,target) = 'true'
          AND pg_get_expr(p.polwithcheck,target) = 'true'
      )
    THEN RAISE EXCEPTION 'Invalid metering table isolation' USING ERRCODE = '42501'; END IF;
  END LOOP;

  -- Ten internal policies for the isolated migration owner, nine application
  -- policies. Preserve boolean grouping when comparing the actual predicates.
  IF (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace = schema_id) <> 19 OR EXISTS (
    SELECT FROM (VALUES
      ('subscriptions','subscription_read','r','(coordination.generation(company_id) IS NOT NULL)',NULL),
      ('rates','rate_read','r',member_scope,NULL),
      ('wallets','wallet_read','r',owner_scope,NULL),
      ('batches','batch_read','r',owner_scope,NULL),
      ('ledger','ledger_read','r',owner_scope,NULL),
      ('budgets','manage_budget','*',owner_scope,NULL),
      ('receipts','receipt_read','r',
        $p$((actor_user_id = current_setting('bproject.user_id', true)) AND (coordination.generation(company_id) IS NOT NULL))$p$,NULL),
      ('receipts','receipt_write','a',NULL,
        $p$((actor_user_id = current_setting('bproject.user_id', true)) AND
          (membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])))$p$),
      ('effects','effect_access','*','(' || member_scope || $p$ AND (EXISTS (SELECT FROM coordination.cards c
        WHERE ((c.company_id = effects.company_id) AND (c.issue_id = effects.issue_id)
          AND (c.version = effects.card_version) AND (c.executor_user_id = effects.user_id)
          AND ((c.generations ->> c.executor_user_id) = (effects.generation))
          AND (((current_setting('bproject.user_id', true) = c.executor_user_id)
            OR (current_setting('bproject.user_id', true) = (c.spec ->> 'reviewerUserId')))
            OR (coordination.generation(c.company_id, ARRAY['owner']) IS NOT NULL))))))$p$,NULL)
    ) AS expected(tbl,policy_name,cmd,scope,check_scope)
    LEFT JOIN pg_policy p ON p.polrelid = ('metering.' || expected.tbl)::regclass AND p.polname = expected.policy_name
    WHERE p.oid IS NULL OR NOT p.polpermissive OR p.polroles <> ARRAY[app_id] OR p.polcmd::text <> expected.cmd
      OR regexp_replace(pg_get_expr(p.polqual,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.scope, '[[:space:]]', '', 'g')
      OR regexp_replace(pg_get_expr(p.polwithcheck,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.check_scope, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid metering policies' USING ERRCODE = '42501'; END IF;

  IF (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = schema_id AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attnotnull = (a.attname <> 'charged_units')
        AND ((a.attname ~ '(^|_)units$' AND a.atttypid = 'bigint'::regtype)
          OR (a.attname IN ('risk_limit_cents','max_cost_cents') AND format_type(a.atttypid,a.atttypmod) = 'numeric(24,7)'))
     ) <> 19
    OR (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'c'
        AND conname IN ('allocation_balanced','batches_balanced','batches_valid','budget_limits','effect_authorization',
          'effect_accounting','effect_review','ledger_movement','operations_proof','rates_valid',
          'execution_command_valid','subscriptions_valid')) <> 12
  THEN RAISE EXCEPTION 'Invalid metering amounts or constraints'; END IF;

  IF EXISTS (
    SELECT FROM (VALUES
      ('wallets','wallets_pkey','company_id',NULL),
      ('operations','operations_evidence_uq','company_id,evidence_hash',NULL),
      ('subscriptions','subscriptions_version_uq','company_id,version',NULL),
      ('rates','rates_version_uq','company_id,version',NULL),
      ('budgets','budgets_scope_uq','company_id,scope,scope_id',NULL),
      ('batches','batches_period_uq','company_id,entitlement_key,period_key',NULL),
      ('allocations','allocations_company_id_effect_id_batch_id_pk','company_id,effect_id,batch_id',NULL),
      ('receipts','execution_receipt_key_uq','company_id,actor_user_id,idempotency_key',NULL),
      ('receipts','execution_receipt_action_uq','company_id,target_id,version',NULL),
      ('effects','effect_card_once','company_id,issue_id,card_version',once_scope),
      ('effects','effect_key_once','company_id,effect_key',once_scope),
      ('effects','effect_pending_once','company_id,issue_id',$p$(settlement = 'held'::text)$p$),
      ('effects','effect_invocation_uq','invocation_id',NULL),
      ('ledger','ledger_business_uq','company_id,batch_id,business_key,kind',NULL),
      ('ledger','ledger_operation_uq','company_id,operation_id',NULL)
    ) AS expected(tbl,idx,keys,predicate)
    LEFT JOIN pg_index i ON i.indexrelid = ('metering.' || expected.idx)::regclass
    WHERE i.indrelid IS DISTINCT FROM ('metering.' || expected.tbl)::regclass OR NOT i.indisunique
      OR NOT i.indimmediate OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
      OR pg_get_expr(i.indpred,i.indrelid) IS DISTINCT FROM expected.predicate
      OR ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(1,i.indnkeyatts) k)
         IS DISTINCT FROM string_to_array(expected.keys,',')
  ) OR EXISTS (
    SELECT FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
    WHERE c.relnamespace = schema_id AND NOT k.convalidated
  ) OR (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'f'
        AND condeferrable AND condeferred AND confrelid = 'metering.receipts'::regclass) <> 6
  THEN RAISE EXCEPTION 'Invalid metering identity or receipt constraints'; END IF;

  -- No overloads or grant options. Only the ten listed entry points can
  -- run directly as app. Grant, reversal and balance helpers remain private.
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = schema_id) <> 32 OR EXISTS (
    SELECT FROM (VALUES
      ('current_term(uuid)',                                  'metering.subscriptions',false,false),
      ('count_seats(uuid)',                                   'record',false,false),
      ('seats(uuid)',                                         'record',true,true),
      ('guard_seats()',                                       'trigger',true,false),
      ('verify_operation()',                                  'trigger',false,false),
      ('immutable()',                                         'trigger',false,false),
      ('price(jsonb,integer,integer)',                        'bigint',false,false),
      ('verify_terms()',                                      'trigger',false,false),
      ('batch_expiry(metering.batches)',                      'timestamptz',false,true),
      ('grant_batch()',                                       'trigger',false,false),
      ('lock_wallet(uuid)',                                   'void',true,true),
      ('guard_budget()',                                      'trigger',true,false),
      ('guard_effect()',                                      'trigger',false,false),
      ('verify_receipt()',                                    'trigger',true,false),
      ('receipt_target()',                                    'trigger',false,false),
      ('guard_invocation()',                                  'trigger',true,false),
      ('scopes(uuid,uuid,metering.subscriptions)',            'jsonb',false,false),
      ('capacity_check(uuid,jsonb,bigint,numeric,uuid)',      'text',false,false),
      ('capacity(uuid,jsonb,bigint,numeric)',                 'text',true,true),
      ('lock_funds(uuid,jsonb)',                              'void',false,false),
      ('expire_free(uuid)',                                   'void',false,false),
      ('expire(uuid)',                                        'void',true,true),
      ('valid_signer(uuid,uuid,text,uuid,text,boolean)',       'boolean',false,false),
      ('valid_grant(metering.effects)',                       'boolean',false,false),
      ('hold(uuid,uuid,uuid)',                                'void',true,true),
      ('return_units(metering.effects,uuid,uuid,bigint,uuid)','void',false,false),
      ('close_hold(metering.effects,bigint,jsonb,integer,integer)','void',false,false),
      ('finish(uuid,uuid,jsonb)',                             'boolean',true,true),
      ('recovery_due(integer)',                               'record',true,true),
      ('next_recovery()',                                     'timestamptz',true,true),
      ('recover(uuid,uuid,uuid)',                             'boolean',true,true),
      ('reverse(uuid,uuid,uuid,bigint)',                      'void',false,false)
    ) AS expected(signature,result_type,definer,app_execute)
    LEFT JOIN pg_proc f ON f.oid = ('metering.' || expected.signature)::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prokind <> 'f' OR f.prosecdef <> expected.definer
      OR f.prorettype <> expected.result_type::regtype OR f.proretset <> (expected.result_type = 'record')
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR has_function_privilege(owner_id,f.oid,'EXECUTE') IS NOT TRUE
      OR has_function_privilege(app_id,f.oid,'EXECUTE') IS DISTINCT FROM expected.app_execute
      OR has_function_privilege(pricing_id,f.oid,'EXECUTE') IS NOT FALSE
      OR EXISTS (
        SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) g
        WHERE g.grantee <> owner_id AND (NOT expected.app_execute OR g.grantee <> app_id OR g.is_grantable)
      )
  ) THEN RAISE EXCEPTION 'Invalid metering helper grants' USING ERRCODE = '42501'; END IF;

  -- Check the native seat guards too. Resolve UPDATE OF by name, never
  -- assume identical column numbers on new and long-lived installations.
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
      JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal
        -- Only the 0529 trigger. continuity.sql requires the exact full set.
        AND NOT (c.relnamespace = schema_id AND t.tgname = 'a00_continuity_write_guard'
          AND t.tgfoid = 'continuity.guard_write()'::regprocedure AND t.tgtype = 31 AND t.tgenabled = 'O'
          AND t.tgnargs = 0 AND t.tgqual IS NULL AND cardinality(t.tgattr) = 0 AND t.tgconstraint = 0)
        AND (f.pronamespace = schema_id OR c.relnamespace = schema_id)) <> 19 OR EXISTS (
    SELECT FROM (VALUES
      ('public.company_memberships','execution_member_limit','guard_seats',21,'company_id,principal_type,principal_id,status'),
      ('public.agents','execution_agent_limit','guard_seats',21,'company_id,status'),
      ('public.decision_invocations','execution_native_call','guard_invocation',5,''),
      ('public.decision_invocations','execution_native_receipt','guard_invocation',17,''),
      ('metering.operations','operation_authority','verify_operation',7,''),
      ('metering.subscriptions','authorize_terms','verify_terms',7,''),
      ('metering.rates','authorize_rate','verify_terms',7,''),
      ('metering.batches','grant_batch','grant_batch',5,''),
      ('metering.budgets','guard_budget','guard_budget',23,'limit_units,receipt_id,version,updated_at'),
      ('metering.effects','guard_effect','guard_effect',23,''),
      ('metering.effects','effect_receipt','verify_receipt',21,''),
      ('metering.budgets','budget_receipt','verify_receipt',21,'receipt_id,version'),
      ('metering.receipts','receipt_target','receipt_target',5,''),
      ('metering.subscriptions','immutable_history','immutable',27,''),
      ('metering.rates','immutable_history','immutable',27,''),
      ('metering.wallets','immutable_history','immutable',27,''),
      ('metering.operations','immutable_history','immutable',27,''),
      ('metering.receipts','immutable_history','immutable',27,''),
      ('metering.ledger','immutable_history','immutable',27,'')
    ) AS expected(tbl,trigger_name,helper,events,cols)
    LEFT JOIN pg_trigger t ON t.tgrelid = expected.tbl::regclass AND t.tgname = expected.trigger_name
    WHERE t.oid IS NULL OR t.tgisinternal OR t.tgenabled NOT IN ('O','A')
      OR t.tgfoid <> ('metering.' || expected.helper || '()')::regprocedure OR t.tgtype <> expected.events
      OR t.tgnargs <> 0 OR t.tgdeferrable <> (expected.helper IN ('verify_receipt','guard_invocation','receipt_target'))
      OR t.tginitdeferred <> t.tgdeferrable
      OR CASE t.tgname
        WHEN 'execution_native_call' THEN position(
          $p$ WHEN ((new.feature = 'execution.card_risk'::text)) EXECUTE $p$ IN pg_get_triggerdef(t.oid,false)) = 0
        WHEN 'execution_native_receipt' THEN position(
          $p$ WHEN (((old.feature = 'execution.card_risk'::text) OR (new.feature = 'execution.card_risk'::text))) EXECUTE $p$
          IN pg_get_triggerdef(t.oid,false)) = 0
        ELSE t.tgqual IS NOT NULL
      END
      OR ARRAY(SELECT a.attname::text FROM unnest(t.tgattr) WITH ORDINALITY AS col(num,ord)
               JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = col.num ORDER BY col.ord)
         IS DISTINCT FROM string_to_array(expected.cols,',')
  ) THEN RAISE EXCEPTION 'Invalid metering trigger'; END IF;
END $execution$;
