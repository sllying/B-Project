import { assert, describe, it } from "vitest";
import {
  coordinationCommandSchema, coordinationSpecSchema, type CoordinationBoard, type CoordinationCardDetail,
} from "@paperclipai/shared";
import {
  approvalError, canComplete, canRequest, cents, completionOwner, deliveryError, draftFor, goalAllows, outdatedInputs,
  proposalBlocks, proposalExpiryError, proposalMatches, proposalReceipt, proposalRights, readSpec,
  reviewError, sendProposals, signed, spentFloor, validReviewActors, type PlanIssue, type Proposal,
} from "./plan-model";

const at = new Date(12345).toISOString();
const evidence = { source: "s", version: "v" };
const spec = coordinationSpecSchema.parse({
  ownerUserId: "a", executorUserId: "a", reviewerUserId: "a", audienceUserIds: ["a"],
  agentId: null, bindingId: null, backupBindingId: null,
  inputs: [{ lineId: "1", version: 1, evidence }], acceptance: "a", output: "o",
  nextCheckinAt: at, finalDeadlineAt: at, budgetCents: 101,
});

describe("coordination plan scope", () => {
  const owner: Pick<CoordinationBoard, "userId" | "roles"> = { userId: "a", roles: ["owner"] };
  const employee: typeof owner = { userId: "a", roles: ["employee"] };
  const card: Pick<CoordinationCardDetail, "actions" | "status" | "spec" | "hasPendingConflict"> = {
    status: "accepted", actions: ["propose"], spec, hasPendingConflict: false,
  };
  const proposal = {
    kind: "delete" as const, beforeSpec: spec, approverUserId: "b", proposerUserId: "a",
    impact: { hasPendingConflict: false }, createdAt: new Date(0).toISOString(), expiresAt: at,
  };

  it("only lets an authorized owner explicitly archive a conflict and rechecks the frozen flag", () => {
    const conflict = { ...card, hasPendingConflict: true };
    const confirmed = { ...proposal, acknowledgeConflict: true as const };
    assert.ok(canRequest("delete", card, employee));
    assert.ok(proposalMatches(proposal, card, employee));
    assert.ok(!canRequest("delete", conflict, employee));
    assert.ok(!canRequest("delete", { ...conflict, actions: [] }, owner));
    assert.ok(!canRequest("delete", { ...conflict, status: "archived" }, owner));
    assert.ok(!canRequest("modify", conflict, owner));
    assert.ok(!canRequest("complete", conflict, owner));
    assert.ok(canRequest("delete", conflict, owner));
    assert.ok(!proposalMatches(proposal, conflict, owner));
    assert.ok(!proposalMatches(confirmed, card, owner));
    assert.ok(!proposalMatches(confirmed, conflict, employee));
    assert.ok(proposalMatches(confirmed, conflict, owner));
    const frozen = { ...proposal, impact: { hasPendingConflict: true } };
    assert.equal(approvalError(frozen, true), null);
    assert.ok(approvalError(frozen, false));
    assert.ok(approvalError(proposal, true));
    assert.ok(approvalError({ ...frozen, kind: "modify" }, true));
  });

  it("locks a personal completion to its owner at proposal and approval", () => {
    const complete = { ...proposal, kind: "complete" as const };
    assert.equal(completionOwner("complete", spec), "a");
    assert.equal(completionOwner("delete", spec), null);
    assert.ok(canRequest("complete", card, owner));
    assert.ok(!canRequest("complete", card, employee));
    assert.ok(!canRequest("complete", card, { ...owner, userId: "b" }));
    assert.ok(!proposalMatches(complete, card, owner));
    assert.ok(approvalError(complete, false));
    assert.ok(approvalError({ ...complete, approverUserId: "a", proposerUserId: "b" }, false));
    assert.equal(approvalError({ ...complete, approverUserId: "a" }, false), null);
    const team = { ...spec, reviewerUserId: "b" };
    assert.equal(completionOwner("complete", team), null);
    assert.ok(proposalMatches(complete, { ...card, spec: team }, employee));
  });

  it("uses the shared delete command without carrying consent into ordinary proposals", () => {
    const command: Proposal = {
      action: "propose", kind: "delete", issueId: "00000000-0000-4000-8000-000000000001",
      goalId: "00000000-0000-4000-8000-000000000002", approverUserId: "b", expectedVersion: 1,
      expiresAt: at, reason: "停止执行，保留未决记录", spec: null,
    };
    const confirmed: Proposal = { ...command, acknowledgeConflict: true };
    assert.deepEqual(coordinationCommandSchema.parse(command), command);
    assert.deepEqual(coordinationCommandSchema.parse(confirmed), confirmed);
    assert.ok(!coordinationCommandSchema.safeParse({ ...confirmed, kind: "complete" }).success);
  });

  it("trusts the live occupancy flag for stale returns without locking out an eligible replacement", () => {
    const p = { status: "pending" as const, expiresAt: at, blocksResubmission: true };
    const stale = { ...p, status: "superseded" as const, canReturn: true };
    assert.ok(proposalBlocks(p, 0));
    assert.ok(proposalBlocks(stale, 0));
    assert.ok(!proposalBlocks(stale, Date.parse(at)));
    assert.ok(!proposalBlocks({ ...stale, blocksResubmission: false }, 0));
    assert.ok(!proposalBlocks({ ...p, status: "returned" }, 0));
  });

  it("bounds the decision window by 168 elapsed hours, including the exact upper bound", () => {
    const start = Date.parse("2026-03-08T01:00:00-05:00");
    const limit = start + 168 * 60 * 60 * 1000;
    assert.ok(proposalExpiryError("", start));
    assert.ok(proposalExpiryError(new Date(start).toISOString(), start));
    assert.equal(proposalExpiryError(new Date(limit).toISOString(), start), null);
    assert.ok(proposalExpiryError(new Date(limit + 1).toISOString(), start));
    assert.ok(approvalError({ ...proposal, createdAt: new Date(start).toISOString(), expiresAt: new Date(limit + 1).toISOString() }));
  });

  it("only reconciles the submitted row and shared terms after a deferred retry", () => {
    const original = draftFor("a", spec);
    const terms = { approver: "a" };
    const receipt = proposalReceipt("i", original, terms);
    assert.equal(receipt.issueId, "i");
    assert.equal(receipt.matches(original, terms), true);
    assert.equal(receipt.matches({ ...original, output: "changed" }, terms), false);
    assert.equal(receipt.matches(draftFor("a", spec), terms), false);
    assert.equal(receipt.matches(original, { approver: "b" }), false);
  });

  it("settles only the confirmed request and never resumes the batch after a manual retry", async () => {
    const batch = ["1", "2", "3"].map((issueId): Proposal => ({
      action: "propose", kind: "create", issueId, goalId: "g", approverUserId: "a",
      expectedVersion: 0, reason: "r", expiresAt: at, spec,
    }));
    const confirmations: Array<() => void> = [];
    const recovered: string[] = [];
    const result = await sendProposals(batch, () => true, async (p, confirm) => {
      confirmations.push(confirm);
      if (p.issueId === "1") confirm();
      return p.issueId === "1";
    }, () => {}, p => () => recovered.push(p.issueId));
    assert.deepEqual([...result.values()], ["sent", "unconfirmed", "unsent"]);
    assert.deepEqual(recovered, []);
    confirmations[1]();
    confirmations[1]();
    assert.deepEqual(recovered, ["2"]);
    assert.equal(confirmations.length, 2);
    const stopped = await sendProposals(batch, () => true, async (_, confirm) => {
      confirm();
      return false;
    }, () => {});
    assert.deepEqual([...stopped.values()], ["sent", "unsent", "unsent"]);
  });

  it("limits personal review to the sole owner participant and excludes the backup reviewer", () => {
    assert.equal(reviewError(spec, "a", null), null);
    assert.ok(reviewError(spec, "b", null));
    assert.ok(reviewError({ ...spec, ownerUserId: "b" }, "a", null));
    assert.ok(reviewError({ ...spec, audienceUserIds: ["a", "b"] }, "a", null));
    assert.ok(reviewError({ ...spec, bindingId: "main" }, "a", null));
    assert.ok(reviewError({ ...spec, agentId: "agent" }, "a", null));
    const team = { ...spec, reviewerUserId: "b", backupBindingId: "backup" };
    assert.ok(reviewError(team, "a", "b"));
    assert.ok(reviewError(team, "a", null));
    assert.equal(reviewError(team, "a", "c"), null);
    assert.equal(validReviewActors({ spec: team, executorUserId: "c", reviewerUserId: "b" }), true);
    assert.equal(validReviewActors({ spec: team, executorUserId: "b", reviewerUserId: "b" }), false);
    assert.equal(validReviewActors({ spec, executorUserId: "b", reviewerUserId: "a" }), false);
    assert.equal(validReviewActors({ spec, executorUserId: "a", reviewerUserId: "a" }), true);
  });

  it("permits returning a stale request without a positive grant and rejects expired or other owners' actions", () => {
    const p = { status: "pending" as const, canDecide: true, canReturn: true, approverUserId: "a", expiresAt: at };
    assert.deepEqual(proposalRights(p, "a", 0), { approve: true, sendBack: true });
    const stale = { ...p, status: "superseded" as const };
    assert.deepEqual(proposalRights(stale, "a", 0), { approve: false, sendBack: true });
    assert.deepEqual(proposalRights({ ...p, canDecide: false }, "a", 0), { approve: false, sendBack: true });
    assert.deepEqual(proposalRights(p, "b", 0), { approve: false, sendBack: false });
    assert.deepEqual(proposalRights(p, "a", Date.parse(at)), { approve: false, sendBack: false });
    assert.deepEqual(proposalRights({ ...p, status: "returned" }, "a", 0), { approve: false, sendBack: false });
  });

  it("preflights the native goal status for creation and modification only", () => {
    assert.equal(goalAllows("active", "create"), true);
    assert.equal(goalAllows("planned", "modify"), true);
    assert.equal(goalAllows("achieved", "modify"), false);
    assert.equal(goalAllows("cancelled", "create"), false);
    assert.equal(goalAllows("achieved", "complete"), true);
    assert.equal(goalAllows("cancelled", "delete"), true);
    assert.equal(goalAllows(undefined, "delete"), false);
  });

  it("carries authorized costs forward and checks only visible, returned work for substantive changes", () => {
    const delivery = { result: "r", evidence: [evidence], spentCents: 90 };
    const card = { spec, spentBaselineCents: 60, delivery, managementOnly: false,
      decision: { reviewerUserId: "a", decision: "return" as const, reason: "r", decidedAt: at } };
    assert.equal(spentFloor(card), 90);
    assert.equal(spentFloor({ ...card, managementOnly: true }), 60);
    assert.ok(deliveryError(card, { ...delivery, result: "new", spentCents: 89 }));
    assert.ok(deliveryError(card, { ...delivery, spentCents: 91, evidence: [{ source: " Ｓ ", version: "V" }] }));
    assert.equal(deliveryError(card, { ...delivery, result: "new" }), null);
    assert.equal(deliveryError(card, { ...delivery, evidence: [{ ...evidence, version: "2" }] }), null);
    const changed = { ...card, delivery: null, decision: null };
    assert.ok(deliveryError(changed, { ...delivery, spentCents: 59 }));
    assert.equal(deliveryError(changed, { ...delivery, spentCents: 60 }), null);
    assert.ok(deliveryError(changed, { ...delivery, spentCents: 102 }));
  });

  it("reports all cards and never sends after a failed receipt or lost scope", async () => {
    const batch = ["1", "2", "3"].map((issueId): Proposal => ({
      action: "propose", kind: "create", issueId, goalId: "g", approverUserId: "a",
      expectedVersion: 0, reason: "r", expiresAt: at, spec,
    }));
    const called: string[] = [];
    const progress: string[][] = [];
    const result = await sendProposals(batch, () => true, async p => {
      called.push(p.issueId);
      return p.issueId === "1";
    }, state => progress.push([...state.values()]));
    assert.deepEqual(called, ["1", "2"]);
    assert.deepEqual([...result.values()], ["sent", "unconfirmed", "unsent"]);
    assert.deepEqual(progress[0], ["sending", "unsent", "unsent"]);
    const lost = await sendProposals(batch, () => false, async () => {
      throw new Error("Unexpected request");
    }, () => {});
    assert.deepEqual([...lost.values()], ["unsent", "unsent", "unsent"]);
  });

  it("round-trips an unchanged human-only scope without truncating timestamps", () => {
    const draft = draftFor("a", spec);
    assert.deepEqual(readSpec(draft, spec), spec);
    assert.equal(cents("0.29"), 29);
    assert.equal(cents("0"), 0);
    for (const invalid of ["", "0.001", "-1", "1e2"]) assert.ok(Number.isNaN(cents(invalid)));
  });

  it("rejects duplicate or revised evidence under an unchanged line version", () => {
    const draft = draftFor("a", spec);
    const line = draft.inputs[0];
    assert.equal(typeof readSpec({ ...draft, inputs: [line, line] }, spec), "string");
    const changed = { ...line, evidence: { ...line.evidence, version: "w" } };
    assert.equal(typeof readSpec({ ...draft, inputs: [changed] }, spec), "string");
    assert.equal(typeof readSpec({ ...draft, inputs: [{ ...changed, version: "2" }] }, spec), "object");
  });

  it("requires a matching human receipt, an unblocked card and a finalized, current quote", () => {
    const issue: PlanIssue = { id: "i", identifier: null, title: "", goalId: null, quoteFinalized: false,
      quoteLines: [{ id: "1", version: 1, lineNo: 1 }] };
    const lookup = {
      issues: new Map([[issue.id, issue]]),
      lines: new Map([[issue.id, new Map(issue.quoteLines!.map(line => [line.id, line]))]]),
    };
    const card = {
      issueId: issue.id, spec, wait: null, pausedFrom: null, blockers: [], status: "accepted" as const,
      managementOnly: false, executorUserId: "a", hasPendingConflict: false,
      delivery: { result: "r", evidence: [evidence], spentCents: 1 }, reviewerUserId: "a",
      decision: { reviewerUserId: "a", decision: "accept" as const, reason: "r", decidedAt: at },
    };
    assert.equal(signed({ ...card, status: "completed", decision: null }), false);
    assert.equal(signed({ ...card, reviewerUserId: "b" }), false);
    assert.equal(canComplete(card, lookup), false);
    issue.quoteFinalized = true;
    assert.equal(canComplete(card, lookup), true);
    assert.equal(canComplete({ ...card, managementOnly: true }, lookup), false);
    assert.equal(canComplete({ ...card, hasPendingConflict: true }, lookup), false);
    assert.equal(canComplete({ ...card, executorUserId: "b" }, lookup), false);
    assert.equal(canComplete({ ...card, status: "archived" }, lookup), false);
    assert.equal(canComplete({ ...card, blockers: ["b"] }, lookup), false);
    issue.quoteLines![0].version++;
    assert.equal(canComplete(card, lookup), false);
  });

  it("looks up each input once and returns all stale rows in manifest order", () => {
    const inputs = Array.from({ length: 2000 }, (_, i) => ({ lineId: String(i), version: 1, evidence }));
    const rows = new Map(inputs.map(({ lineId }, i) => [lineId, { id: lineId, lineNo: i + 1, version: 1 + i % 2 }]));
    let reads = 0;
    const get = rows.get.bind(rows);
    rows.get = key => { reads++; return get(key); };
    const stale = outdatedInputs({ ...spec, inputs }, "i", { lines: new Map([["i", rows]]) });
    assert.equal(reads, inputs.length);
    assert.deepEqual(stale, inputs.filter((_, i) => i % 2 === 1));
  });
});
