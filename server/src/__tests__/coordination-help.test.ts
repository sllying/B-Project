import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { getTableColumns, type Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import {
  coordinationBindings, coordinationCards, coordinationRequests, coordinationReceipts,
} from "@paperclipai/db";
import {
  coordinationRequestSchema, type CoordinationCommand, type CoordinationCard,
} from "@paperclipai/shared";
import {
  invisible, type BoardIssue, type CoordinationContext, type Member,
} from "../services/coordination/context.js";
import {
  advanceRequest, changeWait, checkFollowUp, checkOpenIssue, classifyWork, requestActions,
  responsibilityActions, type Card, type Request, type Work,
} from "../services/coordination/responsibility-rules.js";
import {
  responsibilityBoard, responsibilityCommand, responsibilityDetail,
} from "../services/coordination/responsibility.js";
import { assertNoPendingConflict, hasPendingConflict } from "../services/coordination/responsibility-read.js";
import { executeOnce, requestHash } from "../services/coordination/receipts.js";

// The scenario supplies native Issue access and membership. Read probes must
// also check the participant's ability to mutate, without upgrading the lock.
vi.mock("../services/quote-access.js", () => ({
  checkIssue: async (_tx: unknown, _issue: BoardIssue, member: Member, mutate: boolean) => {
    assert.equal(mutate, true);
    if (member.role === "viewer") throw invisible();
  },
}));

const uuid = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const now = new Date("2026-01-03T11:00:00Z");
const nextCheckinAt = "2026-01-04T11:00:00Z";
const finalDeadlineAt = "2026-01-06T11:00:00Z";
const companyId = uuid(1), issueId = uuid(2), requestId = uuid(3), lineId = uuid(4);
const generations = { lead: uuid(11), main: uuid(12), helper: uuid(13), review: uuid(14), backup: uuid(15) };
const source = { source: "原表", version: "1" };
const evidence = { source: "规格确认函", version: "2" };
const card: Card = {
  companyId, id: uuid(5), issueId, version: 3, goalId: uuid(6), generations, createdAt: now, updatedAt: now,
  status: "waiting", claimedAt: now, lastProgressAt: null, delivery: null, firstDecision: null, decision: null,
  spentBaselineCents: 0, completedAt: null,
  wait: null, pausedFrom: null, takeover: null, followUps: [], progressEvidence: [], executorUserId: "main",
  spec: {
    executorUserId: "main", ownerUserId: "lead", reviewerUserId: "review", audienceUserIds: ["helper"],
    agentId: null, bindingId: null, backupBindingId: uuid(7), nextCheckinAt, finalDeadlineAt, budgetCents: 0,
    inputs: [{ lineId, version: 4, evidence: source }], output: "型号确认", acceptance: "逐行核实",
  },
};
const request: Request = {
  companyId, id: requestId, issueId, version: 1, issueVersion: 8, cardVersion: card.version,
  kind: "help", lineId, lineVersion: 4, requesterUserId: "main", responderUserId: "helper",
  generations: { main: generations.main, helper: generations.helper }, createdAt: now, updatedAt: now,
  question: "请核实具体型号", answer: null, evidence: null, status: "pending",
  answeredAt: null, verifiedAt: null, resumedAt: null,
};
const target = { issueId, expectedVersion: card.version };
const ref = { ...target, requestId, requestVersion: request.version };
const answer = { ...ref, action: "answer", lineId, lineVersion: 4, answer: "M-04", evidence } satisfies CoordinationCommand;
const active = { ...card, status: "active" } satisfies Card;
const transfer = {
  ...request, kind: "transfer", lineId: null, lineVersion: null, responderUserId: "backup",
  generations: { main: generations.main, backup: generations.backup },
} satisfies Request;
const backup: typeof coordinationBindings.$inferSelect = {
  id: uuid(7), companyId, issueId, createdAt: now, updatedAt: now, version: 1, position: "采购",
  userId: "backup", membershipGeneration: generations.backup, grantedByUserId: "lead",
  role: "backup", agentId: null, expiresAt: new Date(finalDeadlineAt), revokedAt: null,
};

function row(table: Table, data: object) {
  return Object.keys(getTableColumns(table)).map((key) => Reflect.get(data, key) ?? null);
}

// Run the real service/Drizzle builders against ordered query results. No
// live identities, sample tenants or PostgreSQL installation are required.
function scenario(userId: keyof typeof generations, ...results: unknown[][]) {
  const calls: { sql: string; args: unknown[] }[] = [];
  const validUntil: Date[] = [];
  const db = drizzle(async (sql, args) => {
    calls.push({ sql, args });
    const rows = results.shift();
    assert.ok(rows, "Unexpected SQL");
    return { rows: rows as unknown[][] };
  });
  const actor = (id: string): Member => {
    if (!Object.hasOwn(generations, id)) throw invisible();
    return { userId: id, role: "operator", generation: generations[id as keyof typeof generations] };
  };
  const ctx: CoordinationContext = {
    ...actor(userId), companyId, member: actor(userId), viewerRevision: "a".repeat(64), accessExpiresAt: null,
    tx: db as unknown as CoordinationContext["tx"], now: async () => now, memberFor: async (id) => actor(id),
    fork: () => ({ ...ctx, accept() {} }),
    validUntil: (date) => { if (date) validUntil.push(date); },
    issue: async (id) => {
      if (id !== issueId) throw invisible();
      return { id, companyId, status: "in_progress", statusVersion: 8 } as BoardIssue;
    },
  };
  return { ctx, calls, validUntil };
}

const locked = (record: Card = card) => [row(coordinationCards, record)];
const selected = (record: Request = request) => [row(coordinationRequests, record)];
const projected = (record: Request = request, pending = false) => [[...row(coordinationRequests, record), pending]];

describe("explicit human responsibility", () => {
  it("only lets the named executor claim and fences native checkouts and closed work", async () => {
    const assigned = { ...card, status: "assigned", claimedAt: null } satisfies Card;
    const claim = { ...target, action: "claim" } satisfies CoordinationCommand;
    await assert.rejects(responsibilityCommand(scenario("lead", locked(assigned)).ctx, claim), { status: 404 });
    const { ctx, calls } = scenario("main", locked(assigned), [], [[card.id, 4]]);
    await responsibilityCommand(ctx, claim);
    assert.ok(calls[0].sql.includes("for update"));
    assert.deepEqual(calls[2].args.filter((value) => value === "active"), ["active"]);
    assert.ok(!calls[2].sql.includes("last_progress_at"));
    const busy = { status: "in_progress", checkoutRunId: uuid(88), executionRunId: null, claimTokenHash: null };
    assert.throws(() => checkOpenIssue(busy, "claim"), { status: 409 });
    assert.doesNotThrow(() => checkOpenIssue(busy, "takeover"));
    assert.throws(() => checkOpenIssue({ ...busy, status: "done" }, "takeover"), { status: 409 });
  });

  it("reserves the same executor until explicit acceptance and cannot bounce it back", async () => {
    const entry = [row(coordinationBindings, backup)];
    const { ctx, calls } = scenario("main", locked(active), entry, [], [], [[requestId, 1]], [[card.id, 4]]);
    await responsibilityCommand(ctx, { ...target, action: "transfer", responderUserId: "backup", reason: "跨班交接" });
    const writes = calls.filter((query) => query.sql.startsWith("insert") || query.sql.startsWith("update"));
    assert.equal(writes.length, 2);
    assert.ok(writes[0].args.includes("pending"));
    assert.ok(!writes[1].sql.includes("executor_user_id"));
    assert.deepEqual(requestActions(active, transfer, "main"), []);
    const declined = advanceRequest(active, transfer, "backup", { ...ref, action: "declineTransfer", reason: "当班冲突" }, now);
    assert.deepEqual(declined.card, {});
    assert.equal(declined.request.status, "declined");
    const accept = { ...ref, action: "acceptTransfer" } as const;
    assert.throws(() => advanceRequest(active, transfer, "lead", accept, now), { status: 404 });
    const result = advanceRequest(active, transfer, "backup", accept, now);
    assert.equal(result.card.executorUserId, "backup");
    assert.ok(!responsibilityActions({ ...active, ...result.card }, "backup").includes("transfer"));
    assert.throws(() => advanceRequest(active, { ...transfer, requesterUserId: "backup" }, "backup", accept, now),
      { status: 404 });
  });

  it("cannot accept on revoked, expired, wrong-scope or previous-generation backup authority", async () => {
    for (const change of [{ revokedAt: now }, { expiresAt: now }, { issueId: uuid(77) },
      { role: "assist" }, { membershipGeneration: uuid(80) }, { agentId: uuid(67) }]) {
      const { ctx, calls } = scenario("backup", locked(active), [row(coordinationBindings, { ...backup, ...change })]);
      await assert.rejects(responsibilityCommand(ctx, { ...ref, action: "acceptTransfer" }), { status: 404 });
      assert.ok(calls.every(({ sql }) => sql.startsWith("select")));
    }
  });

  it("keeps a legacy reviewer binding out of both halves of a handoff", async () => {
    const unsafe = { ...active, spec: { ...active.spec, reviewerUserId: "backup" } };
    const offer = scenario("main", locked(unsafe));
    await assert.rejects(responsibilityCommand(offer.ctx, {
      ...target, action: "transfer", responderUserId: "backup", reason: "跨班交接",
    }), { status: 404 });
    assert.throws(() => advanceRequest(unsafe, transfer, "backup", { ...ref, action: "acceptTransfer" }, now),
      { status: 404 });
    const attempt = scenario("backup", locked(unsafe), selected(transfer));
    await assert.rejects(responsibilityCommand(attempt.ctx, { ...ref, action: "acceptTransfer" }), { status: 404 });
    assert.ok(attempt.calls.every(({ sql }) => sql.startsWith("select")));
  });

  it("writes acceptance before changing only the card executor and checks the offer again under lock", async () => {
    const entry = [row(coordinationBindings, backup)];
    const accept = { ...ref, action: "acceptTransfer" } as const;
    const stale = scenario("backup", locked(active), entry, selected(transfer),
      [row(coordinationBindings, { ...backup, revokedAt: now })]);
    await assert.rejects(responsibilityCommand(stale.ctx, accept), { status: 404 });
    const ok = scenario("backup", locked(active), entry, selected(transfer), entry, [], [[requestId, 2]], [[card.id, 4]]);
    await responsibilityCommand(ok.ctx, accept);
    assert.ok(ok.validUntil.some((date) => date.getTime() === backup.expiresAt.getTime()));
    const writes = ok.calls.filter((query) => query.sql.startsWith("update"));
    assert.equal(writes.length, 2);
    assert.match(writes[0].sql, /"coordination"\."requests"/);
    assert.ok(writes[0].args.includes("accepted"));
    assert.match(writes[1].sql, /"coordination"\."cards".*"executor_user_id"/);
    assert.ok(writes[1].args.includes("backup"));
  });
});

describe("help is a versioned question, never a business sign-off", () => {
  it("binds the request to the selected current row and preserves the main responsibility", async () => {
    const ask = { ...target, action: "ask", lineId, lineVersion: 4, responderUserId: "helper",
      question: request.question } satisfies CoordinationCommand;
    const other = scenario("main", locked(active));
    await assert.rejects(responsibilityCommand(other.ctx, { ...ask, responderUserId: "main" }), { status: 422 });
    const opened = scenario("main", locked(active), [], [[uuid(16)]], [[lineId, 4]], [[requestId, 1]], [[card.id, 4]]);
    await responsibilityCommand(opened.ctx, ask);
    const [create, change] = opened.calls.slice(-2);
    assert.ok(create.args.includes("helper") && create.args.includes(lineId) && create.args.includes("pending"));
    assert.ok(change.args.includes("waiting") && !change.sql.includes("executor_user_id"));
    const expired = scenario("helper", locked(), selected(), []);
    expired.ctx.now = async () => new Date(finalDeadlineAt);
    await assert.rejects(responsibilityCommand(expired.ctx, answer), { status: 409 });
    assert.ok(expired.calls.every(({ sql }) => sql.startsWith("select")));
  });

  it("rejects unrelated recipients, requests, issues, lines, stale versions, acknowledgements and reused proof", () => {
    for (const change of [{ issueId: uuid(30) }, { requestId: uuid(31) }, { lineId: uuid(32) }, { lineVersion: 5 }]) {
      assert.throws(() => advanceRequest(card, request, "helper", { ...answer, ...change }, now), { status: 404 });
    }
    assert.throws(() => advanceRequest(card, request, "review", answer, now), { status: 404 });
    for (const change of [{ expectedVersion: 2 }, { requestVersion: 2 }]) {
      assert.throws(() => advanceRequest(card, request, "helper", { ...answer, ...change }, now), { status: 412 });
    }
    for (const value of ["收到", "已 收到，谢谢！", "OＫ", "…", "无关", "今日晴天", request.question]) {
      assert.throws(() => advanceRequest(card, request, "helper", { ...answer, answer: value }, now), { status: 422 });
    }
    assert.throws(() => advanceRequest(card, request, "helper", {
      ...answer, evidence: { source: "原 表", version: "１" },
    }, now), { status: 409 });
  });

  it("serializes the question before checking current P1 row metadata and never writes an answer to P1", async () => {
    const quoteId = uuid(60);
    const stale = scenario("helper", locked(), selected(), [[quoteId]], [[lineId, 5]]);
    await assert.rejects(responsibilityCommand(stale.ctx, answer), { status: 412 });
    assert.ok(stale.calls.every(({ sql }) => sql.startsWith("select")));
    const accepted = scenario("helper", locked(), selected(), [[quoteId]], [[lineId, 4]], [[requestId, 2]], [[card.id, 4]]);
    await responsibilityCommand(accepted.ctx, answer);
    assert.ok(accepted.calls.slice(0, 2).every(({ sql }) => sql.includes("for update")));
    assert.ok(accepted.calls.every(({ args }) => args.includes(companyId)));
    assert.ok(accepted.calls[3].args.includes(quoteId) && accepted.calls[3].args.includes(lineId));
    const updates = accepted.calls.slice(4);
    assert.ok(updates.every(({ sql }) => sql.startsWith('update "coordination".')));
    assert.ok(updates[0].args.includes("answered"));
    assert.ok(!updates[1].sql.includes("last_progress_at"));
  });

  it("requires one separate verification and one resume, keeping the executor and the original evidence", () => {
    const answered = advanceRequest(card, request, "helper", answer, now);
    const replied = { ...request, ...answered.request };
    const verify = { ...ref, lineId, lineVersion: 4, action: "verify" } as const;
    const resume = { ...verify, action: "resumeHelp" } as const;
    assert.throws(() => advanceRequest(card, replied, "main", resume, now), { status: 409 });
    assert.throws(() => advanceRequest(card, replied, "helper", verify, now), { status: 404 });
    const verified = advanceRequest(card, replied, "main", verify, now);
    const checked = { ...replied, ...verified.request };
    const verifiedCard = { ...card, ...verified.card };
    assert.throws(() => advanceRequest(verifiedCard, checked, "main", verify, now), { status: 409 });
    const resumed = advanceRequest(verifiedCard, checked, "main", resume, now);
    assert.equal(resumed.card.status, "active");
    assert.equal(resumed.card.executorUserId, undefined);
    assert.equal(resumed.card.delivery, undefined);
    assert.deepEqual(verifiedCard.progressEvidence, [evidence]);
    assert.throws(() => advanceRequest(verifiedCard, { ...checked, ...resumed.request }, "main", resume, now), { status: 409 });
  });
});

describe("stale clients and duplicate delivery", () => {
  const answered = {
    ...request, status: "answered", evidence, answer: answer.answer, answeredAt: now, version: 2, cardVersion: 4,
  } satisfies Request;
  const updated = { ...card, version: 4 };

  it("requires a different authorized reviewer before recording a late conflict", async () => {
    const unsafe = { ...updated, spec: { ...updated.spec, ownerUserId: "helper", reviewerUserId: "helper" } };
    const late = scenario("helper", locked(unsafe), selected(answered), []);
    await assert.rejects(responsibilityCommand(late.ctx, { ...answer, answer: "M-04B" }), { status: 409 });
    assert.ok(late.calls.every(({ sql }) => sql.startsWith("select")));
  });

  it("gates the dependent request and whole-card acceptance without disclosing pending fact content", async () => {
    for (const action of ["verify", "resumeHelp"] as const) {
      const current = action === "verify" ? answered : { ...answered, verifiedAt: now, status: "verified" as const };
      const probe = scenario("main", locked({ ...updated, progressEvidence: action === "verify" ? [] : [evidence] }),
        selected(current), [], [{ pending: true }]);
      await assert.rejects(responsibilityCommand(probe.ctx, {
        ...ref, action, lineId, lineVersion: 4, expectedVersion: 4, requestVersion: 2,
      }), { status: 409 });
      assert.deepEqual(probe.calls.at(-1)?.args, [companyId, issueId, requestId]);
      assert.ok(probe.calls.every(({ sql }) => sql.startsWith("select")));
    }
    const scoped = scenario("lead", [{ pending: true }], [{ pending: false }], [{ pending: null }], []);
    await assert.rejects(assertNoPendingConflict(scoped.ctx, issueId), { status: 409 });
    assert.deepEqual(scoped.calls[0].args, [companyId, issueId, null]);
    assert.match(scoped.calls[0].sql, /coordination\.has_pending_conflict/);
    await assertNoPendingConflict(scoped.ctx, issueId, uuid(83));
    await assert.rejects(hasPendingConflict(scoped.ctx, issueId), { status: 404 });
    await assert.rejects(hasPendingConflict(scoped.ctx, issueId), { status: 404 });
    const detail = scenario("main", locked(updated), projected(answered, true), []);
    const projectedConflict = (await responsibilityDetail(detail.ctx, issueId, true)).requests[0];
    assert.equal(projectedConflict.hasPendingConflict, true);
    assert.deepEqual(projectedConflict.actions, []);
  });

  it("re-authorizes a committed receipt before checking stale versions or touching evidence", async () => {
    const receipt = [row(coordinationReceipts, {
      companyId, actorUserId: "helper", membershipGeneration: generations.helper, requestHash: requestHash(answer),
      targetId: requestId, version: 2, id: uuid(55),
    })];
    function retry(ctx: CoordinationContext) {
      return executeOnce(ctx, answer, "same-key", async (replay) => {
        const result = await responsibilityCommand(ctx, answer, replay);
        assert.ok(result);
        return result;
      });
    }
    const replay = scenario("helper", [], receipt, locked(updated), selected(answered));
    assert.deepEqual(await retry(replay.ctx), { id: uuid(55), replayed: true });
    assert.ok(replay.calls.every((query) => query.sql.startsWith("select")));
    const revoked = scenario("helper", [], receipt, locked(updated), selected(answered));
    revoked.ctx.memberFor = async (id) => ({ userId: id, role: "operator", generation: uuid(99) });
    await assert.rejects(retry(revoked.ctx), { status: 404 });
    assert.ok(revoked.calls.every((query) => query.sql.startsWith("select")));
  });

  it("does not restore a prior executor's command authority merely because they can still read the card", async () => {
    const handedOver = { ...active, version: 6, executorUserId: "backup" };
    const reader = scenario("main", locked(handedOver));
    await assert.rejects(responsibilityCommand(reader.ctx, { ...target, action: "claim" },
      { targetId: card.id, version: 4 }), { status: 404 });
    assert.ok(reader.calls.every((query) => query.sql.startsWith("select")));
  });

  it("refuses a second reply and isolates a different racing reply as one pending fact", async () => {
    const duplicate = scenario("helper", locked(updated), selected(answered), []);
    await assert.rejects(responsibilityCommand(duplicate.ctx, answer), { status: 409 });
    const late = scenario("helper", locked(updated), selected(answered), [], [], [[uuid(66), 1]]);
    const changed = { ...answer, answer: "M-04B" };
    await responsibilityCommand(late.ctx, changed);
    const writes = late.calls.filter(({ sql }) => !sql.startsWith("select"));
    assert.equal(writes.length, 1);
    assert.ok(writes[0].sql.startsWith('insert into "coordination"."facts"'));
    const fact = writes[0].args.find((value) => String(value).includes(changed.answer));
    assert.ok(fact && String(fact).includes(evidence.source) && writes[0].args.includes(requestId));
    const repeated = scenario("helper", locked(updated), selected(answered), [], [[fact]]);
    await assert.rejects(responsibilityCommand(repeated.ctx, changed), { status: 409 });
    const superseded = scenario("helper", locked({ ...updated, version: 5 }), selected(answered), []);
    await assert.rejects(responsibilityCommand(superseded.ctx, changed), { status: 409 });
  });

  it("fails closed if the native Issue advanced or a locked request lost its compare-and-set", async () => {
    const stale = scenario("helper", locked(), selected({ ...request, issueVersion: 7 }));
    await assert.rejects(responsibilityCommand(stale.ctx, answer), { status: 412 });
    const lost = scenario("helper", locked(), selected(), [], []);
    await assert.rejects(responsibilityCommand(lost.ctx, answer), { status: 409 });
    assert.equal(lost.calls.filter(({ sql }) => sql.startsWith("update")).length, 1);
    const update = lost.calls.at(-1)!;
    assert.ok(update.args.includes(requestId) && update.args.includes(issueId));
    assert.match(update.sql, /where .*"card_version".*"version".*"status"/);
  });
});

describe("workbench routing, waiting and takeover", () => {
  const wait = {
    dependency: "等待原件核实", responsibleUserId: "helper", evidence,
    nextCheckinAt, finalDeadlineAt,
  };
  const follow = {
    ...target, action: "followUp", checkpointVersion: card.version, purpose: "核实原件",
    level: "primary", recipientUserId: "helper",
  } satisfies CoordinationCommand;
  const checkpoint = new Date(nextCheckinAt);
  const summary: CoordinationCard = {
    id: card.id, issueId, version: card.version, goalId: card.goalId, status: card.status,
    executorUserId: "main", ownerUserId: "lead", reviewerUserId: "review", claimedAt: now.toISOString(),
    createdAt: now.toISOString(), lastProgressAt: null, nextCheckinAt, finalDeadlineAt, actions: ["proposeFact"],
    managementOnly: false,
  };

  it("keeps authorized obligations visible while actions are disabled, without exposing management-only cards", async () => {
    for (const [status, who, dependency, key, kind] of [
      ["paused", "lead", null, "todo", "takeover"],
      ["paused", "main", null, "waiting", "takeover"],
      ["submitted", "review", null, "todo", "review"],
      ["submitted", "main", null, "waiting", "review"],
      ["waiting", "helper", "helper", "todo", "wait"],
      ["waiting", "main", "helper", "waiting", "wait"],
    ] as const) {
      const { ctx } = scenario(who, [[issueId, summary.version, dependency, false, null, null, null, null, null, null]]);
      const board = await responsibilityBoard(ctx, [{ ...summary, status, actions: [] }]);
      assert.deepEqual(board[key], [{ issueId, targetId: card.id, kind, dueAt: nextCheckinAt }]);
      assert.deepEqual(await responsibilityBoard(ctx, [{ ...summary, managementOnly: true }]), { todo: [], waiting: [] });
    }
    // The dependency can be a private or stale request. The owner sees a
    // waiting card, without the other participants' request identifiers.
    const owner = scenario("lead", [[issueId, summary.version, null, false, null, null, null, null, null, null]]);
    const work = await responsibilityBoard(owner.ctx, [{ ...summary, actions: [] }]);
    assert.deepEqual(work.waiting, [{ issueId, targetId: card.id, kind: "wait", dueAt: nextCheckinAt }]);
  });

  it("deduplicates the actual recipient across levels and no longer requires a former primary after acceptance", async () => {
    const assigned = { ...active, executorUserId: "backup", spec: { ...active.spec, bindingId: uuid(79) } };
    const sent = { ...follow, recipientUserId: "backup", createdAt: checkpoint.toISOString() };
    const command = { ...follow, level: "backup", recipientUserId: "backup", purpose: "核实　原件" } as const;
    assert.throws(() => checkFollowUp({ ...assigned, followUps: [sent] }, undefined, command, checkpoint), { status: 409 });
    const work = scenario("lead", locked(assigned), [], [row(coordinationBindings, backup)], [[card.id, 3]]);
    work.ctx.now = async () => checkpoint;
    const memberFor = work.ctx.memberFor;
    work.ctx.memberFor = async (id) => {
      assert.notEqual(id, "main");
      return memberFor(id);
    };
    await responsibilityCommand(work.ctx, command);
    assert.equal(work.calls.filter(({ sql }) => sql.startsWith("update")).length, 1);
  });

  it("does not mint progress by waiting, moving a deadline or resubmitting evidence", () => {
    const command = { action: "wait", ...target, wait } as const;
    const pending = { ...active, ...changeWait(active, command, now) };
    assert.deepEqual(pending.wait, wait);
    assert.equal(pending.lastProgressAt, null);
    assert.throws(() => changeWait(active, { ...command, wait: { ...wait, finalDeadlineAt: nextCheckinAt } }, now),
      { status: 409 });
    assert.throws(() => changeWait(active, { ...command, wait: { ...wait, nextCheckinAt: finalDeadlineAt } }, now),
      { status: 409 });
    const resume = { action: "resumeWait", ...target, evidence: { ...evidence, version: "3" } } as const;
    assert.throws(() => changeWait(pending, { ...resume, evidence }, now), { status: 409 });
    assert.throws(() => changeWait(card, resume, now), { status: 409 });
    const cleared = changeWait(pending, resume, now);
    assert.equal(cleared.status, "active");
    assert.equal(cleared.lastProgressAt, now);
    assert.throws(() => changeWait({ ...pending, progressEvidence: cleared.progressEvidence! }, resume, now), { status: 409 });
  });

  it("routes only due reminders, deduplicates by checkpoint and targets only the reviewer after submit", async () => {
    assert.throws(() => checkFollowUp(card, request, follow, now), { status: 409 });
    checkFollowUp(card, request, follow, checkpoint);
    assert.throws(() => checkFollowUp(card, request, { ...follow, checkpointVersion: 2 }, checkpoint), { status: 412 });
    assert.throws(() => checkFollowUp(card, request, { ...follow, recipientUserId: "main" }, checkpoint), { status: 404 });
    const sent = { ...card, followUps: [{ ...follow, createdAt: checkpoint.toISOString() }] };
    assert.throws(() => checkFollowUp(sent, request, { ...follow, purpose: "核实 原件" }, checkpoint), { status: 409 });
    const submitted = { ...card, status: "submitted" } satisfies Card;
    assert.throws(() => checkFollowUp(submitted, undefined, follow, checkpoint), { status: 404 });
    const review = { ...follow, recipientUserId: "review", level: "reviewer" } as const;
    const { ctx, calls } = scenario("lead", locked(submitted), [], [[card.id, card.version]]);
    ctx.now = async () => checkpoint;
    const result = await responsibilityCommand(ctx, review);
    assert.equal(result?.version, card.version);
    const write = calls.at(-1)!;
    assert.match(write.sql, /update .*"follow_ups"/);
    assert.ok(!write.sql.includes("last_progress_at") && !write.args.includes(card.version + 1));
  });

  it("keeps the previous dependency, unknown actions and evidence during pause and resume", () => {
    const pending = { ...card, wait };
    const takeover = { lastCheckpoint: "已核首行", unknown: "待核对外部结果", remaining: "核对行四", evidence: [source] };
    const hold = { action: "takeover", ...target, takeover } as const;
    assert.throws(() => changeWait(pending, { ...hold, takeover: { ...takeover, evidence: [] } }, now), { status: 422 });
    const paused = { ...pending, ...changeWait(pending, hold, now) };
    assert.deepEqual(responsibilityActions(paused, "main"), []);
    assert.deepEqual(requestActions(paused, request, "helper"), []);
    assert.deepEqual(responsibilityActions(paused, "lead"), ["resume"]);
    const resume = { action: "resume", ...target, evidence: { source: "接管核对记录", version: "1" } } as const;
    assert.throws(() => changeWait(paused, { ...resume, evidence: source }, now), { status: 409 });
    const restored = { ...paused, ...changeWait(paused, resume, now) };
    assert.equal(restored.status, "waiting");
    assert.deepEqual(restored.wait, wait);
    assert.deepEqual(restored.takeover, takeover);
    assert.equal(restored.executorUserId, pending.executorUserId);
  });

  it("separates my obligation from waiting and emits only minimal workbench routing fields", async () => {
    const work: Work = { todo: [], waiting: [] };
    classifyWork(work, summary, "main", null, false, request);
    assert.deepEqual(work.todo, []);
    assert.deepEqual(work.waiting, [{ kind: "help", issueId, targetId: requestId, dueAt: nextCheckinAt }]);
    const { ctx, calls } = scenario("helper", [[
      issueId, summary.version, null, false, requestId, "help", summary.version, "pending", "main", "helper",
    ]]);
    const board = await responsibilityBoard(ctx, [summary]);
    assert.deepEqual(board.todo, work.waiting);
    assert.deepEqual(board.waiting, []);
    assert.ok(!calls[0].sql.includes('"question"') && !calls[0].sql.includes('"evidence"'));
    assert.deepEqual(await responsibilityBoard(ctx, []), { todo: [], waiting: [] });
    const closed: Work = { todo: [], waiting: [] };
    classifyWork(closed, { ...summary, status: "submitted" }, "helper", null, false, request);
    assert.deepEqual(closed, { todo: [], waiting: [] });
  });

  it("restricts the detail to current participants, with routing only for a separate owner", async () => {
    const readOnly = scenario("helper", locked(), projected(), []);
    assert.deepEqual((await responsibilityDetail(readOnly.ctx, issueId, false)).requests[0].actions, []);
    for (const actor of ["helper", "lead"] as const) {
      const { ctx } = scenario(actor, locked(), projected(), []);
      const result = await responsibilityDetail(ctx, issueId, true);
      const item = coordinationRequestSchema.parse(result.requests[0]);
      assert.deepEqual(item.actions, actor === "helper" ? ["answer"] : []);
      assert.equal(item.question === request.question, actor === "helper");
      assert.ok(!("generations" in item) && !("companyId" in item));
    }
  });
});

describe("owner reconciliation of stale requests during takeover", () => {
  const takeover = { lastCheckpoint: "已核首行", unknown: "待核对外部结果", remaining: "核对行四", evidence: [source] };
  const paused = { ...card, status: "paused", pausedFrom: "waiting", takeover, lastProgressAt: now } satisfies Card;
  const offered = { ...paused, pausedFrom: "active" } satisfies Card;
  const stale = { ...request, status: "answered", evidence, answer: answer.answer, answeredAt: now, issueVersion: 7 } satisfies Request;
  const resume = { action: "resume", ...target, evidence: { source: "接管核对记录", version: "3" } } as const;
  const cancel = { ...resume, cancelRequestId: requestId, requestVersion: request.version } satisfies CoordinationCommand;
  const reassign = { ...resume, reassignStaleWait: true } satisfies CoordinationCommand;
  const previous = { source: "原进度", version: "1" };
  const wait = { dependency: "复查原件", responsibleUserId: "helper", evidence, nextCheckinAt, finalDeadlineAt };
  const ordinary = { ...paused, wait, progressEvidence: [previous] };

  it("only relocates an inaccessible ordinary dependency to the authorized current executor", async () => {
    for (const reason of ["departed", "rejoined", "hidden", "revoked"] as const) {
      const current = reason === "revoked" ? { ...ordinary, wait: { ...wait, responsibleUserId: "backup" } } : ordinary;
      const grant = reason === "revoked" ? [[row(coordinationBindings, { ...backup, revokedAt: now })]] : [];
      const { ctx, calls } = scenario("lead", locked(current), [], ...grant, [[card.id, 4]]);
      const { memberFor, issue } = ctx;
      ctx.memberFor = async (id) => {
        if (id === "helper" && reason === "departed") throw invisible();
        const member = await memberFor(id);
        return id === "helper" && reason === "rejoined" ? { ...member, generation: uuid(95) } : member;
      };
      ctx.issue = async (id, write, member) => {
        assert.equal(write, true);
        if (member?.userId === "helper" && reason === "hidden") throw invisible();
        return issue(id, write, member);
      };
      ctx.fork = () => ({ ...ctx, accept: () => assert.fail("stale authorization merged") });
      assert.deepEqual(await responsibilityCommand(ctx, reassign), { targetId: card.id, version: 4 });
      const writes = calls.filter(({ sql }) => !sql.startsWith("select"));
      assert.equal(writes.length, 1);
      const [{ sql, args }] = writes;
      assert.match(sql, /update "coordination"\."cards".*where .*"version"/);
      assert.doesNotMatch(sql, /"last_progress_at"|"takeover"|"executor_user_id"|"claimed_at"|"generations"|"delivery"/);
      assert.ok(args.includes("waiting") && !args.includes("active"));
      assert.ok(args.includes(JSON.stringify({ ...wait, responsibleUserId: "main" })));
      assert.ok(args.includes(JSON.stringify([previous, resume.evidence])));
    }
  });

  it("requires explicit consent and fresh evidence without changing a valid ordinary wait", async () => {
    const changed = { ...ordinary, generations: { ...generations, helper: uuid(95) } };
    for (const [record, command, status] of [
      [changed, resume, 409], [ordinary, reassign, 409], [changed, { ...reassign, evidence }, 409],
      [changed, { ...reassign, evidence: previous }, 409], [changed, { ...reassign, expectedVersion: 2 }, 412],
      [paused, reassign, 409], [{ ...changed, pausedFrom: "active" }, reassign, 409],
      [{ ...ordinary, wait: { ...wait, responsibleUserId: "main" } }, reassign, 409],
      [{ ...changed, generations: { ...changed.generations, main: uuid(96) } }, reassign, 404],
    ] as const) {
      const { ctx, calls } = scenario("lead", locked(record), []);
      await assert.rejects(responsibilityCommand(ctx, command), { status });
      assert.ok(calls.every(({ sql }) => sql.startsWith("select")));
    }
    await assert.rejects(responsibilityCommand(scenario("main", locked(changed)).ctx, reassign), { status: 404 });
    const normal = scenario("lead", locked(ordinary), [], [[card.id, 4]]);
    await responsibilityCommand(normal.ctx, resume);
    assert.ok(normal.calls.at(-1)?.args.includes("waiting"));
    assert.doesNotMatch(normal.calls.at(-1)!.sql, /"wait"/);
  });

  it("uses the current handoff grant and never falls back to the original primary or overwrites a newer card", async () => {
    const handedOver = { ...ordinary, executorUserId: "backup", generations: { ...generations, helper: uuid(95) } };
    const grant = [row(coordinationBindings, backup)];
    const valid = scenario("lead", locked(handedOver), [], grant, [[card.id, 4]]);
    await responsibilityCommand(valid.ctx, reassign);
    assert.ok(valid.validUntil.some((date) => date.getTime() === backup.expiresAt.getTime()));
    assert.ok(valid.calls.at(-1)?.args.includes(JSON.stringify({ ...wait, responsibleUserId: "backup" })));
    const denied = scenario("lead", locked(handedOver), [], [row(coordinationBindings, { ...backup, revokedAt: now })]);
    await assert.rejects(responsibilityCommand(denied.ctx, reassign), { status: 404 });
    assert.ok(denied.calls.every(({ sql }) => sql.startsWith("select")));
    const lost = scenario("lead", locked(handedOver), [], grant, []);
    await assert.rejects(responsibilityCommand(lost.ctx, reassign), { status: 409 });
    assert.equal(lost.calls.filter(({ sql }) => sql.startsWith("update")).length, 1);
  });

  it("cannot use ordinary reassignment for a request or on an indeterminate access failure", async () => {
    for (const [record, rows, command] of [
      [paused, selected(stale), reassign], [offered, selected(transfer), reassign],
      [ordinary, [], { ...cancel, reassignStaleWait: true }],
    ] as const) {
      const { ctx, calls } = scenario("lead", locked(record), [...rows]);
      await assert.rejects(responsibilityCommand(ctx, command), { status: 409 });
      assert.ok(calls.every(({ sql }) => sql.startsWith("select")));
    }
    const blocked = scenario("lead", locked(ordinary), []);
    const memberFor = blocked.ctx.memberFor;
    blocked.ctx.memberFor = async (id) => {
      if (id === "helper") throw new Error("membership unavailable");
      return memberFor(id);
    };
    await assert.rejects(responsibilityCommand(blocked.ctx, reassign), /membership unavailable/);
    assert.ok(blocked.calls.every(({ sql }) => sql.startsWith("select")));
  });

  it("requires a specific stale request, owner, current versions, and independent proof", async () => {
    for (const [who, command, current, expected] of [
      ["main", cancel, stale, 404], ["lead", { ...cancel, cancelRequestId: uuid(71) }, stale, 404],
      ["lead", { ...cancel, requestVersion: 2 }, stale, 412], ["lead", { ...cancel, evidence }, stale, 409],
      ["lead", cancel, request, 409], ["lead", resume, stale, 409],
    ] as const) {
      const { ctx, calls } = scenario(who, locked(paused), selected(current), [], [{ pending: false }]);
      await assert.rejects(responsibilityCommand(ctx, command), { status: expected });
      assert.ok(calls.every(({ sql }) => sql.startsWith("select")));
    }
    const conflict = scenario("lead", locked(paused), selected(stale), [{ pending: true }]);
    await assert.rejects(responsibilityCommand(conflict.ctx, cancel), { status: 409 });
    assert.ok(conflict.calls.every(({ sql }) => sql.startsWith("select")));
  });

  it("preserves an invalid answer as cancelled and requires a fresh check before leaving waiting", async () => {
    const { ctx, calls } = scenario("lead", locked(paused), selected(stale), [{ pending: false }],
      [[requestId, 2]], [[card.id, 4]]);
    await responsibilityCommand(ctx, cancel);
    const [closed, restored] = calls.slice(-2);
    assert.ok(closed.args.includes("cancelled"));
    assert.doesNotMatch(closed.sql, /"answer"|"evidence"|"answered_at"|"verified_at"|"resumed_at"/);
    assert.ok(restored.args.includes("waiting"));
    assert.doesNotMatch(restored.sql, /"last_progress_at"|"takeover"|"executor_user_id"/);
    const wait = restored.args.map(String).find((s) => s.includes("responsibleUserId"));
    assert.ok(wait && wait.includes("main") && !wait.includes(answer.answer));
    const waiting = { ...card, wait: JSON.parse(wait) };
    const retry = scenario("main", locked(waiting), [], [[evidence]]);
    await assert.rejects(responsibilityCommand(retry.ctx, { ...target, action: "resumeWait", evidence }), { status: 409 });
    const fresh = scenario("main", locked(waiting), [], [[evidence]], [[card.id, 4]]);
    await responsibilityCommand(fresh.ctx, {
      ...target, action: "resumeWait", evidence: { source: "原件重新核对", version: "4" },
    });
    assert.ok(fresh.calls.at(-2)?.args.includes(generations.main));
    assert.ok(fresh.calls.at(-1)?.args.includes("active"));
    const cancelled = { ...stale, status: "cancelled", issueVersion: 8 } satisfies Request;
    const late = scenario("helper", locked(), selected(cancelled), []);
    await assert.rejects(responsibilityCommand(late.ctx, answer), { status: 409 });
    assert.ok(late.calls.every(({ sql }) => sql.startsWith("select")));
  });

  it("permits cancellation when a helper left, input advanced, or the backup grant was lost", async () => {
    const left = { ...request, generations: { ...request.generations, helper: uuid(90) } };
    for (const [record, attempt, reads] of [
      [paused, left, [[], [{ pending: false }]]],
      [paused, request, [[[uuid(9)]], [[lineId, 5]], [{ pending: false }]]],
      [offered, transfer, [[], [row(coordinationBindings, { ...backup, revokedAt: now })]]],
    ] as const) {
      const { ctx, calls } = scenario("lead", locked(record), selected(attempt), ...reads.map((r) => [...r]),
        [[requestId, 2]], [[card.id, 4]]);
      await responsibilityCommand(ctx, cancel);
      assert.ok(calls.at(-2)?.args.includes("cancelled"));
      assert.ok(calls.at(-1)?.args.includes(attempt.kind === "help" ? "waiting" : "active"));
      assert.doesNotMatch(calls.at(-1)!.sql, /"executor_user_id"|"claimed_at"/);
    }
  });

  it("carries a live request through takeover without answering it and fails on concurrent invalidation", async () => {
    const resumed = scenario("lead", locked(paused), selected(), [], [[requestId, 2]], [[card.id, 4]]);
    await responsibilityCommand(resumed.ctx, resume);
    assert.doesNotMatch(resumed.calls.at(-2)!.sql.split(" where ")[0], /"status"|"answer"|"evidence"/);
    assert.ok(resumed.calls.at(-1)?.args.includes("waiting"));
    const lost = scenario("lead", locked(paused), selected(stale), [{ pending: false }], []);
    await assert.rejects(responsibilityCommand(lost.ctx, cancel), { status: 409 });
    assert.equal(lost.calls.filter(({ sql }) => sql.startsWith("update")).length, 1);
    assert.match(lost.calls.at(-1)!.sql, /where .*"card_version".*"version".*"status"/);
  });

  it("offers only redacted routing to the authorized owner, including a stale transfer", async () => {
    for (const [record, current] of [[paused, stale], [offered, { ...transfer, issueVersion: 7 }]] as const) {
      const { ctx } = scenario("lead", locked(record), projected(current), []);
      const result = await responsibilityDetail(ctx, issueId, true);
      const item = coordinationRequestSchema.parse(result.requests[0]);
      assert.equal(item.canCancel, true);
      assert.equal(item.hasPendingConflict, false);
      assert.equal(item.answer, null);
      assert.equal(item.evidence, null);
      assert.notEqual(item.question, current.question);
      assert.deepEqual(item.actions, []);
      const readOnly = scenario("lead", locked(record), projected(current), []);
      assert.equal((await responsibilityDetail(readOnly.ctx, issueId, false)).requests[0].canCancel, false);
    }
  });

  it("does not revive a departed executor or discard the unknown outcomes on cancellation", async () => {
    const lostExecutor = { ...paused, executorUserId: "backup" };
    const abandoned = { ...stale, requesterUserId: "backup", generations: { backup: generations.backup, helper: generations.helper } };
    const { ctx, calls } = scenario("lead", locked(lostExecutor), selected(abandoned), [{ pending: false }],
      [[requestId, 2]], [[card.id, 4]]);
    const memberFor = ctx.memberFor;
    ctx.memberFor = async (id) => {
      if (id === "backup") throw invisible();
      return memberFor(id);
    };
    await responsibilityCommand(ctx, cancel);
    const [closed, held] = calls.slice(-2);
    assert.ok(closed.args.includes("cancelled"));
    assert.ok(held.args.includes("paused"));
    assert.doesNotMatch(held.sql, /"takeover"|"executor_user_id"|"claimed_at"|"last_progress_at"/);
  });

  it("isolates eligibility probes for an intact or revoked backup binding from page access", async () => {
    for (const revokedAt of [null, now]) {
      const { ctx } = scenario("lead", locked(offered), projected(transfer), [],
        [row(coordinationBindings, { ...backup, revokedAt })]);
      ctx.fork = () => ({ ...ctx, accept: () => assert.fail("probe merged a recipient's expiry into the viewer") });
      const [item] = (await responsibilityDetail(ctx, issueId, true)).requests;
      assert.equal(item.canCancel, !!revokedAt);
      assert.equal(item.answer, null);
      assert.notEqual(item.question, transfer.question);
    }
  });
});
