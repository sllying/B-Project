-- 0529. Catalog only, run as both the private PG peer and the real application
-- login. No actor state, evidence reads, role changes or function invocations.
DO $continuity$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  schema_id constant oid := 'continuity'::regnamespace;
  proof_cols constant text := 'company_id,operation_id,issuer_user_id,issuer_role_id,owner_user_id,owner_generation,'
    || 'evidence_hash,owner_approval_hash,approved_hash,payload_hash,issued_at,expires_at,created_at,';
  authority constant text := $p$((CURRENT_USER = 'bproject_migrator') AND (SESSION_USER = CURRENT_USER)
    AND ((company_id) = current_setting('bproject.company_id', true)))$p$;
  -- Match the actual session's rendering of timestamptz literals.
  proof constant text := format($p$
    issuer_user_id <> owner_user_id AND evidence_hash <> owner_approval_hash
    AND evidence_hash ~ '^[0-9a-f]{64}$' AND owner_approval_hash ~ '^[0-9a-f]{64}$'
    AND approved_hash ~ '^[0-9a-f]{64}$' AND payload_hash ~ '^[0-9a-f]{64}$'
    AND issued_at >= %1$L::timestamp with time zone AND issued_at <= created_at AND created_at < expires_at
    AND expires_at < %2$L::timestamp with time zone$p$,
    timestamptz '0001-01-01 00:00:00+00', timestamptz '10000-01-01 00:00:00+00');
  deadlines constant text := format($p$
    points_policy = 'manual_review' AND effective_at >= %1$L::timestamp with time zone
    AND effective_at <= created_at AND created_at < read_only_until
    AND read_only_until <= retain_until AND retain_until <= backup_rotate_at
    AND backup_rotate_at < %2$L::timestamp with time zone$p$,
    timestamptz '0001-01-01 00:00:00+00', timestamptz '10000-01-01 00:00:00+00');
  spec record;
  target oid;
BEGIN
  IF current_setting('server_version_num')::int / 10000 <> 17 OR current_setting('row_security') <> 'on'
    OR current_setting('session_replication_role') <> 'origin' OR current_setting('synchronous_commit') <> 'on'
    OR EXISTS (SELECT FROM pg_roles WHERE oid IN (app_id,pricing_id,owner_id)
      AND (NOT rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member IN (app_id,pricing_id,owner_id)
      OR roleid IN (app_id,pricing_id,owner_id))
    OR (SELECT nspowner FROM pg_namespace WHERE oid = schema_id) <> owner_id
    OR NOT has_schema_privilege(app_id,schema_id,'USAGE') OR has_schema_privilege(app_id,schema_id,'CREATE')
    OR has_schema_privilege(pricing_id,schema_id,'USAGE,CREATE')
    OR EXISTS (SELECT FROM pg_namespace n, aclexplode(n.nspacl) g WHERE n.oid = schema_id
      AND g.grantee <> owner_id AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type <> 'USAGE'))
    OR (SELECT count(*) FROM pg_class WHERE relnamespace = schema_id AND relkind <> 'i') <> 2
  THEN RAISE EXCEPTION 'Invalid continuity roles or schema'; END IF;

  FOR spec IN SELECT * FROM (VALUES
    ('closures',proof_cols || 'subscription_id,effective_at,read_only_until,retain_until,backup_rotate_at,points_policy'),
    ('suspensions',proof_cols || 'target_user_id,target_generation')
  ) AS s(tbl,cols) LOOP
    SELECT oid INTO target FROM pg_class WHERE relnamespace = schema_id AND relname = spec.tbl
      AND oid >= 16384 AND relkind = 'r' AND relpersistence = 'p' AND relowner = owner_id
      AND relrowsecurity AND relforcerowsecurity AND NOT (relhassubclass OR relispartition OR relhasrules);
    IF target IS NULL OR EXISTS (SELECT FROM pg_roles WHERE oid IN (app_id,pricing_id)
        AND (has_any_column_privilege(oid,target,'SELECT,INSERT,UPDATE,REFERENCES')
          OR has_table_privilege(oid,target,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')))
      OR EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) g WHERE c.oid = target AND g.grantee <> owner_id)
      OR EXISTS (SELECT FROM pg_attribute a, aclexplode(a.attacl) g WHERE a.attrelid = target AND g.grantee <> owner_id)
      OR ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = target AND a.attnum > 0
               AND NOT a.attisdropped ORDER BY a.attnum) IS DISTINCT FROM string_to_array(spec.cols,',')
      OR EXISTS (
        SELECT FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = target AND a.attnum > 0 AND NOT a.attisdropped AND (
          NOT a.attnotnull OR a.attidentity <> '' OR a.attgenerated <> '' OR a.atttypmod <> -1
          OR pg_get_expr(d.adbin,d.adrelid) IS DISTINCT FROM CASE WHEN a.attname = 'created_at' THEN 'clock_timestamp()' END
          OR a.atttypid <> CASE
            WHEN a.attname IN ('company_id','operation_id','issuer_role_id','subscription_id','owner_generation','target_generation')
              THEN 'uuid'::regtype
            WHEN a.attname ~ '_(at|until)$' THEN 'timestamptz'::regtype ELSE 'text'::regtype END
        )
      )
    THEN RAISE EXCEPTION 'Invalid continuity table, columns or privileges'; END IF;

    -- The owner can read the freeze list and append only under the real
    -- migrator login and exact tenant. No UPDATE or DELETE policy exists.
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = target) <> 2 OR EXISTS (
      SELECT FROM (VALUES ('internal','r','true',NULL), ('authorize','a',NULL,authority))
        AS expected(policy_name,cmd,scope,check_scope)
      LEFT JOIN pg_policy p ON p.polrelid = target AND p.polname = expected.policy_name
      WHERE p.oid IS NULL OR NOT p.polpermissive OR p.polroles <> ARRAY[owner_id] OR p.polcmd::text <> expected.cmd
        OR pg_get_expr(p.polqual,target) IS DISTINCT FROM expected.scope
        OR regexp_replace(pg_get_expr(p.polwithcheck,target), '::name|::text|[[:space:]]', '', 'g')
          IS DISTINCT FROM regexp_replace(expected.check_scope, '[[:space:]]', '', 'g')
    ) THEN RAISE EXCEPTION 'Invalid continuity authorization policy'; END IF;
  END LOOP;

  -- guard.mjs independently compares all bodies with the ordered, pinned SQL.
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = schema_id) <> 5 OR EXISTS (
    SELECT FROM (VALUES
      ('verify_closure()','trigger','plpgsql',false,false,NULL),
      ('apply_suspension()','trigger','plpgsql',false,false,NULL),
      ('guard_write()','trigger','plpgsql',true,false,NULL),
      ('is_closed(uuid)','boolean','sql',true,true,'company_id'),
      ('status(uuid)','record','plpgsql',true,true,
        'tenant,state,effective_at,read_only_until,retain_until,backup_rotate_at,points_policy')
    ) AS expected(signature,result_type,lang,definer,app_execute,arg_names)
    LEFT JOIN pg_proc f ON f.oid = ('continuity.' || expected.signature)::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prokind <> 'f' OR f.prosecdef <> expected.definer
      OR f.prorettype <> expected.result_type::regtype OR f.proretset <> (expected.result_type = 'record')
      OR f.proleakproof OR f.proparallel <> 'u' OR f.pronargdefaults <> 0 OR f.proisstrict OR f.provariadic <> 0
      OR f.provolatile <> 'v' OR f.prolang <> (SELECT oid FROM pg_language WHERE lanname = expected.lang)
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR f.proargnames IS DISTINCT FROM string_to_array(expected.arg_names,',')
      OR f.proargmodes IS DISTINCT FROM CASE WHEN f.proname = 'status' THEN ARRAY['i','t','t','t','t','t','t']::"char"[] END
      OR f.proallargtypes IS DISTINCT FROM CASE WHEN f.proname = 'status' THEN ARRAY[
        'uuid'::regtype,'text'::regtype,'timestamptz'::regtype,'timestamptz'::regtype,
        'timestamptz'::regtype,'timestamptz'::regtype,'text'::regtype]::oid[] END
      OR has_function_privilege(owner_id,f.oid,'EXECUTE') IS NOT TRUE
      OR has_function_privilege(app_id,f.oid,'EXECUTE') IS DISTINCT FROM expected.app_execute
      OR has_function_privilege(pricing_id,f.oid,'EXECUTE') IS NOT FALSE
      OR EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) g WHERE g.grantee <> owner_id
        AND (NOT expected.app_execute OR g.grantee <> app_id OR g.is_grantable))
  ) THEN RAISE EXCEPTION 'Invalid continuity function or execution grant'; END IF;

  -- Compare both directions. A missing guard cannot be offset by adding one
  -- elsewhere. Match 0529's native child tables even without a company column.
  IF EXISTS (
    WITH protected AS (
      SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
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
    ), expected(tbl,trg,helper,events) AS (
      SELECT oid, 'a00_continuity_write_guard', 'continuity.guard_write()'::regprocedure::oid, 31 FROM protected
      UNION ALL
      SELECT ('continuity.' || s.tbl)::regclass::oid, s.trg, ('continuity.' || s.helper || '()')::regprocedure::oid, s.events
      FROM (VALUES
        ('closures','closure_authority','verify_closure',31),
        ('suspensions','suspension_authority','verify_closure',31),
        ('closures','continuity_no_truncate','verify_closure',34),
        ('suspensions','continuity_no_truncate','verify_closure',34),
        ('suspensions','apply_suspension','apply_suspension',5)
      ) s(tbl,trg,helper,events)
    ), actual AS (
      SELECT t.*, c.relowner, c.relpersistence FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_proc f ON f.oid = t.tgfoid
      WHERE (c.relnamespace = schema_id AND NOT t.tgisinternal)
        OR f.pronamespace = schema_id OR t.tgname = 'a00_continuity_write_guard'
    )
    SELECT FROM expected e FULL JOIN actual t ON t.tgrelid = e.tbl AND t.tgname::text = e.trg
    WHERE e.tbl IS NULL OR t.oid IS NULL OR t.relowner <> owner_id OR t.relpersistence <> 'p'
      OR t.tgfoid <> e.helper OR t.tgtype <> e.events OR t.tgenabled <> 'O' OR t.tgisinternal
      OR t.tgparentid <> 0 OR t.tgconstraint <> 0 OR t.tgdeferrable OR t.tginitdeferred
      OR t.tgnargs <> 0 OR octet_length(t.tgargs) <> 0 OR cardinality(t.tgattr) <> 0 OR t.tgqual IS NOT NULL
      OR t.tgoldtable IS NOT NULL OR t.tgnewtable IS NOT NULL
      OR has_table_privilege(app_id,e.tbl,'TRIGGER,TRUNCATE') OR has_table_privilege(pricing_id,e.tbl,'TRIGGER,TRUNCATE')
  ) THEN RAISE EXCEPTION 'Missing, unexpected or invalid continuity trigger'; END IF;

  -- Suspension relies on the native 0521 generation rotation after the
  -- continuity guard has checked the old identity.
  IF NOT EXISTS (
    SELECT FROM pg_trigger t WHERE t.tgrelid = 'public.company_memberships'::regclass
      AND t.tgname = 'quote_membership_version' AND t.tgfoid = 'public.bproject_stamp_quote_membership()'::regprocedure
      AND t.tgtype = 23 AND t.tgenabled = 'O' AND NOT t.tgisinternal AND t.tgconstraint = 0
      AND t.tgnargs = 0 AND cardinality(t.tgattr) = 0 AND t.tgqual IS NULL
  ) THEN RAISE EXCEPTION 'Invalid member generation guard'; END IF;

  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'f') <> 3 OR EXISTS (
    SELECT FROM (VALUES
      ('closures','company_id','public.companies','id'),
      ('closures','company_id,subscription_id','metering.subscriptions','company_id,id'),
      ('suspensions','company_id','continuity.closures','company_id')
    ) AS expected(tbl,cols,parent_tbl,parent_cols)
    WHERE NOT EXISTS (
      SELECT FROM pg_constraint k WHERE k.conrelid = ('continuity.' || expected.tbl)::regclass
        AND k.contype = 'f' AND k.confrelid = expected.parent_tbl::regclass
        AND k.confdeltype = 'a' AND k.confupdtype = 'a' AND k.confmatchtype = 's'
        AND NOT k.condeferrable AND k.convalidated
        AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint = k.oid AND t.tgisinternal AND t.tgenabled = 'O') = 4
        AND ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY AS col(num,ord)
                  JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = col.num ORDER BY col.ord)
            = string_to_array(expected.cols,',')
        AND ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY AS col(num,ord)
                  JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = col.num ORDER BY col.ord)
            = string_to_array(expected.parent_cols,',')
    )
  ) THEN RAISE EXCEPTION 'Invalid continuity tenant or contract reference'; END IF;

  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = schema_id) <> 5 OR EXISTS (
    SELECT FROM (VALUES
      ('closures','closures_pkey','company_id',true),
      ('suspensions','suspensions_company_id_operation_id_pk','company_id,operation_id',true),
      ('suspensions','suspension_evidence','company_id,evidence_hash',false),
      ('suspensions','suspension_approval','company_id,owner_approval_hash',false),
      ('suspensions','suspension_target','company_id,target_user_id,target_generation',false)
    ) AS expected(tbl,idx,keys,is_primary)
    LEFT JOIN pg_index i ON i.indexrelid = ('continuity.' || expected.idx)::regclass
    WHERE i.indrelid IS DISTINCT FROM ('continuity.' || expected.tbl)::regclass
      OR NOT i.indisunique OR i.indisprimary <> expected.is_primary OR NOT i.indimmediate
      OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
      OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR i.indnatts <> i.indnkeyatts
      OR ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(1,i.indnkeyatts) k)
         IS DISTINCT FROM string_to_array(expected.keys,',')
  ) THEN RAISE EXCEPTION 'Invalid continuity receipt uniqueness'; END IF;

  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'c') <> 4 OR EXISTS (
    SELECT FROM (VALUES
      ('closures','closure_proof',proof),
      ('closures','closure_policy',deadlines),
      ('suspensions','suspension_proof',proof),
      ('suspensions','suspension_target_distinct',$p$
        target_user_id <> issuer_user_id AND target_user_id <> owner_user_id AND target_user_id <> 'local-board'$p$)
    ) AS expected(tbl,check_name,predicate)
    LEFT JOIN pg_constraint k ON k.conrelid = ('continuity.' || expected.tbl)::regclass AND k.conname = expected.check_name
    WHERE k.oid IS NULL OR k.contype <> 'c' OR NOT k.convalidated OR k.connoinherit
      OR regexp_replace(pg_get_expr(k.conbin,k.conrelid), '::text|[[:space:]()]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.predicate, '[[:space:]()]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid continuity proof, target or deadline'; END IF;
END $continuity$;
