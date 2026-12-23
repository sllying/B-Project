import { describe, expect, it } from "vitest";
import {
  coordinationBoardSchema, coordinationCommandSchema, coordinationFactSchema, coordinationNoteSchema,
  coordinationProposalSchema, coordinationRequestSchema, coordinationReviewAllowed, coordinationSpecSchema,
} from "./coordination.js";

const id = "ab000000-0000-4000-8000-000000000001";
const timestamp = "2030-01-01T00:00:00Z";
const evidence = { source: "input", version: "v1" };
const input = { lineId: "line", version: 1, evidence };
const spec = {
  ownerUserId: "a", executorUserId: "b", reviewerUserId: "c", audienceUserIds: ["a"],
  agentId: null, bindingId: null, backupBindingId: null,
  inputs: [input], output: "result", acceptance: "review", budgetCents: 0,
  nextCheckinAt: timestamp, finalDeadlineAt: timestamp,
};
const accepts = (command: unknown) => coordinationCommandSchema.safeParse(command).success;

describe("coordination contracts", () => {
  it("binds a proposal to one existing issue, an exact version and an unambiguous scope", () => {
    const proposal = {
      action: "propose", kind: "create", issueId: id, goalId: id, expectedVersion: 0,
      approverUserId: "a", expiresAt: timestamp, reason: "scope", spec,
    };
    expect(accepts(proposal)).toBe(true);
    expect(accepts({ ...proposal, expectedVersion: 1 })).toBe(false);
    expect(accepts({ ...proposal, kind: "complete", expectedVersion: 1 })).toBe(false);
    expect(accepts({ ...proposal, kind: "complete", expectedVersion: 1, spec: null })).toBe(true);
    expect(accepts({ ...proposal, issueId: undefined, title: "create" })).toBe(false);
    expect(accepts({ ...proposal, approved: true })).toBe(false);
    for (const change of [
      { inputs: [input, { ...input, version: 2 }] }, { audienceUserIds: ["a", "a"] },
      { agentId: id }, { budgetCents: 0.1 }, { nextCheckinAt: "2030-01-02T00:00:00Z" },
    ]) expect(coordinationSpecSchema.safeParse({ ...spec, ...change }).success).toBe(false);
  });

  it("restricts self-review to personal cards approved by that person and excludes team backups", () => {
    const personal = { ...spec, executorUserId: "a", reviewerUserId: "a" };
    const proposal = {
      action: "propose", kind: "modify", issueId: id, goalId: id, expectedVersion: 1,
      approverUserId: "a", expiresAt: timestamp, reason: "scope", spec: personal,
    };
    expect(accepts(proposal)).toBe(true);
    expect(accepts({ ...proposal, approverUserId: "other" })).toBe(false);
    expect(coordinationReviewAllowed(personal, "a", null)).toBe(true);
    expect(coordinationReviewAllowed(personal, "other", null)).toBe(false);
    for (const change of [
      { ownerUserId: "other" }, { audienceUserIds: ["a", "other"] }, { audienceUserIds: ["other"] },
      { bindingId: id }, { backupBindingId: id }, { bindingId: id, agentId: id },
    ]) expect(accepts({ ...proposal, spec: { ...personal, ...change } })).toBe(false);
    const team = { ...spec, backupBindingId: id };
    for (const backup of [null, spec.executorUserId, spec.reviewerUserId]) {
      expect(coordinationReviewAllowed(team, "a", backup)).toBe(false);
    }
    expect(coordinationReviewAllowed(team, "a", "other")).toBe(true);
  });

  it("requires an explicit conflict acknowledgement scoped to archiving and a frozen boolean on read", () => {
    const archive = {
      action: "propose", kind: "delete", issueId: id, goalId: id, expectedVersion: 1,
      approverUserId: "a", expiresAt: timestamp, reason: "archive", spec: null,
    };
    expect(accepts(archive)).toBe(true);
    expect(accepts({ ...archive, acknowledgeConflict: true })).toBe(true);
    expect(accepts({ ...archive, acknowledgeConflict: false })).toBe(false);
    expect(accepts({ ...archive, kind: "complete", acknowledgeConflict: true })).toBe(false);
    expect(accepts({ ...archive, kind: "modify", spec, acknowledgeConflict: true })).toBe(false);
    expect(accepts({ ...archive, hasPendingConflict: true })).toBe(false);
    const impact = {
      goalUpdatedAt: timestamp, issueUpdatedAt: timestamp, dependencies: [], blockers: [],
      quoteVersion: null, quoteFinalized: null, spentCents: 0, inFlight: false, executedActions: 0,
      hasPendingConflict: true,
    };
    const proposal = {
      id, version: 1, createdAt: timestamp, issueId: id, goalId: id, kind: "delete", expectedVersion: 1,
      issueVersion: 2, proposerUserId: "a", approverUserId: "a", beforeSpec: spec, spec: null, impact,
      digest: "a".repeat(64), reason: "archive", expiresAt: "2030-01-08T00:00:00Z", status: "superseded",
      decidedAt: null, decisionReason: null, canDecide: false, canReturn: true, blocksResubmission: true,
    };
    const projects = (value: unknown) => coordinationProposalSchema.safeParse(value).success;
    expect(projects(proposal)).toBe(true);
    expect(projects({ ...proposal, blocksResubmission: false })).toBe(true);
    expect(projects({ ...proposal, blocksResubmission: undefined })).toBe(false);
    expect(projects({ ...proposal, impact: { ...impact, hasPendingConflict: undefined } })).toBe(false);
    expect(projects({ ...proposal, impact: { ...impact, conflictReason: "private" } })).toBe(false);
  });

  it("normalizes UUIDs for locking, pairs optional Agent and binding, and keeps notes private", () => {
    const note = {
      action: "addNote", expectedVersion: 0, conversationId: id.toUpperCase(),
      bindingId: null, agentId: null, content: "private", remindAt: null,
    };
    expect(coordinationCommandSchema.parse(note)).toMatchObject({ conversationId: id });
    expect(accepts({ ...note, agentId: id })).toBe(false);
    expect(accepts({ ...note, agentId: id, bindingId: id })).toBe(true);
    expect(accepts({ ...note, userId: "a" })).toBe(false);
    const fact = {
      action: "proposeFact", issueId: id, expectedVersion: 1, lineId: input.lineId, lineVersion: 1,
      noteId: id, conversationId: id, fact: "selection", audienceUserIds: ["a"],
    };
    expect(accepts(fact)).toBe(true);
    expect(accepts({ ...fact, audienceUserIds: [] })).toBe(false);
    expect(accepts({ ...fact, content: note.content })).toBe(false);
    const projection = {
      id, version: 1, createdAt: timestamp, issueId: id, cardVersion: 1, lineId: input.lineId, lineVersion: 1,
      fact: fact.fact, authorUserId: "b", audienceUserIds: ["a"], status: "pending", canReview: true,
      reviewedByUserId: null, reviewedAt: null, reason: null, canReturn: true,
    };
    expect(coordinationFactSchema.safeParse(projection).success).toBe(true);
    expect(coordinationFactSchema.safeParse({ ...projection, noteId: id }).success).toBe(false);
  });

  it("distinguishes legacy, first and subsequent note appends without changing the note projection", () => {
    const fields = { conversationId: id, bindingId: null, agentId: null, content: "private", remindAt: null };
    const append = { action: "addNote", expectedVersion: 0, ...fields };
    expect(coordinationCommandSchema.parse(append)).toStrictEqual(append);
    for (const previousNoteId of [null, id.toUpperCase()]) {
      expect(coordinationCommandSchema.parse({ ...append, previousNoteId }))
        .toStrictEqual({ ...append, previousNoteId: previousNoteId === null ? null : id });
    }
    for (const previousNoteId of ["", "invalid", 0]) expect(accepts({ ...append, previousNoteId })).toBe(false);
    const saved = { ...fields, id, version: 1, createdAt: timestamp };
    expect(coordinationNoteSchema.safeParse(saved).success).toBe(true);
    expect(coordinationNoteSchema.safeParse({ ...saved, previousNoteId: id }).success).toBe(false);
  });

  it("requires request and line revisions for help, and a digest for decisions", () => {
    const request = { issueId: id, expectedVersion: 1, requestId: id, requestVersion: 1 };
    const answer = { ...request, action: "answer", lineId: "line", lineVersion: 1, answer: "value", evidence };
    expect(accepts(answer)).toBe(true);
    for (const key of ["requestVersion", "lineId", "lineVersion", "evidence"]) {
      expect(accepts({ ...answer, [key]: undefined })).toBe(false);
    }
    expect(accepts({ ...request, action: "acceptTransfer", assigneeUserId: "a" })).toBe(false);
    const resume = { action: "resume", issueId: id, expectedVersion: 2, evidence };
    expect(accepts(resume)).toBe(true);
    expect(accepts({ ...resume, cancelRequestId: id, requestVersion: 1 })).toBe(true);
    expect(accepts({ ...resume, cancelRequestId: id })).toBe(false);
    expect(accepts({ ...resume, requestVersion: 1 })).toBe(false);
    expect(accepts({ ...resume, cancelRequestId: id, requestVersion: 0 })).toBe(false);
    expect(accepts({ ...resume, reassignStaleWait: true })).toBe(true);
    expect(accepts({ ...resume, reassignStaleWait: false })).toBe(false);
    expect(accepts({ ...resume, reassignStaleWait: true, cancelRequestId: id, requestVersion: 1 })).toBe(false);
    expect(accepts({ ...resume, reassignStaleWait: true, requestVersion: 1 })).toBe(false);
    const approval = {
      action: "decideProposal", proposalId: id, expectedVersion: 1, decision: "approve", reason: "checked",
    };
    expect(accepts(approval)).toBe(false);
    expect(accepts({ ...approval, digest: "a".repeat(64) })).toBe(true);
  });

  it("rejects extra private fields even for an otherwise valid empty board", () => {
    const board = {
      companyId: id, userId: "a", viewerRevision: "a".repeat(64), accessExpiresAt: null, roles: [],
      canBind: false, canPropose: false, members: [], agents: [], goals: [], issues: [],
      bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
    };
    expect(coordinationBoardSchema.safeParse(board).success).toBe(true);
    const option = { id, identifier: null, title: "Only for binding" };
    const options = { ...board, bindingIssues: [option], goals: [{ id, title: "Goal", status: "closed" }] };
    expect(coordinationBoardSchema.safeParse(options).success).toBe(true);
    expect(coordinationBoardSchema.safeParse({ ...options, goals: [{ id, title: "Goal" }] }).success).toBe(false);
    expect(coordinationBoardSchema.safeParse({ ...options, bindingIssues: [{ ...option, quoteLines: [] }] }).success)
      .toBe(false);
    for (const key of ["notes", "membershipGeneration", "sessionId", "pricing"]) {
      expect(coordinationBoardSchema.safeParse({ ...board, [key]: [] }).success).toBe(false);
    }
  });

  it("can project a cancelled request and conflict signal without disclosing the conflicting fact", () => {
    const request = {
      id, version: 3, createdAt: timestamp, issueId: id, cardVersion: 4, kind: "help", status: "cancelled",
      requesterUserId: "a", responderUserId: "b", lineId: "line", lineVersion: 1, hasPendingConflict: false,
      question: "question", answer: "answer", evidence, answeredAt: timestamp, verifiedAt: null, resumedAt: null,
      canCancel: false, actions: [],
    };
    expect(coordinationRequestSchema.safeParse(request).success).toBe(true);
    expect(coordinationRequestSchema.safeParse({ ...request, hasPendingConflict: undefined }).success).toBe(false);
    expect(coordinationRequestSchema.safeParse({ ...request, conflictFactId: id }).success).toBe(false);
  });
});
