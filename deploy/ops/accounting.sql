-- Private PG peer only. Compare one consistent snapshot, never print amounts,
-- identifiers, operator evidence, task content or the number of records.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '45s';
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;
DO $accounting$
BEGIN
  IF EXISTS (
    SELECT FROM pg_class WHERE relnamespace = 'metering'::regnamespace
      AND relkind = 'r' AND row_security_active(oid)
  ) THEN RAISE EXCEPTION 'Incomplete accounting visibility'; END IF;

  -- SUM(bigint) is numeric. A returned unit past expiry has its own expire
  -- movement; the clock alone must never reclassify a historical ledger row.
  IF EXISTS (
    WITH totals AS (
      SELECT company_id, batch_id, count(*) FILTER (WHERE kind = 'grant') grants,
        sum(units) FILTER (WHERE kind = 'grant') issued,
        sum(CASE kind WHEN 'hold' THEN units WHEN 'settle' THEN -units WHEN 'release' THEN -units ELSE 0 END) held,
        sum(CASE kind WHEN 'settle' THEN units WHEN 'reverse' THEN -units ELSE 0 END) spent,
        sum(CASE WHEN kind = 'expire' THEN units ELSE 0 END) expired
      FROM metering.ledger GROUP BY company_id, batch_id
    )
    SELECT FROM metering.batches b LEFT JOIN totals t ON t.company_id = b.company_id AND t.batch_id = b.id
    WHERE t.grants IS DISTINCT FROM 1 OR t.issued <> b.issued_units OR t.held <> b.held_units
      OR t.spent <> b.spent_units OR t.expired <> b.expired_units
      OR b.issued_units <> b.available_units::numeric + b.held_units + b.spent_units + b.expired_units
      OR least(b.available_units,b.held_units,b.spent_units,b.expired_units) < 0
  ) THEN RAISE EXCEPTION 'Batch ledger mismatch'; END IF;

  IF EXISTS (
    WITH totals AS (
      SELECT company_id, effect_id, batch_id, count(*) FILTER (WHERE kind = 'hold') holds,
        sum(units) FILTER (WHERE kind = 'hold') reserved,
        sum(CASE WHEN kind = 'settle' THEN units ELSE 0 END) spent,
        sum(CASE WHEN kind = 'release' THEN units ELSE 0 END) released,
        sum(CASE WHEN kind = 'reverse' THEN units ELSE 0 END) reversed
      FROM metering.ledger WHERE effect_id IS NOT NULL GROUP BY company_id, effect_id, batch_id
    )
    SELECT FROM metering.allocations a LEFT JOIN totals t USING (company_id,effect_id,batch_id)
    WHERE t.holds IS DISTINCT FROM 1 OR t.reserved <> a.held_units OR t.spent <> a.spent_units
      OR t.released <> a.released_units OR t.reversed <> a.reversed_units OR t.reversed > t.spent
  ) OR EXISTS (
    SELECT FROM metering.ledger l
    JOIN metering.ledger original ON original.company_id = l.company_id AND original.batch_id = l.batch_id
      AND original.id = l.original_id
    WHERE (l.kind = 'hold' AND original.kind <> 'grant')
       OR (l.kind IN ('settle','release','reverse') AND
         (original.kind <> CASE WHEN l.kind = 'reverse' THEN 'settle' ELSE 'hold' END
          OR l.effect_id IS DISTINCT FROM original.effect_id OR l.units > original.units))
  ) THEN RAISE EXCEPTION 'Allocation ledger mismatch'; END IF;

  IF EXISTS (
    WITH allocations AS (
      SELECT company_id, effect_id, sum(held_units) reserved,
        sum(held_units - spent_units - released_units) pending, sum(spent_units - reversed_units) net
      FROM metering.allocations GROUP BY company_id,effect_id
    )
    SELECT FROM metering.effects e LEFT JOIN allocations a ON a.company_id = e.company_id AND a.effect_id = e.id
    WHERE (e.settlement = 'none') <> (a.effect_id IS NULL)
       OR (e.settlement <> 'none' AND a.reserved <> e.max_units)
       OR (e.settlement = 'held' AND a.pending <> e.max_units)
       OR (e.settlement IN ('none','held') AND e.charged_units IS NOT NULL)
       OR (e.settlement IN ('settled','released','reversed') AND
           (a.pending <> 0 OR a.net IS DISTINCT FROM e.charged_units))
  ) THEN RAISE EXCEPTION 'Execution settlement mismatch'; END IF;

  IF EXISTS (
    SELECT FROM metering.effects e CROSS JOIN LATERAL (VALUES
      (e.receipt_id,'authorize',e.user_id), (e.approval_receipt_id,'approve',e.approver_user_id),
      (e.consume_receipt_id,'execute',e.user_id), (e.review_receipt_id,'review',e.reviewer_user_id)
    ) expected(id,verb,actor)
    LEFT JOIN metering.receipts r ON r.company_id = e.company_id AND r.id = expected.id
    WHERE expected.id IS NOT NULL AND (r.id IS NULL OR r.target_id <> e.id OR r.issue_id IS DISTINCT FROM e.issue_id
      OR r.action <> expected.verb OR r.actor_user_id IS DISTINCT FROM expected.actor)
  ) THEN RAISE EXCEPTION 'Execution receipt mismatch'; END IF;

  -- One debit per effect. Its frozen scopes can charge several different
  -- budget limits, including a limit created after the original allocation.
  IF EXISTS (
    WITH usage AS (
      SELECT e.company_id, s.scope, s."scopeId" scope_id,
        sum(CASE WHEN e.settlement = 'held' THEN e.max_units ELSE 0 END) held,
        sum(coalesce(e.charged_units,0)) spent
      FROM metering.effects e CROSS JOIN LATERAL
        jsonb_to_recordset(e.budget_scopes) AS s(scope text, "scopeId" text)
      WHERE e.settlement <> 'none' GROUP BY e.company_id, s.scope, s."scopeId"
    )
    SELECT FROM metering.budgets b LEFT JOIN usage u USING (company_id,scope,scope_id)
    WHERE b.held_units <> coalesce(u.held,0) OR b.spent_units <> coalesce(u.spent,0)
  ) THEN RAISE EXCEPTION 'Execution budget mismatch'; END IF;

  -- A native reservation can outlive a customer hold. Never compare the
  -- provider bill with the debit, infer a price, or require a retry.
  IF EXISTS (
    SELECT FROM (SELECT id,company_id,invocation_id,rate_id,max_cost_cents FROM metering.effects
                 WHERE invocation_id IS NOT NULL) e
    FULL JOIN (SELECT id,company_id,issue_id,responsible_user_id,actor_type,actor_id,connection_id,
                      grant_id,provider,model,status,cost_event_id FROM public.decision_invocations
               WHERE feature = 'execution.card_risk') i
      ON i.company_id = e.company_id AND i.id = e.invocation_id
    LEFT JOIN public.budget_reservations b ON b.company_id = i.company_id AND b.decision_invocation_id = i.id
    LEFT JOIN public.cost_events c ON c.company_id = i.company_id AND c.id = i.cost_event_id
    LEFT JOIN metering.rates r ON r.company_id = e.company_id AND r.id = e.rate_id
    WHERE i.id IS NULL OR e.id IS NULL OR r.id IS NULL OR b.id IS NULL OR b.amount_cents < e.max_cost_cents
       OR i.issue_id IS NOT NULL OR i.responsible_user_id IS NOT NULL
       OR i.actor_type <> 'system' OR i.actor_id <> 'paperclip-decisions'
       OR i.connection_id <> r.connection_id OR i.grant_id <> r.grant_id OR i.provider <> r.provider OR i.model <> r.model
       OR (i.status <> 'running' AND i.cost_event_id IS NULL)
       OR (i.cost_event_id IS NOT NULL AND (c.id IS NULL OR c.usage_kind <> 'decision'
           OR c.idempotency_key IS DISTINCT FROM 'decision:' || i.id::text
           OR c.biller <> i.provider OR c.model <> i.model))
  ) THEN RAISE EXCEPTION 'Native invocation mismatch'; END IF;

  -- Only an operator-verified bill requires a matched invoice debit. Unpriced
  -- calls and independently pending corrections never become free usage here.
  IF EXISTS (
    SELECT FROM metering.operations o
    LEFT JOIN public.cost_adjustments a ON a.company_id = o.company_id
      AND a.idempotency_key = 'execution:bill:' || o.id::text
    LEFT JOIN public.billing_invoice_lines l ON l.company_id = o.company_id AND l.id = a.invoice_line_id
    LEFT JOIN public.billing_invoices v ON v.company_id = o.company_id AND v.id = l.invoice_id
    LEFT JOIN metering.effects e ON e.company_id = o.company_id
      AND e.invocation_id = (o.details->'bill'->>'invocationId')::uuid
    LEFT JOIN public.decision_invocations i ON i.company_id = e.company_id AND i.id = e.invocation_id
    WHERE o.kind = 'bill' AND (a.id IS NULL OR i.id IS NULL OR i.cost_event_id IS DISTINCT FROM a.cost_event_id
      OR a.actor_id <> 'cost_accounting' OR i.provider IS DISTINCT FROM o.details->'bill'->>'provider'
      OR o.details->'bill'->>'currency' IS DISTINCT FROM 'USD'
      OR a.cost_event_id::text IS DISTINCT FROM o.details->'bill'->>'costEventId'
      OR v.id IS NULL OR v.biller <> i.provider OR v.currency <> 'USD'
      OR l.kind <> 'inference' OR l.amount_cents <> a.corrected_cents
      OR num_nonnulls(o.details->'bill'->>'invoiceLineId',o.details->'bill'->>'invoiceLine') <> 1
      OR l.id::text <> o.details->'bill'->>'invoiceLineId'
      OR (o.details->'bill'->'invoiceLine' IS NOT NULL AND l.cost_event_id IS DISTINCT FROM a.cost_event_id)
      OR a.corrected_cents IS DISTINCT FROM (o.details->'bill'->>'paidCents')::numeric)
  ) THEN RAISE EXCEPTION 'Provider bill mismatch'; END IF;

  -- Reconcile once per verified charge. The original invoice can predate
  -- the first operator review. Only nonzero differences post another entry.
  IF EXISTS (
    WITH bills AS (
      SELECT a.company_id, a.cost_event_id, a.idempotency_key, a.id, a.corrected_cents, l.id line_id, l.invoice_id
      FROM metering.operations o JOIN public.cost_adjustments a ON a.company_id = o.company_id
        AND a.idempotency_key = 'execution:bill:' || o.id::text
      JOIN public.billing_invoice_lines l ON l.company_id = a.company_id AND l.id = a.invoice_line_id
      WHERE o.kind = 'bill'
    ), charges AS (
      SELECT c.company_id, c.id cost_event_id, c.biller, c.cost_cents, c.provider_request_id,
        bool_or(b.corrected_cents = c.cost_cents) reviewed
      FROM bills b JOIN public.cost_events c ON c.company_id = b.company_id AND c.id = b.cost_event_id
      GROUP BY c.company_id,c.id,c.biller,c.cost_cents,c.provider_request_id
    ), entries AS (
      SELECT f.company_id, f.cost_event_id, f.id, f.event_kind, f.direction, f.biller, f.currency, f.estimated,
        f.amount_cents, f.metadata_json, f.external_invoice_id, f.idempotency_key,
        count(*) FILTER (WHERE f.event_kind = 'inference_charge' AND f.direction = 'debit') OVER charge debits,
        sum(CASE f.direction WHEN 'debit' THEN f.amount_cents WHEN 'credit' THEN -f.amount_cents END) OVER charge net
      FROM charges k JOIN public.finance_events f USING (company_id,cost_event_id)
      WHERE f.metadata_json->>'source' IS DISTINCT FROM 'provider_cost_report'
      WINDOW charge AS (PARTITION BY f.company_id,f.cost_event_id)
    )
    SELECT FROM charges c
    LEFT JOIN entries d ON d.company_id = c.company_id AND d.cost_event_id = c.cost_event_id
      AND d.event_kind = 'inference_charge' AND d.direction = 'debit'
    LEFT JOIN public.billing_invoices v ON v.company_id = c.company_id AND v.id::text = d.metadata_json->>'invoiceId'
    LEFT JOIN public.billing_invoice_lines l ON l.company_id = c.company_id AND l.invoice_id = v.id
      AND l.external_id = d.metadata_json->>'externalLineId'
    LEFT JOIN entries f ON f.company_id = c.company_id AND f.cost_event_id = c.cost_event_id AND f.id <> d.id
    LEFT JOIN bills b ON b.company_id = f.company_id AND b.cost_event_id = f.cost_event_id
      AND b.idempotency_key = f.idempotency_key
    WHERE d.debits IS DISTINCT FROM 1 OR d.estimated OR d.biller <> c.biller OR d.currency <> 'USD'
      OR d.metadata_json->>'source' IS DISTINCT FROM 'provider_invoice'
      OR v.id IS NULL OR v.biller <> c.biller OR v.currency <> 'USD' OR v.external_id IS DISTINCT FROM d.external_invoice_id
      OR l.id IS NULL OR l.kind <> 'inference' OR l.amount_cents <> d.amount_cents
      OR (l.cost_event_id IS NULL AND l.provider_request_id IS NULL) OR l.cost_event_id <> c.cost_event_id
      OR (l.provider_request_id IS NOT NULL AND l.provider_request_id IS DISTINCT FROM c.provider_request_id)
      OR d.idempotency_key IS DISTINCT FROM 'invoice:' || v.id::text || ':' ||
        encode(sha256(convert_to(to_json(l.external_id)::text,'UTF8')),'hex')
      OR d.net IS DISTINCT FROM c.cost_cents OR NOT c.reviewed
      OR (f.id IS NOT NULL AND (f.event_kind <> 'manual_adjustment' OR f.direction NOT IN ('debit','credit')
        OR f.amount_cents <= 0 OR f.estimated OR f.biller <> c.biller OR f.currency <> 'USD' OR b.id IS NULL
        OR f.metadata_json->>'source' IS DISTINCT FROM 'provider_invoice_adjustment'
        OR f.metadata_json->>'debitId' IS DISTINCT FROM d.id::text
        OR f.metadata_json->>'adjustmentId' IS DISTINCT FROM b.id::text
        OR f.metadata_json->>'invoiceId' IS DISTINCT FROM b.invoice_id::text
        OR f.metadata_json->>'invoiceLineId' IS DISTINCT FROM b.line_id::text))
  ) THEN RAISE EXCEPTION 'Provider invoice net mismatch'; END IF;
END $accounting$;
ROLLBACK;
