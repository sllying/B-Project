-- Reapply after the native migrations. Never give either runtime role membership
-- in the other, ownership, schema CREATE, or access to update migration history.
BEGIN;
GRANT USAGE ON SCHEMA drizzle TO bproject_app;
GRANT SELECT ON drizzle.__drizzle_migrations TO bproject_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO bproject_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO bproject_app;
REVOKE UPDATE, DELETE ON quote_command_receipts, quote_line_history FROM bproject_app;
REVOKE DELETE ON quotes, quote_lines, quote_grants FROM bproject_app;

-- PostgreSQL row locks require UPDATE on at least one column. Do not grant
-- updates to membership roles, Issue content/status, or permission attributes.
GRANT SELECT, UPDATE (id) ON issues, company_memberships, principal_permission_grants,
    issue_access_grants, project_access_members, channel_access_members TO bproject_pricing;
GRANT SELECT (id), UPDATE (id) ON public."user" TO bproject_pricing;
GRANT SELECT ON instance_user_roles, projects, channels TO bproject_pricing;
-- Also remove the former column grant when upgrading an existing deployment.
REVOKE ALL PRIVILEGES ON public.activity_log FROM bproject_pricing;
REVOKE SELECT (id) ON public.activity_log FROM bproject_pricing;
GRANT SELECT, INSERT, UPDATE ON quotes, quote_lines, quote_grants TO bproject_pricing;
GRANT SELECT, INSERT ON quote_command_receipts, quote_line_history TO bproject_pricing;
-- restricted.quote_terms, FORCE RLS and policies are owned by the native migration.
COMMIT;
