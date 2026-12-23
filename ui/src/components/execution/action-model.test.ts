import { describe, expect, it } from "vitest";
import {
  executionCommandSchema,
  type ExecutionCard,
  type ExecutionEffect,
  type ExecutionPreview,
} from "@paperclipai/shared";
import { actionModel } from "./action-model";

const now = 100;
const expiresAt = new Date(now + 1000).toISOString();
const due = new Date(now).toISOString();
const task = { issueId: crypto.randomUUID(), expectedVersion: 4 };
const preview: ExecutionPreview = {
  purpose: "card_risk", recipient: "recipient", processingLocation: "location", provider: "provider", model: "model",
  rateVersion: 1, estimatedUnits: "1", maxUnits: "9007199254740993", reconciliationSeconds: 30,
  expiresAt, digest: "a".repeat(64),
  input: {
    status: "active", inputCount: 2, blockerCount: 0, pendingHelpCount: 0, followUpCount: 1,
    nextCheckin: "within_day", finalDeadline: "later",
  },
};
const grant: ExecutionEffect = {
  id: crypto.randomUUID(), version: 3, status: "requested", createdAt: new Date(0).toISOString(), expiresAt,
  preview: { ...preview, digest: "b".repeat(64) }, candidate: null, decision: null, settlement: "none",
  chargedUnits: null, reconcileBy: null, invocationId: null, receiptId: crypto.randomUUID(),
};
const target = { ...task, effectId: grant.id, effectVersion: grant.version };
const card: ExecutionCard = {
  ...task, companyId: crypto.randomUUID(), userId: crypto.randomUUID(), viewerRevision: "c".repeat(64),
  accessExpiresAt: null, preview, blockers: [], actions: ["authorize"], effect: null, remainingUnits: null,
};

describe("task risk suggestion controls", () => {
  it("binds only the new preview when a never-used authorization has ended", () => {
    for (const effect of [null, { ...grant, status: "cancelled" as const },
      { ...grant, status: "expired" as const, expiresAt: due }]) {
      const model = actionModel({ ...card, effect }, now);
      expect(model?.preview).toBe(preview);
      expect(model?.primary).toEqual({ action: "authorize", ...task, digest: preview.digest, expiresAt });
      expect(executionCommandSchema.parse(model?.primary)).toEqual(model?.primary);
      expect(model?.secondary).toBeNull();
    }
  });

  it("keeps a committed execution pending until the server confirms admission", () => {
    const view: ExecutionCard = { ...card, effect: { ...grant, status: "approved" },
      blockers: ["pending"], actions: ["cancel"] };
    expect(actionModel(view, now)).toMatchObject({
      admitting: true, primary: null, secondary: { action: "cancel", ...target },
    });
  });

  it.each(["requested", "approved"] as const)("uses the signed terms for %s and separates cancellation", status => {
    const action = status === "requested" ? "approve" : "execute";
    const view: ExecutionCard = { ...card, effect: { ...grant, status }, actions: [action, "cancel"] };
    const model = actionModel(view, now);
    expect(model?.preview).toBe(grant.preview);
    expect(model?.primary).toEqual({ action, ...target, digest: grant.preview.digest });
    expect(executionCommandSchema.parse(model?.primary)).toEqual(model?.primary);
    expect(model?.secondary).toEqual({ action: "cancel", ...target });
    expect(actionModel({ ...view, blockers: ["budget"] }, now)).toMatchObject({
      primary: null, secondary: model?.secondary,
    });
    expect(actionModel({ ...view, actions: [status === "requested" ? "execute" : "approve"] }, now))
      .toMatchObject({ primary: null, secondary: null });
  });

  it("rejects expired access, unsigned input, missing permission and elapsed preview or grant at the boundary", () => {
    expect(actionModel({ ...card, accessExpiresAt: due }, now)).toBeNull();
    const approved: ExecutionEffect = { ...grant, status: "approved" };
    const elapsed = { ...preview, expiresAt: due };
    const closed: ExecutionCard[] = [
      { ...card, preview: null }, { ...card, actions: [] }, { ...card, blockers: ["connection", "disabled"] },
      { ...card, preview: elapsed }, { ...card, actions: ["execute"], effect: { ...approved, expiresAt: due } },
      { ...card, actions: ["execute"], effect: { ...approved, preview: elapsed } },
    ];
    for (const view of closed) expect(actionModel(view, now)).toMatchObject({ primary: null, secondary: null });
  });

  it("invalidates confirmation when the viewer, authority, task, terms or effect changes", () => {
    const view: ExecutionCard = { ...card, actions: ["approve"], effect: grant };
    const key = actionModel(view, now)?.key;
    expect(actionModel({ ...view }, now + 1)?.key).toBe(key);
    for (const change of [
      { companyId: crypto.randomUUID() }, { userId: crypto.randomUUID() }, { viewerRevision: "d".repeat(64) },
      { issueId: crypto.randomUUID() }, { expectedVersion: 5 }, { effect: { ...grant, version: 4 } },
      { effect: { ...grant, preview } }, { effect: { ...grant, expiresAt: new Date(now + 5).toISOString() } },
    ]) expect(actionModel({ ...view, ...change }, now)?.key).not.toBe(key);
  });

  it("never offers a second request for an in-flight, unknown, consumed or released call", () => {
    for (const status of ["running", "unknown", "failed", "succeeded", "expired"] as const) {
      const effect: ExecutionEffect = { ...grant, status, invocationId: crypto.randomUUID(),
        settlement: status === "running" ? "held" : "released" };
      expect(actionModel({ ...card, effect, actions: ["authorize", "cancel", "execute", "review"] }, now))
        .toMatchObject({ primary: null, secondary: null, preview: null });
    }
  });

  it("allows only a projected, undecided candidate to be verified or returned, independently of billing", () => {
    const effect: ExecutionEffect = {
      ...grant, status: "succeeded", expiresAt: due, settlement: "settled", chargedUnits: "1",
      candidate: { risk: "medium", nextStep: "review_progress" },
    };
    const view: ExecutionCard = { ...card, preview: null, actions: ["review"], blockers: ["disabled"], effect };
    expect(actionModel(view, now)).toMatchObject({
      primary: { action: "review", ...target, decision: "verify" },
      secondary: { action: "review", ...target, decision: "return" },
    });
    for (const change of [{ actions: [] }, { effect: { ...effect, candidate: null } },
      { effect: { ...effect, decision: "return" as const } }]) {
      expect(actionModel({ ...view, ...change }, now)).toMatchObject({ primary: null, secondary: null });
    }
  });
});
