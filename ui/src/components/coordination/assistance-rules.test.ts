import { describe, expect, it } from "vitest";
import {
  activeBackup, checkinTime, eligibleTransfer, followUpHistory, followUpTargets, isOpenRequest, participantsFor,
  recoveryFor, requestActionsFor, resumeCommand, reusedEvidence, substantive,
} from "./assistance-rules";

describe("人工协作", () => {
  const task = {
    executorUserId: "executor", ownerUserId: "owner", reviewerUserId: "reviewer", version: 3,
    status: "waiting", wait: null, requests: [],
  } as const;
  const help = {
    kind: "help", status: "pending", cardVersion: 3, requesterUserId: "executor", responderUserId: "assistant",
  } as const;
  const request = {
    ...help, issueId: "task", id: "request", version: 5, canCancel: true, hasPendingConflict: false, evidence: null,
  };
  const paused: Parameters<typeof recoveryFor>[0] = {
    ...task, issueId: "task", status: "paused", managementOnly: false, actions: ["resume"], requests: [request],
    pausedFrom: "waiting", delivery: null, spec: { inputs: [] },
    takeover: {
      lastCheckpoint: "核对明细", remaining: "补原件", unknown: "待查回执",
      evidence: [{ source: "接管记录", version: "v1" }],
    },
  };
  const card = {
    ...task, issueId: "task", managementOnly: false, actions: [], hasPendingConflict: true,
    spec: { executorUserId: task.executorUserId, backupBindingId: "binding" },
  };

  it("备岗须为当前计划指定的有效同任务绑定", () => {
    const binding = {
      id: "backup", issueId: "task", userId: "receiver", role: "backup", position: "backup", agentId: null,
      version: 1, revokedAt: null, expiresAt: "2026-01-02T00:00:00Z", createdAt: "2026-01-01T00:00:00Z",
      canRevoke: false, grantedByUserId: "owner",
    } as const;
    const card = { issueId: "task", spec: { backupBindingId: binding.id, agentId: null, executorUserId: "executor" } };
    const end = Date.parse(binding.expiresAt);
    expect(activeBackup({ bindings: [binding] }, card, end - 1)).toBe(binding);
    expect(activeBackup({ bindings: [binding] }, card, end)).toBeUndefined();
    expect(activeBackup({ bindings: [{ ...binding, revokedAt: binding.createdAt }] }, card, end - 1)).toBeUndefined();
    expect(activeBackup({ bindings: [binding] }, { ...card, issueId: "other" }, end - 1)).toBeUndefined();
  });

  it("候选人只来自任务与公司有效成员的交集，按目录规模线性筛选", () => {
    let reads = 0;
    const members = Array.from({ length: 1_000 }, (_, i) => ({
      name: String(i), canApprove: false,
      get userId() {
        if (++reads > 1_000) throw new Error("重复扫描成员目录");
        return String(i);
      },
    }));
    const audienceUserIds = Array.from({ length: 500 }, (_, i) => String(i * 2));
    const choices = participantsFor({ members }, { ...task, spec: { audienceUserIds } });
    expect(choices.map(person => person.name)).toEqual(audienceUserIds);
  });

  it("只对当前求助的实际办理人追办，转交待接收期间原执行人仍负责", () => {
    const first = (request: Parameters<typeof followUpTargets>[0]["requests"][number]) =>
      followUpTargets({ ...task, requests: [request] })[0].recipientUserId;
    expect(first(help)).toBe("assistant");
    expect(first({ ...help, status: "answered" })).toBe("executor");
    expect(first({ ...help, status: "verified" })).toBe("executor");
    expect(first({ ...help, kind: "transfer" })).toBe("executor");
    expect(first({ ...help, status: "cancelled" })).toBe("executor");
    expect(first({ ...help, cardVersion: 2 })).toBe("executor");
    expect(followUpTargets({ ...task, requests: [], wait: { responsibleUserId: "dependency" } })[0])
      .toEqual({ level: "primary", recipientUserId: "dependency" });
  });

  it("个人卡、验收人、本人和已接棒的执行人不能再次转交", () => {
    expect(eligibleTransfer(card, "backup")).toBe(true);
    expect(eligibleTransfer(card, task.reviewerUserId)).toBe(false);
    expect(eligibleTransfer(card, task.executorUserId)).toBe(false);
    expect(eligibleTransfer({ ...card, reviewerUserId: task.executorUserId }, "backup")).toBe(false);
    expect(eligibleTransfer({ ...card, executorUserId: "backup" }, "other")).toBe(false);
    expect(eligibleTransfer({ ...card, spec: { ...card.spec, backupBindingId: null } }, "backup")).toBe(false);
  });

  it("迟到答复只阻断本请求的核实和恢复，独立请求按自身授权办理", () => {
    for (const [status, action] of [["answered", "verify"], ["verified", "resumeHelp"]] as const) {
      const current = { ...request, status, canCancel: false, actions: [action] };
      expect(requestActionsFor(card, current, false)).toEqual([action]);
      expect(requestActionsFor(card, { ...current, hasPendingConflict: true }, false)).toEqual([]);
      expect(requestActionsFor(card, { ...current, actions: [] }, false)).toEqual([]);
      expect(requestActionsFor(card, current, true)).toEqual([]);
      expect(requestActionsFor({ ...card, managementOnly: true }, current, false)).toEqual([]);
      expect(requestActionsFor({ ...card, status: "paused" }, current, false)).toEqual([]);
    }
  });

  it("到期或接棒者兼任验收人时仅保留获准的拒绝操作", () => {
    const active = { ...card, status: "active" as const };
    const incoming: Parameters<typeof requestActionsFor>[1] = {
      ...request, actions: ["acceptTransfer", "declineTransfer"],
    };
    expect(requestActionsFor(active, incoming, false)).toEqual(incoming.actions);
    expect(requestActionsFor(active, incoming, true)).toEqual(["declineTransfer"]);
    expect(requestActionsFor(active, { ...incoming, responderUserId: task.reviewerUserId }, false))
      .toEqual(["declineTransfer"]);
    expect(requestActionsFor(active, { ...incoming, actions: ["acceptTransfer"] }, true)).toEqual([]);
  });

  it("中止依赖暂停、当前负责人、恢复授权和失效请求的双版本，无需原答复人仍在岗", () => {
    for (const kind of ["help", "transfer"] as const) {
      expect(recoveryFor({ ...paused, requests: [{ ...request, kind }] }, "owner"))
        .toEqual({ kind, cancelRequestId: request.id, requestVersion: request.version });
    }
    expect(recoveryFor(paused, "executor")).toBeNull();
    expect(recoveryFor({ ...paused, actions: [] }, "owner")).toBeNull();
    expect(recoveryFor({ ...paused, managementOnly: true }, "owner")).toBeNull();
    expect(recoveryFor({ ...paused, status: "waiting" }, "owner")).toBeNull();
    expect(recoveryFor({ ...paused, version: 4 }, "owner")).toBeNull();
    expect(recoveryFor({ ...paused, issueId: "other" }, "owner")).toBeNull();
    expect(isOpenRequest({ status: "cancelled" })).toBe(false);
  });

  it("普通恢复不带中止参数，未核迟到答复不能中止", () => {
    const conflict = { ...request, hasPendingConflict: true };
    expect(recoveryFor({ ...paused, requests: [{ ...request, canCancel: false }] }, "owner"))
      .toEqual({ kind: "resume" });
    expect(recoveryFor({ ...paused, requests: [{ ...conflict, canCancel: false }] }, "owner"))
      .toEqual({ kind: "resume" });
    expect(recoveryFor({ ...paused, requests: [conflict] }, "owner")).toBeNull();
    expect(recoveryFor({ ...paused, requests: [{ ...request, status: "cancelled" }] }, "owner")).toBeNull();
  });

  describe("接管时移交普通等待的核对责任", () => {
    const wait = {
      responsibleUserId: "dependency", dependency: "等待原件", evidence: { source: "原件", version: "v1" },
      nextCheckinAt: "2026-01-02T00:00:00Z", finalDeadlineAt: "2026-01-03T00:00:00Z",
    };
    const waiting = { ...paused, wait, requests: [] };
    const proof = { source: "核对记录", version: "v2" };
    const normal = { action: "resume", issueId: waiting.issueId, expectedVersion: waiting.version, evidence: proof };
    const reassign = new Set(["reassignStaleWait"]);

    it("默认只恢复等待，明确选择才发送 true，不提交自选接收人或解除等待", () => {
      expect(recoveryFor(waiting, "owner")?.kind).toBe("wait");
      expect(resumeCommand(waiting, "owner", proof, new Set())).toStrictEqual(normal);
      expect(resumeCommand(waiting, "owner", proof, reassign)).toStrictEqual({ ...normal, reassignStaleWait: true });
      const history = { ...request, status: "cancelled" as const, canCancel: false };
      expect(resumeCommand({ ...waiting, requests: [history] }, "owner", proof, reassign))
        .toStrictEqual({ ...normal, reassignStaleWait: true });
    });

    it("仅暂停前为普通等待的现任负责人且具备恢复权限可选移交，不能沿用旧凭据", () => {
      expect(typeof resumeCommand(waiting, "executor", proof, reassign)).toBe("string");
      for (const change of [
        { actions: [] }, { managementOnly: true }, { status: "waiting" }, { pausedFrom: "active" },
        { wait: null }, { takeover: null }, { executorUserId: wait.responsibleUserId },
      ] satisfies Partial<Parameters<typeof recoveryFor>[0]>[]) {
        expect(typeof resumeCommand({ ...waiting, ...change }, "owner", proof, reassign)).toBe("string");
      }
      for (const evidence of [wait.evidence, { source: "接管记录", version: "v1" }, { ...proof, source: "收到" }]) {
        expect(typeof resumeCommand(waiting, "owner", evidence, reassign)).toBe("string");
      }
    });

    it("不可借移交跳过求助或转交，也不能把中止和移交一起提交", () => {
      for (const kind of ["help", "transfer"] as const) {
        for (const status of ["pending", "answered", "verified"] as const) {
          const current = { ...request, kind, status, canCancel: false };
          expect(typeof resumeCommand({ ...waiting, requests: [current] }, "owner", proof, reassign)).toBe("string");
        }
      }
      const mixed = new Set(["reassignStaleWait", "cancelRequest"]);
      expect(typeof resumeCommand(waiting, "owner", proof, mixed)).toBe("string");
      expect(typeof resumeCommand(paused, "owner", proof, mixed)).toBe("string");
      expect(resumeCommand(paused, "owner", proof, new Set(["cancelRequest"]))).toStrictEqual({
        ...normal, cancelRequestId: request.id, requestVersion: request.version,
      });
    });
  });

  it("提交后只能找验收人，接管期间和完成后不能追办", () => {
    expect(followUpTargets({ ...task, status: "submitted", requests: [help] }, "backup"))
      .toEqual([{ level: "reviewer", recipientUserId: "reviewer" }]);
    for (const status of ["paused", "accepted", "completed", "archived"] as const) {
      expect(followUpTargets({ ...task, status, requests: [] }, "backup")).toEqual([]);
    }
  });

  it("接棒后只保留一个实际追办对象，不因多个身份重复列出同一人", () => {
    const active = { ...task, status: "active" as const, requests: [] };
    expect(followUpTargets(active, task.executorUserId)).toEqual([
      { level: "primary", recipientUserId: task.executorUserId },
      { level: "owner", recipientUserId: task.ownerUserId },
    ]);
    expect(followUpTargets({ ...active, ownerUserId: task.executorUserId })).toEqual([
      { level: "primary", recipientUserId: task.executorUserId },
    ]);
    const targets = followUpTargets({ ...task, requests: [help] }, help.responderUserId);
    expect(targets.filter(item => item.recipientUserId === help.responderUserId)).toHaveLength(1);
  });

  it("同一检查点按实际接收人和事由去重，切换层级不能绕过", () => {
    const target = { level: "owner", recipientUserId: "owner" } as const;
    const entries = [{ ...target, checkpointVersion: 3, purpose: "核对数量", createdAt: "2026-01-01T10:00:00Z" }];
    const duplicate = followUpHistory(entries, 3);
    expect(duplicate(target, "核对 数量")).toBe(true);
    expect(followUpHistory(entries, 4)(target, "核对数量")).toBe(false);
    expect(duplicate({ ...target, level: "primary" }, "核对数量")).toBe(true);
    expect(duplicate({ ...target, recipientUserId: "other" }, "核对数量")).toBe(false);
    expect(duplicate(target, "核对型号")).toBe(false);
  });

  it("回执、重复确认和未变更的凭据不构成新增进展", () => {
    for (const ack of ["收到", "已收到！ 收到。", "好\u200b的，收到", "ＯＫ 👍", "已收到，谢谢"]) {
      expect(substantive(ack)).toBe(false);
    }
    expect(substantive("核对原件第 2 页")).toBe(true);
    const evidence = { source: "原件 A", version: "v2" };
    expect(reusedEvidence(evidence, { source: "原件ａ", version: "V２" })).toBe(true);
    expect(reusedEvidence(evidence, { ...evidence, version: "v3" })).toBe(false);
  });

  it("等待只能提前复查或沿用获准时间，不能推迟", () => {
    const limit = "2026-01-01T10:00:00+08:00";
    const now = Date.parse("2026-01-01T01:00:00Z");
    expect(checkinTime(limit, limit, now)).toBe("2026-01-01T02:00:00.000Z");
    expect(checkinTime("2026-01-01T01:30:00Z", limit, now)).toBe("2026-01-01T01:30:00.000Z");
    expect(checkinTime("2026-01-01T01:00:00Z", limit, now)).toBeNull();
    expect(checkinTime("2026-01-01T02:00:01Z", limit, now)).toBeNull();
    expect(checkinTime("", limit, now)).toBeNull();
  });
});
