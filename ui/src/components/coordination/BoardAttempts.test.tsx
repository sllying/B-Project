import { describe, expect, it, vi } from "vitest";
import { coordinationCommandSchema, type CoordinationBoard, type CoordinationCommand } from "@paperclipai/shared";
import { BoardAttempts, uncertainWrite } from "./BoardAttempts";
import { boardReason } from "./BoardReason";

function board(): CoordinationBoard {
  return {
    companyId: crypto.randomUUID(), userId: crypto.randomUUID(), viewerRevision: "a".repeat(64),
    accessExpiresAt: null, roles: ["employee"], canBind: false, canPropose: true, members: [], agents: [],
    goals: [], issues: [], bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
  };
}

function note(): Extract<CoordinationCommand, { action: "addNote" }> {
  return {
    action: "addNote", conversationId: crypto.randomUUID(), content: "仅限本人",
    agentId: null, bindingId: null, remindAt: null, expectedVersion: 0,
  };
}

describe("coordination write recovery", () => {
  it.each([429, 425])("keeps the original request through 504, %i and confirmation", async status => {
    const attempts = new BoardAttempts({});
    const onConfirmed = vi.fn();
    const { attempt } = await attempts.prepare(board(), note(), onConfirmed);
    const sent: string[] = [];
    let current = attempt;
    for (const code of [504, status]) {
      expect(attempts.start(current, current !== attempt)).toBe(true);
      sent.push(current.key);
      expect(uncertainWrite(code, false)).toBe(true);
      attempts.uncertain(current);
      expect(onConfirmed).not.toHaveBeenCalled();
      current = attempts.list()[0];
      expect(current.input).toBe(attempt.input);
    }
    expect(attempts.start(current, true)).toBe(true);
    sent.push(current.key);
    attempts.settle(current, "confirmed");
    expect(sent).toEqual([attempt.key, attempt.key, attempt.key]);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(attempts.list()).toEqual([]);
    expect(attempts.start(current, true)).toBe(false);
  });

  it("allows unrelated work, refuses automatic replay and confirms only the original form", async () => {
    const attempts = new BoardAttempts({});
    const viewer = board();
    const original = vi.fn();
    const changed = vi.fn();
    const first = note();
    const { attempt: a } = await attempts.prepare(viewer, first, original);
    expect(attempts.start(a, false)).toBe(true);
    attempts.uncertain(a);
    const b = await attempts.prepare(viewer, { ...first, content: "另一条" }, changed);
    expect(b.needsConfirmation).toBe(false);
    expect(b.attempt.key).not.toBe(a.key);
    expect(attempts.start(b.attempt, false)).toBe(true);
    attempts.uncertain(b.attempt);
    const normalized = coordinationCommandSchema.parse({ ...first, content: "  仅限本人  " });
    const retry = await attempts.prepare(viewer, normalized, changed);
    expect(retry.needsConfirmation).toBe(true);
    expect(attempts.start(retry.attempt, false)).toBe(false);
    expect(attempts.start(retry.attempt, true)).toBe(true);
    attempts.settle(retry.attempt, "confirmed");
    expect(original).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    expect(attempts.list().map(a => a.key)).toEqual([b.attempt.key]);
  });

  it("requires a successful read and an explicit choice to abandon, then retains only the original guard", async () => {
    const app = {};
    const attempts = new BoardAttempts(app);
    const viewer = board();
    const input = note();
    const confirmed = vi.fn();
    const { attempt } = await attempts.prepare(viewer, input, confirmed);
    attempts.start(attempt, false);
    attempts.uncertain(attempt);
    const before = attempts.list()[0];
    expect(attempts.abandon(before)).toBe(false);
    attempts.checked(before);
    const checked = attempts.list()[0];
    expect(attempts.abandon(checked)).toBe(true);
    expect(attempts.list()).toEqual([]);
    expect(confirmed).not.toHaveBeenCalled();
    expect(attempts.start(checked, true)).toBe(false);
    const reopened = new BoardAttempts(app);
    const same = await reopened.prepare(viewer, input);
    expect(same.needsConfirmation).toBe(true);
    expect(same.attempt.key).toBe(attempt.key);
    expect(same.attempt.onConfirmed).toBeUndefined();
    expect(reopened.start(same.attempt, false)).toBe(false);
    for (const key of ["companyId", "userId", "viewerRevision"] as const) {
      const other = await new BoardAttempts(app).prepare({ ...viewer, [key]: crypto.randomUUID() }, input);
      expect(other.needsConfirmation).toBe(false);
      expect(other.attempt.key).not.toBe(attempt.key);
    }
  });

  it("keeps an independent notebook and original card callback until that particular card is lost", async () => {
    const attempts = new BoardAttempts({});
    const viewer = board();
    const id = crypto.randomUUID();
    const otherId = crypto.randomUUID();
    viewer.issues = [id, otherId].map(issueId => ({
      id: issueId, title: "工单", identifier: null, goalId: null, quoteFinalized: null, quoteLines: null,
    }));
    const saved = vi.fn();
    const proposal = await attempts.prepare(viewer, {
      action: "propose", kind: "complete", issueId: id, goalId: crypto.randomUUID(),
      expectedVersion: 4, approverUserId: viewer.userId, reason: "核对成果", spec: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, saved);
    const notebook = await attempts.prepare(viewer, note());
    for (const { attempt } of [proposal, notebook]) {
      attempts.start(attempt, false);
      attempts.uncertain(attempt);
    }
    const before = attempts.list();
    attempts.prune({ ...viewer, issues: [viewer.issues[0]] });
    expect(attempts.list()[0]).toBe(before[0]);
    expect(attempts.list()[1]).toBe(before[1]);
    attempts.prune({ ...viewer, issues: [] });
    expect(attempts.list()).toEqual([before[1]]);
    expect(attempts.start(before[0], true)).toBe(false);
    expect(saved).not.toHaveBeenCalled();
  });

  it("protects a late response and drops a revoked body without freeing the original key", async () => {
    const attempts = new BoardAttempts({});
    const viewer = board();
    const input = note();
    const { attempt } = await attempts.prepare(viewer, input);
    attempts.start(attempt, false);
    attempts.clear();
    const restored = await attempts.prepare(viewer, input);
    expect(restored.needsConfirmation).toBe(true);
    expect(restored.attempt.key).toBe(attempt.key);
    attempts.prune({ ...viewer, roles: [] });
    expect(attempts.list()).toEqual([]);
    expect(attempts.start(restored.attempt, true)).toBe(false);
    expect((await attempts.prepare(viewer, input)).attempt.key).toBe(attempt.key);
  });

  it("preserves a prior uncertain key on replay rejection, but permits correcting an initial validation failure", async () => {
    const attempts = new BoardAttempts({});
    const viewer = board();
    const input = note();
    const { attempt } = await attempts.prepare(viewer, input);
    attempts.start(attempt, false);
    attempts.settle(attempt, "rejected");
    const next = await attempts.prepare(viewer, input);
    expect(next.needsConfirmation).toBe(false);
    attempts.start(next.attempt, false);
    attempts.uncertain(next.attempt);
    const retry = attempts.list()[0];
    attempts.start(retry, true);
    attempts.settle(retry, "replayRejected");
    expect((await attempts.prepare(viewer, input)).attempt.key).toBe(retry.key);
  });

  it("keeps network, timeout, gateway and temporary service responses uncertain", () => {
    for (const status of [0, 408, 425, 429, 500, 503, 504, 599]) expect(uncertainWrite(status, false)).toBe(true);
    expect(uncertainWrite(409, true)).toBe(true);
    for (const status of [400, 403, 404, 409, 412, 422]) expect(uncertainWrite(status, false)).toBe(false);
  });

  it.each([
    [409, "仅可将暂停中的普通等待移交给现执行人核对"],
    [409, "当前仍有协作请求，不能移交普通等待"],
    [409, "原等待责任人仍有权限，请直接恢复等待"],
    [409, "原等待责任人已无权限，请确认移交给现执行人核对"],
    [409, "该公司创建智能体需要先审批，无法直接创建岗位替身"],
    [409, "仍有待核的迟到答复，请先完成复核"],
    [409, "待核冲突与确认内容不一致，请刷新核对后重新申请归档"],
    [409, "申请依据已失效，请重新发起"],
    [422, "授权期限须在提议发出后 7 天内"],
  ] as const)("limits %i recovery guidance to the complete reason %s", (status, reason) => {
    const other = status === 409 ? 422 : 409;
    expect(boardReason(status, reason)).toBe(reason + "。");
    expect(boardReason(other, reason)).toBe(boardReason(other, null));
    expect(boardReason(status, reason + "（成员信息）")).toBe(boardReason(status, null));
  });

  it("shows only fixed errors with the matching status", () => {
    const reason = "申报用量超出本卡预算，请先申请修改";
    expect(boardReason(409, reason)).toBe(reason + "。");
    expect(boardReason(422, reason)).not.toContain(reason);
    expect(boardReason(422, "交付证据重复")).toBe("交付证据重复。");
    for (const code of [null, reason + "私人笔记", "未公开的正文", "<html>proxy</html>"]) {
      expect(boardReason(409, code)).toBe(boardReason(409, null));
      expect(boardReason(422, code)).toBe(boardReason(422, null));
    }
  });
});
