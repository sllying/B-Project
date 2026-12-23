-- 0523 owns all grants. Both the release check and the ordinary login run
-- this catalog-only block. Never install actor settings or repair privileges.
DO $industry$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  relations constant text[] := ARRAY[
    'batches','assignments','lines','line_history','arrivals','inspections','reports','receipts'
  ];
  company_scope constant text := $p$((company_id)::text = current_setting('bproject.company_id'::text, true))$p$;
  operational_read constant text := $p$industry.roles(company_id, batch_id) && ARRAY['owner','follow','receive','inspect']$p$;
  owner_write constant text := $p$'owner' = ANY(industry.roles(company_id, batch_id))$p$;
  schema_id oid;
  relation_name text;
  target oid;
  writable text[];
BEGIN
  SELECT oid INTO schema_id FROM pg_namespace WHERE nspname = 'industry' AND nspowner = owner_id;
  IF schema_id IS NULL OR current_setting('server_version_num')::int / 10000 <> 17
    OR current_setting('session_replication_role') <> 'origin'
    OR NOT has_schema_privilege(app_id, schema_id, 'USAGE')
    OR has_schema_privilege(app_id, schema_id, 'CREATE')
    OR has_schema_privilege(pricing_id, schema_id, 'USAGE,CREATE')
    OR EXISTS (
      SELECT FROM pg_namespace n, aclexplode(n.nspacl) g
      WHERE n.oid = schema_id AND g.grantee <> owner_id
        AND (g.grantee <> app_id OR g.is_grantable)
    )
    OR (SELECT count(*) FROM pg_class WHERE relnamespace = schema_id AND relkind <> 'i')
       <> cardinality(relations)
  THEN RAISE EXCEPTION 'Invalid industry schema' USING ERRCODE = '42501'; END IF;

  -- No PUBLIC, extra overloads, grant options or direct calls to trigger helpers.
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = schema_id) <> 11 OR EXISTS (
    SELECT FROM (VALUES
      ('industry.roles(uuid,uuid)',                            'text[]',  true,  true),
      ('industry.assignment_visible(uuid,uuid,text,integer)', 'boolean', true,  true),
      ('industry.purchase_taken(uuid,uuid,text)',             'boolean', true,  true),
      ('industry.receipt_taken(uuid,text)',                   'boolean', true,  true),
      ('industry.summary(uuid,uuid)',                         'jsonb',   true,  true),
      ('industry.valid_evidence(jsonb)',                      'boolean', false, false),
      ('industry.document_key(jsonb)',                        'text',    false, false),
      ('industry.guard_batch()',                              'trigger', false, false),
      ('industry.guard_event()',                              'trigger', true,  false),
      ('industry.record_line()',                              'trigger', true,  false),
      ('industry.check_revision()',                           'trigger', true,  false)
    ) AS helper(signature, result_type, definer, app_execute)
    LEFT JOIN pg_proc f ON f.oid = helper.signature::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prosecdef <> helper.definer
       OR f.prorettype <> helper.result_type::regtype OR f.proretset OR f.prokind <> 'f'
       OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
       OR has_function_privilege(owner_id, f.oid, 'EXECUTE') IS NOT TRUE
       OR has_function_privilege(app_id, f.oid, 'EXECUTE') IS DISTINCT FROM helper.app_execute
       OR has_function_privilege(pricing_id, f.oid, 'EXECUTE') IS NOT FALSE
       OR EXISTS (
         SELECT FROM aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) g
         WHERE g.grantee <> owner_id AND (NOT helper.app_execute OR g.grantee <> app_id OR g.is_grantable)
       )
  ) THEN RAISE EXCEPTION 'Invalid industry function access' USING ERRCODE = '42501'; END IF;

  FOREACH relation_name IN ARRAY relations LOOP
    SELECT c.oid INTO target FROM pg_class c
      WHERE c.relnamespace = schema_id AND c.relname = relation_name AND c.relkind = 'r'
        AND c.oid >= 16384 AND c.relowner = owner_id AND c.relrowsecurity AND c.relforcerowsecurity;
    -- Check effective column rights, including grants inherited from a table
    -- or PUBLIC. The history table can only be populated by record_line().
    writable := CASE relation_name
      WHEN 'batches' THEN ARRAY['updated_at','version']
      WHEN 'lines' THEN ARRAY[
        'actor_generation','actor_user_id','batch_version','digest','document','effect_key','evidence',
        'original_sku','outcome','quantity','reason','status','updated_at'
      ]
      ELSE ARRAY[]::text[]
    END;
    IF target IS NULL OR NOT has_table_privilege(app_id, target, 'SELECT')
      OR has_table_privilege(app_id, target, 'INSERT') <> (relation_name <> 'line_history')
      OR (relation_name = 'line_history' AND has_any_column_privilege(app_id, target, 'INSERT'))
      OR has_table_privilege(app_id, target, 'UPDATE,DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR has_any_column_privilege(app_id, target, 'REFERENCES')
      OR ARRAY(
        SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = target AND a.attnum > 0
          AND NOT a.attisdropped AND has_column_privilege(app_id, target, a.attnum, 'UPDATE')
        ORDER BY a.attname::text COLLATE "C"
      ) IS DISTINCT FROM writable
      OR has_any_column_privilege(pricing_id, target, 'SELECT,INSERT,UPDATE,REFERENCES')
      OR has_table_privilege(pricing_id, target, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR EXISTS (
        SELECT FROM pg_class c, aclexplode(c.relacl) g
        WHERE c.oid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT'))
      )
      OR EXISTS (
        SELECT FROM pg_attribute a, aclexplode(a.attacl) g
        WHERE a.attrelid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type <> 'UPDATE')
      )
    THEN RAISE EXCEPTION 'Invalid industry table grants' USING ERRCODE = '42501'; END IF;

    -- FORCE applies to SECURITY DEFINER too. The owner read policy must
    -- remain company-scoped and must never cover either runtime role.
    IF NOT EXISTS (
      SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polname = 'guard_read'
        AND p.polpermissive AND p.polcmd = 'r' AND p.polroles = ARRAY[owner_id]
        AND pg_get_expr(p.polqual, target) = company_scope AND p.polwithcheck IS NULL
    ) OR (relation_name = 'line_history' AND NOT EXISTS (
      SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polname = 'archive_line'
        AND p.polpermissive AND p.polcmd = 'a' AND p.polroles = ARRAY[owner_id]
        AND pg_get_expr(p.polwithcheck, target) = company_scope AND p.polqual IS NULL
    )) THEN RAISE EXCEPTION 'Invalid industry owner policy' USING ERRCODE = '42501'; END IF;
  END LOOP;

  -- Eight owner reads, one history insert and exactly these 16 app policies.
  -- Compare the predicates as well as the grantee and command: an empty DB
  -- alone cannot expose a missing scope check or a widened role list.
  IF (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace = schema_id) <> 25 OR EXISTS (
    SELECT FROM (VALUES
      ('batches', 'batch_access', 'r',
        $p$(coordination.generation(company_id, ARRAY['owner']) IS NOT NULL AND coordination.visible_issue(company_id, issue_id))
          OR cardinality(industry.roles(company_id, id)) > 0$p$, NULL),
      ('batches', 'batch_confirm', 'a', NULL,
        $p$created_by_user_id = current_setting('bproject.user_id', true)
          AND creator_generation = coordination.generation(company_id, ARRAY['owner'])
          AND coordination.visible_issue(company_id, issue_id)$p$),
      ('batches', 'batch_revision', 'w', 'cardinality(industry.roles(company_id, id)) > 0', NULL),
      ('assignments', 'own_assignment', 'r', 'industry.assignment_visible(company_id, batch_id, role, batch_version)', NULL),
      ('assignments', 'assign_duty', 'a', NULL, owner_write),
      ('lines', 'purchase_read', 'r', operational_read, NULL),
      ('line_history', 'history_read', 'r', operational_read, NULL),
      ('lines', 'purchase_confirm', 'a', NULL, owner_write),
      ('lines', 'purchase_resolution', 'w',
        $p$(status = 'failed' AND 'owner' = ANY(industry.roles(company_id, batch_id))) OR
           (status = 'unknown' AND 'follow' = ANY(industry.roles(company_id, batch_id)))$p$,
        $p$industry.roles(company_id, batch_id) && ARRAY['owner','follow']$p$),
      ('arrivals', 'arrival_read', 'r', operational_read, NULL),
      ('arrivals', 'arrival_entry', 'a', NULL, $p$'receive' = ANY(industry.roles(company_id, batch_id))$p$),
      ('inspections', 'inspection_read', 'r', operational_read, NULL),
      ('inspections', 'inspection_entry', 'a', NULL, $p$'inspect' = ANY(industry.roles(company_id, batch_id))$p$),
      ('reports', 'report_read', 'r', $p$industry.roles(company_id, batch_id) && ARRAY['owner','follow','review']$p$, NULL),
      ('reports', 'report_entry', 'a', NULL,
        $p$(CASE WHEN status = 'submitted' THEN 'follow' ELSE 'review' END) = ANY(industry.roles(company_id, batch_id))$p$),
      ('receipts', 'own_receipt', '*',
        $p$actor_user_id = current_setting('bproject.user_id', true) AND actor_generation = coordination.generation(company_id)
          AND (CASE action WHEN 'submitReport' THEN 'follow' WHEN 'reconcile' THEN 'follow' WHEN 'reviewReport' THEN 'review'
            WHEN 'receive' THEN 'receive' WHEN 'inspect' THEN 'inspect' ELSE 'owner' END)
            = ANY(industry.roles(company_id, batch_id))$p$, NULL)
    ) AS expected(tbl, policy_name, cmd, scope, check_scope)
    LEFT JOIN pg_policy p ON p.polrelid = ('industry.' || expected.tbl)::regclass AND p.polname = expected.policy_name
    WHERE p.oid IS NULL OR NOT p.polpermissive OR p.polroles <> ARRAY[app_id] OR p.polcmd::text <> expected.cmd
      OR regexp_replace(pg_get_expr(p.polqual, p.polrelid), '::text|[()[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.scope, '[()[:space:]]', '', 'g')
      OR regexp_replace(pg_get_expr(p.polwithcheck, p.polrelid), '::text|[()[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.check_scope, '[()[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid industry application policy' USING ERRCODE = '42501'; END IF;

  -- Row INSERT + UPDATE, on every column. Only sealed_batch is deferred.
  IF (SELECT count(*) <> 9 OR NOT bool_and(
        t.tgenabled IN ('O','A')
        AND t.tgnargs = 0 AND t.tgattr::text = '' AND t.tgqual IS NULL
        AND t.tgdeferrable = (t.tgname = 'sealed_batch') AND t.tginitdeferred = t.tgdeferrable
        AND ((c.relname = 'batches' AND t.tgname = 'batch_scope' AND t.tgtype = 23
              AND t.tgfoid = 'industry.guard_batch()'::regprocedure)
          OR (c.relname = 'batches' AND t.tgname = 'sealed_batch' AND t.tgtype = 21
              AND t.tgfoid = 'industry.check_revision()'::regprocedure)
          OR (c.relname = 'lines' AND t.tgname = 'purchase_history' AND t.tgtype = 21
              AND t.tgfoid = 'industry.record_line()'::regprocedure)
          OR (c.relname IN ('assignments','lines','arrivals','inspections','reports','receipts')
              AND t.tgname = 'revision_guard' AND t.tgtype = 23 AND t.tgfoid = 'industry.guard_event()'::regprocedure)))
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = schema_id AND NOT t.tgisinternal
        -- Only the 0529 trigger. continuity.sql requires the exact full set.
        AND NOT (c.relnamespace = schema_id AND t.tgname = 'a00_continuity_write_guard'
          AND t.tgfoid = 'continuity.guard_write()'::regprocedure AND t.tgtype = 31 AND t.tgenabled = 'O'
          AND t.tgnargs = 0 AND t.tgqual IS NULL AND cardinality(t.tgattr) = 0 AND t.tgconstraint = 0)
  ) THEN RAISE EXCEPTION 'Invalid industry write guards' USING ERRCODE = '42501'; END IF;

  -- Unknown purchases still reserve their effect. Neither the batch nor the
  -- request key can be part of a document's company-wide uniqueness boundary.
  IF EXISTS (
    SELECT FROM (VALUES
      ('lines', 'industry_purchase_effect', ARRAY['company_id','effect_key'], $p$(status <> 'failed'::text)$p$),
      ('arrivals', 'industry_arrival_effect', ARRAY['company_id','effect_key'], NULL),
      ('inspections', 'industry_inspection_effect', ARRAY['company_id','effect_key'], NULL),
      ('receipts', 'industry_receipt_key', ARRAY['company_id','actor_user_id','idempotency_key'], NULL),
      ('receipts', 'industry_receipt_version', ARRAY['company_id','batch_id','batch_version'], NULL)
    ) AS expected(tbl, index_name, keys, predicate)
    LEFT JOIN pg_index i ON i.indexrelid = ('industry.' || expected.index_name)::regclass
    WHERE i.indrelid IS DISTINCT FROM ('industry.' || expected.tbl)::regclass
       OR NOT (i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready AND i.indislive)
       OR pg_get_expr(i.indpred, i.indrelid) IS DISTINCT FROM expected.predicate
       OR ARRAY(SELECT pg_get_indexdef(i.indexrelid, pos, false) FROM generate_series(1, i.indnkeyatts) pos)
          IS DISTINCT FROM expected.keys
  ) THEN RAISE EXCEPTION 'Invalid industry effect indexes' USING ERRCODE = '42501'; END IF;
END $industry$;
