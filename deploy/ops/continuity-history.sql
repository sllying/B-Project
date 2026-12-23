-- PG peer only. Verify historical facts against the recorded cutover, not
-- today's membership of the approving user or today's subscription clock.
-- Never return a tenant, an operation number, a digest, a balance or a count.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '45s';
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;
DO $history$
BEGIN
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) IS NOT TRUE
    OR row_security_active('continuity.closures'::regclass)
    OR row_security_active('continuity.suspensions'::regclass)
  THEN RAISE EXCEPTION 'Incomplete visibility of continuity history'; END IF;

  -- Archive is only corroboration. An ordinary archive has no receipt
  -- and is never inferred to mean contract termination.
  IF EXISTS (
    SELECT FROM continuity.closures c
    LEFT JOIN public.companies b ON b.id = c.company_id
    LEFT JOIN metering.subscriptions s ON s.company_id = c.company_id AND s.id = c.subscription_id
    LEFT JOIN metering.operations o ON o.company_id = s.company_id AND o.id = s.operation_id
    WHERE b.status IS DISTINCT FROM 'archived' OR o.kind IS DISTINCT FROM 'subscribe'
      OR s.id IS DISTINCT FROM s.operation_id OR greatest(s.created_at,o.created_at) > c.issued_at
      OR (CASE WHEN s.enabled THEN s.expires_at ELSE s.valid_from END) > c.effective_at
      OR EXISTS (SELECT FROM metering.subscriptions later
                 WHERE later.company_id = s.company_id AND later.version > s.version)
      OR c.created_at > clock_timestamp() OR c.points_policy <> 'manual_review'
  ) THEN RAISE EXCEPTION 'Continuity contract or company state mismatch'; END IF;

  IF EXISTS (
    SELECT FROM continuity.suspensions s
    LEFT JOIN continuity.closures c ON c.company_id = s.company_id
    LEFT JOIN public.company_memberships m ON m.company_id = s.company_id AND m.principal_type = 'user'
      AND m.principal_id = s.target_user_id
    WHERE c.company_id IS NULL OR c.created_at > s.issued_at OR s.created_at >= c.read_only_until
      OR s.created_at > clock_timestamp() OR m.status IS DISTINCT FROM 'suspended'
      OR m.quote_access_generation IS NULL OR m.quote_access_generation = s.target_generation
  ) THEN RAISE EXCEPTION 'Continuity revocation or generation mismatch'; END IF;

  -- Same key and evidence collision boundary as the private operator.
  IF EXISTS (
    WITH receipts AS (
      SELECT company_id, operation_id, evidence_hash, owner_approval_hash FROM continuity.closures
      UNION ALL
      SELECT company_id, operation_id, evidence_hash, owner_approval_hash FROM continuity.suspensions
    ), proofs AS (
      SELECT company_id, operation_id, unnest(ARRAY[evidence_hash,owner_approval_hash]) AS digest FROM receipts
    )
    SELECT 1 FROM receipts GROUP BY company_id,operation_id HAVING count(*) <> 1
    UNION ALL SELECT 1 FROM proofs GROUP BY company_id,digest HAVING count(*) <> 1
    UNION ALL SELECT 1 FROM proofs p JOIN metering.operations o ON o.company_id = p.company_id
      AND (o.id = p.operation_id OR o.evidence_hash = p.digest OR o.details->>'ownerApprovalHash' = p.digest)
  ) THEN RAISE EXCEPTION 'Continuity receipt conflict'; END IF;

  -- Do not let a later expiry conceal live access at the time of closure.
  IF EXISTS (
    SELECT FROM continuity.closures c WHERE
      EXISTS (SELECT FROM devices.bindings b WHERE b.company_id = c.company_id
              AND b.expires_at > c.created_at AND (b.revoked_at IS NULL OR b.revoked_at > c.created_at))
      OR EXISTS (SELECT FROM devices.jobs j WHERE j.company_id = c.company_id
                 AND (j.status IN ('waiting','leased') OR j.lease_expires_at IS NOT NULL))
      OR EXISTS (SELECT FROM channels.slack_groups g WHERE g.company_id = c.company_id
                 AND g.expires_at > c.created_at AND (g.revoked_at IS NULL OR g.revoked_at > c.created_at))
      OR EXISTS (SELECT FROM channels.slack_bindings b WHERE b.company_id = c.company_id
                 AND b.expires_at > c.created_at AND (b.revoked_at IS NULL OR b.revoked_at > c.created_at))
      OR EXISTS (SELECT FROM assistant_handoffs.handoffs h WHERE h.company_id = c.company_id
                 AND h.status NOT IN ('rejected','revoked') AND h.expires_at > c.created_at)
      OR EXISTS (SELECT FROM metering.effects e WHERE e.company_id = c.company_id AND
                 (e.settlement = 'held' OR e.status IN ('running','unknown')
                   OR (e.status IN ('requested','approved') AND e.expires_at > c.created_at)))
      OR EXISTS (SELECT FROM metering.ledger l WHERE l.company_id = c.company_id AND l.created_at > c.created_at)
      OR EXISTS (SELECT FROM metering.operations o WHERE o.company_id = c.company_id AND o.created_at > c.created_at)
  ) THEN RAISE EXCEPTION 'Continuity access, work or ledger mismatch'; END IF;
END $history$;
ROLLBACK;
