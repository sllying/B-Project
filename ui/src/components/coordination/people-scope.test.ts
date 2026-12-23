import { describe, expect, it } from "vitest";
import {
  coordinationBoardSchema, coordinationCardDetailSchema, coordinationCommandSchema,
  type CoordinationBinding, type CoordinationFact, type CoordinationNote,
} from "@paperclipai/shared";
import { factScope, proposeFact, reviewFact } from "./people-facts";
import { agentLabels, bindingIssueLabels, peopleCards, personalBindings, privateThreads, shareTargets } from "./people-scope";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const createdAt = new Date(0).toISOString();
const binding: CoordinationBinding = {
  id: id(1), agentId: id(2), userId: "a", version: 1, createdAt, position: "p", role: "use",
  issueId: id(3), expiresAt: new Date(100).toISOString(), revokedAt: null, canRevoke: false, grantedByUserId: "b",
};
const note: CoordinationNote = {
  id: id(4), bindingId: binding.id, agentId: binding.agentId, conversationId: id(5),
  version: 1, createdAt, content: "private text", remindAt: null,
};

describe("private notebook", () => {
  it("distinguishes real agents with the same displayed name", () => {
    const labels = agentLabels([{ id: id(1), name: "x" }, { id: id(2), name: "x" }]);
    expect(labels.get(id(1))).not.toBe(labels.get(id(2)));
  });
  it("only offers current personal use or primary bindings", () => {
    const primary = { ...binding, id: id(6), role: "primary" as const };
    expect(personalBindings([
      binding, primary, { ...binding, userId: "b" }, { ...binding, revokedAt: createdAt },
      { ...binding, role: "manage" }, { ...binding, role: "backup" }, { ...binding, agentId: null },
    ], "a", 99)).toEqual([binding, primary]);
    expect(personalBindings([binding], "a", 100)).toEqual([]);
  });

  it("separates personal, agent, delegation and conversation even if a thread id is reused", () => {
    const personal = { ...note, agentId: null, bindingId: null };
    const next = { ...note, conversationId: id(7) };
    const notes = [note, personal, next, { ...note, bindingId: id(8) }, { ...note, agentId: id(9) }];
    expect(privateThreads(notes, null).get(note.conversationId)).toEqual([personal]);
    const threads = privateThreads(notes, binding);
    expect(threads.get(note.conversationId)).toEqual([note]);
    expect(threads.get(next.conversationId)).toEqual([next]);
  });

  it("groups a large history in a single pass", () => {
    let reads = 0;
    const notes = Array.from({ length: 2000 }, (_, i) => ({
      ...note, get conversationId() {
        if (++reads > 4000) throw new Error("Repeated scan");
        return id(i % 1000);
      },
    }));
    expect(privateThreads(notes, binding).size).toBe(1000);
  });
});

const board = coordinationBoardSchema.parse({
  companyId: id(10), userId: "a", viewerRevision: "a".repeat(64), accessExpiresAt: null,
  roles: ["employee"], canBind: false, canPropose: false, members: ["a", "b", "c", "d"].map(userId =>
    ({ userId, name: userId, canApprove: false })),
  issues: [{
    id: id(3), identifier: null, title: "", goalId: null, quoteFinalized: false,
    quoteLines: [{ id: id(11), lineNo: 1, version: 2 }],
  }],
  agents: [], goals: [], bindings: [], bindingIssues: [], cards: [], proposals: [], todo: [], waiting: [],
});
const detail = coordinationCardDetailSchema.parse({
  id: id(12), createdAt, issueId: id(3), goalId: id(13), version: 3, actions: ["proposeFact"], status: "active",
  ownerUserId: "b", reviewerUserId: "c", executorUserId: "a", claimedAt: null, lastProgressAt: null,
  nextCheckinAt: createdAt, finalDeadlineAt: createdAt, accessExpiresAt: null,
  managementOnly: false, hasPendingConflict: false, spentBaselineCents: 0,
  spec: {
    ownerUserId: "b", reviewerUserId: "c", executorUserId: "a", bindingId: null, backupBindingId: null, agentId: null,
    inputs: [{ lineId: id(11), version: 2, evidence: { source: "s", version: "v" } }],
    output: "o", acceptance: "a", audienceUserIds: ["b"], nextCheckinAt: createdAt, finalDeadlineAt: createdAt, budgetCents: 0,
  },
  delivery: null, firstDecision: null, decision: null, history: [], wait: null, takeover: null, pausedFrom: null,
  followUps: [], requests: [], facts: [], proposals: [], blockers: [],
});
const input = {
  issueId: detail.issueId, expectedVersion: 3, lineId: id(11), lineVersion: 2, fact: "summary", audienceUserIds: ["c"],
};

describe("binding management", () => {
  it("only offers authorized issue titles, without opening cards for management-only access", () => {
    const option = { id: id(17), identifier: "T-1", title: "title" };
    const management = { ...detail, managementOnly: true, issueId: option.id };
    const admin = { ...board, canBind: true, bindingIssues: [option], cards: [management, detail] };
    expect([...bindingIssueLabels(admin)]).toEqual([[option.id, "T-1 · title"]]);
    expect(bindingIssueLabels({ ...admin, canBind: false }).size).toBe(0);
    expect(peopleCards(admin.cards)).toEqual([detail]);
    expect(shareTargets(admin.cards, null)).toEqual([detail]);
    const restricted = factScope(admin, management);
    expect(restricted.recipients).toEqual([]);
    expect(restricted.lines.size).toBe(0);
    expect(typeof proposeFact(note, management, restricted, { ...input, issueId: option.id })).toBe("string");
    const bindingOnly = { ...management, managementOnly: false };
    expect(factScope(admin, bindingOnly).recipients).toEqual([]);
  });
});

describe("fact sharing", () => {
  const scope = factScope(board, detail);
  const backup: CoordinationBinding = { ...binding, id: id(15), userId: "d", role: "backup" };
  const assigned = { ...detail, spec: {
    ...detail.spec, bindingId: binding.id, agentId: binding.agentId, backupBindingId: backup.id,
  } };
  const transferred = { ...assigned, executorUserId: "d" };
  const roster = { ...board, bindings: [binding, backup] };
  it("adds only the authorized backup before handoff and retains the original primary afterwards", () => {
    const before = factScope(roster, assigned, 99);
    expect(before.recipients.map(m => m.userId)).toEqual(["b", "c", "d"]);
    expect(typeof proposeFact(note, assigned, before, { ...input, audienceUserIds: ["c", "d"] })).toBe("object");
    const after = factScope({ ...roster, userId: "d" }, transferred, 99);
    expect(after.recipients.map(m => m.userId)).toEqual(["a", "b", "c"]);
    const manual = { ...transferred, spec: { ...detail.spec, backupBindingId: backup.id } };
    const human = { ...board, userId: "d", bindings: [{ ...backup, agentId: null, issueId: null }] };
    expect(factScope(human, manual, 99).recipients.map(m => m.userId)).toEqual(["a", "b", "c"]);
  });
  it("does not infer backup access from an unrelated binding, stale assignment or missing member", () => {
    for (const change of [
      { id: id(16) }, { revokedAt: createdAt }, { agentId: id(16) }, { issueId: id(16) },
      { expiresAt: new Date(99).toISOString() }, { role: "assist" as const }, { position: "another" },
    ]) {
      const current = { ...board, bindings: [binding, { ...backup, ...change }] };
      for (const card of [assigned, transferred]) {
        const restricted = factScope(current, card, 99);
        expect(restricted.recipients.map(m => m.userId)).toEqual(["b", "c"]);
        expect(typeof proposeFact(note, card, restricted, { ...input, audienceUserIds: ["c", "d"] })).toBe("string");
      }
    }
    const missing = { ...roster, members: board.members.filter(m => m.userId !== "d") };
    expect(factScope(missing, assigned, 99).recipients.map(m => m.userId)).toEqual(["b", "c"]);
  });
  it("requires the original binding after handoff even if its holder is also listed in the audience", () => {
    const card = { ...transferred, spec: { ...assigned.spec, audienceUserIds: ["a"] } };
    for (const change of [
      { id: id(16) }, { userId: "b" }, { revokedAt: createdAt }, { issueId: id(16) },
      { agentId: null }, { role: "manage" as const }, { expiresAt: new Date(99).toISOString() },
    ]) {
      const current = { ...board, userId: "d", bindings: [{ ...binding, ...change }, backup] };
      expect(factScope(current, card, 99).recipients.map(m => m.userId)).toEqual(["b", "c"]);
    }
  });
  it("keeps an independent audience grant but rechecks the new executor's backup at the expiry boundary", () => {
    const spec = { ...assigned.spec, audienceUserIds: ["d"] };
    expect(factScope(roster, { ...assigned, spec }, 100).recipients.map(m => m.userId)).toEqual(["b", "c", "d"]);
    expect(factScope(roster, { ...transferred, spec }, 100).recipients.map(m => m.userId)).toEqual(["b", "c"]);
    const primary = { ...binding, issueId: null, role: "primary" as const };
    const current = { ...board, userId: "d", bindings: [primary, backup] };
    expect(factScope(current, transferred, 99).recipients.map(m => m.userId)).toEqual(["a", "b", "c"]);
  });
  it("intersects an issue-scoped delegation with the server's allowed actions", () => {
    const other = { ...detail, issueId: id(14) };
    const cards = [detail, other, { ...detail, actions: [] }];
    expect(shareTargets(cards, binding)).toEqual([detail]);
    expect(shareTargets(cards, null)).toEqual([detail, other]);
  });
  it("shares only the typed summary and scoped references", () => {
    const result = proposeFact(note, detail, scope, input);
    expect(coordinationCommandSchema.parse(result)).toEqual({
      ...input, action: "proposeFact", noteId: note.id, conversationId: note.conversationId,
    });
  });
  it("rejects copied notes, stale targets and audiences outside the approved card", () => {
    for (const change of [
      { fact: "Private   text!" }, { fact: "note: Ｐri-vate text" }, { issueId: id(14) },
      { expectedVersion: 2 }, { lineVersion: 1 }, { lineId: id(14) },
      { audienceUserIds: ["b"] }, { audienceUserIds: ["c", "d"] },
    ]) expect(typeof proposeFact(note, detail, scope, { ...input, ...change })).toBe("string");
    expect(typeof proposeFact(note, { ...detail, actions: [] }, scope, input)).toBe("string");
  });
  it("allows a quantity inside a new summary without forwarding a numbers-only note", () => {
    const numeric = { ...note, content: "１２３４５６７８" };
    expect(typeof proposeFact(numeric, detail, scope, { ...input, fact: "12345678" })).toBe("string");
    expect(typeof proposeFact(numeric, detail, scope, { ...input, fact: "复查数量 12345678" })).toBe("object");
  });
  it("requires the owner to check the reviewer's own proposal and rechecks linked quote versions", () => {
    expect(factScope({ ...board, userId: "c" }, detail).reviewer).toBe("b");
    const changed = factScope({ ...board, issues: [{
      ...board.issues[0], quoteLines: [{ id: id(11), lineNo: 1, version: 3 }],
    }] }, detail);
    expect(typeof proposeFact(note, detail, changed, input)).toBe("string");
  });
});

describe("late fact review", () => {
  const reviewer = { ...board, userId: "c" };
  const scope = factScope(reviewer, detail);
  const fact: CoordinationFact = {
    id: id(18), createdAt, version: 5, issueId: detail.issueId, cardVersion: 1,
    lineId: input.lineId, lineVersion: 2, fact: "summary", authorUserId: "a", audienceUserIds: ["c"],
    status: "pending", reviewedByUserId: null, reviewedAt: null, reason: null, canReview: true, canReturn: false,
  };
  it("uses the current task version and original fact version without requiring a matching old task version", () => {
    const review = reviewFact(detail, fact, scope);
    expect(review?.canVerify).toBe(true);
    expect(coordinationCommandSchema.parse(review?.command("verify", "依据已核对"))).toEqual({
      action: "reviewFact", issueId: detail.issueId, expectedVersion: detail.version,
      factId: fact.id, factVersion: fact.version, decision: "verify", reason: "依据已核对",
    });
  });
  it("only allows return if verification rights, the plan input or the P1 line are stale", () => {
    const staleQuote = factScope({ ...reviewer, issues: [{ ...board.issues[0], quoteLines: [] }] }, detail);
    for (const review of [
      reviewFact(detail, { ...fact, canReview: false, canReturn: true }, scope),
      reviewFact(detail, { ...fact, lineVersion: 1 }, scope),
      reviewFact(detail, fact, staleQuote),
    ]) {
      expect(review?.canVerify).toBe(false);
      expect(typeof review?.command("verify", "依据已核对")).toBe("string");
      expect(typeof review?.command("return", "需更新依据")).toBe("object");
    }
  });
  it("rejects self-review and requires current, explicit review or return permission", () => {
    for (const change of [
      { authorUserId: "c" }, { audienceUserIds: ["b"] }, { status: "returned" as const },
      { canReview: false, canReturn: false }, { issueId: id(19) },
    ]) expect(reviewFact(detail, { ...fact, ...change }, scope)).toBeNull();
    expect(reviewFact({ ...detail, managementOnly: true }, fact, scope)).toBeNull();
  });
});
