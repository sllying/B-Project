import { describe, expect, it } from "vitest";
import {
  industryCommandSchema, type IndustryBatchAssignment, type IndustryBatchSummary, type IndustryPeriod, type IndustryReportEvent,
  type IndustryReportSummary, type IndustryRole,
} from "@paperclipai/shared";
import { newReportDraft, reportAction, reportCommand, reportGuidance, reportRate, reportTasks, reportZone } from "./report-model";

const now = new Date().toISOString();
const evidence = { source: "DOC-7", version: "V2" };
const draft = newReportDraft(5);
const pending: IndustryPeriod = {
  status: "pending", dueAt: now, canSubmit: true, canReview: false, escalated: false, changed: false, history: [],
};
const submission: IndustryReportEvent = {
  id: crypto.randomUUID(), batchVersion: 3, actorUserId: "a", createdAt: now, status: "submitted", minutes: 1,
  correction: "quality", reason: null, evidence, snapshot: { registered: 0, failed: 0, unknown: 0, totals: [] },
};
const submitted: IndustryPeriod = {
  ...pending, status: "submitted", canSubmit: false, canReview: true, history: [submission],
};
const empty: IndustryReportSummary = {
  due: 0, submitted: 0, accepted: 0, overdue: 0, returned: 0, awaitingReview: 0, rate: null,
  nextDueAt: null, nextSubmitAt: null, reviewable: 0,
};

function batch(roles: IndustryRole[] = [], report: IndustryReportSummary | null = empty) {
  const summary: IndustryBatchSummary = {
    ...submission.snapshot, roles, report, id: crypto.randomUUID(), quoteId: crypto.randomUUID(),
    issueId: crypto.randomUUID(), version: 5, createdAt: now, timeZone: "UTC",
  };
  const assignments: IndustryBatchAssignment[] = roles.map(role => ({ role, userId: "b", expiresAt: "2099-01-01T00:00:00Z" }));
  return { ...summary, assignments };
}

describe("周期回执", () => {
  it("本地不支持时区时按 UTC 展示，保留服务端截止原值", () => {
    expect(reportZone("Asia/Shanghai")).toBe("Asia/Shanghai");
    expect(reportZone("unrecognized")).toBe("UTC");
    const dueAt = "2026-10-25T02:30:00+02:00";
    expect(reportCommand(batch(["follow"]), { ...pending, dueAt }, "b", draft)).toMatchObject({ dueAt });
  });

  it("只提交所选期和当前版本，未补录时不夹带草稿内容", () => {
    const b = batch(["follow"]);
    const command = reportCommand(b, pending, "b", { ...draft, evidence, minutes: "3" });
    expect(industryCommandSchema.parse(command)).toEqual({
      action: "submitReport", quoteId: b.quoteId, batchId: b.id, expectedVersion: 5, dueAt: now,
      minutes: 0, evidence: null, correction: null,
    });
    expect(reportCommand(b, pending, "b", { ...draft, version: 4 })).toBeTypeOf("string");
    expect(reportAction(b, { ...pending, status: "overdue" }, "b")).toBe("submitReport");
    expect(reportAction(b, { ...pending, canSubmit: false }, "b")).toBeNull();
    for (const status of ["submitted", "accepted"] as const) {
      expect(reportAction(b, { ...pending, status }, "b")).toBeNull();
    }
  });

  it("管理可见性、其他成员或已到期分工均不授权写入", () => {
    const b = batch(["follow", "review"]);
    expect(reportAction(batch(), pending, "b")).toBeNull();
    expect(reportAction(b, pending, "c")).toBeNull();
    for (const assignment of b.assignments) assignment.expiresAt = "2001-01-01T00:00:00Z";
    expect(reportAction(b, pending, "b")).toBeNull();
    expect(reportAction(b, submitted, "b")).toBeNull();
  });

  it("同一账号换代后，原分工即使未到期也不能授权，失效提示只对有完整分工的负责人可见", () => {
    const b = batch(["follow", "review"]);
    const original = b.assignments[0].expiresAt;
    b.assignments[0].inactive = true;
    expect(reportAction(b, pending, "b")).toBeNull();
    expect(reportAction(b, submitted, "b")).toBe("reviewReport");
    expect(reportGuidance(b, pending, "b", true, new Set(["b"]))).toContain("失效");
    expect(reportGuidance(b, pending, "b", false)).not.toContain("失效");
    expect(b.assignments[0].expiresAt).toBe(original);
    delete b.assignments[0].inactive;
    b.assignments[1].inactive = true;
    expect(reportAction(b, submitted, "b")).toBeNull();
    expect(reportAction(b, pending, "b")).toBe("submitReport");
    expect(reportGuidance(b, submitted, "b", true, new Set(["b"]))).toContain("失效");
    expect(reportGuidance(b, submitted, "b", false)).not.toContain("失效");
  });

  it("退回后不允许只改分钟或凭证大小写重交，除非汇总已有变化", () => {
    const b = batch(["follow"]);
    const returned: IndustryPeriod = { ...pending, status: "returned", history: [
      submission, { ...submission, status: "returned", correction: null, reason: "quantity", evidence: null },
    ] };
    const again = { ...draft, supplement: "quality" as const, minutes: "2", evidence: { ...evidence, version: "v2" } };
    expect(reportCommand(b, returned, "b", draft)).toBeTypeOf("string");
    expect(reportCommand(b, returned, "b", again)).toBeTypeOf("string");
    expect(reportCommand(b, returned, "b", { ...again, supplement: "quantity" })).toMatchObject({ correction: "quantity" });
    expect(reportCommand(b, returned, "b", { ...again, evidence: { ...evidence, version: "V3" } }))
      .toMatchObject({ evidence: { version: "V3" } });
    expect(reportCommand(b, { ...returned, changed: true }, "b", draft)).toMatchObject({ action: "submitReport" });
  });

  it("同一期两轮退回后，旧凭证和旧勘误换序、交叉搭配或改数字别名都不能重交", () => {
    const b = batch(["follow"]);
    const first = { source: "00070", version: "003" };
    const second = { source: "DOC-7", version: "V2" };
    const returned: IndustryPeriod = {
      ...pending, status: "returned", history: [
        { ...submission, batchVersion: 1, evidence: first },
        { ...submission, batchVersion: 2, status: "returned", reason: "document", correction: null, evidence: null },
        { ...submission, batchVersion: 3, correction: "quantity", evidence: second },
        { ...submission, batchVersion: 4, status: "returned", reason: "quality", correction: null, evidence: null },
      ],
    };
    const resend = (ref: typeof evidence, supplement: "quality" | "quantity" | "document" | "evidence") =>
      reportCommand(b, returned, "b", { ...draft, minutes: "8", supplement, evidence: ref });
    for (const ref of [first, { source: "70", version: "03" }, { source: "doc-7", version: "v2" }]) {
      for (const code of ["quality", "quantity", "evidence"] as const) {
        expect(resend(ref, code)).toBeTypeOf("string");
      }
    }
    expect(resend(first, "document")).toMatchObject({ correction: "document", evidence: first });
    const fresh = { source: "070", version: "0004" };
    expect(resend(fresh, "quantity")).toMatchObject({ correction: "quantity", evidence: fresh });
    expect(resend({ source: "DOC-07", version: "V2" }, "evidence")).toMatchObject({ correction: null });
    expect(reportCommand(b, { ...returned, changed: true }, "b", { ...draft, minutes: "3", supplement: "quality", evidence: first }))
      .toMatchObject({ action: "submitReport", evidence: first });
    expect(reportCommand(b, pending, "b", { ...draft, minutes: "3", supplement: "quality", evidence: first }))
      .toMatchObject({ action: "submitReport", evidence: first });
  });

  it("补件仅接受有效内部编号、版本和实际分钟", () => {
    const b = batch(["follow"]);
    const supplemental = { ...draft, supplement: "evidence" as const, evidence, minutes: "10" };
    expect(reportCommand(b, pending, "b", supplemental)).toMatchObject({ correction: null, minutes: 10, evidence });
    for (const minutes of ["", "-1", "3.5", "1e2", "10081"]) {
      expect(reportCommand(b, pending, "b", { ...supplemental, minutes })).toBeTypeOf("string");
    }
    for (const source of ["", "http://example.invalid", "OK", "a".repeat(121)]) {
      expect(reportCommand(b, pending, "b", { ...supplemental, evidence: { source, version: "2" } })).toBeTypeOf("string");
    }
  });

  it("不得自验、改后直接验收或无因退回", () => {
    const b = batch(["review"]);
    const accept = { ...draft, decision: "accept" as const, reason: "document" as const };
    const changed = { ...submitted, changed: true };
    expect(reportAction(b, { ...submitted, canReview: false }, "b")).toBeNull();
    expect(reportAction(b, { ...submitted, history: [{ ...submission, actorUserId: "b" }, submission] }, "b")).toBeNull();
    expect(reportCommand(b, submitted, "b", accept)).toMatchObject({ decision: "accept", reason: null });
    expect(reportCommand(b, changed, "b", accept)).toBeTypeOf("string");
    expect(reportCommand(b, changed, "b", { ...draft, decision: "return" })).toBeTypeOf("string");
    expect(reportCommand(b, changed, "b", { ...accept, decision: "return" }))
      .toMatchObject({ action: "reviewReport", decision: "return", reason: "document" });
  });

  it("只对持有完整分工的管理者提示人员缺口或自验冲突", () => {
    const b = batch(["follow"]);
    expect(reportGuidance(b, submitted, "b", false)).not.toContain("缺少");
    expect(reportGuidance(b, submitted, "b", true)).toContain("缺少");
    b.assignments.push({ role: "review", userId: submission.actorUserId, expiresAt: "2099-01-01T00:00:00Z" });
    expect(reportGuidance(b, submitted, "b", true, new Set())).toContain("失效");
    expect(reportGuidance(b, submitted, "b", false, new Set())).not.toContain("失效");
    expect(reportGuidance(b, submitted, "b", true)).toContain("改派");
    expect(reportGuidance(b, pending, "b", true)).toBeNull();
  });
});

describe("跟办待办", () => {
  it("未到或不合格的跟单待办直达三方核对，存在未知项时先进入采购跟单", () => {
    const b = batch(["follow"]);
    const route = () => reportTasks({ batches: [b], canManage: false }).groups.跟单[0]?.section;
    b.totals.push({ unit: "件", ordered: 2, received: 1, qualified: 1, rejected: 0, outstanding: 1, pending: 0 });
    expect(route()).toBe("reconcile");
    b.totals[0] = { ...b.totals[0], received: 2, rejected: 1, outstanding: 0 };
    expect(route()).toBe("reconcile");
    b.unknown = 1;
    expect(route()).toBe("batch");
    b.totals = [];
    expect(route()).toBe("batch");
  });

  it("提前提交不形成欠交或到期样本，待验与本人可验分开", () => {
    const early = batch(["follow", "review"], { ...empty, awaitingReview: 1, nextDueAt: now });
    const { management, groups } = reportTasks({ batches: [early], canManage: true });
    expect(groups.应交与待补).toHaveLength(0);
    expect(groups.超期未交).toHaveLength(0);
    expect(groups.待我核验).toHaveLength(0);
    expect(management).toMatchObject({ awaitingReview: 1, due: 0, rate: null });
    expect(reportRate(management!)).not.toContain("%");
    expect(reportTasks({ batches: [early], canManage: false }).management).toBeNull();
  });

  it("按到期期数加权，退回和待验各有去向，操作者按本人职责分组", () => {
    const returned = batch(["follow"], { ...empty, due: 1, submitted: 1, returned: 1, rate: 1 });
    const late = batch(["review"], { ...empty, due: 3, submitted: 1, awaitingReview: 1, reviewable: 1, overdue: 2, rate: 1 / 3 });
    const { management, groups } = reportTasks({ batches: [returned, late], canManage: true });
    expect(management).toMatchObject({ due: 4, submitted: 2, rate: 0.5, overdue: 2, returned: 1, awaitingReview: 1 });
    expect(reportRate(management!)).toContain("2/4");
    expect(groups.待我核验.map(task => task.batch)).toEqual([late]);
    expect(groups.应交与待补.map(task => task.batch)).toEqual([returned]);
    expect(groups.超期未交).toHaveLength(0);
  });

  it("遍历 500 批时每个单位只取一次待检量，收货和质检不依赖回执权限", () => {
    let reads = 0;
    const batches = Array.from({ length: 500 }, () => ({
      ...batch(["receive", "inspect"], null),
      totals: [{ unit: "件", ordered: 2, received: 1, qualified: 0, rejected: 0, outstanding: 1,
        get pending() {
          if (++reads > 500) throw new Error("重复读取");
          return 1;
        },
      }],
    }));
    const { groups } = reportTasks({ batches, canManage: false });
    expect(groups.收货).toHaveLength(500);
    expect(groups.质检).toHaveLength(500);
    expect(groups.跟单).toHaveLength(0);
    expect(reads).toBe(500);
  });
});
