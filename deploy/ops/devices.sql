-- 0526. Run on PG 17 as the private peer and on the read-only app connection.
-- Catalog only. Never invoke a device function or load a binding to test it.
DO $devices$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  schema_id constant oid := 'devices'::regnamespace;
  target oid;
  spec record;
  same_session constant text := $p$(user_id = current_setting('bproject.user_id', true))
    AND (session_id = current_setting('bproject.session_id', true))$p$;
  generation_check constant text := $p$(membership_generation =
    coordination.generation(company_id, ARRAY['owner','admin','member','operator']))$p$;
  live_job constant text := 'devices.active_binding(company_id, binding_id, generation)';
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
    OR (SELECT count(*) FROM pg_class WHERE relnamespace = schema_id AND relkind <> 'i') <> 3
  THEN RAISE EXCEPTION 'Invalid device schema or roles'; END IF;

  -- Encrypted envelopes and pairing signatures can be inserted once. Even a
  -- column grant to read either or to write revocations directly is unsafe.
  FOR spec IN SELECT * FROM (VALUES
    ('bindings','company_id,id,created_at,issue_id,card_version,user_id,session_id,membership_generation,viewer_revision,'
      || 'generation,device_public_key,device_fingerprint,scope,registration_hash,origin,server_public_key,'
      || 'server_private_key_material,pairing_signature,expires_at,confirmed_at,revoked_at','confirmed_at'),
    ('jobs','company_id,id,created_at,issue_id,card_version,binding_id,generation,version,status,fencing_token,nonce_hash,lease_expires_at,result',
      'version,status,fencing_token,nonce_hash,lease_expires_at,result'),
    ('receipts','company_id,id,created_at,actor_user_id,membership_generation,session_id,source,idempotency_key,'
      || 'request_hash,action,binding_id,target_id,version,response_status,lease_hash','')
  ) AS s(tbl,cols,writable) LOOP
    SELECT oid INTO target FROM pg_class WHERE relnamespace = schema_id AND relname = spec.tbl
      AND oid >= 16384 AND relkind = 'r' AND relpersistence = 'p' AND relowner = owner_id
      AND relrowsecurity AND relforcerowsecurity AND NOT (relhassubclass OR relispartition OR relhasrules);
    IF target IS NULL OR NOT has_table_privilege(app_id,target,'INSERT')
      OR has_table_privilege(app_id,target,'SELECT') <> (spec.tbl <> 'bindings')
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
            WHEN a.attname IN ('company_id','id','issue_id','membership_generation','binding_id','target_id') THEN 'uuid'::regtype
            WHEN a.attname IN ('version','generation','card_version','fencing_token') THEN 'integer'::regtype
            WHEN a.attname IN ('server_private_key_material','result') THEN 'jsonb'::regtype
            WHEN a.attname ~ '_at$' THEN 'timestamptz'::regtype ELSE 'text'::regtype END
          OR a.attnotnull = (a.attname IN ('revoked_at','confirmed_at','lease_expires_at','nonce_hash','result','response_status','lease_hash'))
          OR has_column_privilege(app_id,target,a.attnum,'SELECT') <>
             (a.attname NOT IN ('server_private_key_material','pairing_signature'))
          OR has_column_privilege(app_id,target,a.attnum,'UPDATE') <>
             (a.attname::text = ANY(string_to_array(spec.writable,',')))
        )
      )
      OR EXISTS (SELECT FROM pg_class c, aclexplode(c.relacl) g WHERE c.oid = target AND g.grantee <> owner_id
        AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT')))
      OR EXISTS (SELECT FROM pg_attribute a, aclexplode(a.attacl) g WHERE a.attrelid = target AND g.grantee <> owner_id
        AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','UPDATE')))
      OR (SELECT count(*) FROM pg_policy WHERE polrelid = target) <> 2
      OR NOT EXISTS (
        SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polname = 'internal' AND p.polpermissive
          AND p.polcmd = '*' AND p.polroles = ARRAY[owner_id] AND pg_get_expr(p.polqual,target) = 'true'
          AND pg_get_expr(p.polwithcheck,target) = 'true'
      )
    THEN RAISE EXCEPTION 'Invalid device relation, columns or privileges'; END IF;
  END LOOP;

  -- The original session can still inspect metadata for revocation. A job
  -- requires a confirmed, unexpired grant for the current card and member.
  IF EXISTS (
    SELECT FROM (VALUES
      ('bindings','original_session',
        '(' || same_session || ' AND (membership_generation = coordination.generation(company_id)))',
        '(' || same_session || ' AND ' || generation_check || ' AND (revoked_at IS NULL))'),
      ('jobs','current_job',live_job,live_job),
      ('receipts','own_receipt','(' || replace(same_session,'(user_id =','(actor_user_id =')
        || ' AND ' || generation_check || ')',NULL)
    ) AS expected(tbl,policy_name,scope,check_scope)
    LEFT JOIN pg_policy p ON p.polrelid = ('devices.' || expected.tbl)::regclass AND p.polname = expected.policy_name
    WHERE p.oid IS NULL OR NOT p.polpermissive OR p.polroles <> ARRAY[app_id] OR p.polcmd <> '*'
      OR regexp_replace(pg_get_expr(p.polqual,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.scope, '[[:space:]]', '', 'g')
      OR regexp_replace(pg_get_expr(p.polwithcheck,p.polrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.check_scope, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid device session or job policy'; END IF;

  -- guard.mjs also compares the bodies against the migration on every start.
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = schema_id) <> 11 OR EXISTS (
    SELECT FROM (VALUES
      ('eligible(devices.bindings)','boolean','sql',false),
      ('lookup_device(uuid,uuid,integer,text,text)','record','sql',true),
      ('signing_material(uuid,uuid,integer)','jsonb','sql',true),
      ('pairing_signature(uuid,uuid,integer)','text','sql',true),
      ('active_binding(uuid,uuid,integer)','boolean','sql',true),
      ('owner_bindings(uuid)','record','sql',true),
      ('revoke_binding(uuid,uuid,integer)','integer','plpgsql',true),
      ('guard_binding()','trigger','plpgsql',false),
      ('guard_job()','trigger','plpgsql',false),
      ('guard_receipt()','trigger','plpgsql',false),
      ('verify_transition()','trigger','plpgsql',false)
    ) AS expected(signature,result_type,lang,app_execute)
    LEFT JOIN pg_proc f ON f.oid = ('devices.' || expected.signature)::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prokind <> 'f' OR f.prosecdef <> (f.proname <> 'eligible')
      OR f.prorettype <> expected.result_type::regtype OR f.proretset <> (expected.result_type = 'record')
      OR f.proisstrict OR f.proleakproof OR f.provolatile <> 'v' OR f.proparallel <> 'u'
      OR f.pronargdefaults <> 0 OR f.provariadic <> 0 OR f.prolang <> (SELECT oid FROM pg_language WHERE lanname = expected.lang)
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR f.proargnames IS DISTINCT FROM CASE
        WHEN f.proname = 'eligible' THEN ARRAY['b']
        WHEN f.proname = 'lookup_device' THEN ARRAY['tenant','binding','expected','fingerprint','directory',
          'user_id','session_id','viewer_revision','device_public_key']
        WHEN f.proname = 'owner_bindings' THEN ARRAY['tenant','id','generation','device_fingerprint','expires_at','confirmed_at','revoked_at']
        WHEN expected.app_execute THEN ARRAY['tenant','binding','expected'] END
      OR has_function_privilege(owner_id,f.oid,'EXECUTE') IS NOT TRUE
      OR has_function_privilege(app_id,f.oid,'EXECUTE') IS DISTINCT FROM expected.app_execute
      OR has_function_privilege(pricing_id,f.oid,'EXECUTE') IS NOT FALSE
      OR EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) g WHERE g.grantee <> owner_id
        AND (NOT expected.app_execute OR g.grantee <> app_id OR g.is_grantable))
  ) THEN RAISE EXCEPTION 'Invalid device function or execution grant'; END IF;

  -- ROW | BEFORE | INSERT | UPDATE = 23. Both AFTER checks must still fire at
  -- commit, including the lease clock and the receipt for each transition.
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
      JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal
        -- Only the 0529 trigger. continuity.sql requires the exact full set.
        AND NOT (c.relnamespace = schema_id AND t.tgname = 'a00_continuity_write_guard'
          AND t.tgfoid = 'continuity.guard_write()'::regprocedure AND t.tgtype = 31 AND t.tgenabled = 'O'
          AND t.tgnargs = 0 AND t.tgqual IS NULL AND cardinality(t.tgattr) = 0 AND t.tgconstraint = 0)
        AND (f.pronamespace = schema_id OR c.relnamespace = schema_id)) <> 5 OR EXISTS (
    SELECT FROM (VALUES
      ('bindings','device_binding_change','guard_binding',23,false),
      ('jobs','device_job_change','guard_job',23,false),
      ('receipts','device_receipt_target','guard_receipt',7,false),
      ('bindings','device_binding_receipt','verify_transition',21,true),
      ('jobs','device_job_receipt','verify_transition',21,true)
    ) AS expected(tbl,trigger_name,helper,events,deferred_check)
    LEFT JOIN pg_trigger t ON t.tgrelid = ('devices.' || expected.tbl)::regclass AND t.tgname = expected.trigger_name
    WHERE t.oid IS NULL OR t.tgisinternal OR t.tgenabled <> 'O' OR t.tgnargs <> 0 OR t.tgtype <> expected.events
      OR t.tgfoid <> ('devices.' || expected.helper || '()')::regprocedure
      OR t.tgqual IS NOT NULL OR cardinality(t.tgattr) <> 0 OR t.tgdeferrable <> expected.deferred_check
      OR t.tginitdeferred <> expected.deferred_check OR (t.tgconstraint <> 0) <> expected.deferred_check
  ) THEN RAISE EXCEPTION 'Invalid device transition or receipt guard'; END IF;

  -- Keep the issue, card version, device and receipt in the same company,
  -- even when the referencing and referenced IDs happen to match elsewhere.
  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'f') <> 6 OR EXISTS (
    SELECT FROM (VALUES
      ('bindings','company_id','public.companies','id'),
      ('jobs','company_id','public.companies','id'),
      ('receipts','company_id','public.companies','id'),
      ('bindings','company_id,issue_id','coordination.cards','company_id,issue_id'),
      ('jobs','company_id,binding_id,issue_id,card_version','devices.bindings','company_id,id,issue_id,card_version'),
      ('receipts','company_id,binding_id','devices.bindings','company_id,id')
    ) AS expected(tbl,cols,parent_tbl,parent_cols)
    WHERE NOT EXISTS (
      SELECT FROM pg_constraint k WHERE k.conrelid = ('devices.' || expected.tbl)::regclass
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
  ) THEN RAISE EXCEPTION 'Invalid device tenant references'; END IF;

  -- Expired leases remain in the unique live slot until explicitly resolved.
  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = schema_id) <> 10 OR EXISTS (
    SELECT FROM (VALUES
      ('bindings','bindings_company_id_id_pk','company_id,id',NULL,true,true),
      ('jobs','jobs_company_id_id_pk','company_id,id',NULL,true,true),
      ('receipts','receipts_company_id_id_pk','company_id,id',NULL,true,true),
      ('bindings','device_binding_card','company_id,id,issue_id,card_version',NULL,true,false),
      ('bindings','device_registration_once','company_id,registration_hash',NULL,true,false),
      ('receipts','device_request_once','company_id,actor_user_id,source,idempotency_key',NULL,true,false),
      ('bindings','device_session','company_id,user_id,session_id,created_at',NULL,false,false),
      ('jobs','device_binding_jobs','company_id,binding_id,created_at',NULL,false,false),
      ('jobs','device_one_live_job','company_id,binding_id',$p$(status = ANY (ARRAY['waiting'::text, 'leased'::text]))$p$,true,false),
      ('receipts','device_completion_once','company_id,binding_id,target_id,lease_hash','(lease_hash IS NOT NULL)',true,false)
    ) AS expected(tbl,idx,keys,predicate,is_unique,is_primary)
    LEFT JOIN pg_index i ON i.indexrelid = ('devices.' || expected.idx)::regclass
    WHERE i.indrelid IS DISTINCT FROM ('devices.' || expected.tbl)::regclass
      OR i.indisunique <> expected.is_unique OR i.indisprimary <> expected.is_primary
      OR (i.indisunique AND NOT i.indimmediate) OR NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive
      OR i.indexprs IS NOT NULL OR i.indnatts <> i.indnkeyatts
      OR pg_get_expr(i.indpred,i.indrelid) IS DISTINCT FROM expected.predicate
      OR ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,false) FROM generate_series(1,i.indnkeyatts) k)
         IS DISTINCT FROM string_to_array(expected.keys,',')
  ) THEN RAISE EXCEPTION 'Invalid device registration, lease or receipt indexes'; END IF;

  -- Keep the PG 17 boolean grouping. Checking column names or constants
  -- alone would miss a broadened deadline, a missing nonce or a second grant.
  IF (SELECT count(*) FROM pg_constraint WHERE connamespace = schema_id AND contype = 'c') <> 5 OR EXISTS (
    SELECT FROM (VALUES
      ('bindings','device_binding_scope',$p$(
        (card_version > 0) AND (generation > 0) AND (viewer_revision ~ '^[0-9a-f]{64}$')
        AND (registration_hash ~ '^[0-9a-f]{64}$') AND (scope ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$')
        AND (device_public_key ~ '^[A-Za-z0-9_-]{85}[AQgw]$')
        AND (device_fingerprint = encode(sha256(decode((translate(device_public_key, '-_', '+/') || '=='), 'base64')), 'hex'))
        AND (server_public_key ~ '^[A-Za-z0-9_-]{85}[AQgw]$') AND (pairing_signature ~ '^[A-Za-z0-9_-]{85}[AQgw]$')
        AND (length(origin) <= 300) AND ((origin = 'http://127.0.0.1:17127') OR (origin ~ '^https://[][a-z0-9.:-]+$'))
        AND isfinite(created_at) AND (expires_at > created_at) AND (expires_at <= (created_at + '24:00:00'::interval))
        AND ((confirmed_at IS NULL) OR ((confirmed_at >= created_at) AND (confirmed_at < expires_at)))
        AND ((revoked_at IS NULL) OR (revoked_at >= created_at)))$p$),
      ('jobs','device_lease',$p$(
        (generation > 0) AND (version > 0) AND (fencing_token >= 0)
        AND (status = ANY (ARRAY['waiting','leased','succeeded','failed','declined','cancelled','expired']))
        AND ((lease_expires_at IS NOT NULL) = (status = 'leased'))
        AND ((lease_expires_at IS NULL) OR (isfinite(lease_expires_at) AND (lease_expires_at > created_at)))
        AND ((nonce_hash IS NULL) OR ((fencing_token > 0) AND (nonce_hash ~ '^[0-9a-f]{64}$')))
        AND ((status <> ALL (ARRAY['leased','succeeded','failed','declined'])) OR (nonce_hash IS NOT NULL))
        AND ((status <> 'waiting') OR (nonce_hash IS NULL)))$p$),
      ('receipts','device_receipt_scope',$p$(
        (version > 0) AND (request_hash ~ '^[0-9a-f]{64}$') AND (idempotency_key ~ '^[0-9a-f]{64}$')
        AND ((lease_hash IS NULL) OR (lease_hash ~ '^[0-9a-f]{64}$'))
        AND (((source = 'board') AND (action = ANY (ARRAY['pair','revoke','start','cancel','retry']))
          AND (response_status IS NULL) AND (lease_hash IS NULL))
        OR ((source = 'device') AND (response_status IS NOT NULL)
          AND ((lease_hash IS NOT NULL) = ((action = 'complete') AND (response_status = 'accepted')))
          AND (((action = 'confirm') AND (response_status = ANY (ARRAY['confirmed','stopped'])))
            OR ((action = 'poll') AND (response_status = ANY (ARRAY['idle','leased','stopped'])))
            OR ((action = 'check') AND (response_status = ANY (ARRAY['leased','accepted','stopped'])))
            OR ((action = 'complete') AND (response_status = ANY (ARRAY['accepted','stopped'])))))))$p$)
    ) AS expected(tbl,check_name,predicate)
    LEFT JOIN pg_constraint k ON k.conrelid = ('devices.' || expected.tbl)::regclass AND k.conname = expected.check_name
    WHERE k.oid IS NULL OR k.contype <> 'c' OR NOT k.convalidated OR k.connoinherit
      OR regexp_replace(pg_get_expr(k.conbin,k.conrelid), '::text|[[:space:]]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.predicate, '[[:space:]]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid device scope, lease or receipt constraints'; END IF;

  -- The JSON checks contain conjunctions only. Match all fields, casts and
  -- bounds after PG expands BETWEEN and wraps the JSON operators in parens.
  IF EXISTS (
    SELECT FROM (VALUES
      ('bindings','device_encrypted_key',$p$
        jsonb_typeof(server_private_key_material) = 'object'
        AND server_private_key_material @> '{"scheme":"local_encrypted_v1"}'::jsonb
        AND server_private_key_material - ARRAY['scheme','iv','tag','ciphertext'] = '{}'::jsonb
        AND NOT (jsonb_typeof(server_private_key_material->'iv') IS DISTINCT FROM 'string')
        AND NOT (jsonb_typeof(server_private_key_material->'tag') IS DISTINCT FROM 'string')
        AND NOT (jsonb_typeof(server_private_key_material->'ciphertext') IS DISTINCT FROM 'string')
        AND length(server_private_key_material->>'iv') = 16 AND length(server_private_key_material->>'tag') = 24
        AND length(server_private_key_material->>'ciphertext') >= 1 AND length(server_private_key_material->>'ciphertext') <= 4096$p$),
      ('jobs','device_csv_result',$p$
        CASE WHEN status = 'succeeded' THEN (
          result = jsonb_build_object('status','succeeded','bytes',(result->>'bytes')::integer,
            'rows',(result->>'rows')::integer,'columns',(result->>'columns')::integer,'sha256',result->>'sha256')
          AND (result->>'bytes')::integer >= 1 AND (result->>'bytes')::integer <= 10485760
          AND result->>'sha256' ~ '^[0-9a-f]{64}$'
          AND (result->>'rows')::integer >= 1 AND (result->>'rows')::integer <= LEAST(100000,(result->>'bytes')::integer)
          AND (result->>'columns')::integer >= 1 AND (result->>'columns')::integer <= 4096
          AND (result->>'rows')::bigint * (result->>'columns')::bigint <= (result->>'bytes')::bigint + 1
        ) IS TRUE WHEN status = ANY (ARRAY['failed','declined']) THEN
          NOT (result IS DISTINCT FROM jsonb_build_object('status',status))
        ELSE result IS NULL END$p$)
    ) AS expected(tbl,check_name,predicate)
    LEFT JOIN pg_constraint k ON k.conrelid = ('devices.' || expected.tbl)::regclass AND k.conname = expected.check_name
    WHERE k.oid IS NULL OR k.contype <> 'c' OR NOT k.convalidated OR k.connoinherit
      OR regexp_replace(pg_get_expr(k.conbin,k.conrelid), '::text|::unknown|[[:space:]()]', '', 'g')
        IS DISTINCT FROM regexp_replace(expected.predicate, '[[:space:]()]', '', 'g')
  ) THEN RAISE EXCEPTION 'Invalid device key or CSV constraints'; END IF;
END $devices$;
