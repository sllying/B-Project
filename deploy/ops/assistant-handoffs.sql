-- 0527. PG 17 private peer and read-only application login. Never call
-- a definer, assume an identity, or return a candidate or receipt.
DO $assistant_handoffs$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  schema_id constant oid := 'assistant_handoffs'::regnamespace;
  target oid;
  spec record;
  same_session constant text := $p$(user_id = current_setting('bproject.user_id', true))
    AND (session_id = current_setting('bproject.session_id', true))$p$;
  generation_check constant text := $p$(membership_generation =
    coordination.generation(company_id, ARRAY['owner','admin','member','operator']))$p$;
  same_generation constant text := '(membership_generation = coordination.generation(company_id))';
BEGIN
  -- Login ability is checked by verify.sql and by both actual logins.
  IF current_setting('server_version_num')::int / 10000 <> 17 OR current_setting('row_security') <> 'on'
    OR current_setting('session_replication_role') <> 'origin'
    OR EXISTS (SELECT FROM pg_roles WHERE oid IN (app_id,pricing_id,owner_id)
        AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member IN (app_id,pricing_id,owner_id)
               OR roleid IN (app_id,pricing_id,owner_id))
    OR (SELECT nspowner FROM pg_namespace WHERE oid = schema_id) <> owner_id
    OR NOT has_schema_privilege(app_id,schema_id,'USAGE') OR has_schema_privilege(app_id,schema_id,'CREATE')
    OR has_schema_privilege(pricing_id,schema_id,'USAGE,CREATE')
    OR EXISTS (SELECT FROM pg_namespace n, aclexplode(n.nspacl) g WHERE n.oid = schema_id
      AND g.grantee <> owner_id AND (g.grantee <> app_id OR g.is_grantable))
    OR (SELECT count(*) FROM pg_class WHERE relnamespace = schema_id AND relkind <> 'i') <> 2
  THEN RAISE EXCEPTION 'Invalid assistant handoff schema or roles'; END IF;

  -- Drizzle names every column on INSERT, including DEFAULTs. No table
  -- grant may extend to future columns. Artifact reads require read_artifact.
  FOR spec IN SELECT * FROM (VALUES
    ('handoffs','company_id,id,created_at,session_id,membership_generation,user_id,viewer_revision,issue_id,'
      || 'card_version,delegation_id,selection,package_digest,expires_at,version,status,artifact,artifact_digest',
      'version,status,artifact,artifact_digest'),
    ('receipts','company_id,id,created_at,session_id,membership_generation,actor_user_id,idempotency_key,'
      || 'request_hash,action,target_id,version','')
  ) AS s(tbl,cols,writable) LOOP
    SELECT oid INTO target FROM pg_class WHERE relnamespace = schema_id AND relname = spec.tbl
      AND oid >= 16384 AND relkind = 'r' AND relpersistence = 'p' AND relowner = owner_id
      AND relrowsecurity AND relforcerowsecurity AND NOT (relhassubclass OR relispartition OR relhasrules);
    IF target IS NULL OR has_table_privilege(app_id,target,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR has_any_column_privilege(app_id,target,'REFERENCES')
      OR has_any_column_privilege(pricing_id,target,'SELECT,INSERT,UPDATE,REFERENCES')
      OR has_table_privilege(pricing_id,target,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = target AND a.attnum > 0
               AND NOT a.attisdropped ORDER BY a.attnum) IS DISTINCT FROM string_to_array(spec.cols,',')
      OR EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = target AND a.attnum > 0 AND NOT a.attisdropped AND (
          a.attidentity <> '' OR a.attgenerated <> '' OR a.atttypmod <> -1
          OR a.atttypid <> CASE
            WHEN a.attname IN ('company_id','id','issue_id','membership_generation','delegation_id','target_id') THEN 'uuid'::regtype
            WHEN a.attname IN ('version','card_version') THEN 'integer'::regtype
            WHEN a.attname IN ('selection','artifact') THEN 'jsonb'::regtype
            WHEN a.attname ~ '_at$' THEN 'timestamptz'::regtype ELSE 'text'::regtype END
          OR a.attnotnull = (a.attname IN ('artifact','artifact_digest'))
          OR NOT has_column_privilege(app_id,target,a.attnum,'INSERT')
          OR has_column_privilege(app_id,target,a.attnum,'SELECT') <> (a.attname <> 'artifact')
          OR has_column_privilege(app_id,target,a.attnum,'UPDATE') <>
             (a.attname::text = ANY(string_to_array(spec.writable,',')))
        )
      )
      OR EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) g WHERE c.oid = target AND g.grantee <> owner_id)
      OR EXISTS (SELECT FROM pg_attribute a, aclexplode(a.attacl) g WHERE a.attrelid = target AND g.grantee <> owner_id
        AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT','UPDATE')))
      OR (SELECT count(*) FROM pg_policy WHERE polrelid = target) <> 2
      OR NOT EXISTS (
        SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polname = 'internal' AND p.polpermissive
          AND p.polcmd = '*' AND p.polroles = ARRAY[owner_id] AND pg_get_expr(p.polqual,target) = 'true'
          AND pg_get_expr(p.polwithcheck,target) = 'true'
      )
    THEN RAISE EXCEPTION 'Invalid assistant handoff relation, columns or privileges'; END IF;
  END LOOP;

  -- A new login or owner can only use the dedicated redacted lookup and
  -- withdrawal. Neither may inherit the old session's direct visibility.
  IF EXISTS (
    SELECT FROM (VALUES
      ('handoffs','original_session','(' || same_session || ' AND ' || same_generation || ')',
        '(' || same_session || ' AND ' || generation_check || ' AND (status <> ''revoked''))'),
      ('receipts','own_receipt','(' || replace(same_session,'(user_id =','(actor_user_id =')
        || ' AND ' || same_generation || ')',NULL)
    ) AS expected(tbl,policy_name,scope,check_scope)
    LEFT JOIN pg_policy p ON p.polrelid = ('assistant_handoffs.' || expected.tbl)::regclass AND p.polname = expected.policy_name
    WHERE p.oid IS NULL OR NOT p.polpermissive OR p.polroles <> ARRAY[app_id] OR p.polcmd <> '*'
      OR regexp_replace(pg_get_expr(p.polqual,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.scope, '[[:space:]]', '', 'g')
      OR regexp_replace(pg_get_expr(p.polwithcheck,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.check_scope, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid assistant handoff session or receipt policy'; END IF;

  -- guard.mjs also compares the bodies against the migration on every start.
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = schema_id) <> 8 OR EXISTS (
    SELECT FROM (VALUES
      ('eligible(assistant_handoffs.handoffs)','boolean','sql',false),
      ('active_handoff(uuid,uuid,integer)','boolean','sql',true),
      ('read_artifact(uuid,uuid,integer)','jsonb','sql',true),
      ('other_handoffs(uuid)','record','sql',true),
      ('revoke(uuid,uuid,integer)','integer','sql',true),
      ('guard_transition()','trigger','plpgsql',false),
      ('guard_receipt()','trigger','plpgsql',false),
      ('verify_transition()','trigger','plpgsql',false)
    ) AS expected(signature,result_type,lang,app_execute)
    LEFT JOIN pg_proc f ON f.oid = ('assistant_handoffs.' || expected.signature)::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prokind <> 'f' OR f.prosecdef <> (f.proname <> 'eligible')
      OR f.prorettype <> expected.result_type::regtype OR f.proretset <> (expected.result_type = 'record')
      OR f.proisstrict OR f.proleakproof OR f.provolatile <> 'v' OR f.proparallel <> 'u'
      OR f.pronargdefaults <> 0 OR f.provariadic <> 0 OR f.prolang <> (SELECT oid FROM pg_language WHERE lanname = expected.lang)
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR f.proargnames IS DISTINCT FROM CASE
        WHEN f.proname = 'eligible' THEN ARRAY['h']
        WHEN f.proname = 'other_handoffs' THEN ARRAY['tenant','id','version','status','expires_at','mine']
        WHEN expected.app_execute THEN ARRAY['tenant','target','expected'] END
      OR (f.proname = 'other_handoffs' AND f.proallargtypes IS DISTINCT FROM
        ARRAY['uuid'::regtype,'uuid'::regtype,'integer'::regtype,'text'::regtype,'timestamptz'::regtype,'boolean'::regtype]::oid[])
      OR has_function_privilege(owner_id,f.oid,'EXECUTE') IS NOT TRUE
      OR has_function_privilege(app_id,f.oid,'EXECUTE') IS DISTINCT FROM expected.app_execute
      OR has_function_privilege(pricing_id,f.oid,'EXECUTE') IS NOT FALSE
      OR EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) g WHERE g.grantee <> owner_id
        AND (NOT expected.app_execute OR g.grantee <> app_id OR g.is_grantable))
  ) THEN RAISE EXCEPTION 'Invalid assistant handoff function or execution grant'; END IF;

  -- Revalidate the deadline and matching receipt at commit. A plain AFTER
  -- trigger or UPDATE OF a subset of columns cannot enforce this contract.
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
      JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal
        -- Only the 0529 trigger. continuity.sql requires the exact full set.
        AND NOT (c.relnamespace = schema_id AND t.tgname = 'a00_continuity_write_guard'
          AND t.tgfoid = 'continuity.guard_write()'::regprocedure AND t.tgtype = 31 AND t.tgenabled = 'O'
          AND t.tgnargs = 0 AND t.tgqual IS NULL AND cardinality(t.tgattr) = 0 AND t.tgconstraint = 0)
        AND (f.pronamespace = schema_id OR c.relnamespace = schema_id)) <> 3 OR EXISTS (
    SELECT FROM (VALUES
      ('handoffs','assistant_change','guard_transition',23,false),
      ('receipts','assistant_receipt_target','guard_receipt',7,false),
      ('handoffs','assistant_transition_receipt','verify_transition',21,true)
    ) AS expected(tbl,trigger_name,helper,events,deferred_check)
    LEFT JOIN pg_trigger t ON t.tgrelid = ('assistant_handoffs.' || expected.tbl)::regclass AND t.tgname = expected.trigger_name
    WHERE t.oid IS NULL OR t.tgisinternal OR t.tgenabled <> 'O' OR t.tgnargs <> 0 OR t.tgtype <> expected.events
      OR t.tgfoid <> ('assistant_handoffs.' || expected.helper || '()')::regprocedure
      OR t.tgqual IS NOT NULL OR cardinality(t.tgattr) <> 0 OR t.tgdeferrable <> expected.deferred_check
      OR t.tginitdeferred <> expected.deferred_check OR (t.tgconstraint <> 0) <> expected.deferred_check
  ) THEN RAISE EXCEPTION 'Invalid assistant handoff transition or receipt guard'; END IF;

  -- Bind both the card and the immutable receipt to their own company.
  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'f') <> 4 OR EXISTS (
    SELECT FROM (VALUES
      ('handoffs','company_id','public.companies','id'),
      ('receipts','company_id','public.companies','id'),
      ('handoffs','company_id,issue_id','coordination.cards','company_id,issue_id'),
      ('receipts','company_id,target_id','assistant_handoffs.handoffs','company_id,id')
    ) AS expected(tbl,cols,parent_tbl,parent_cols)
    WHERE NOT EXISTS (
      SELECT FROM pg_constraint k WHERE k.conrelid = ('assistant_handoffs.' || expected.tbl)::regclass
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
  ) THEN RAISE EXCEPTION 'Invalid assistant handoff tenant references'; END IF;

  -- Exactly one request per actor/key and one receipt per handoff version.
  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = schema_id) <> 7 OR EXISTS (
    SELECT FROM (VALUES
      ('handoffs','handoffs_company_id_id_pk','company_id,id',NULL,true,true),
      ('receipts','receipts_company_id_id_pk','company_id,id',NULL,true,true),
      ('handoffs','assistant_delegation','company_id,delegation_id',NULL,true,false),
      ('receipts','assistant_request_once','company_id,actor_user_id,idempotency_key',NULL,true,false),
      ('receipts','assistant_transition_once','company_id,target_id,version',NULL,true,false),
      ('handoffs','assistant_session','company_id,user_id,session_id,created_at',NULL,false,false),
      ('handoffs','assistant_pending','company_id,issue_id,user_id,expires_at',
        $p$(status = ANY (ARRAY['pending'::text, 'imported'::text]))$p$,false,false)
    ) AS expected(tbl,idx,keys,predicate,is_unique,is_primary)
    LEFT JOIN pg_index i ON i.indexrelid = ('assistant_handoffs.' || expected.idx)::regclass
    WHERE i.indrelid IS DISTINCT FROM ('assistant_handoffs.' || expected.tbl)::regclass
      OR i.indisunique <> expected.is_unique OR i.indisprimary <> expected.is_primary
      OR (i.indisunique AND NOT i.indimmediate) OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
      OR i.indexprs IS NOT NULL OR i.indnatts <> i.indnkeyatts
      OR pg_get_expr(i.indpred,i.indrelid) IS DISTINCT FROM expected.predicate
      OR ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(1,i.indnkeyatts) k)
         IS DISTINCT FROM string_to_array(expected.keys,',')
  ) THEN RAISE EXCEPTION 'Invalid assistant handoff session or receipt indexes'; END IF;

  -- PG 17 expands BETWEEN and IN. Compare the expressions as well as their
  -- validation flags. The allowed JSON keys and byte limits are part of I0.
  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'c') <> 5 OR EXISTS (
    SELECT FROM (VALUES
      ('receipts','assistant_receipt_scope',$p$
        idempotency_key ~ '^[0-9a-f]{64}$' AND request_hash ~ '^[0-9a-f]{64}$'
        AND action = ANY (ARRAY['issue','import','confirm','reject','revoke'])
        AND version >= 1 AND version <= 4$p$),
      ('handoffs','assistant_scope',$p$
        card_version > 0 AND viewer_revision ~ '^[0-9a-f]{64}$' AND package_digest ~ '^[0-9a-f]{64}$'
        AND delegation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND delegation_id <> id AND delegation_id <> company_id AND delegation_id <> issue_id AND delegation_id <> membership_generation
        AND isfinite(created_at) AND expires_at > created_at AND expires_at <= created_at + '01:00:00'::interval$p$),
      ('handoffs','assistant_state',$p$
        ((status = 'pending' AND version = 1) OR (status = 'imported' AND version = 2)
          OR (status = ANY (ARRAY['confirmed','rejected']) AND version = 3)
          OR (status = 'revoked' AND version >= 2 AND version <= 4))
        AND (artifact IS NOT NULL) = (status = ANY (ARRAY['imported','confirmed']))
        AND (artifact_digest IS NOT NULL) = (status = ANY (ARRAY['imported','confirmed','rejected']) OR version >= 3)
        AND (artifact_digest IS NULL OR artifact_digest ~ '^[0-9a-f]{64}$')$p$),
      ('handoffs','assistant_selection',$p$
        (selection - ARRAY['template','checks'] = '{}'::jsonb AND jsonb_typeof(selection->'checks') = 'array'
          AND jsonb_array_length(selection->'checks') >= 1 AND jsonb_array_length(selection->'checks') <= 3
          AND ((selection->>'template' = 'csv_import' AND selection->'checks' <@ '["headers","rows","formulas"]'::jsonb)
            OR (selection->>'template' = 'purchase_arrival' AND selection->'checks' <@ '["batches","quantities","inspection"]'::jsonb))
          AND selection#>>'{checks,0}' IS DISTINCT FROM selection#>>'{checks,1}'
          AND selection#>>'{checks,0}' IS DISTINCT FROM selection#>>'{checks,2}'
          AND (jsonb_array_length(selection->'checks') < 3 OR selection#>>'{checks,1}' <> selection#>>'{checks,2}')) IS TRUE$p$),
      ('handoffs','assistant_candidate',$p$
        artifact IS NULL OR (
          artifact - ARRAY['version','delegationId','packageDigest','fileName','content','diff','toolName','toolVersion','evidence'] = '{}'::jsonb
          AND artifact @> jsonb_build_object('version',1,'delegationId',delegation_id,'packageDigest',package_digest,'fileName','candidate.txt')
          AND jsonb_typeof(artifact->'content') = 'string'
          AND octet_length(artifact->>'content') >= 1 AND octet_length(artifact->>'content') <= 16384
          AND (NOT (artifact ? 'diff') OR (jsonb_typeof(artifact->'diff') = 'string'
            AND octet_length(artifact->>'diff') >= 1 AND octet_length(artifact->>'diff') <= 8192))
          AND jsonb_typeof(artifact->'toolName') = 'string'
          AND octet_length(artifact->>'toolName') >= 1 AND octet_length(artifact->>'toolName') <= 64
          AND jsonb_typeof(artifact->'toolVersion') = 'string'
          AND octet_length(artifact->>'toolVersion') >= 1 AND octet_length(artifact->>'toolVersion') <= 32
          AND jsonb_typeof(artifact->'evidence') = 'array'
          AND jsonb_array_length(artifact->'evidence') >= 1 AND jsonb_array_length(artifact->'evidence') <= 8) IS TRUE$p$)
    ) AS expected(tbl,check_name,predicate)
    LEFT JOIN pg_constraint k ON k.conrelid = ('assistant_handoffs.' || expected.tbl)::regclass AND k.conname = expected.check_name
    WHERE k.oid IS NULL OR k.contype <> 'c' OR NOT k.convalidated OR k.connoinherit
      OR regexp_replace(pg_get_expr(k.conbin,k.conrelid), '::text\[\]|::text|::unknown|[[:space:]()]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.predicate, '[[:space:]()]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid assistant handoff scope, candidate or receipt constraints'; END IF;
END $assistant_handoffs$;
