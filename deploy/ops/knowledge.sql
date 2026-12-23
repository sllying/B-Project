-- 0528. Read the catalog as the private PG peer and as bproject_app.
-- No impersonation, helper calls, rule projections or evidence lookups.
DO $knowledge$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  schema_id constant oid := 'knowledge'::regnamespace;
  source_cols constant text := 'company_id,id,quote_id,line_id,line_version,evidence_version_digest,evidence_digest';
  tenant_guard constant text := $p$((company_id) = current_setting('bproject.company_id', true))$p$;
  owner_guard constant text := $p$(coordination.generation(company_id, ARRAY['owner']) IS NOT NULL)$p$;
  candidate_guard constant text := '(' || owner_guard || $p$ OR (
    (proposer_user_id = current_setting('bproject.user_id', true)) AND (proposer_generation = coordination.generation(company_id))))$p$;
  source_guard constant text := 'knowledge.source_visible(company_id, quote_id)';
  rule_cols constant text := 'product,unit,customer_digest,min_quantity,max_quantity,outcome,effective_from,effective_until,supersedes_version_id';
  evidence_check constant text := $p$((line_version > 0) AND (evidence_version_digest ~ '^[0-9a-f]{64}$')
    AND (evidence_digest ~ '^[0-9a-f]{64}$'))$p$;
  -- Match the session's rendering of timestamptz constants without changing its zone.
  rule_check constant text := format($p$
    length(product) >= 1 AND length(product) <= 256 AND length(unit) >= 1 AND length(unit) <= 256
    AND (customer_digest IS NULL OR customer_digest ~ '^[0-9a-f]{64}$')
    AND min_quantity > 0 AND max_quantity >= min_quantity
    AND outcome = ANY (ARRAY['allow','hold']) AND supersedes_version_id IS DISTINCT FROM id
    AND effective_from >= %1$L::timestamp with time zone AND effective_from < %2$L::timestamp with time zone
    AND (effective_until IS NULL OR (effective_until > effective_from AND effective_until < %2$L::timestamp with time zone))$p$,
    timestamptz '0001-01-01 00:00:00+00', timestamptz '10000-01-01 00:00:00+00');
  target oid;
  spec record;
BEGIN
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
    OR (SELECT count(*) FROM pg_class WHERE relnamespace = schema_id AND relkind <> 'i') <> 4
  THEN RAISE EXCEPTION 'Invalid knowledge schema or roles'; END IF;

  -- The only app updates are the candidate transition and closing knowledge
  -- time. Publication belongs to the database. No grants on future columns.
  FOR spec IN SELECT * FROM (VALUES
    ('candidates',source_cols || ',' || rule_cols || ',proposer_user_id,proposer_generation,created_at,status,version,'
      || 'decided_by_user_id,decided_generation,decided_at','status'),
    ('versions','company_id,id,rule_type,domain,authority,' || rule_cols
      || ',known_from,known_until,revoked_by_user_id,revoked_generation','known_until'),
    ('decisions',source_cols || ',actor_user_id,actor_generation,preview_digest,previewed_at,version_ids,effective_at,known_at',''),
    ('receipts','company_id,id,quote_id,actor_user_id,actor_generation,session_digest,idempotency_key,request_hash,'
      || 'action,target_id,version,created_at','')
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
          a.attidentity <> '' OR a.attgenerated <> ''
          OR a.atttypmod <> CASE WHEN a.atttypid = 'timestamptz'::regtype THEN 3 ELSE -1 END
          OR a.atttypid <> CASE
            WHEN a.attname IN ('company_id','id','quote_id','line_id','target_id','supersedes_version_id')
              OR a.attname ~ '_generation$' THEN 'uuid'::regtype
            WHEN a.attname IN ('line_version','version','authority','min_quantity','max_quantity') THEN 'integer'::regtype
            WHEN a.attname = 'version_ids' THEN 'uuid[]'::regtype
            WHEN a.attname ~ '_(at|from|until)$' THEN 'timestamptz'::regtype ELSE 'text'::regtype END
          OR a.attnotnull = (a.attname IN ('customer_digest','effective_until','supersedes_version_id','known_until',
            'decided_by_user_id','decided_generation','decided_at','revoked_by_user_id','revoked_generation'))
          OR NOT has_column_privilege(app_id,target,a.attnum,'SELECT')
          OR has_column_privilege(app_id,target,a.attnum,'INSERT') <> (spec.tbl <> 'versions')
          OR has_column_privilege(app_id,target,a.attnum,'UPDATE') <> (a.attname::text = spec.writable)
        )
      )
      OR EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) g WHERE c.oid = target AND g.grantee <> owner_id)
      OR EXISTS (SELECT FROM pg_attribute a, aclexplode(a.attacl) g WHERE a.attrelid = target AND g.grantee <> owner_id
        AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT','UPDATE')))
    THEN RAISE EXCEPTION 'Invalid knowledge table, columns or privileges'; END IF;
  END LOOP;

  -- The migrator can only read the tenant slice and insert a publication.
  -- Keep parentheses on mixed AND/OR guards so identity cannot bypass source access.
  IF (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = schema_id) <> 13
      OR EXISTS (
    SELECT FROM (VALUES
      ('candidates','guard_read','r',owner_id,tenant_guard,NULL),
      ('versions','guard_read','r',owner_id,tenant_guard,NULL),
      ('decisions','guard_read','r',owner_id,tenant_guard,NULL),
      ('receipts','guard_read','r',owner_id,tenant_guard,NULL),
      ('versions','publish','a',owner_id,NULL,'(' || tenant_guard || ' AND ' || owner_guard || ')'),
      ('candidates','candidate_read','r',app_id,'(' || candidate_guard || ' AND ' || source_guard || ')',NULL),
      ('candidates','candidate_propose','a',app_id,NULL,$p$((status = 'pending') AND (version = 1)
        AND (proposer_user_id = current_setting('bproject.user_id', true))
        AND (proposer_generation = coordination.generation(company_id)) AND $p$ || source_guard || ')'),
      ('candidates','candidate_decide','w',app_id,
        $p$((status = 'pending') AND $p$ || candidate_guard || ' AND ' || source_guard || ')',
        $p$((status <> 'pending') AND (decided_by_user_id = current_setting('bproject.user_id', true))
          AND (decided_generation = coordination.generation(company_id)) AND $p$ || source_guard || ')'),
      ('versions','version_read','r',app_id, owner_guard || $p$ OR EXISTS (
        SELECT FROM knowledge.candidates c WHERE c.company_id = versions.company_id AND c.id = versions.id
          AND c.proposer_user_id = current_setting('bproject.user_id', true)
          AND c.proposer_generation = coordination.generation(c.company_id) AND c.status = 'approved')$p$,NULL),
      ('versions','version_revoke','w',app_id,'known_until IS NULL AND ' || owner_guard || $p$ AND EXISTS (
        SELECT FROM knowledge.candidates c WHERE c.company_id = versions.company_id AND c.id = versions.id)$p$,
        $p$((known_until IS NOT NULL) AND (revoked_by_user_id = current_setting('bproject.user_id', true))
          AND (revoked_generation = coordination.generation(company_id, ARRAY['owner'])))$p$),
      ('decisions','decision_read','r',app_id,'(' || owner_guard || ' AND ' || source_guard || ')',NULL),
      ('decisions','decision_confirm','a',app_id,NULL,
        $p$((actor_user_id = current_setting('bproject.user_id', true))
          AND (actor_generation = coordination.generation(company_id, ARRAY['owner'])) AND $p$ || source_guard || ')'),
      ('receipts','own_receipt','*',app_id,$p$((actor_user_id = current_setting('bproject.user_id', true))
        AND (actor_generation = coordination.generation(company_id)) AND (session_digest = knowledge.session_digest(company_id))
        AND $p$ || source_guard || $p$ AND ((action = ANY (ARRAY['propose','withdraw'])) OR $p$ || owner_guard || '))',NULL)
    ) AS expected(tbl,policy_name,cmd,role_id,scope,check_scope)
    LEFT JOIN pg_policy p ON p.polrelid = ('knowledge.' || expected.tbl)::regclass AND p.polname = expected.policy_name
    CROSS JOIN LATERAL (VALUES (CASE WHEN expected.policy_name IN ('version_read','version_revoke')
      THEN '[[:space:]()]' ELSE '[[:space:]]' END)) AS strip(pattern)
    WHERE p.oid IS NULL OR NOT p.polpermissive OR p.polroles <> ARRAY[expected.role_id] OR p.polcmd::text <> expected.cmd
      OR regexp_replace(pg_get_expr(p.polqual,p.polrelid), '::text|' || strip.pattern, '', 'g')
        IS DISTINCT FROM regexp_replace(expected.scope, strip.pattern, '', 'g')
      OR regexp_replace(pg_get_expr(p.polwithcheck,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.check_scope, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid knowledge tenant, source, owner or receipt policy'; END IF;

  -- guard.mjs separately compares every function body to the pinned migration.
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = schema_id) <> 17 OR EXISTS (
    SELECT FROM (VALUES
      ('lock_company(uuid)','void','plpgsql',true,true,'tenant'),
      ('current_time(uuid)','timestamptz','plpgsql',true,true,'tenant'),
      ('can_finalize(uuid,uuid,text,uuid)','boolean','sql',false,false,'tenant,source_quote,member_id,generation'),
      ('source_visible(uuid,uuid)','boolean','sql',true,true,'tenant,source_quote'),
      ('digest(text[])','text','sql',false,false,'parts'),
      ('selector(text)','text','sql',false,false,'label'),
      ('signed_line(uuid,uuid,uuid,integer,text,text)','record','sql',false,false,
        'tenant,source_quote,source_line,revision,version_digest,evidence_digest,product,unit,customer_digest,quantity'),
      ('check_target(knowledge.candidates)','void','plpgsql',false,false,'proposal'),
      ('guard_candidate()','trigger','plpgsql',true,false,NULL),
      ('publish_candidate()','trigger','plpgsql',true,false,NULL),
      ('close_version()','trigger','plpgsql',true,false,NULL),
      ('allow_inputs(uuid,timestamptz,text,text,text,integer,uuid[])','uuid[]','plpgsql',false,false,
        'tenant,instant,sku,uom,customer_key,amount,claimed'),
      ('guard_decision()','trigger','plpgsql',true,false,NULL),
      ('receipt_taken(uuid,text)','boolean','sql',true,true,'tenant,request_key'),
      ('session_digest(uuid)','text','sql',true,true,'tenant'),
      ('guard_receipt()','trigger','plpgsql',true,false,NULL),
      ('seal_transition()','trigger','plpgsql',true,false,NULL)
    ) AS expected(signature,result_type,lang,definer,app_execute,arg_names)
    LEFT JOIN pg_proc f ON f.oid = ('knowledge.' || expected.signature)::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prokind <> 'f' OR f.prosecdef <> expected.definer
      OR f.prorettype <> expected.result_type::regtype OR f.proretset <> (expected.result_type = 'record')
      OR f.proleakproof OR f.proparallel <> 'u' OR f.pronargdefaults <> 0
      OR f.proisstrict <> (f.proname IN ('digest','selector'))
      OR f.provolatile::text <> CASE WHEN f.proname IN ('digest','selector') THEN 'i' ELSE 'v' END
      OR f.provariadic <> CASE WHEN f.proname = 'digest' THEN 'text'::regtype::oid ELSE 0::oid END
      OR f.prolang <> (SELECT oid FROM pg_language WHERE lanname = expected.lang)
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR f.proargnames IS DISTINCT FROM string_to_array(expected.arg_names,',')
      OR (f.proname = 'signed_line' AND f.proallargtypes IS DISTINCT FROM
        ARRAY['uuid'::regtype,'uuid'::regtype,'uuid'::regtype,'integer'::regtype,'text'::regtype,'text'::regtype,
              'text'::regtype,'text'::regtype,'text'::regtype,'integer'::regtype]::oid[])
      OR has_function_privilege(owner_id,f.oid,'EXECUTE') IS NOT TRUE
      OR has_function_privilege(app_id,f.oid,'EXECUTE') IS DISTINCT FROM expected.app_execute
      OR has_function_privilege(pricing_id,f.oid,'EXECUTE') IS NOT FALSE
      OR EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) g WHERE g.grantee <> owner_id
        AND (NOT expected.app_execute OR g.grantee <> app_id OR g.is_grantable))
  ) THEN RAISE EXCEPTION 'Invalid knowledge function or execution grant'; END IF;

  -- Only an approval publishes. All other triggers must fire unconditionally,
  -- including the three initially deferred checks at commit.
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
      JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal
        -- Only the 0529 trigger. continuity.sql requires the exact full set.
        AND NOT (c.relnamespace = schema_id AND t.tgname = 'a00_continuity_write_guard'
          AND t.tgfoid = 'continuity.guard_write()'::regprocedure AND t.tgtype = 31 AND t.tgenabled = 'O'
          AND t.tgnargs = 0 AND t.tgqual IS NULL AND cardinality(t.tgattr) = 0 AND t.tgconstraint = 0)
        AND (f.pronamespace = schema_id OR c.relnamespace = schema_id)) <> 8 OR EXISTS (
    SELECT FROM (VALUES
      ('candidates','candidate_guard','guard_candidate',23,false),
      ('candidates','candidate_publish','publish_candidate',17,false),
      ('versions','version_close','close_version',19,false),
      ('decisions','decision_guard','guard_decision',7,false),
      ('receipts','receipt_guard','guard_receipt',7,false),
      ('candidates','candidate_receipt','seal_transition',21,true),
      ('versions','revocation_receipt','seal_transition',17,true),
      ('decisions','decision_receipt','seal_transition',5,true)
    ) AS expected(tbl,trigger_name,helper,events,deferred_check)
    LEFT JOIN pg_trigger t ON t.tgrelid = ('knowledge.' || expected.tbl)::regclass AND t.tgname = expected.trigger_name
    WHERE t.oid IS NULL OR t.tgisinternal OR t.tgenabled <> 'O' OR t.tgnargs <> 0 OR t.tgtype <> expected.events
      OR t.tgfoid <> ('knowledge.' || expected.helper || '()')::regprocedure
      OR cardinality(t.tgattr) <> 0 OR t.tgdeferrable <> expected.deferred_check
      OR t.tginitdeferred <> expected.deferred_check OR (t.tgconstraint <> 0) <> expected.deferred_check
      OR (t.tgqual IS NOT NULL) <> (expected.trigger_name = 'candidate_publish')
      OR (expected.trigger_name = 'candidate_publish' AND
        regexp_replace(substring(pg_get_triggerdef(t.oid) FROM ' WHEN (.*) EXECUTE '),'::text|[[:space:]()]','','g')
          IS DISTINCT FROM $p$new.status='approved'$p$)
  ) THEN RAISE EXCEPTION 'Invalid knowledge publication, decision or receipt trigger'; END IF;

  -- A source is an exact signed history revision, never just a line ID.
  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'f') <> 5 OR EXISTS (
    SELECT FROM (VALUES
      ('candidates','company_id,quote_id,line_id,line_version','public.quote_line_history','company_id,quote_id,line_id,line_version'),
      ('decisions','company_id,quote_id,line_id,line_version','public.quote_line_history','company_id,quote_id,line_id,line_version'),
      ('versions','company_id,id','knowledge.candidates','company_id,id'),
      ('versions','company_id,supersedes_version_id','knowledge.versions','company_id,id'),
      ('receipts','company_id,quote_id','public.quotes','company_id,id')
    ) AS expected(tbl,cols,parent_tbl,parent_cols)
    WHERE NOT EXISTS (
      SELECT FROM pg_constraint k WHERE k.conrelid = ('knowledge.' || expected.tbl)::regclass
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
  ) THEN RAISE EXCEPTION 'Invalid knowledge source or tenant references'; END IF;

  -- One request per actor/key, one receipt per transition and one decision
  -- per preview. All graph and history indexes must be complete.
  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = schema_id) <> 13 OR EXISTS (
    SELECT FROM (VALUES
      ('candidates','candidates_company_id_id_pk','company_id,id',true,true),
      ('versions','versions_company_id_id_pk','company_id,id',true,true),
      ('decisions','decisions_company_id_id_pk','company_id,id',true,true),
      ('receipts','receipts_company_id_id_pk','company_id,id',true,true),
      ('decisions','knowledge_preview_once','company_id,preview_digest',true,false),
      ('receipts','knowledge_request_once','company_id,actor_user_id,idempotency_key',true,false),
      ('receipts','knowledge_transition_once','company_id,target_id,version',true,false),
      ('candidates','knowledge_candidates_quote','company_id,quote_id,created_at,id',false,false),
      ('decisions','knowledge_decision_history','company_id,quote_id,line_id,known_at',false,false),
      ('decisions','knowledge_decision_clock','company_id,known_at',false,false),
      ('versions','knowledge_active_graph','company_id,rule_type,known_until,effective_from',false,false),
      ('versions','knowledge_published','company_id,known_from',false,false),
      ('versions','knowledge_revoked','company_id,known_until',false,false)
    ) AS expected(tbl,idx,keys,is_unique,is_primary)
    LEFT JOIN pg_index i ON i.indexrelid = ('knowledge.' || expected.idx)::regclass
    WHERE i.indrelid IS DISTINCT FROM ('knowledge.' || expected.tbl)::regclass
      OR i.indisunique <> expected.is_unique OR i.indisprimary <> expected.is_primary
      OR (i.indisunique AND NOT i.indimmediate) OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
      OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR i.indnatts <> i.indnkeyatts
      OR ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(1,i.indnkeyatts) k)
         IS DISTINCT FROM string_to_array(expected.keys,',')
  ) THEN RAISE EXCEPTION 'Invalid knowledge graph, history or receipt indexes'; END IF;

  -- PG 17 rewrites IN to ANY and expands BETWEEN into two inequalities.
  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'c') <> 9 OR EXISTS (
    SELECT FROM (VALUES
      ('candidates','knowledge_candidate_evidence',evidence_check),
      ('decisions','knowledge_decision_evidence',evidence_check),
      ('candidates','knowledge_candidate_state',$p$(
        ((status = 'pending') AND (version = 1) AND (decided_by_user_id IS NULL)
          AND (decided_generation IS NULL) AND (decided_at IS NULL))
        OR ((version = 2) AND (decided_by_user_id IS NOT NULL) AND (decided_generation IS NOT NULL)
          AND (decided_at IS NOT NULL) AND (decided_at >= created_at)
          AND (((status = ANY (ARRAY['approved','rejected'])) AND (decided_by_user_id <> proposer_user_id))
            OR ((status = 'withdrawn') AND (decided_by_user_id = proposer_user_id)
              AND (decided_generation = proposer_generation)))))$p$),
      ('versions','knowledge_version_type',$p$((rule_type = 'purchase_commitment') AND (domain = 'procurement')
        AND (authority = 2))$p$),
      ('versions','knowledge_recognition',$p$(isfinite(known_from) AND (
        ((known_until IS NULL) AND (revoked_by_user_id IS NULL) AND (revoked_generation IS NULL))
        OR ((known_until IS NOT NULL) AND isfinite(known_until) AND (known_until > known_from)
          AND (revoked_by_user_id IS NOT NULL) AND (revoked_generation IS NOT NULL))))$p$),
      ('receipts','knowledge_receipt_scope',$p$(
        (session_digest ~ '^[0-9a-f]{64}$') AND (idempotency_key ~ '^[0-9a-f]{64}$') AND (request_hash ~ '^[0-9a-f]{64}$')
        AND (((version = 1) AND (action = ANY (ARRAY['propose','confirm'])))
          OR ((version = 2) AND (action = ANY (ARRAY['approve','reject','withdraw'])))
          OR ((version = 3) AND (action = 'revoke'))))$p$)
    ) AS expected(tbl,check_name,predicate)
    LEFT JOIN pg_constraint k ON k.conrelid = ('knowledge.' || expected.tbl)::regclass AND k.conname = expected.check_name
    WHERE k.oid IS NULL OR k.contype <> 'c' OR NOT k.convalidated OR k.connoinherit
      OR regexp_replace(pg_get_expr(k.conbin,k.conrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.predicate, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid knowledge state, evidence or receipt constraints'; END IF;

  IF EXISTS (
    SELECT FROM (VALUES
      ('candidates','knowledge_candidate_rule',rule_check),
      ('versions','knowledge_version_rule',rule_check),
      ('decisions','knowledge_positive_check',$p$
        preview_digest ~ '^[0-9a-f]{64}$' AND cardinality(version_ids) >= 1 AND cardinality(version_ids) <= 1024
        AND array_ndims(version_ids) = 1 AND array_position(version_ids, NULL::uuid) IS NULL
        AND effective_at = known_at AND isfinite(known_at)
        AND previewed_at <= known_at AND known_at < previewed_at + '00:05:00'::interval$p$)
    ) AS expected(tbl,check_name,predicate)
    LEFT JOIN pg_constraint k ON k.conrelid = ('knowledge.' || expected.tbl)::regclass AND k.conname = expected.check_name
    WHERE k.oid IS NULL OR k.contype <> 'c' OR NOT k.convalidated OR k.connoinherit
      OR regexp_replace(pg_get_expr(k.conbin,k.conrelid), '::text|[[:space:]()]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.predicate, '[[:space:]()]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid knowledge scope or positive decision constraints'; END IF;
END $knowledge$;
