-- Ordinary users may register before the first administrator. The isolated
-- claim must add one new user. Even expired bootstrap invites must be revoked.
SELECT CASE
  WHEN EXISTS (SELECT FROM public.instance_user_roles r LEFT JOIN public."user" u ON u.id=r.user_id
               WHERE r.role='instance_admin' AND (r.user_id='local-board' OR u.id IS NULL OR btrim(r.user_id)=''))
    OR EXISTS (SELECT FROM public.invites WHERE invite_type='bootstrap_ceo' AND revoked_at IS NULL)
    THEN 'unsafe'
  WHEN EXISTS (SELECT FROM public.instance_user_roles WHERE role='instance_admin') THEN 'ready'
  ELSE 'bootstrap_pending' END AS state, (SELECT count(*) FROM public."user") AS users;
