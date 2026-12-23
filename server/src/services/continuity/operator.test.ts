import { createHash, randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import { UnresolvedObligation } from "./obligations.js";
import { operate } from "./operator.js";
import { parseOperatorLine, previewOperation } from "./operator-input.js";

const hash = (line: string) => createHash("sha256").update(line).digest("hex");
const approval = {
  schemaVersion: 1, operationId: randomUUID(), companyId: randomUUID(),
  issuerUserId: "issuer-private", ownerUserId: "owner-private",
  issuedAt: "2026-03-01T00:00:00.000Z", expiresAt: "2026-03-02T00:00:00.000Z",
  evidenceHash: hash("evidence"), ownerApprovalHash: hash("independent owner approval"),
};
const close = {
  ...approval, kind: "close", subscriptionId: randomUUID(), handoffUserId: approval.ownerUserId,
  effectiveAt: approval.issuedAt, readOnlyUntil: "2026-04-01T00:00:00.000Z", retainUntil: "2026-05-01T00:00:00.000Z",
  backupRotateAt: "2026-06-01T00:00:00.000Z", pointsPolicy: "manual_review",
};
const suspend = { ...approval, kind: "suspend", targetUserId: "target-private", targetGeneration: randomUUID() };
const parse = (input: unknown) => parseOperatorLine(JSON.stringify(input));
const assertLive = () => {};

describe("continuity approval record", () => {
  it("verifies the exact bytes separately from the normalized payload and redacts identities", () => {
    for (const command of [close, suspend]) {
      const record = parse(command);
      const reordered = parse(Object.fromEntries(Object.entries(command).reverse()));
      expect(record.payloadHash).toBe(reordered.payloadHash);
      expect(record.approvedHash).not.toBe(reordered.approvedHash);
      expect(record.approvedHash).toBe(hash(JSON.stringify(command)));
      const summary = JSON.stringify(previewOperation(record.input));
      for (const field of [approval.ownerUserId, approval.issuerUserId, suspend.targetUserId,
        suspend.targetGeneration, record.approvedHash]) expect(summary).not.toContain(field);
    }
    expect(previewOperation(parse(close).input)).toMatchObject({
      handoff: "approving_owner", subscriptionId: close.subscriptionId, pointsPolicy: "manual_review",
      readOnlyUntil: close.readOnlyUntil, retainUntil: close.retainUntil, backupRotateAt: close.backupRotateAt,
    });
  });

  it("rejects ambiguous inputs, missing dates, indefinite retention, charge changes and forged authority", () => {
    const line = JSON.stringify(close);
    for (const value of [" " + line, line + "\n", line.replace("{", '{"kind":"close",'),
      line.replace('"schemaVersion":1', '"schemaVersion":1.0'), "x".repeat(65537)]) {
      expect(() => parseOperatorLine(value)).toThrow();
    }
    for (const change of [
      { issuerUserId: close.ownerUserId }, { ownerUserId: "local-board", handoffUserId: "local-board" },
      { issuerUserId: "system" }, { ownerApprovalHash: close.evidenceHash }, { evidenceHash: "a".repeat(64) },
      { issuedAt: close.expiresAt }, { effectiveAt: close.expiresAt }, { readOnlyUntil: close.effectiveAt },
      { effectiveAt: "0000-01-01T00:00:00.000Z" }, { effectiveAt: "2026-02-29T00:00:00.000Z" },
      { retainUntil: "infinity" }, { retainUntil: close.expiresAt }, { backupRotateAt: close.readOnlyUntil },
      { backupRotateAt: undefined }, { subscriptionId: undefined }, { subscriptionId: close.operationId },
      { kind: "archive" }, { handoffUserId: "other" }, { pointsPolicy: "refund" }, { role: "owner" }, { notes: "data" },
    ]) expect(() => parse({ ...close, ...change })).toThrow();
    for (const change of [{ targetUserId: suspend.ownerUserId }, { targetUserId: suspend.issuerUserId },
      { targetGeneration: undefined }, { kind: "resume" }, { status: "active" }]) {
      expect(() => parse({ ...suspend, ...change })).toThrow();
    }
  });
});

// Exercise the actual SQL builders and rollback/confirmation boundaries without
// a database, persisted records or customer data. PG triggers are checked in 0529.
function fixture(command: typeof close | typeof suspend = close) {
  const line = JSON.stringify(command);
  const state = {
    authorized: true, authority: true, valid: true, contract: true, target: true, rotated: true,
    status: command.kind === "close" ? "active" : "archived", revision: "initial",
    role: randomUUID(), generation: randomUUID(), blocker: "", missingCheck: false, conflict: false,
    inTransaction: false, failInsert: false, loseReceipt: false, commits: 0, previews: 0,
    queries: [] as string[], receipt: false, checks: 0, version: 3,
  };
  const proxy = drizzle(async (statement, params) => {
    const query = statement.replace(/--[^\n]*/g, "").trim().replace(/\s+/g, " ");
    state.queries.push(query);
    if (query.includes("as authorized")) return { rows: [{ authorized: state.authorized }] };
    if (query.startsWith("select status, updated_at")) return { rows: [{ status: state.status, revision: state.revision }] };
    if (query.includes("instance_user_roles")) return { rows: state.authority
      ? [{ generation: state.generation, role: state.role }] : [] };
    if (query.includes("as exact from continuity.closures")) return {
      rows: state.receipt || state.conflict ? [{ kind: command.kind, exact: !state.conflict }] : [],
    };
    if (query.endsWith("as valid")) return { rows: [{ valid: state.valid }] };
    if (query.startsWith("select s.version")) return { rows: state.contract ? [{ version: state.version, enabled: true }] : [] };
    if (query.includes("as procurement")) {
      expect(params.length).toBeGreaterThan(0);
      expect(params.every(p => p === command.companyId)).toBe(true);
      expect(query).not.toContain(command.companyId);
      const flags = { devices: false, channels: false, assistants: false, procurement: false, accounting: false,
        access: false, external: false, work: false, lifecycle: false };
      return { rows: state.missingCheck ? [] : [{ ...flags, [state.blocker]: true }] };
    }
    if (query.startsWith("update public.companies")) return { rows: [{ archived: true }] };
    if (query.startsWith("select m.id from")) return { rows: state.target ? [{ id: randomUUID() }] : [] };
    if (query.startsWith("insert into continuity.")) {
      expect(params).toEqual(expect.arrayContaining([command.operationId, command.companyId, hash(line),
        parse(command).payloadHash, state.role, state.generation]));
      return { rows: state.failInsert ? [] : [{ id: command.operationId }] };
    }
    if (query.includes("as suspended")) return { rows: [{ suspended: state.rotated }] };
    if (/^(set |select 1 from |select set_config|select pg_advisory_xact_lock)/.test(query)) return { rows: [] };
    throw new Error("unexpected query");
  });
  const db = {
    async transaction(work: (tx: typeof proxy) => Promise<string>, options: { accessMode?: string; isolationLevel: string }) {
      expect(options.isolationLevel).toBe("read committed");
      if (options.accessMode === "read only") state.checks++;
      state.inTransaction = true;
      try {
        const result = await work(proxy);
        if (result === "committed") {
          state.status = "archived";
          state.commits++;
          state.receipt = true;
          if (state.loseReceipt) throw new Error("lost receipt");
        }
        return result;
      } catch (error) {
        if (error instanceof Error && error.message === "preview") state.previews++;
        throw error;
      } finally { state.inTransaction = false; }
    },
  } as unknown as Db;
  const confirm = vi.fn(async (summary: string, challenge: string) => {
    expect(state.inTransaction).toBe(false);
    expect(state.previews).toBe(1);
    expect(summary).not.toContain(hash(line));
    expect(challenge).toMatch(/^[a-f0-9]{16}$/);
    return `APPLY ${challenge} ${hash(line)}`;
  });
  return { db, state, line, confirm };
}

describe("offline continuity boundary", () => {
  async function closureChecks(blocker: "access" | "work" | "external", from: string, before: string) {
    const { db, state, line, confirm } = fixture();
    state.blocker = blocker;
    await expect(operate(db, line, { assertLive, confirm })).rejects.toMatchObject({ category: blocker });
    expect(confirm).not.toHaveBeenCalled();
    expect(state.queries.some(q => /^(update|insert|delete)/.test(q))).toBe(false);
    const checks = state.queries.find(q => q.includes("as procurement"))!.replace(/\$\d+::uuid/g, "tenant");
    const start = checks.indexOf(`from public.${from} `);
    const end = checks.indexOf(`or exists (select from public.${before} `, start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return checks.slice(start, end);
  }

  it("finds active image setups through every 0529 owner even before a lease is recorded", async () => {
    const setup = await closureChecks("work", "environment_custom_image_setup_sessions", "execution_workspace_runtime_leases");
    expect(setup).toContain("s.status in ('starting','waiting_for_user','capturing')");
    expect(setup).toContain("jsonb_typeof(s.metadata->'setupRpcCompanyId') = 'string'");
    expect(setup).toContain("btrim(s.metadata->>'setupRpcCompanyId'");
    expect(setup).toContain("chr(65279)");
    expect(setup).toContain("case when pg_input_is_valid(rpc.id, 'uuid') then rpc.id::uuid end = tenant");
    expect(setup).toContain("l.id = s.environment_lease_id and l.company_id = tenant");
    expect(setup).toContain("a.id = s.started_by_agent_id and a.company_id = tenant");
    expect(setup).toContain("join public.agents a on a.id = t.created_by_agent_id");
    expect(setup).toContain("t.id in (s.template_id, s.promoted_template_id) and a.company_id = tenant");
    expect(setup).not.toMatch(/t\.metadata|s\.expires_at|s\.environment_lease_id is not null/);
  });

  it("matches board-auth pending decisions for the scoped CLI challenge, never the key material", async () => {
    const cli = await closureChecks("access", "cli_auth_challenges", "tool_connections");
    expect(cli).toContain("left join public.agents a on a.id = c.approved_agent_id");
    expect(cli).toContain("left join public.board_api_keys k on k.id = c.board_api_key_id");
    expect(cli).toContain("c.requested_company_id = tenant or a.company_id = tenant or k.company_id = tenant");
    expect(cli).toContain("c.cancelled_at is null and c.expires_at > statement_timestamp()");
    expect(cli).toContain("c.approved_at is null or case when c.challenge_kind = 'agent_key' then c.approved_agent_id else c.board_api_key_id end is null");
    expect(cli).not.toMatch(/hash|secret|user_id/);
  });

  it("keeps live voice sessions in recovery even after expiry without a provider session", async () => {
    const chat = await closureChecks("external", "chat_actions", "chat_completion_deliveries");
    expect(chat).toContain("from public.chat_actions where company_id = tenant");
    expect(chat).toContain("'dispatching','delivery_unknown','unknown'");
    expect(chat).toContain("from public.chat_voice_inbound_calls where company_id = tenant and cleanup_confirmed_at is null");
    expect(chat).toContain("from public.chat_voice_sessions where company_id = tenant");
    expect(chat).toContain("state not in ('ended','failed','expired')");
    expect(chat).toContain("state in ('reserved','creating','creation_unknown','connecting','active','ending') or provider_session_id is not null");
    expect(chat).toContain("provider_session_id is not null or expires_at > statement_timestamp()");
    expect(chat).toContain("ended_at >= statement_timestamp() - interval '24 hours'");
    expect(chat).not.toMatch(/playback|spoken_at|delivered_at is null|status = 'retry'/);
  });

  it("limits failed chat actions to queues with a durable retry and excludes final acknowledgements", async () => {
    const actions = await closureChecks("external", "chat_actions", "chat_voice_inbound_calls");
    expect(actions).toContain("status = 'failed' and result->>'retryable' = 'true' and (");
    expect(actions).toContain("'provider_effect','receipt_reaction','slack_session_stop','github_webhook_ingress','github_review_check'");
    expect(actions).toContain("kind in ('slack_file_upload_receipt','github_review_publication') and result->>'retryAt' is not null");
    expect(actions).toContain("kind = 'github_response_comment' and delivery_id is not null and coalesce(result->>'final','false') <> 'true'");
    expect(actions).toContain("kind = 'telegram_maintenance' and payload->>'operation' in ('register_commands','remove_endpoint')");
  });

  it("checks processed GitHub acknowledgements still eligible for terminal response work", async () => {
    const github = await closureChecks("external", "chat_actions a", "chat_voice_inbound_calls");
    expect(github).toContain("a.company_id = tenant and a.kind = 'github_response_comment' and a.status = 'processed'");
    expect(github).toContain("a.delivery_id is not null and coalesce(a.result->>'final','false') <> 'true'");
    expect(github).toContain("c.company_id = a.company_id and c.id = a.conversation_id");
    expect(github).toContain("e.company_id = a.company_id and e.id = a.endpoint_id");
    expect(github).toContain("d.company_id = a.company_id and d.id = a.delivery_id");
    expect(github).toContain("i.company_id = a.company_id and i.id = c.issue_id");
    expect(github).toContain("e.assigned_agent_id is not null and (i.status = 'blocked' or");
    expect(github).toContain("r.company_id = a.company_id and r.agent_id = e.assigned_agent_id");
    expect(github).toContain("r.native_issue_id = i.id or (r.native_issue_id is null and r.context_snapshot->>'issueId' = i.id::text)");
    expect(github).toContain("order by r.created_at desc, r.id desc limit 1) in ('succeeded','failed','interrupted','timed_out','cancelled')");
  });

  it("only exempts disconnected, finished GitHub requests with no possible run owner and a proven receipt", async () => {
    const github = await closureChecks("external", "chat_actions a", "chat_voice_inbound_calls");
    expect(github).toContain("e.provider = 'github'");
    expect(github).toContain("e.status = 'revoked' and c.state = 'unavailable'");
    expect(github).toContain("e.status = 'archived' and c.state = 'endpoint_removed'");
    expect(github).toContain("c.endpoint_id = e.id and d.endpoint_id = e.id and d.conversation_id = c.id");
    expect(github).toContain("d.state = 'processed' and d.processed_at is not null and d.next_attempt_at is null");
    expect(github).toContain("i.status in ('done','cancelled')");
    expect(github).toContain("not exists (select from public.heartbeat_runs q");
    expect(github).toContain("q.active_identity_context_id is not null");
    expect(github).toContain("k.company_id = q.company_id and k.run_id = q.id and k.id = q.active_identity_context_id");
    expect(github).toContain("k.status = 'accepted' and k.responsible_user_id is not distinct from q.responsible_user_id");
    expect(github).toContain("k.message_id is null and k.parent_context_id is null");
    expect(github).toContain("q.context_snapshot->>'wakeCommentId'");
    expect(github).toContain("q.context_snapshot->'wakeCommentIds'");
    expect(github).toContain("not exists (select from public.chat_actions p");
    expect(github).toContain("p.kind = 'github_review_publication'");
    expect(github).toContain(`a.result - 'terminalWaitKey' = '{"code":"fast_response_superseded"}'::jsonb`);
    expect(github).toContain("f.company_id = a.company_id and f.endpoint_id = e.id and f.delivery_id = d.id");
    expect(github).toContain("f.status = 'succeeded'");
    expect(github).toContain("p.idempotency_key = 'fast-response:' || f.id::text");
    expect(github).toContain("p.state = 'published' and p.published_at is not null and length(p.provider_message_id) > 0");
    expect(github).toContain("a.result->'final' = 'false'::jsonb");
    expect(github).toContain("a.result->>'id' ~ '^[1-9][0-9]*$'");
    expect(github).toContain("length(btrim(a.result->>'url')) > 0");
    expect(github).toContain("a.result - array['id','url','final','versionAt','terminalWaitKey'] = '{}'::jsonb");
    expect(github.trimEnd()).toMatch(/is not true\)$/);
    expect(github).not.toMatch(/statement_timestamp|->>'terminalWaitKey'|delivery_unknown/);
  });

  it("waits for Teams consent expiry to be recorded even behind a closed publication", async () => {
    const teams = await closureChecks("external", "chat_publications", "chat_deliveries");
    expect(teams).toContain("left join public.chat_teams_file_transfers f on f.company_id = p.company_id and f.publication_id = p.id");
    expect(teams).toContain("where p.company_id = tenant");
    expect(teams).toContain("f.attempt_expires_at > statement_timestamp()");
    expect(teams).toContain("p.state not in ('published','failed','cancelled') or f.phase not in ('delivered','declined','expired','cancelled')");
    expect(teams).not.toContain("f.expires_at");
    expect(teams).not.toContain("private_state");
  });

  it("uses the native company fence and P3 funds order on both closure passes, even without a wallet", async () => {
    const { db, state, line, confirm } = fixture();
    state.status = "paused";
    expect(await operate(db, line, { assertLive, confirm })).toBe("committed");
    expect(state).toMatchObject({ previews: 1, commits: 1 });
    const locks = state.queries.filter(q => q.endsWith("for update"));
    const order = [
      /from public\.companies .* for update$/,
      /from public\.budget_policies .* order by id for update$/,
      /from metering\.wallets where company_id = \$1::uuid for update$/,
      /from metering\.budgets .* order by scope collate "C", scope_id collate "C", id for update$/,
      /from public\.company_memberships .* order by id for update$/,
    ];
    expect(locks).toEqual([...order, ...order].map(pattern => expect.stringMatching(pattern)));
    expect(state.queries.filter(q => q.includes("as procurement"))).toHaveLength(2);
    const writes = state.queries.filter(q => /^(update|insert|delete)/.test(q)).map(q => q.split(" ").slice(0, 3).join(" "));
    expect(writes).toEqual(Array(2).fill(["update public.companies set", "insert into continuity.closures"]).flat());
  });

  it("requires a matching zero-cost event and both releases before excluding a no-work failure", async () => {
    const { db, state, line, confirm } = fixture();
    state.blocker = "accounting";
    await expect(operate(db, line, { assertLive, confirm })).rejects.toMatchObject({ category: "accounting" });
    const query = state.queries.find(q => q.includes("as procurement"))!;
    const exception = query.slice(query.indexOf("with no_dispatch"), query.indexOf(") select ("));
    expect(exception).toContain("join public.cost_events c on c.company_id = i.company_id and c.id = i.cost_event_id");
    expect(exception).not.toContain("left join");
    expect(exception).toContain("i.error_code in ('not_dispatched','provider_rejected')");
    expect(exception).toContain("b.state = 'released' and e.status = 'failed' and e.settlement = 'released' and e.charged_units = 0");
    expect(exception).toContain("c.cost_status = 'estimated' and c.cost_cents = 0 and c.input_tokens = 0 and c.output_tokens = 0");
    expect(query).toContain("e.settlement = 'held' or e.status in ('running','unknown')");
    expect(query).toContain("from public.budget_evaluation_work where company_id =");
  });

  it("checks scoped authorization handoffs without treating denials or revoked grant tokens as active", async () => {
    const { db, state, line, confirm } = fixture();
    state.blocker = "access";
    await expect(operate(db, line, { assertLive, confirm })).rejects.toMatchObject({ category: "access" });
    const query = state.queries.find(q => q.includes("as procurement"))!;
    expect(query).toMatch(/channels\.slack_inbox where company_id = \$\d+::uuid and binding_id is not null and deadline > statement_timestamp\(\)/);
    expect(query).toMatch(/mcp_oauth_grants where company_id = \$\d+::uuid and revoked_at is null/);
    for (const table of ["mcp_oauth_requests", "mcp_oauth_device_requests"]) {
      expect(query).toContain(`from public.${table} r`);
    }
    expect(query.match(/r\.requested_company_id = \$\d+::uuid or g\.company_id = \$\d+::uuid/g)).toHaveLength(2);
    expect(query).toContain("r.consumed_at is null and (r.decided_at is null or r.grant_id is not null)");
    expect(query).toContain("r.status not in ('denied','consumed')");
    expect(query).toMatch(/tool_oauth_states where company_id = \$\d+::uuid and expires_at > statement_timestamp\(\)/);
  });

  it("rechecks outstanding transport and background work before the confirmed write", async () => {
    const { db, state, line, confirm } = fixture();
    await expect(operate(db, line, { assertLive, async confirm(summary, challenge) {
      state.blocker = "external";
      return confirm(summary, challenge);
    } })).rejects.toMatchObject({ category: "external" });
    expect(state).toMatchObject({ previews: 1, commits: 0 });
    const checks = state.queries.filter(q => q.includes("as procurement"));
    expect(checks).toHaveLength(2);
    for (const query of checks) {
      expect(query).toContain("finished_at is null and expires_at > statement_timestamp()");
      expect(query).toContain("stopped_at is null and expires_at > statement_timestamp()");
      expect(query).toMatch(/mcp_event_deliveries d join public\.mcp_event_subscriptions s on s\.id = d\.subscription_id where s\.company_id = \$\d+::uuid and d\.finished_at is null/);
      expect(query).toContain("cleanup_verified_at is null");
      expect(query).toContain("next_poll_at is not null");
      expect(query).toContain("claimed_until > statement_timestamp()");
      expect(query).toContain("'delivery_unknown'");
      expect(query).toContain("'interaction_wakeup'");
      expect(query).toContain("result->'terminalIntent' is not null and result->'cloudProofAcceptance' is null");
      expect(query).toContain("status in ('starting','running','idle')");
      expect(query).toContain("refresh_started_at is not null");
      expect(query).toMatch(/workspace_operations where company_id = \$\d+::uuid and status = 'running'/);
      expect(query).toContain("r.events_drained = 1");
      expect(query).toContain("r.recovery_cursor IS NULL");
    }
  });

  it("stops before mutation on unsafe or indeterminate obligations without emitting private details", async () => {
    for (const blocker of ["devices", "channels", "assistants", "procurement", "accounting", "access", "external", "work", "lifecycle"]) {
      const { db, state, line, confirm } = fixture();
      state.blocker = blocker;
      await expect(operate(db, line, { assertLive, confirm })).rejects.toMatchObject({ category: blocker });
      expect(confirm).not.toHaveBeenCalled();
      expect(state.queries.some(q => /^(update|insert|delete)/.test(q))).toBe(false);
    }
    const { db, state, line, confirm } = fixture();
    state.missingCheck = true;
    await expect(operate(db, line, { assertLive, confirm })).rejects.toThrow("preflight");
    expect(new UnresolvedObligation("devices").guidance).not.toContain(approval.companyId);
  });

  it("requires the actual migration login, dual authority, latest ended contract and an unambiguous original key", async () => {
    for (const failure of [{ authorized: false }, { authority: false }, { contract: false }, { valid: false },
      { conflict: true }, { failInsert: true }]) {
      const { db, state, line, confirm } = fixture();
      Object.assign(state, failure);
      await expect(operate(db, line, { assertLive, confirm })).rejects.toThrow();
      expect(confirm).not.toHaveBeenCalled();
      expect(state.commits).toBe(0);
    }
  });

  it("rolls back changes after preview, expired authority, invalid challenges and terminal loss", async () => {
    for (const change of [{ generation: randomUUID() }, { role: randomUUID() }, { authorized: false },
      { valid: false }, { contract: false }, { version: 4 }, { revision: "changed" }, { blocker: "devices" },
      { failInsert: true }, { staleChallenge: true }, { wrongDigest: true }, { lostTerminal: true }]) {
      const { db, state, line, confirm } = fixture();
      await expect(operate(db, line, {
        assertLive() {
          if ("lostTerminal" in change && state.queries.filter(q => q.endsWith("as valid")).length === 3) {
            throw new Error("disconnected");
          }
        },
        async confirm(summary, challenge) {
          Object.assign(state, change);
          const answer = await confirm(summary, challenge);
          return "wrongDigest" in change ? answer.replace(hash(line), hash("wrong"))
            : "staleChallenge" in change ? answer + " " : answer;
        },
      })).rejects.toThrow();
      expect(state.commits).toBe(0);
    }
  });

  it("checks terminal liveness after acquiring locks and before any preview write", async () => {
    const { db, state, line, confirm } = fixture();
    await expect(operate(db, line, {
      assertLive() {
        if (state.queries.some(q => q.endsWith("as valid"))) throw new Error("disconnected");
      },
      confirm,
    })).rejects.toThrow("disconnected");
    expect(state.queries.some(q => /^(update|insert|delete)/.test(q))).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(state.commits).toBe(0);
  });

  it("never retries a lost response and checks the original receipt in a read-only transaction", async () => {
    const { db, state, line, confirm } = fixture();
    state.loseReceipt = true;
    await expect(operate(db, line, { assertLive, confirm })).rejects.toThrow("lost receipt");
    expect(state.commits).toBe(1);
    state.valid = false;
    state.queries.length = 0;
    expect(await operate(db, line, { assertLive })).toBe("replayed");
    expect(state.checks).toBe(1);
    expect(state.queries.join(" ")).not.toMatch(/for (update|share)|insert into|update public|as procurement/);
    expect(await operate(db, line, { assertLive, confirm })).toBe("replayed");
    expect(confirm).toHaveBeenCalledTimes(1);
    state.authority = false;
    await expect(operate(db, line, { assertLive })).rejects.toThrow("authority");
  });

  it("requires current target generation and verifies the trigger suspends and rotates without a direct update", async () => {
    for (const change of [{ target: false }, { rotated: false }, { status: "active" }, { valid: false }, null]) {
      const { db, state, line, confirm } = fixture(suspend);
      expect(await operate(db, line, { assertLive })).toBe("missing");
      if (change) {
        Object.assign(state, change);
        await expect(operate(db, line, { assertLive, confirm })).rejects.toThrow();
        expect(state.commits).toBe(0);
      } else {
        expect(await operate(db, line, { assertLive, confirm })).toBe("committed");
        expect(state.queries.filter(q => q.startsWith("insert into continuity.suspensions"))).toHaveLength(2);
      }
      expect(state.queries.some(q => /^(update|delete|insert into continuity.closures)/.test(q))).toBe(false);
    }
  });
});
