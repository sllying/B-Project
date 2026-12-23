-- 0525 only. Run as the PG peer and again in a read-only application
-- transaction. Inspect metadata only, even when there are no grants yet.
DO $channels$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  schema_id oid;
  target oid;
  spec record;
  owner_scope constant text := $p$(coordination.generation(company_id, ARRAY['owner']) IS NOT NULL)$p$;
  self_scope constant text := $p$((user_id = current_setting('bproject.user_id', true))
    AND (membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator'])))$p$;
  grant_columns constant text := 'company_id,id,created_at,version,granted_by_user_id,granted_by_generation,expires_at,revoked_at,';
BEGIN
  SELECT oid INTO schema_id FROM pg_namespace WHERE nspname = 'channels' AND nspowner = owner_id;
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
    OR (SELECT count(*) FROM pg_class WHERE relnamespace = schema_id AND relkind <> 'i') <> 4
  THEN RAISE EXCEPTION 'Invalid channel schema or roles' USING ERRCODE = '42501'; END IF;

  -- Pin the entire column set as well as effective access. In particular a
  -- table-level SELECT would expose the hashes on a grant, even with RLS.
  FOR spec IN SELECT * FROM (VALUES
    ('slack_groups',grant_columns || 'installation_revision,channel_hash,channel_hint,direction,message_type,hourly_limit',
      'created_at,channel_hash','version,revoked_at'),
    ('slack_bindings',grant_columns || 'group_id,user_id,membership_generation,user_hash,user_hint,nonce_hash,nonce_expires_at,bound_at,last_received_at',
      'created_at,user_hash,nonce_hash','version,revoked_at,nonce_hash,nonce_expires_at'),
    ('slack_receipts','company_id,id,created_at,actor_user_id,membership_generation,idempotency_key,request_hash,action,target_id,version',
      '',''),
    ('slack_inbox','company_id,trigger_hash,signed_at,received_at,request_hash,kind,binding_id,binding_version,deadline',
      '','')
  ) AS s(tbl,cols,hidden,writable) LOOP
    SELECT oid INTO target FROM pg_class WHERE relnamespace = schema_id AND relname = spec.tbl
      AND relkind = 'r' AND relpersistence = 'p' AND relowner = owner_id AND relrowsecurity AND relforcerowsecurity
      AND NOT (relhassubclass OR relispartition OR relhasrules);
    IF target IS NULL
      OR has_table_privilege(app_id,target,'SELECT') <> (spec.tbl = 'slack_receipts')
      OR has_table_privilege(app_id,target,'INSERT') <> (spec.tbl <> 'slack_inbox')
      OR has_table_privilege(app_id,target,'UPDATE,DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR has_any_column_privilege(app_id,target,'REFERENCES')
      OR has_any_column_privilege(pricing_id,target,'SELECT,INSERT,UPDATE,REFERENCES')
      OR has_table_privilege(pricing_id,target,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      OR ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = target AND a.attnum > 0
               AND NOT a.attisdropped ORDER BY a.attnum) IS DISTINCT FROM string_to_array(spec.cols,',')
      OR EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = target AND a.attnum > 0 AND NOT a.attisdropped AND (
          a.attidentity <> '' OR a.attgenerated <> '' OR a.atttypmod <> -1
          OR a.atttypid <> CASE
            WHEN a.attname IN ('company_id','id','granted_by_generation','group_id','membership_generation',
                               'binding_id','target_id') THEN 'uuid'::regtype
            WHEN a.attname IN ('version','binding_version','hourly_limit') THEN 'integer'::regtype
            WHEN a.attname ~ '_at$' OR a.attname = 'deadline' THEN 'timestamptz'::regtype
            ELSE 'text'::regtype END
          OR a.attnotnull = (a.attname IN ('revoked_at','nonce_hash','nonce_expires_at','bound_at','last_received_at')
            OR (spec.tbl = 'slack_inbox' AND a.attname IN ('request_hash','kind','binding_id','binding_version','deadline')))
          OR has_column_privilege(app_id,target,a.attnum,'SELECT') <>
             (spec.tbl <> 'slack_inbox' AND a.attname::text <> ALL(string_to_array(spec.hidden,',')))
          OR has_column_privilege(app_id,target,a.attnum,'INSERT') <> (spec.tbl <> 'slack_inbox')
          OR has_column_privilege(app_id,target,a.attnum,'UPDATE') <>
             (a.attname::text = ANY(string_to_array(spec.writable,',')))
        )
      )
      OR EXISTS (
        SELECT FROM pg_class c, aclexplode(c.relacl) g WHERE c.oid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT'))
      )
      OR EXISTS (
        SELECT FROM pg_attribute a, aclexplode(a.attacl) g WHERE a.attrelid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','UPDATE'))
      )
      OR NOT EXISTS (
        SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polname = 'internal' AND p.polpermissive
          AND p.polcmd = '*' AND p.polroles = ARRAY[owner_id] AND pg_get_expr(p.polqual,target) = 'true'
          AND pg_get_expr(p.polwithcheck,target) = 'true'
      )
    THEN RAISE EXCEPTION 'Invalid channel columns or privileges' USING ERRCODE = '42501'; END IF;
  END LOOP;

  -- Four owner policies and exactly six member policies. Keep every boolean
  -- group in the PG 17 rendering, including the correlated membership test.
  IF (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace = schema_id) <> 10 OR EXISTS (
    SELECT FROM (VALUES
      ('slack_groups','group_access','*',
        '(' || owner_scope || $p$ OR (EXISTS (SELECT FROM channels.slack_bindings b
          WHERE ((b.company_id = slack_groups.company_id) AND (b.group_id = slack_groups.id)
            AND (b.user_id = current_setting('bproject.user_id', true))
            AND (b.membership_generation = coordination.generation(b.company_id))))))$p$,
        '(' || owner_scope || $p$ AND ((revoked_at IS NOT NULL) OR
          ((granted_by_user_id = current_setting('bproject.user_id', true))
            AND (granted_by_generation = coordination.generation(company_id, ARRAY['owner'])))))$p$),
      ('slack_bindings','binding_read','r',
        '(' || owner_scope || $p$ OR ((user_id = current_setting('bproject.user_id', true))
          AND (membership_generation = coordination.generation(company_id))))$p$,NULL),
      ('slack_bindings','binding_grant','a',NULL,
        $p$((granted_by_user_id = current_setting('bproject.user_id', true))
          AND (granted_by_generation = coordination.generation(company_id, ARRAY['owner'])))$p$),
      ('slack_bindings','binding_change','w',
        '(' || owner_scope || ' OR ' || self_scope || ')',
        '(((revoked_at IS NOT NULL) AND ' || owner_scope || ') OR ' || self_scope || ')'),
      ('slack_receipts','receipt_read','r',
        $p$((actor_user_id = current_setting('bproject.user_id', true))
          AND (coordination.generation(company_id) IS NOT NULL))$p$,NULL),
      ('slack_receipts','receipt_write','a',NULL,
        $p$((actor_user_id = current_setting('bproject.user_id', true))
          AND (membership_generation = coordination.generation(company_id, ARRAY['owner','admin','member','operator']))
          AND (idempotency_key ~ '^[0-9a-f]{64}$')
          AND ((action = ANY (ARRAY['revokeMember','issueNonce'])) OR $p$ || owner_scope || $p$)
          AND CASE WHEN (action = ANY (ARRAY['grantGroup','revokeGroup'])) THEN
            (EXISTS (SELECT FROM channels.slack_groups g
              WHERE ((g.company_id = slack_receipts.company_id) AND (g.id = slack_receipts.target_id)
                AND (g.version = slack_receipts.version) AND
                (((slack_receipts.action = 'grantGroup') AND (g.version = 1)
                    AND (g.granted_by_user_id = slack_receipts.actor_user_id))
                  OR ((slack_receipts.action = 'revokeGroup') AND (g.revoked_at IS NOT NULL))))))
          ELSE
            (EXISTS (SELECT FROM channels.slack_bindings b
              WHERE ((b.company_id = slack_receipts.company_id) AND (b.id = slack_receipts.target_id)
                AND (b.version = slack_receipts.version) AND
                (((slack_receipts.action = 'grantMember') AND (b.version = 1)
                    AND (b.granted_by_user_id = slack_receipts.actor_user_id))
                  OR ((slack_receipts.action = 'issueNonce') AND (b.user_id = slack_receipts.actor_user_id)
                    AND (b.nonce_expires_at > clock_timestamp()))
                  OR ((slack_receipts.action = 'revokeMember') AND (b.revoked_at IS NOT NULL)
                    AND (EXISTS (SELECT FROM channels.slack_groups g
                      WHERE ((g.company_id = b.company_id) AND (g.id = b.group_id)
                        AND (g.revoked_at IS NULL)))))))))
          END)$p$)
    ) AS expected(tbl,policy_name,cmd,scope,check_scope)
    LEFT JOIN pg_policy p ON p.polrelid = ('channels.' || expected.tbl)::regclass AND p.polname = expected.policy_name
    WHERE p.oid IS NULL OR NOT p.polpermissive OR p.polroles <> ARRAY[app_id] OR p.polcmd::text <> expected.cmd
      OR regexp_replace(pg_get_expr(p.polqual,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.scope, '[[:space:]]', '', 'g')
      OR regexp_replace(pg_get_expr(p.polwithcheck,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.check_scope, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid channel policies' USING ERRCODE = '42501'; END IF;

  -- The only callable routine is the transaction boundary for the verified
  -- installation. A matching name alone does not exclude an overload, an
  -- extra default argument, changed execution identity or PUBLIC EXECUTE.
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = schema_id) <> 6 OR EXISTS (
    SELECT FROM (VALUES
      ('lock_member(uuid,text,uuid,boolean)','boolean',false,false),
      ('guard_grant()','trigger',true,false),
      ('revoke_bindings()','trigger',true,false),
      ('verify_grant_receipt()','trigger',true,false),
      ('accept_slack(uuid,text,text,text,text,text,text,text,timestamptz,timestamptz)','boolean',true,true),
      ('check_deadline()','trigger',false,false)
    ) AS expected(signature,result_type,definer,app_execute)
    LEFT JOIN pg_proc f ON f.oid = ('channels.' || expected.signature)::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prokind <> 'f' OR f.prosecdef <> expected.definer
      OR f.prorettype <> expected.result_type::regtype OR f.proretset OR f.proisstrict OR f.proleakproof
      OR f.provolatile <> 'v' OR f.proparallel <> 'u' OR f.pronargdefaults <> 0 OR f.provariadic <> 0
      OR f.prolang <> (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR has_function_privilege(owner_id,f.oid,'EXECUTE') IS NOT TRUE
      OR has_function_privilege(app_id,f.oid,'EXECUTE') IS DISTINCT FROM expected.app_execute
      OR has_function_privilege(pricing_id,f.oid,'EXECUTE') IS NOT FALSE
      OR EXISTS (
        SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) g
        WHERE g.grantee <> owner_id AND (NOT expected.app_execute OR g.grantee <> app_id OR g.is_grantable)
      )
  ) THEN RAISE EXCEPTION 'Invalid channel function privileges' USING ERRCODE = '42501'; END IF;

  -- tgtype encodes ROW (1), BEFORE (2), INSERT (4) and UPDATE (16).
  -- Preserve the exact UPDATE OF lists, conditional deadline and commit gates.
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
      JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal
        -- Only the 0529 trigger. continuity.sql requires the exact full set.
        AND NOT (c.relnamespace = schema_id AND t.tgname = 'a00_continuity_write_guard'
          AND t.tgfoid = 'continuity.guard_write()'::regprocedure AND t.tgtype = 31 AND t.tgenabled = 'O'
          AND t.tgnargs = 0 AND t.tgqual IS NULL AND cardinality(t.tgattr) = 0 AND t.tgconstraint = 0)
        AND (f.pronamespace = schema_id OR c.relnamespace = schema_id)) <> 6 OR EXISTS (
    SELECT FROM (VALUES
      ('slack_groups','group_guard','guard_grant',23,'',false),
      ('slack_bindings','binding_guard','guard_grant',23,'version,revoked_at,nonce_hash,nonce_expires_at',false),
      ('slack_groups','revoke_children','revoke_bindings',17,'revoked_at',false),
      ('slack_groups','group_receipt','verify_grant_receipt',21,'',true),
      ('slack_bindings','binding_receipt','verify_grant_receipt',21,'version',true),
      ('slack_inbox','inbox_deadline','check_deadline',17,'',true)
    ) AS expected(tbl,trigger_name,helper,events,cols,deferred_check)
    LEFT JOIN pg_trigger t ON t.tgrelid = ('channels.' || expected.tbl)::regclass AND t.tgname = expected.trigger_name
    WHERE t.oid IS NULL OR t.tgisinternal OR t.tgenabled <> 'O' OR t.tgnargs <> 0 OR t.tgtype <> expected.events
      OR t.tgfoid <> ('channels.' || expected.helper || '()')::regprocedure
      OR t.tgdeferrable <> expected.deferred_check OR t.tginitdeferred <> expected.deferred_check
      OR (t.tgconstraint <> 0) <> expected.deferred_check
      OR CASE WHEN t.tgname = 'inbox_deadline' THEN
           position(' WHEN ((new.binding_id IS NOT NULL)) EXECUTE ' IN pg_get_triggerdef(t.oid,false)) = 0
         ELSE t.tgqual IS NOT NULL END
      OR ARRAY(SELECT a.attname::text FROM unnest(t.tgattr) WITH ORDINALITY AS col(num,ord)
               JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = col.num ORDER BY col.ord)
         IS DISTINCT FROM string_to_array(expected.cols,',')
  ) THEN RAISE EXCEPTION 'Invalid channel trigger'; END IF;

  -- Include the predicates: revocation frees a grant, but must never free an
  -- accepted trigger or allow an hourly count to ignore earlier grants.
  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = schema_id) <> 12 OR EXISTS (
    SELECT FROM (VALUES
      ('slack_groups','slack_groups_company_id_id_pk','company_id,id',NULL,true,true),
      ('slack_bindings','slack_bindings_company_id_id_pk','company_id,id',NULL,true,true),
      ('slack_receipts','slack_receipts_company_id_id_pk','company_id,id',NULL,true,true),
      ('slack_inbox','slack_inbox_company_id_trigger_hash_pk','company_id,trigger_hash',NULL,true,true),
      ('slack_receipts','slack_command_once','company_id,actor_user_id,idempotency_key',NULL,true,false),
      ('slack_receipts','slack_target_revision','company_id,target_id,version',NULL,true,false),
      ('slack_groups','slack_group_active','company_id,channel_hash','(revoked_at IS NULL)',true,false),
      ('slack_bindings','slack_internal_member','company_id,group_id,user_id','(revoked_at IS NULL)',true,false),
      ('slack_bindings','slack_external_member','company_id,group_id,user_hash','(revoked_at IS NULL)',true,false),
      ('slack_bindings','slack_member_grants','company_id,user_id,membership_generation,group_id',NULL,false,false),
      ('slack_inbox','slack_hourly','company_id,received_at,binding_id','(binding_id IS NOT NULL)',false,false),
      ('slack_inbox','slack_rejected_expiry','company_id,signed_at','(binding_id IS NULL)',false,false)
    ) AS expected(tbl,idx,keys,predicate,is_unique,is_primary)
    LEFT JOIN pg_index i ON i.indexrelid = ('channels.' || expected.idx)::regclass
    WHERE i.indrelid IS DISTINCT FROM ('channels.' || expected.tbl)::regclass
      OR i.indisunique <> expected.is_unique OR i.indisprimary <> expected.is_primary
      OR (i.indisunique AND NOT i.indimmediate) OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
      OR i.indexprs IS NOT NULL OR i.indnatts <> i.indnkeyatts
      OR pg_get_expr(i.indpred,i.indrelid) IS DISTINCT FROM expected.predicate
      OR ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(1,i.indnkeyatts) k)
         IS DISTINCT FROM string_to_array(expected.keys,',')
  ) THEN RAISE EXCEPTION 'Invalid channel identity or intake indexes'; END IF;

  -- Compare the predicates as well as their names. A replacement CHECK
  -- could otherwise silently admit a broader direction, rate or payload.
  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'c') <> 4 OR EXISTS (
    SELECT FROM (VALUES
      ('slack_groups','slack_group_scope',$p$(
        (installation_revision ~ '^[0-9a-f]{64}$') AND (channel_hash ~ '^[0-9a-f]{64}$')
        AND (channel_hint ~ '^[*]{3}[A-Z0-9]{4}$') AND ((hourly_limit >= 1) AND (hourly_limit <= 120))
        AND (direction = 'inbound_ephemeral') AND (message_type = 'slash_command')
        AND (version > 0) AND (expires_at > created_at) AND isfinite(expires_at))$p$),
      ('slack_bindings','slack_member_scope',$p$(
        (user_hash ~ '^[0-9a-f]{64}$') AND (user_hint ~ '^[*]{3}[A-Z0-9]{4}$')
        AND (version > 0) AND (expires_at > created_at) AND isfinite(expires_at)
        AND ((bound_at IS NULL) = (last_received_at IS NULL))
        AND ((nonce_hash IS NULL) = (nonce_expires_at IS NULL))
        AND ((nonce_hash IS NULL) OR ((nonce_hash ~ '^[0-9a-f]{64}$') AND (bound_at IS NULL)
          AND (revoked_at IS NULL) AND (nonce_expires_at <= expires_at))))$p$),
      ('slack_receipts','slack_command_scope',$p$(
        (version > 0) AND (request_hash ~ '^[0-9a-f]{64}$') AND (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$')
        AND (action = ANY (ARRAY['grantGroup','grantMember','issueNonce','revokeGroup','revokeMember'])))$p$),
      ('slack_inbox','slack_inbox_scope',$p$(
        (trigger_hash ~ '^[0-9a-f]{64}$') AND
        ((num_nonnulls(binding_id,binding_version,request_hash,kind,deadline) = 0) OR
          ((num_nonnulls(binding_id,binding_version,request_hash,kind,deadline) = 5)
          AND (kind = ANY (ARRAY['bind','todo'])) AND (request_hash ~ '^[0-9a-f]{64}$')
          AND (binding_version > 0) AND (deadline > received_at))))$p$)
    ) AS expected(tbl,check_name,predicate)
    LEFT JOIN pg_constraint k ON k.conrelid = ('channels.' || expected.tbl)::regclass AND k.conname = expected.check_name
    WHERE k.oid IS NULL OR k.contype <> 'c' OR NOT k.convalidated OR k.connoinherit
      OR regexp_replace(pg_get_expr(k.conbin,k.conrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.predicate, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid channel scope constraints'; END IF;

  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'f') <> 6 OR EXISTS (
    SELECT FROM (VALUES
      ('slack_groups','company_id','public.companies','id'),
      ('slack_bindings','company_id','public.companies','id'),
      ('slack_receipts','company_id','public.companies','id'),
      ('slack_inbox','company_id','public.companies','id'),
      ('slack_bindings','company_id,group_id','channels.slack_groups','company_id,id'),
      ('slack_inbox','company_id,binding_id','channels.slack_bindings','company_id,id')
    ) AS expected(tbl,cols,parent_tbl,parent_cols)
    WHERE NOT EXISTS (
      SELECT FROM pg_constraint k WHERE k.conrelid = ('channels.' || expected.tbl)::regclass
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
  ) THEN RAISE EXCEPTION 'Invalid channel tenant references'; END IF;
END $channels$;
