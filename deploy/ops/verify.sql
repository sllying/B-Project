-- Fail closed without fetching application records. Run with ON_ERROR_STOP.
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.plugins WHERE status NOT IN ('disabled','uninstalled')) THEN
    RAISE EXCEPTION 'Unapproved plugin state, inspect before startup';
  END IF;
  IF current_database() <> 'bproject' OR (
    SELECT count(*) FROM pg_roles
    WHERE rolname IN ('bproject_migrator', 'bproject_app', 'bproject_pricing')
      AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) <> 3 OR EXISTS (
    SELECT 1 FROM pg_roles r WHERE r.rolname IN ('bproject_app', 'bproject_pricing')
      AND (has_database_privilege(r.oid, current_database(), 'CREATE,TEMPORARY')
        OR has_schema_privilege(r.oid, 'public', 'CREATE')
        OR has_schema_privilege(r.oid, 'restricted', 'CREATE')
        OR has_table_privilege(r.oid, 'drizzle.__drizzle_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE')
        OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid))
  ) THEN RAISE EXCEPTION 'Invalid runtime role or database'; END IF;

  IF has_schema_privilege('bproject_app', 'restricted', 'USAGE')
    OR has_any_column_privilege('bproject_app','restricted.quote_terms','SELECT,INSERT,UPDATE')
    OR has_table_privilege('bproject_app','restricted.quote_terms','DELETE,TRUNCATE')
    OR NOT has_schema_privilege('bproject_pricing','restricted','USAGE')
    OR NOT has_table_privilege('bproject_pricing','restricted.quote_terms','SELECT')
    OR NOT has_table_privilege('bproject_pricing','restricted.quote_terms','INSERT')
    OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'restricted.quote_terms'::regclass
                   AND relrowsecurity AND relforcerowsecurity AND relowner = 'bproject_migrator'::regrole)
    OR (SELECT count(*) FROM pg_policy WHERE polrelid = 'restricted.quote_terms'::regclass) <> 2
    OR (SELECT count(*) FROM pg_policy WHERE polrelid = 'restricted.quote_terms'::regclass
        AND polroles = ARRAY['bproject_pricing'::regrole::oid]
        AND ((polname='quote_terms_access' AND polcmd='*' AND polpermissive
              AND polqual IS NOT NULL AND polwithcheck IS NULL)
          OR (polname='quote_terms_insert' AND polcmd='a' AND NOT polpermissive
              AND polwithcheck IS NOT NULL))) <> 2
    OR has_table_privilege('bproject_pricing','restricted.quote_terms','UPDATE,DELETE,TRUNCATE')
    OR has_any_column_privilege('bproject_pricing','public.activity_log','SELECT,INSERT,UPDATE,REFERENCES')
    OR has_table_privilege('bproject_pricing','public.activity_log','DELETE,TRUNCATE,TRIGGER')
    OR EXISTS (
      SELECT FROM (VALUES ('public.quote_command_receipts'), ('public.quote_line_history')) AS receipts(name)
      WHERE NOT has_table_privilege('bproject_pricing',name,'SELECT')
         OR NOT has_table_privilege('bproject_pricing',name,'INSERT')
         OR has_any_column_privilege('bproject_pricing',name,'UPDATE')
         OR has_table_privilege('bproject_pricing',name,'DELETE,TRUNCATE')
    )
    OR NOT has_table_privilege('bproject_pricing','quote_grants','INSERT')
    OR NOT has_table_privilege('bproject_pricing','quote_grants','UPDATE')
    OR has_table_privilege('bproject_app','quote_grants','DELETE')
    OR has_table_privilege('bproject_app','quotes','DELETE')
    OR has_table_privilege('bproject_app','quote_lines','DELETE')
    OR has_table_privilege('bproject_app','quote_command_receipts','UPDATE,DELETE')
    OR has_table_privilege('bproject_app','quote_line_history','UPDATE,DELETE')
    OR has_table_privilege('bproject_pricing','public.session','SELECT')
    OR has_column_privilege('bproject_pricing','issues','status','UPDATE')
  THEN RAISE EXCEPTION 'Invalid pricing isolation'; END IF;
END $$;

-- Migration 0522 owns this schema and its grants. Never repair them at startup.
DO $coordination$
DECLARE
  app_id constant oid := 'bproject_app'::regrole;
  pricing_id constant oid := 'bproject_pricing'::regrole;
  owner_id constant oid := 'bproject_migrator'::regrole;
  -- Compare the complete catalog predicates. A valid role and command alone
  -- would also accept USING (true) or a widened WITH CHECK.
  company_scope constant text := $p$((company_id)::text = current_setting('bproject.company_id'::text, true))$p$;
  proposal_scope constant text := company_scope || ' AND coordination.visible_issue(company_id, issue_id)';
  schema_id oid;
  table_name text;
  owner_policy name;
  target oid;
  mutable boolean;
BEGIN
  SELECT oid INTO schema_id FROM pg_namespace
    WHERE nspname = 'coordination' AND nspowner = owner_id;
  IF schema_id IS NULL
    OR NOT has_schema_privilege(app_id, schema_id, 'USAGE')
    OR has_schema_privilege(app_id, schema_id, 'CREATE')
    OR has_schema_privilege(pricing_id, schema_id, 'USAGE,CREATE')
    OR EXISTS (
      SELECT FROM pg_namespace n, aclexplode(n.nspacl) g
      WHERE n.oid = schema_id AND g.grantee <> owner_id
        AND (g.grantee <> app_id OR g.is_grantable)
    )
  THEN RAISE EXCEPTION 'Invalid coordination schema grants' USING ERRCODE = '42501'; END IF;

  -- Inspect effective grants and the ACL without executing any helper. Only
  -- the owner may supply a frozen member identity or a proposal row directly.
  IF EXISTS (
    SELECT FROM (VALUES
      ('coordination.generation(uuid,text[])',                'uuid',    false, true),
      ('coordination.issue_visible_to(uuid,uuid,text,uuid)',  'boolean', false, false),
      ('coordination.visible_issue(uuid,uuid)',               'boolean', true,  true),
      ('coordination.proposal_stale(coordination.proposals)', 'boolean', false, false),
      ('coordination.proposal_blocks(uuid,uuid)',             'boolean', true,  true),
      ('coordination.has_card(uuid,uuid)',                    'boolean', true,  true),
      ('coordination.has_open_dependencies(uuid,uuid)',       'boolean', true,  true),
      ('coordination.has_pending_conflict(uuid,uuid,uuid)',   'boolean', true,  true),
      ('coordination.cleanup_pending()',                      'trigger', true,  false),
      ('coordination.guard_change()',                         'trigger', false, false)
    ) AS helper(signature, result_type, definer, app_execute)
    LEFT JOIN pg_proc f ON f.oid = helper.signature::regprocedure
    WHERE f.proowner IS DISTINCT FROM owner_id OR f.prosecdef <> helper.definer
       OR f.prorettype <> helper.result_type::regtype OR f.proretset
       OR f.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
       OR has_function_privilege(owner_id, f.oid, 'EXECUTE') IS NOT TRUE
       OR has_function_privilege(app_id, f.oid, 'EXECUTE') IS DISTINCT FROM helper.app_execute
       OR has_function_privilege(pricing_id, f.oid, 'EXECUTE') IS NOT FALSE
       OR EXISTS (
         SELECT FROM aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) g
         WHERE g.grantee <> owner_id AND (NOT helper.app_execute OR g.grantee <> app_id OR g.is_grantable)
       )
  ) THEN RAISE EXCEPTION 'Invalid coordination helper grants' USING ERRCODE = '42501'; END IF;

  IF NOT EXISTS (
    SELECT FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
    WHERE t.tgrelid = 'public.issues'::regclass AND t.tgname = 'coordination_issue_guard'
      AND t.tgenabled IN ('O','A') AND f.oid = 'coordination.guard_issue()'::regprocedure
      AND f.proowner = owner_id AND f.prosecdef
  ) THEN RAISE EXCEPTION 'Invalid coordination issue guard' USING ERRCODE = '42501'; END IF;

  -- The invoker guard must still distinguish an app update from definer cleanup.
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'coordination.proposals'::regclass
      AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal AND t.tgnargs = 0 AND t.tgqual IS NULL
      AND ((t.tgname = 'proposal_pending_cleanup' AND t.tgtype = 7  -- ROW | BEFORE | INSERT
            AND t.tgfoid = 'coordination.cleanup_pending()'::regprocedure)
        OR (t.tgname = 'proposal_change' AND t.tgtype = 23  -- also UPDATE, all columns
            AND t.tgfoid = 'coordination.guard_change()'::regprocedure AND t.tgattr::text = ''))
  ) <> 2 OR NOT EXISTS (
    SELECT FROM pg_index i WHERE i.indrelid = 'coordination.proposals'::regclass
      AND i.indexrelid = 'coordination.proposals_pending_uq'::regclass
      AND i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready AND i.indislive
      AND i.indnkeyatts = 2 AND pg_get_indexdef(i.indexrelid, 1, false) = 'company_id'
      AND pg_get_indexdef(i.indexrelid, 2, false) = 'issue_id'
      AND pg_get_expr(i.indpred, i.indrelid) = $pred$(status = 'pending'::text)$pred$
  ) THEN RAISE EXCEPTION 'Invalid pending proposal guard' USING ERRCODE = '42501'; END IF;

  FOREACH table_name IN ARRAY ARRAY[
    'bindings','notes','facts','cards','proposals','requests','receipts','deliveries'
  ] LOOP
    SELECT oid INTO target FROM pg_class
      WHERE relnamespace = schema_id AND relname = table_name AND relkind = 'r'
        AND relowner = owner_id AND relrowsecurity AND relforcerowsecurity;
    mutable := table_name NOT IN ('notes','receipts','deliveries');
    -- FORCE RLS applies to the definer, too. Never accept PUBLIC or a
    -- runtime role in these policies, even if the table is currently empty.
    owner_policy := CASE table_name
      WHEN 'cards' THEN 'native_issue_guard'
      WHEN 'bindings' THEN 'conflict_binding_guard'
      WHEN 'facts' THEN 'pending_conflict_guard'
      WHEN 'proposals' THEN 'native_pending_cleanup'
    END;
    IF target IS NULL
      OR NOT has_table_privilege(app_id, target, 'SELECT')
      OR NOT has_table_privilege(app_id, target, 'INSERT')
      OR (mutable AND NOT has_table_privilege(app_id, target, 'UPDATE'))
      OR (NOT mutable AND has_any_column_privilege(app_id, target, 'UPDATE'))
      OR has_table_privilege(app_id, target, 'DELETE,TRUNCATE,TRIGGER')
      OR has_any_column_privilege(app_id, target, 'REFERENCES')
      OR has_any_column_privilege(pricing_id, target, 'SELECT,INSERT,UPDATE,REFERENCES')
      OR has_table_privilege(pricing_id, target, 'DELETE,TRUNCATE,TRIGGER')
      -- Receipts split reads/writes. Each owner policy adds exactly one rule.
      OR (SELECT count(*) FROM pg_policy WHERE polrelid = target AND polpermissive)
         <> (CASE WHEN owner_policy IS NOT NULL OR table_name = 'receipts' THEN 2 ELSE 1 END)
      OR NOT EXISTS (
        SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polpermissive
          AND p.polroles = ARRAY[app_id] AND p.polqual IS NOT NULL
          AND p.polcmd::text = (CASE WHEN table_name = 'receipts' THEN 'r' ELSE '*' END)
          AND (owner_policy IS NULL OR p.polname = table_name || '_access')
      )
      OR (table_name = 'receipts' AND NOT EXISTS (
        SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polpermissive
          AND p.polroles = ARRAY[app_id] AND p.polcmd = 'a' AND p.polwithcheck IS NOT NULL
      ))
      OR (owner_policy IS NOT NULL AND NOT EXISTS (
        SELECT FROM pg_policy p WHERE p.polrelid = target AND p.polpermissive
          AND p.polname = owner_policy AND p.polroles = ARRAY[owner_id] AND p.polqual IS NOT NULL
          AND p.polcmd::text = (CASE WHEN table_name = 'proposals' THEN '*' ELSE 'r' END)
          AND pg_get_expr(p.polqual, p.polrelid) = CASE table_name
            WHEN 'cards' THEN 'true'
            WHEN 'bindings' THEN
              $p$((user_id = current_setting('bproject.user_id'::text, true))$p$
              || ' AND (membership_generation = coordination.generation(company_id, '
              || $p$ARRAY['owner'::text, 'admin'::text, 'member'::text, 'operator'::text]))$p$
              || ' AND (revoked_at IS NULL) AND (expires_at > clock_timestamp()))'
            WHEN 'facts' THEN
              $p$((request_id IS NOT NULL) AND (status = 'pending'::text) AND $p$ || company_scope || ')'
            WHEN 'proposals' THEN
              $p$((status = ANY (ARRAY['pending'::text, 'expired'::text, 'superseded'::text])) AND $p$
              || proposal_scope || ')'
          END
          AND pg_get_expr(p.polwithcheck, p.polrelid) IS NOT DISTINCT FROM CASE WHEN table_name = 'proposals' THEN
            $p$((status = ANY (ARRAY['expired'::text, 'superseded'::text])) AND $p$ || proposal_scope || ')'
          END
      ))
      OR EXISTS (
        -- Reject grants to PUBLIC, unrelated roles and delegable runtime grants.
        SELECT FROM pg_class c, aclexplode(c.relacl) g
        WHERE c.oid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable OR g.privilege_type NOT IN ('SELECT','INSERT','UPDATE'))
      )
      OR EXISTS (
        SELECT FROM pg_attribute a, aclexplode(a.attacl) g
        WHERE a.attrelid = target AND g.grantee <> owner_id
          AND (g.grantee <> app_id OR g.is_grantable)
      )
    THEN RAISE EXCEPTION 'Invalid coordination table isolation' USING ERRCODE = '42501'; END IF;
  END LOOP;
END $coordination$;

BEGIN;
SET LOCAL ROLE bproject_app;
SELECT id FROM drizzle.__drizzle_migrations LIMIT 0;
SET LOCAL ROLE bproject_pricing;
-- Also reject a bypass here. guard.mjs independently tests the real login.
DO $$
BEGIN
  IF pg_catalog.row_security_active('restricted.quote_terms'::regclass) IS NOT TRUE THEN
    RAISE EXCEPTION 'Pricing row security inactive' USING ERRCODE = '42501';
  END IF;
END $$;
SELECT id FROM issues LIMIT 0 FOR UPDATE;
SELECT id FROM company_memberships LIMIT 0 FOR SHARE;
SELECT id FROM public."user" LIMIT 0 FOR SHARE;
SELECT id FROM quotes LIMIT 0 FOR UPDATE;
SELECT id FROM quote_lines LIMIT 0 FOR UPDATE;
SELECT * FROM restricted.quote_terms LIMIT 0;
ROLLBACK;
