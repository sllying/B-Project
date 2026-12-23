import { describe, expect, it } from "vitest";
import { coordinationReviewAllowed, type CoordinationSpec } from "@paperclipai/shared";
import type { Member } from "../services/coordination/context.js";
import {
  canManageCard, canPropose, canReadCard, checkAcceptance, checkChange, checkCompletion, checkDelivery, checkInputVersions,
  checkPlanConflict, checkProposalWindow, checkResubmission, checkScope, checkSignature, checkSubmission,
  cumulativeSpend, dependencySatisfied,
  planDigest, projectHistory, proposalState,
} from "../services/coordination/plan-rules.js";

const now = new Date("2030-01-01T00:00:00Z");
const member: Member = { role: "owner", userId: "signer", generation: "current" };
const input = { lineId: "line", version: 3, evidence: { source: "input", version: "3" } };
const spec: CoordinationSpec = {
  ownerUserId: "lead", executorUserId: "executor", reviewerUserId: "reviewer", audienceUserIds: ["lead"],
  inputs: [input], agentId: null, bindingId: null, backupBindingId: null, output: "report", acceptance: "review",
  budgetCents: 500, nextCheckinAt: "2030-01-02T00:00:00Z", finalDeadlineAt: "2030-01-03T00:00:00Z",
};
const delivery = { result: "report", evidence: [{ source: "report", version: "1" }], spentCents: 400 };

describe("one human decision per frozen issue", () => {
  it("allows owner self-review only in an explicitly owner-signed personal scope", () => {
    const personal = {
      ...spec, ownerUserId: "signer", executorUserId: "signer", reviewerUserId: "signer", audienceUserIds: ["signer"],
    };
    expect(coordinationReviewAllowed(personal, "signer", null)).toBe(true);
    expect(coordinationReviewAllowed(personal, "other", null)).toBe(false);
    for (const patch of [
      { audienceUserIds: ["signer", "other"] }, { agentId: "agent" }, { bindingId: "main" },
      { backupBindingId: "backup" }, { ownerUserId: "other" },
    ]) expect(coordinationReviewAllowed({ ...personal, ...patch }, "signer", null)).toBe(false);
    const team = { ...spec, backupBindingId: "backup" };
    for (const backup of [null, team.reviewerUserId, team.executorUserId]) {
      expect(coordinationReviewAllowed(team, member.userId, backup)).toBe(false);
    }
    expect(coordinationReviewAllowed(team, member.userId, "alternate")).toBe(true);
  });

  it("keeps management independent of an expired executor grant but rejects former generations", () => {
    const card = {
      spec: { ...spec, ownerUserId: "signer", executorUserId: "signer", bindingId: "expired" },
      generations: { signer: "current", reviewer: "current" },
    };
    expect(canManageCard(card, member)).toBe(true);
    expect(canManageCard(card, { ...member, role: "operator" })).toBe(true);
    expect(canManageCard(card, { ...member, role: "viewer" })).toBe(false);
    expect(canManageCard(card, { ...member, generation: "rejoined" })).toBe(false);
    expect(canManageCard(card, { ...member, userId: "reviewer", role: "admin" })).toBe(false);
  });

  it("does not grant another owner or a demoted signer personal execution access", () => {
    const card = {
      spec: { ...spec, ownerUserId: "signer", executorUserId: "signer", reviewerUserId: "signer", audienceUserIds: ["signer"] },
      executorUserId: "signer", generations: { signer: "current" },
    };
    expect(canReadCard(card, member)).toBe(true);
    for (const manager of [{ ...member, userId: "other" }, { ...member, role: "operator" as const }]) {
      expect(canManageCard(card, manager)).toBe(true);
      expect(canReadCard(card, manager)).toBe(false);
    }
    expect(canReadCard(card, { ...member, generation: "next" })).toBe(false);
    expect(canReadCard({ ...card, executorUserId: "alternate" }, member)).toBe(false);
  });

  it("allows explicit owner cancellation while preserving every other conflict barrier", () => {
    const archive = { kind: "delete" as const, reason: "复核人已离职，撤销未完成工作并保留待核记录" };
    const lead = { ...member, role: "operator" as const };
    expect(() => checkPlanConflict(archive, lead, false, false)).not.toThrow();
    expect(() => checkPlanConflict(archive, member, true, true)).not.toThrow();
    for (const role of ["operator", "admin", "viewer"] as const) {
      expect(() => checkPlanConflict(archive, { ...member, role }, true, true)).toThrow();
    }
    for (const kind of ["create", "modify", "complete"] as const) {
      expect(() => checkPlanConflict({ ...archive, kind }, member, true, true)).toThrow();
      expect(() => checkPlanConflict({ ...archive, kind }, member, true, false)).toThrow();
    }
    expect(() => checkPlanConflict({ ...archive, reason: "收到" }, member, true, true)).toThrow();
  });

  it("rejects both stale conflict directions instead of widening a prior archive approval", () => {
    const archive = { kind: "delete" as const, reason: "项目撤销，保留原始记录" };
    const ordinary = { hasPendingConflict: false };
    const disputed = { hasPendingConflict: true };
    expect(planDigest({ ...archive, impact: ordinary })).not.toBe(planDigest({ ...archive, impact: disputed }));
    expect(() => checkPlanConflict(archive, member, true, ordinary.hasPendingConflict)).toThrow();
    expect(() => checkPlanConflict(archive, member, false, disputed.hasPendingConflict)).toThrow();
  });

  it("bounds the decision window by the original filing time, including the seven-day boundary", () => {
    const last = new Date(now.getTime() + 168 * 60 * 60 * 1000);
    const later = new Date(now.getTime() + 60_000);
    expect(() => checkProposalWindow(now, last, now)).not.toThrow();
    expect(() => checkProposalWindow(now, last, later)).not.toThrow();
    expect(() => checkProposalWindow(now, new Date(last.getTime() + 1), later)).toThrow();
    expect(() => checkProposalWindow(now, last, last)).toThrow();
    expect(() => checkProposalWindow(now, now, now)).toThrow();
    expect(() => checkProposalWindow(later, last, now)).toThrow();
    expect(() => checkProposalWindow(now, new Date(NaN), now)).toThrow();
  });

  it("distinguishes a return-only slot from a stale slot the next submission can reclaim", () => {
    const row = { status: "pending" as const, expiresAt: new Date(now.getTime() + 1) };
    const live = { current: true, signerCanWrite: true, blocksResubmission: true };
    const stale = { ...live, current: false };
    expect(proposalState(row, now, live)).toEqual({
      status: "pending", canDecide: true, canReturn: true, blocksResubmission: true,
    });
    expect(proposalState(row, now, stale)).toEqual({
      status: "superseded", canDecide: false, canReturn: true, blocksResubmission: true,
    });
    expect(proposalState(row, now, { ...stale, signerCanWrite: false })).toEqual({
      status: "superseded", canDecide: false, canReturn: false, blocksResubmission: true,
    });
    expect(proposalState(row, now, { ...stale, blocksResubmission: false })).toEqual({
      status: "superseded", canDecide: false, canReturn: true, blocksResubmission: false,
    });
    const closed = { canDecide: false, canReturn: false, blocksResubmission: false };
    expect(proposalState(row, now, { ...live, blocksResubmission: false, signerCanWrite: false }))
      .toEqual({ status: "superseded", ...closed });
    expect(proposalState(row, row.expiresAt, live)).toEqual({ status: "expired", ...closed });
    for (const status of ["superseded", "approved", "returned", "expired"] as const) {
      expect(proposalState({ ...row, status }, now, live)).toEqual({ status, ...closed });
    }
  });

  it("uses the current responsible person, never a union of native roles", () => {
    const issue = { responsibleUserId: "lead", assigneeUserId: "executor", createdByUserId: "creator" };
    const lead = { ...member, userId: "lead", role: "operator" as const };
    expect(canPropose(lead, issue)).toBe(true);
    expect(canPropose({ ...lead, role: "viewer" }, issue)).toBe(false);
    expect(canPropose({ ...lead, role: "admin", userId: "executor" }, issue)).toBe(false);
    expect(canPropose(lead, issue, { spec, generations: { lead: "former" } })).toBe(false);
    expect(canPropose(lead, issue, { spec, generations: { lead: "current" } })).toBe(true);
  });

  it("keeps the digest stable across jsonb ordering but binds the card, signer and evidence", () => {
    const scope = { company: "company", goal: "goal", issue: "a", signer: member, spec, expiresAt: now };
    const digest = planDigest(scope);
    expect(planDigest(Object.fromEntries(Object.entries(scope).reverse()))).toBe(digest);
    for (const patch of [
      { company: "other" }, { goal: "other" }, { issue: "b" }, { signer: { ...member, generation: "old" } },
      { spec: { ...spec, budgetCents: 501 } }, { spec: { ...spec, inputs: [{ ...input, version: 4 }] } },
      { spec: { ...spec, audienceUserIds: ["extra"] } }, { expiresAt: new Date(now.getTime() + 1) },
    ]) expect(planDigest({ ...scope, ...patch })).not.toBe(digest);
  });

  it("rejects a stale decision, altered digest, expiration, replay, demotion or rejoin", () => {
    const row = {
      approverUserId: member.userId, generations: { signer: member.generation }, status: "pending" as const,
      expiresAt: new Date(now.getTime() + 1), digest: planDigest(spec), version: 2,
    };
    const consent = { expectedVersion: 2, digest: row.digest };
    expect(() => checkSignature(member, row, consent, now)).not.toThrow();
    for (const patch of [{ userId: "other" }, { generation: "next" }, { role: "admin" as const }]) {
      expect(() => checkSignature({ ...member, ...patch }, row, consent, now)).toThrow();
    }
    expect(() => checkSignature(member, row, consent, row.expiresAt)).toThrow();
    expect(() => checkSignature(member, row, { ...consent, expectedVersion: 1 }, now)).toThrow();
    expect(() => checkSignature(member, row, { ...consent, digest: "wrong" }, now)).toThrow();
    expect(() => checkSignature(member, { ...row, status: "approved" }, consent, now)).toThrow();
  });

  it("prevents duplicate creation, goal swaps, scope injection and resurrection", () => {
    const create = { kind: "create" as const, expectedVersion: 0, goalId: "goal", spec };
    const existing = { version: 1, status: "completed" as const, goalId: "goal" };
    const archive = { kind: "delete" as const, expectedVersion: 1, goalId: "goal", spec: null };
    expect(() => checkChange(create)).not.toThrow();
    expect(() => checkChange(create, existing)).toThrow();
    expect(() => checkChange(archive, existing)).not.toThrow();
    expect(() => checkChange({ ...archive, spec }, existing)).toThrow();
    expect(() => checkChange({ ...archive, goalId: "other" }, existing)).toThrow();
    expect(() => checkChange(archive, { ...existing, status: "archived" })).toThrow();
    expect(() => checkChange({ ...archive, kind: "modify", spec }, existing)).toThrow();
  });

  it("requires a real amendment and current evidence without erasing reported spend", () => {
    const before = { spec, delivery, spentBaselineCents: 0 };
    const amended = { ...spec, output: "revised" };
    expect(() => checkScope(spec, now)).not.toThrow();
    expect(() => checkScope(spec, now, before)).toThrow();
    expect(() => checkScope(amended, now, before)).not.toThrow();
    expect(() => checkScope(amended, new Date(spec.nextCheckinAt), before)).toThrow();
    expect(() => checkScope({ ...amended, budgetCents: 399 }, now, before)).toThrow();
    expect(() => checkScope({
      ...amended, inputs: [{ ...input, evidence: { source: "replacement", version: "3" } }],
    }, now, before)).toThrow();
    expect(() => checkInputVersions(spec, null)).not.toThrow();
    expect(() => checkInputVersions(spec, new Map([["line", 3]]))).not.toThrow();
    expect(() => checkInputVersions(spec, new Map([["other", 3]]))).toThrow();
    expect(() => checkInputVersions(spec, new Map([["line", 4]]))).toThrow();
  });
});

describe("delivery and completion remain independent", () => {
  it("carries only the approved amount into a new scope and compares evidence only after a visible return", () => {
    const revised = { spec, spentBaselineCents: 400, delivery: null, decision: null };
    expect(checkSubmission(revised, delivery)).toEqual(delivery);
    expect(() => checkSubmission(revised, { ...delivery, spentCents: 399 })).toThrow();
    expect(() => checkScope({ ...spec, budgetCents: 399 }, now, revised)).toThrow();
    const returned = {
      ...revised, delivery: { ...delivery, spentCents: 450 },
      decision: { reviewerUserId: "reviewer", decidedAt: now.toISOString(), reason: "revise", decision: "return" as const },
    };
    expect(cumulativeSpend(returned)).toBe(450);
    expect(() => checkSubmission(returned, returned.delivery)).toThrow();
    expect(() => checkSubmission(returned, { ...delivery, result: "new" })).toThrow();
    expect(() => checkSubmission(returned, { ...returned.delivery, result: "new" })).not.toThrow();
    const next = { ...revised, spentBaselineCents: cumulativeSpend(returned) };
    expect(checkSubmission(next, returned.delivery)).toEqual(returned.delivery);
    expect(cumulativeSpend(next)).toBe(450);
  });

  it("requires both native done and a completed card before archival can satisfy a dependency", () => {
    const archived = { status: "archived" as const, completedAt: now };
    expect(dependencySatisfied(archived, "done")).toBe(true);
    expect(dependencySatisfied(archived, "in_progress")).toBe(false);
    expect(dependencySatisfied({ ...archived, completedAt: null }, "done")).toBe(false);
    expect(dependencySatisfied({ ...archived, status: "accepted" }, "done")).toBe(false);
    expect(dependencySatisfied({ ...archived, status: "completed" }, "done")).toBe(true);
  });

  it("filters prior audiences and generations without rewriting the first decision", () => {
    const first = {
      id: "first", companyId: "company", issueId: "issue", createdAt: now, cardVersion: 4, actorUserId: "reviewer",
      delivery, generations: { signer: "prior", lead: "same" },
      decision: { decision: "return" as const, reviewerUserId: "reviewer", reason: "revise", decidedAt: now.toISOString() },
    };
    const second = {
      ...first, id: "second", cardVersion: 7, generations: { signer: "current", lead: "same", added: "current" },
      decision: { ...first.decision, decision: "accept" as const, reason: "checked" },
    };
    const events = [first, second];
    expect(projectHistory([{ ...first, generations: { lead: "same" } }], member, first.decision)).toEqual({
      history: [], firstDecision: null,
    });
    expect(projectHistory([second], member, first.decision).firstDecision).toBeNull();
    for (const reader of [member, { ...member, userId: "added", role: "operator" as const }]) {
      const projection = projectHistory(events, reader, first.decision);
      expect(projection.firstDecision).toBeNull();
      expect(projection.history.map((item) => item.id)).toEqual(["second"]);
      expect(projection.history[0]).not.toHaveProperty("generations");
    }
    const lead = projectHistory(events, { role: "operator", userId: "lead", generation: "same" }, first.decision);
    expect(lead.firstDecision).toEqual(first.decision);
    expect(lead.history).toHaveLength(2);
  });

  it("rejects missing evidence, excess spend and duplicate or regressive resubmissions", () => {
    expect(() => checkDelivery(spec, { ...delivery, evidence: [] })).toThrow();
    expect(() => checkDelivery(spec, { ...delivery, spentCents: 501 })).toThrow();
    expect(() => checkResubmission(delivery, delivery)).toThrow();
    expect(() => checkResubmission(delivery, { ...delivery, result: "revised", spentCents: 399 })).toThrow();
    expect(() => checkResubmission(delivery, { ...delivery, result: "revised" })).not.toThrow();
  });

  it("requires acceptance of the same delivery by the named human", () => {
    const decision = { decision: "accept" as const, reason: "checked", reviewerUserId: "reviewer", decidedAt: now.toISOString() };
    const card = { spec, decision, delivery, status: "accepted" as const, wait: null, pausedFrom: null };
    expect(() => checkAcceptance(card)).not.toThrow();
    expect(() => checkAcceptance({ ...card, status: "submitted" })).toThrow();
    expect(() => checkAcceptance({ ...card, delivery: null })).toThrow();
    expect(() => checkAcceptance({ ...card, decision: null })).toThrow();
    expect(() => checkAcceptance({ ...card, decision: { ...decision, reviewerUserId: "signer" } })).toThrow();
    expect(() => checkAcceptance({ ...card, decision: { ...decision, decision: "return" } })).toThrow();
  });

  it("keeps native done, hidden blockers, open quotes and in-flight work separate", () => {
    const clear = { blockers: [], inFlight: false, quoteVersion: null, quoteFinalized: null };
    expect(() => checkCompletion("in_progress", clear, false)).not.toThrow();
    expect(() => checkCompletion("blocked", clear, false)).toThrow();
    expect(() => checkCompletion("done", clear, true)).toThrow();
    expect(() => checkCompletion("done", { ...clear, blockers: ["dependency"] }, false)).toThrow();
    expect(() => checkCompletion("done", { ...clear, inFlight: true }, false)).toThrow();
    expect(() => checkCompletion("done", { ...clear, quoteVersion: 2, quoteFinalized: false }, false)).toThrow();
    expect(() => checkCompletion("done", { ...clear, quoteVersion: 3, quoteFinalized: true }, false)).not.toThrow();
  });
});
