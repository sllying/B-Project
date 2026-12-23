import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { completedBrowserRun } from "../browser-use-idle-proof.js";

// Only these fixed categories may reach the private terminal. No identifiers,
// business data, quantities, names or exception text from these checks.
const nextStep = {
  devices: "Cancel outstanding jobs and revoke bindings on the device board.",
  channels: "Revoke Slack groups and member bindings in Channels, disconnect endpoints and let live commands drain.",
  assistants: "Revoke outstanding assistant packages on the handoff board.",
  procurement: "Reconcile purchasing outcomes, arrivals, inspections and reports on the industry board.",
  accounting: "Reconcile reservations, credit holds and provider bills using the original receipts.",
  access: "Revoke live grants and resolve pending CLI, connection and MCP authorizations in their owning tools.",
  external: "Verify outstanding deliveries and tool outcomes against their original receipts.",
  work: "Resolve active cards, approvals, runs, image setups and queued work on the originating boards.",
  lifecycle: "Verify native company archive approval and let agent shutdown finish before closure.",
} as const;
type Blocker = keyof typeof nextStep;
export class UnresolvedObligation extends Error {
  constructor(readonly category: Blocker) { super("unresolved"); }
  get guidance() { return nextStep[this.category]; }
}

// Match String.trim in readCustomImageSetupSessionCompanyId and 0529's
// guard_write, including the Unicode whitespace accepted around an RPC ID.
const setupScopeWhitespace = sql`E' \\t\\n\\r\\f' || chr(11) ||
  case when getdatabaseencoding() = 'UTF8' then
    chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) ||
    chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) ||
    chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)
  else '' end`;

// The deployment wrapper has stopped writers and checked the full P3 ledger.
// Recheck the target inside each transaction. P4 revocations require a live
// human session and a matching board receipt. Do not impersonate that session.
// P2 cards are visible to the migrator, private requests/notes are not.
export async function assertNoObligations(tx: Db, companyId: string) {
  const tenant = sql`${companyId}::uuid`;
  const [flags] = await tx.execute<Record<Blocker, boolean>>(sql`
    -- decision-models.settle writes the zero event even for not_dispatched.
    -- A nullable invocation link, timeout or release alone is never that proof.
    with no_dispatch as (
      select i.id, c.id as cost_id from public.decision_invocations i
      join metering.effects e on e.company_id = i.company_id and e.invocation_id = i.id
      join public.budget_reservations b on b.company_id = i.company_id and b.decision_invocation_id = i.id
      join public.cost_events c on c.company_id = i.company_id and c.id = i.cost_event_id
      where i.company_id = ${tenant} and i.status = 'failed' and i.feature = 'execution.card_risk'
        and i.error_code in ('not_dispatched','provider_rejected') and i.input_tokens = 0 and i.output_tokens = 0
        and b.state = 'released' and e.status = 'failed' and e.settlement = 'released' and e.charged_units = 0
        and c.usage_kind = 'decision' and c.idempotency_key = 'decision:' || i.id::text
        and c.cost_status = 'estimated' and c.cost_cents = 0 and c.input_tokens = 0 and c.output_tokens = 0
    )
    select (
      exists (select from devices.bindings where company_id = ${tenant}
        and (revoked_at is null or revoked_at > statement_timestamp()) and expires_at > statement_timestamp())
      or exists (select from devices.jobs where company_id = ${tenant}
        and (status not in ('succeeded','failed','declined','cancelled','expired') or lease_expires_at is not null))
    ) as devices, (
      exists (select from channels.slack_groups where company_id = ${tenant}
        and (revoked_at is null or revoked_at > statement_timestamp()) and expires_at > statement_timestamp())
      or exists (select from channels.slack_bindings where company_id = ${tenant}
        and (revoked_at is null or revoked_at > statement_timestamp()) and expires_at > statement_timestamp())
      -- 0525 reserves denied triggers for deduplication. Accepted slash
      -- commands have only a bounded inline reply, no durable send queue.
      or exists (select from channels.slack_inbox where company_id = ${tenant}
        and binding_id is not null and deadline > statement_timestamp())
      or exists (select from public.chat_endpoints where company_id = ${tenant}
        and status not in ('draft','revoked','archived'))
      or exists (select from public.chat_endpoint_leases where company_id = ${tenant} and expires_at > statement_timestamp())
      or exists (select from public.chat_slack_manager_grants where company_id = ${tenant}
        and status = 'active')
    ) as channels, (
      exists (select from assistant_handoffs.handoffs where company_id = ${tenant}
        and status not in ('rejected','revoked') and expires_at > statement_timestamp())
    ) as assistants, (
      exists (select from industry.lines l where l.company_id = ${tenant} and (
        l.status = 'unknown' or (l.status = 'registered' and (
          (select sum(a.quantity) from industry.arrivals a
            where (a.company_id,a.quote_id,a.batch_id,a.line_id) =
              (l.company_id,l.quote_id,l.batch_id,l.line_id)) is distinct from l.quantity
          or exists (select from industry.arrivals a
            where (a.company_id,a.quote_id,a.batch_id,a.line_id) =
              (l.company_id,l.quote_id,l.batch_id,l.line_id)
              and (select sum(i.qualified::bigint + i.rejected) from industry.inspections i
                where (i.company_id,i.quote_id,i.batch_id,i.line_id,i.arrival_id) =
                  (a.company_id,a.quote_id,a.batch_id,a.line_id,a.id)) is distinct from a.quantity)
        ))))
      or exists (select from industry.reports r where r.company_id = ${tenant} and r.status <> 'accepted'
        and not exists (select from industry.reports newer where newer.company_id = r.company_id
          and newer.batch_id = r.batch_id and newer.due_at = r.due_at and newer.batch_version > r.batch_version))
    ) as procurement, (
      exists (select from metering.batches where company_id = ${tenant} and held_units <> 0)
      or exists (select from metering.budgets where company_id = ${tenant} and held_units <> 0)
      or exists (select from metering.allocations where company_id = ${tenant}
        and held_units <> spent_units + released_units)
      or exists (select from public.budget_reservations where company_id = ${tenant} and state = 'held')
      or exists (select from public.budget_evaluation_work where company_id = ${tenant})
      or exists (select from public.budget_policies where company_id = ${tenant}
        and enforcement_version > enforcement_delivered_version)
      or exists (select from public.heartbeat_runs where company_id = ${tenant} and cost_accounting_pending)
      or exists (select from public.cost_events c where company_id = ${tenant}
        and (billing_type = 'unknown' or (billing_type <> 'subscription_included' and cost_status <> 'reported'
          and not exists (select from no_dispatch n where n.cost_id = c.id))))
      or exists (select from metering.ledger where company_id = ${tenant} and created_at > statement_timestamp())
      or exists (select from metering.operations where company_id = ${tenant} and created_at > statement_timestamp())
      or exists (select from metering.effects e where e.company_id = ${tenant}
        and (e.settlement = 'held' or e.status in ('running','unknown')
          or (e.consumed_at is not null and not exists (select from no_dispatch n where n.id = e.invocation_id)
            and not exists (
              select from public.decision_invocations i
              join public.cost_adjustments a on a.company_id = i.company_id and a.cost_event_id = i.cost_event_id
              join metering.operations o on o.company_id = a.company_id and o.kind = 'bill'
                and a.idempotency_key = 'execution:bill:' || o.id::text
              where i.company_id = e.company_id and i.id = e.invocation_id and a.invoice_line_id is not null
                and o.details->>'source' = 'provider_invoice' and o.details->>'purpose' = 'card_risk'
                and o.details->'bill'->>'invocationId' = i.id::text
                and o.details->'bill'->>'costEventId' = i.cost_event_id::text))))
    ) as accounting, (
      exists (select from metering.effects where company_id = ${tenant}
        and status in ('requested','approved') and expires_at > statement_timestamp())
      or exists (select from public.company_decision_models where company_id = ${tenant} and enabled)
      or exists (select from public.agent_api_keys where company_id = ${tenant} and revoked_at is null
        and (expires_at is null or expires_at > statement_timestamp()))
      or exists (select from public.board_api_keys where company_id = ${tenant} and revoked_at is null
        and (expires_at is null or expires_at > statement_timestamp()))
      -- board-auth.challengeStatusForRow requires both the decision and the
      -- correct issued object. Live issued keys are checked independently.
      or exists (select from public.cli_auth_challenges c
        left join public.agents a on a.id = c.approved_agent_id
        left join public.board_api_keys k on k.id = c.board_api_key_id
        where (c.requested_company_id = ${tenant} or a.company_id = ${tenant} or k.company_id = ${tenant})
          and c.cancelled_at is null and c.expires_at > statement_timestamp()
          and (c.approved_at is null or case when c.challenge_kind = 'agent_key'
            then c.approved_agent_id else c.board_api_key_id end is null))
      or exists (select from public.tool_connections where company_id = ${tenant} and enabled)
      or exists (select from public.connection_grants where company_id = ${tenant} and status = 'active')
      or exists (select from public.tool_oauth_states where company_id = ${tenant} and expires_at > statement_timestamp())
      -- Both access and refresh tokens require an unrevoked grant in
      -- public-mcp/oauth. Token rows survive revocation, including renewable
      -- refresh tokens without an expiry. Never inspect their hashes.
      or exists (select from public.mcp_oauth_grants where company_id = ${tenant} and revoked_at is null)
      -- Before consent only requested_company_id scopes the handoff. After
      -- consent the grant can be the only company link (also covered by 0529).
      or exists (select from public.mcp_oauth_requests r left join public.mcp_oauth_grants g on g.id = r.grant_id
        where (r.requested_company_id = ${tenant} or g.company_id = ${tenant})
          and r.expires_at > statement_timestamp() and r.consumed_at is null and (r.decided_at is null or r.grant_id is not null))
      or exists (select from public.mcp_oauth_device_requests r left join public.mcp_oauth_grants g on g.id = r.grant_id
        where (r.requested_company_id = ${tenant} or g.company_id = ${tenant})
          and r.expires_at > statement_timestamp() and r.status not in ('denied','consumed'))
      or exists (select from public.mcp_file_tickets where company_id = ${tenant} and expires_at > statement_timestamp())
      or exists (select from public.tool_mcp_gateway_tokens where company_id = ${tenant} and revoked_at is null
        and (expires_at is null or expires_at > statement_timestamp()))
      or exists (select from public.tool_gateway_sessions where company_id = ${tenant}
        and revoked_at is null and expires_at > statement_timestamp())
      or exists (select from public.dot_agent_bindings where company_id = ${tenant} and revoked_at is null)
      or exists (select from public.muse_agent_bindings where company_id = ${tenant} and revoked_at is null)
    ) as access, (
      exists (select from public.tool_action_requests where company_id = ${tenant}
        and status in ('pending','approved','executing'))
      or exists (select from public.tool_invocations where company_id = ${tenant}
        and status not in ('denied','succeeded','failed','cancelled','rate_limited'))
      or exists (select from public.tool_mcp_tasks where company_id = ${tenant}
        and (status not in ('completed','failed','cancelled') or next_poll_at is not null
          or lease_expires_at > statement_timestamp()))
      or exists (select from public.tool_mcp_elicitations where company_id = ${tenant}
        and ((status = 'waiting' and expires_at > statement_timestamp()) or claimed_until > statement_timestamp()))
      or exists (select from public.tool_runtime_slots where company_id = ${tenant}
        and status in ('starting','running','idle'))
      -- Completed external objects retain their next refresh timestamp.
      -- Only a claimed refresh proves work is in flight.
      or exists (select from public.external_objects where company_id = ${tenant}
        and (refresh_started_at is not null or refresh_token is not null))
      or exists (select from public.tool_action_deliveries where company_id = ${tenant} and delivered_at is null)
      or exists (select from public.connection_intent_deliveries where company_id = ${tenant} and delivered_at is null)
      or exists (select from public.connection_event_deliveries where company_id = ${tenant} and status = 'received')
      -- Teams consent expiry schedules a write to the transfer. Wait for
      -- that transition even if the publication has already closed.
      or exists (select from public.chat_publications p
        left join public.chat_teams_file_transfers f on f.company_id = p.company_id and f.publication_id = p.id
        where p.company_id = ${tenant} and (f.attempt_expires_at > statement_timestamp()
          or p.state not in ('published','failed','cancelled')
          or f.phase not in ('delivered','declined','expired','cancelled')))
      or exists (select from public.chat_deliveries where company_id = ${tenant} and state in ('received','processing','retry'))
      or exists (select from public.chat_actions where company_id = ${tenant}
        and (status in ('received','processing','queued','provider_confirmed','admitting','resolving','validating',
                        'dispatching','delivery_unknown','unknown')
          or (status = 'issued' and kind in ('inbound_wakeup','interaction_wakeup','failed_run_retry'))
          or (status in ('issued','attention') and kind in ('slack_form_owner','slack_form_grant','slack_form_session'))
          -- slackFormSessionsRequireDelivery also covers locally closed forms.
          or (kind = 'slack_form_session' and result->'terminalIntent' is not null and result->'cloudProofAcceptance' is null)
          -- Only failed actions still owned by a retry queue. In particular
          -- Telegram subscription repair is parked on a disconnected endpoint.
          or (status = 'failed' and result->>'retryable' = 'true' and (
            kind in ('provider_effect','receipt_reaction','slack_session_stop','github_webhook_ingress','github_review_check')
            or (kind in ('slack_file_upload_receipt','github_review_publication') and result->>'retryAt' is not null)
            or (kind = 'github_response_comment' and delivery_id is not null and coalesce(result->>'final','false') <> 'true')
            or (kind = 'telegram_maintenance' and payload->>'operation' in ('register_commands','remove_endpoint'))))))
      -- GitHub terminal-response-work can still update an acknowledgement
      -- after the delivery closes. Targeted checks bypass terminalWaitKey.
      or exists (select from public.chat_actions a
        join public.chat_conversations c on c.company_id = a.company_id and c.id = a.conversation_id
        join public.chat_endpoints e on e.company_id = a.company_id and e.id = a.endpoint_id
        join public.chat_deliveries d on d.company_id = a.company_id and d.id = a.delivery_id
        join public.issues i on i.company_id = a.company_id and i.id = c.issue_id
        where a.company_id = ${tenant} and a.kind = 'github_response_comment' and a.status = 'processed'
          and a.delivery_id is not null and coalesce(a.result->>'final','false') <> 'true'
          and e.assigned_agent_id is not null and (i.status = 'blocked' or
            (select r.status from public.heartbeat_runs r
              where r.company_id = a.company_id and r.agent_id = e.assigned_agent_id
                and (r.native_issue_id = i.id or (r.native_issue_id is null and r.context_snapshot->>'issueId' = i.id::text))
              order by r.created_at desc, r.id desc limit 1) in ('succeeded','failed','interrupted','timed_out','cancelled'))
          -- A disconnected, finished task can have an unowned placeholder
          -- that only parks. Exclude every possible wake or inherited origin
          -- (response-run-state and run-origin), and any related review write.
          and (
            e.provider = 'github' and ((e.status = 'revoked' and c.state = 'unavailable')
              or (e.status = 'archived' and c.state = 'endpoint_removed'))
            and c.endpoint_id = e.id and d.endpoint_id = e.id and d.conversation_id = c.id
            and d.state = 'processed' and d.processed_at is not null and d.next_attempt_at is null
            and a.provider_action_id = 'github_response:' || d.id::text and a.payload->>'agentId' = e.assigned_agent_id::text
            and i.status in ('done','cancelled')
            and not exists (select from public.chat_actions p
              where p.company_id = a.company_id and p.endpoint_id = e.id and p.kind = 'github_review_publication'
                and (p.delivery_id = d.id or p.conversation_id = c.id or p.payload->'session'->>'issueId' = i.id::text))
            and not exists (select from public.heartbeat_runs q
              where q.company_id = a.company_id and q.agent_id = e.assigned_agent_id
                and (q.native_issue_id = i.id or (q.native_issue_id is null and q.context_snapshot->>'issueId' = i.id::text))
                and ((q.active_identity_context_id is not null and not exists (select from public.run_identity_contexts k
                    where k.company_id = q.company_id and k.run_id = q.id and k.id = q.active_identity_context_id
                      and k.status = 'accepted' and k.responsible_user_id is not distinct from q.responsible_user_id
                      and k.message_id is null and k.parent_context_id is null))
                  or exists (select from public.chat_message_links m
                    where m.company_id = a.company_id and m.endpoint_id = e.id and m.delivery_id = d.id and m.direction = 'inbound'
                      and (m.comment_id::text = q.context_snapshot->>'wakeCommentId'
                        or q.context_snapshot->'wakeCommentIds' ? m.comment_id::text))))
            -- The superseded marker also covers delivery_unknown. Require a
            -- published fast response or a clean, confirmed comment receipt.
            and exists (select from public.chat_message_links l
              where l.company_id = a.company_id and l.endpoint_id = e.id and l.delivery_id = d.id
                and l.direction = 'inbound' and l.conversation_id = c.id and l.comment_id is not null
                and case when jsonb_typeof(a.result) = 'object' then
                  (a.result - 'terminalWaitKey' = '{"code":"fast_response_superseded"}'::jsonb
                    and exists (select from public.fast_response_requests f join public.chat_publications p
                      on p.company_id = f.company_id and p.endpoint_id = f.endpoint_id and p.conversation_id = f.conversation_id
                        and p.issue_id = f.issue_id and p.comment_id = f.comment_id and p.idempotency_key = 'fast-response:' || f.id::text
                      where f.company_id = a.company_id and f.endpoint_id = e.id and f.delivery_id = d.id
                        and f.conversation_id = c.id and f.issue_id = i.id and f.source_comment_id = l.comment_id
                        and f.agent_id = e.assigned_agent_id and f.status = 'succeeded'
                        and p.state = 'published' and p.published_at is not null and length(p.provider_message_id) > 0))
                  or (a.result->'final' = 'false'::jsonb and jsonb_typeof(a.result->'id') = 'string'
                    and a.result->>'id' ~ '^[1-9][0-9]*$' and jsonb_typeof(a.result->'url') = 'string'
                    and length(btrim(a.result->>'url')) > 0 and jsonb_typeof(a.result->'versionAt') = 'string'
                    and a.result - array['id','url','final','versionAt','terminalWaitKey'] = '{}'::jsonb)
                end)
          ) is not true)
      -- Voice dispatch recovery records unknown independently of the call.
      -- A retry or unread reply only has a sender on a live call. An accepted
      -- push with unknown playback is not an outstanding provider dispatch.
      or exists (select from public.chat_voice_inbound_calls where company_id = ${tenant}
        and cleanup_confirmed_at is null)
      or exists (select from public.chat_voice_sessions where company_id = ${tenant} and (
        -- Recovery marks live sessions expired even without a provider ID.
        (state not in ('ended','failed','expired') and (
          state in ('reserved','creating','creation_unknown','connecting','active','ending')
          or provider_session_id is not null or expires_at > statement_timestamp() or error_code = 'cleanup_pending'))
        -- voiceCallReports reconciles provider reports for the full window,
        -- including calls whose first report was already available.
        or (state in ('ended','failed','expired') and provider_session_id is not null
          and ended_at >= statement_timestamp() - interval '24 hours')))
      or exists (select from public.chat_completion_deliveries where company_id = ${tenant} and status in ('pending','queued'))
      or exists (select from public.mcp_mutation_receipts where company_id = ${tenant} and status <> 'completed')
      -- Finished callback checks remain for rate limiting. Unfinished
      -- deliveries still need a disposition even after subscription expiry.
      or exists (select from public.mcp_event_admissions where company_id = ${tenant}
        and finished_at is null and expires_at > statement_timestamp())
      or exists (select from public.mcp_event_subscriptions where company_id = ${tenant}
        and stopped_at is null and expires_at > statement_timestamp())
      or exists (select from public.mcp_event_deliveries d join public.mcp_event_subscriptions s on s.id = d.subscription_id
        where s.company_id = ${tenant} and d.finished_at is null)
      -- Transfer identities outlive their tickets. A missing attachment
      -- still owns cleanup until file-transfers verifies storage absence.
      or exists (select from public.mcp_attachment_uploads u where u.company_id = ${tenant}
        and u.cleanup_verified_at is null and not exists (select from public.issue_attachments a
          where a.company_id = u.company_id and a.issue_id = u.task_id and a.id = u.attachment_id))
      or exists (select from public.browser_use_sessions where company_id = ${tenant}
        and ((status <> 'closed' and (status <> 'failed' or provider_session_id is not null))
          or lease_token is not null or lease_until is not null or stop_requested is not null))
      or exists (select from public.browser_use_browsers where company_id = ${tenant} and status <> 'stopped')
      or exists (select from public.browser_use_runs r where r.company_id = ${tenant}
        and (${sql.raw(completedBrowserRun("r"))}) is not true)
      or exists (select from public.dot_runner_assignments where company_id = ${tenant} and status not in ('settled','fenced'))
      or exists (select from public.muse_runner_assignments where company_id = ${tenant} and status not in ('settled','fenced'))
      or exists (select from public.dot_runner_operations where company_id = ${tenant} and status not in ('completed','rejected'))
      or exists (select from public.muse_runner_operations where company_id = ${tenant} and status not in ('settled','rejected'))
      or exists (select from public.decisions where company_id = ${tenant} and execution_status in ('running','partial'))
    ) as external, (
      exists (select from coordination.cards where company_id = ${tenant} and status not in ('completed','archived'))
      or exists (select from public.issues where company_id = ${tenant} and
        (execution_run_id is not null or checkout_run_id is not null or claim_token_hash is not null
          or (scope = 'board' and status in ('in_progress','in_review','blocked'))))
      or exists (select from public.issue_thread_interactions where company_id = ${tenant} and status = 'pending')
      or exists (select from public.issue_tree_holds where company_id = ${tenant} and status = 'active')
      or exists (select from public.issue_question_response_deliveries where company_id = ${tenant}
        and status in ('pending','delivering'))
      or exists (select from public.approvals where company_id = ${tenant} and status in ('pending','revision_requested'))
      or exists (select from public.agents where company_id = ${tenant} and status = 'running')
      or exists (select from public.heartbeat_runs where company_id = ${tenant} and
        (status in ('queued','scheduled_retry','running') or controller_lease_expires_at > statement_timestamp()))
      or exists (select from public.agent_wakeup_requests where company_id = ${tenant}
        and status in ('queued','deferred_issue_execution','claimed'))
      or exists (select from public.execution_admissions where company_id = ${tenant} and settled_at is null)
      or exists (select from public.sandbox_creation_operations where company_id = ${tenant}
        and state in ('pending','needs_reconciliation'))
      or exists (select from public.workspace_operations where company_id = ${tenant} and status = 'running')
      or exists (select from public.environment_leases where company_id = ${tenant}
        and (status in ('active','retained','pending_cleanup') or cleanup_status in ('pending','failed')))
      -- A setup is recorded before provider start, often without a lease.
      -- Expiry schedules provider cancellation. Only a terminal transition
      -- retires that work. Follow exactly the session owners in guard_write,
      -- never the RPC context of a shared source template.
      or exists (select from public.environment_custom_image_setup_sessions s
        cross join lateral (select case when jsonb_typeof(s.metadata->'setupRpcCompanyId') = 'string'
          then btrim(s.metadata->>'setupRpcCompanyId', ${setupScopeWhitespace}) end as id) rpc
        where s.status in ('starting','waiting_for_user','capturing') and (
          case when pg_input_is_valid(rpc.id, 'uuid') then rpc.id::uuid end = ${tenant}
          or exists (select from public.environment_leases l where l.id = s.environment_lease_id and l.company_id = ${tenant})
          or exists (select from public.agents a where a.id = s.started_by_agent_id and a.company_id = ${tenant})
          or exists (select from public.environment_custom_image_templates t
            join public.agents a on a.id = t.created_by_agent_id
            where t.id in (s.template_id, s.promoted_template_id) and a.company_id = ${tenant})))
      or exists (select from public.execution_workspace_runtime_leases where company_id = ${tenant}
        and expires_at > statement_timestamp())
      or exists (select from public.workspace_runtime_services where company_id = ${tenant}
        and status in ('provisioning','starting','running'))
      or exists (select from public.routines where company_id = ${tenant} and status = 'active')
      or exists (select from public.routine_runs where company_id = ${tenant} and status in ('received','issue_created'))
      or exists (select from public.plugin_job_runs where company_id = ${tenant} and status in ('pending','queued','running'))
      or exists (select from public.plugin_webhook_deliveries where company_id = ${tenant} and status = 'pending')
      or exists (select from public.decision_invocations where company_id = ${tenant} and status in ('running','unknown'))
      or exists (select from public.fast_response_requests where company_id = ${tenant} and status in ('pending','running','unknown'))
      or exists (select from public.prompt_injection_invocations where company_id = ${tenant} and status in ('running','unknown'))
      or exists (select from public.responsibility_summary_invocations where company_id = ${tenant}
        and status in ('running','unknown'))
    ) as work, (
      -- Match agent-lifecycle's companyHoldMismatch for the archived state.
      -- Never strand a background pause or hold projection behind 0529.
      exists (select from public.agents where company_id = ${tenant}
        and lifecycle_state not in ('pending_approval','rejected','terminated')
        and (lifecycle_state <> 'paused' or status <> 'paused'
          or not (lifecycle_holds @> '["company_archived"]'::jsonb)
          or lifecycle_holds @> '["company_paused"]'::jsonb))
    ) as lifecycle
  `);
  for (const category of Object.keys(nextStep) as Blocker[]) {
    if (typeof flags?.[category] !== "boolean") throw new Error("preflight");
    if (flags[category]) throw new UnresolvedObligation(category);
  }
}
