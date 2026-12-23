// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  CoordinationBoard, CoordinationCard, CoordinationCardDetail, CoordinationDecision, CoordinationDelivery,
  CoordinationHistory, CoordinationProposal,
} from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { DeliveryChanges } from "./DeliveryChanges";
import { Plans } from "./Plans";

vi.mock("@/lib/router", () => ({ Link: "a" }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));

const createdAt = "2026-01-01T04:00:00Z";
const deadline = "2099-01-01T04:00:00Z";
const earlier: CoordinationDecision = {
  decision: "return", reason: "核对品名", reviewerUserId: "prior-reviewer", decidedAt: createdAt,
};
const returned = { ...earlier, reason: "补齐签字页并更新附件" };
const previous = {
  result: "目录初稿", spentCents: 29, evidence: [
    { source: "附 件", version: "Ｖ１" }, { source: "附件", version: "v2" }, { source: "草图", version: "a" },
  ],
};
const latest = {
  result: "目录修订稿", spentCents: 30, evidence: [
    { source: "签字页", version: "b" }, { source: "附件", version: "v3" }, { source: "附件", version: "v1" },
  ],
};

function event(cardVersion: number, delivery: CoordinationDelivery, decision: CoordinationDecision | null = null): CoordinationHistory {
  return {
    id: `event-${cardVersion}`, cardVersion, delivery, decision, createdAt,
    actorUserId: decision?.reviewerUserId ?? (cardVersion === 9 ? "executor" : "prior-executor"),
  };
}

function card(delivery = latest, old = previous): CoordinationCardDetail {
  const first = { ...old, result: "原始清单", spentCents: 0 };
  return {
    id: "card", issueId: "task", goalId: "goal", version: 9, status: "submitted", createdAt, accessExpiresAt: null,
    executorUserId: "executor", reviewerUserId: "reviewer", ownerUserId: "reviewer", actions: ["review"],
    nextCheckinAt: deadline, finalDeadlineAt: deadline, claimedAt: createdAt, lastProgressAt: createdAt,
    spec: {
      executorUserId: "executor", reviewerUserId: "reviewer", ownerUserId: "reviewer", audienceUserIds: ["reviewer"],
      agentId: null, bindingId: null, backupBindingId: null, budgetCents: 1_000_000_000_000,
      output: "目录", acceptance: "核对附件", inputs: [{ lineId: "line", version: 1, evidence: previous.evidence[0] }],
      nextCheckinAt: deadline, finalDeadlineAt: deadline,
    },
    managementOnly: false, hasPendingConflict: false, spentBaselineCents: old.spentCents, delivery,
    decision: null, firstDecision: earlier, wait: null, takeover: null, pausedFrom: null,
    blockers: [], proposals: [], requests: [], facts: [], followUps: [],
    // Both attempts are present twice. Timestamps tie and the array is not chronological.
    history: [event(6, old, returned), event(9, { ...delivery }), event(5, old), event(3, first), event(4, first, earlier)],
  };
}

function setup() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  const run = vi.fn(async () => false);
  function render(detail: CoordinationCardDetail, current: CoordinationCard | null = detail, revision = "a") {
    const board: CoordinationBoard = {
      companyId: "company", userId: "reviewer", viewerRevision: revision.repeat(64), roles: ["owner"], accessExpiresAt: null,
      members: ["executor", "reviewer"].map(userId => ({ userId, name: userId, canApprove: userId === "reviewer" })),
      issues: [{ id: "task", title: "整理目录", goalId: "goal", identifier: null, quoteLines: null, quoteFinalized: null }],
      goals: [{ id: "goal", title: "交付", status: "active" }], agents: [], bindings: [], bindingIssues: [],
      cards: current ? [current] : [], proposals: detail.proposals, canBind: false, canPropose: false, todo: [], waiting: [],
    };
    act(() => root.render(<Plans board={board} companyId={board.companyId} userId={board.userId} issueId="task"
      detail={detail} notes={[]} pending={false} selectIssue={vi.fn()} refresh={vi.fn()} run={run} />));
  }
  const button = (text: string, scope: Element = host) =>
    [...scope.querySelectorAll("button")].find(node => node.textContent === text);
  const toggle = (scope?: Element) => button("对照退回与本次交付", scope);
  const panel = (scope: Element = host) => scope.querySelector('[aria-label="交付变更对照"]');
  function expand(scope?: Element) {
    expect(toggle(scope)?.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle(scope)!.click());
    expect(toggle(scope)?.getAttribute("aria-expanded")).toBe("true");
    return panel(scope)!;
  }
  return { host, root, run, render, button, toggle, panel, expand };
}

it("compares the visible return by card version, once, without submitting or replacing a review draft", () => {
  const { host, run, render, button, toggle, panel, expand } = setup();
  render(card());
  expect(panel()).toBeNull();
  const history = host.querySelector("details")!;
  expect(history.querySelector("ol")).toBeNull();
  expect(toggle()?.type).toBe("button");
  expect(button("签收本次交付")).toBeDefined();
  act(() => button("退回")!.click());
  const input = host.querySelector<HTMLInputElement>('[data-journey-action="review"] input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "复核草稿");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const comparison = expand();
  const text = comparison.textContent;
  expect(text).toContain("历史退回 · 卡版本 6");
  expect(text).toContain("本次提交 · 卡版本 9");
  expect(text).toContain(returned.reason);
  expect(text).not.toContain(earlier.reason);
  expect(text).toContain("成果说明已修改");
  expect(text).toContain(previous.result);
  expect(text).toContain(latest.result);
  expect(text).toContain("$0.29 → $0.30");
  expect(text).toContain("差额 +$0.01");
  expect([...comparison.querySelectorAll("li")].map(node => node.textContent)).toEqual([
    "附件 · 版本 v2 → v3", "签字页 · 版本 b", "草图 · 版本 a", "附件 · 版本 v1",
  ]);
  expect([...comparison.querySelectorAll("dt")].map(node => node.textContent)).toEqual([
    "证据换版 · 1 项", "证据新增 · 1 项", "证据删减 · 1 项", "证据保留 · 1 项",
  ]);
  act(() => toggle()!.click());
  expect(panel()).toBeNull();
  expect(host.querySelector('[data-journey-action="review"] input')).toBe(input);
  expect(input.value).toBe("复核草稿");
  act(() => { history.open = true; history.dispatchEvent(new Event("toggle")); });
  expect(history.querySelectorAll("ol > li")).toHaveLength(5);
  expect(history.textContent).toContain(earlier.reason);
  expect(history.textContent).toContain(returned.reason);
  expect(run).not.toHaveBeenCalled();
});

it("keeps reordered evidence across a handover even when the first decision is private", () => {
  const { render, expand, run } = setup();
  const item = card({ ...previous, evidence: [...previous.evidence].reverse() });
  render({ ...item, actions: [], firstDecision: null, history: item.history.filter(row => row.cardVersion >= 5) });
  const comparison = expand();
  expect(comparison.textContent).toContain("成果说明未修改");
  expect(comparison.textContent).toContain("差额 $0.00");
  expect(comparison.querySelectorAll("dt")).toHaveLength(1);
  expect(comparison.querySelector("dt")?.textContent).toBe("证据保留 · 3 项");
  expect(comparison.textContent).not.toMatch(/首次|上次|已通过|已满足|积分|结算/);
  expect(run).not.toHaveBeenCalled();
});

it("does not invent pairings between ambiguous versions of one source", () => {
  const { render, expand } = setup();
  const refs = (...versions: string[]) => versions.map(version => ({ source: "样品", version }));
  render(card(
    { ...latest, evidence: refs("v4", "v3"), spentCents: 1_000_000_000_000 },
    { ...previous, evidence: refs("v1", "v2"), spentCents: 999_999_999_999 },
  ));
  const comparison = expand();
  expect(comparison.textContent).toContain("差额 +$0.01");
  expect(comparison.textContent).toContain("证据新增 · 2 项");
  expect(comparison.textContent).toContain("证据删减 · 2 项");
  expect(comparison.textContent).not.toContain("换版");
});

it("withholds the comparison on missing, conflicting or mismatched snapshots without falling back to an older return", () => {
  const { render, toggle, button } = setup();
  const item = card();
  const { history } = item;
  const at = (version: number, patch: Partial<CoordinationHistory>) =>
    history.map(row => row.cardVersion === version ? { ...row, ...patch } : row);
  for (const invalid of [
    history.filter(row => row.cardVersion !== 9), history.filter(row => row.cardVersion !== 5),
    [...history, { ...event(9, latest), id: "duplicate" }], [...history, { ...event(6, previous), id: "ambiguous" }],
    [...history, event(10, latest)], at(9, { cardVersion: 8 }), at(9, { actorUserId: "prior-executor" }),
    at(9, { delivery: { ...latest, result: previous.result } }), at(9, { delivery: { ...latest, spentCents: 31 } }),
    at(9, { delivery: { ...latest, evidence: [...latest.evidence].reverse() } }), at(9, { decision: returned }),
    at(6, { delivery: null }), at(6, { decision: null }), at(6, { actorUserId: "another" }),
    at(5, { delivery: latest }), at(5, { cardVersion: 7 }), at(9, { delivery: null }),
  ]) {
    render({ ...item, history: invalid });
    expect(toggle()).toBeUndefined();
    expect(button("签收本次交付")).toBeDefined();
  }
  for (const invalid of [
    { ...latest, spentCents: 28 }, { ...latest, spentCents: 29.5 }, { ...latest, spentCents: 1_000_000_000_001 },
    { ...latest, evidence: [...latest.evidence, { source: "附 件", version: "Ｖ３" }] },
  ]) {
    render(card(invalid));
    expect(toggle()).toBeUndefined();
  }
});

it("removes open content when the board, authorized history or access changes and never grants management a comparison", () => {
  const { render, expand, panel, toggle, host } = setup();
  const item = card();
  const limited = { ...item, managementOnly: true };
  render(item);
  expand();
  render(item, item, "b");
  expect(panel()).toBeNull();
  expand();
  render({ ...item, history: [event(9, latest)], firstDecision: null }, item, "b");
  expect(toggle()).toBeUndefined();
  expect(host.textContent).not.toContain(returned.reason);
  for (const summary of [null, limited, { ...item, version: 10 }, { ...item, id: "other-card" }]) {
    render(item, summary);
    expect(toggle()).toBeUndefined();
  }
  for (const detail of [
    limited, { ...item, hasPendingConflict: true }, { ...item, delivery: null }, { ...item, accessExpiresAt: createdAt },
    { ...item, version: 6, status: "active" as const, decision: returned, delivery: previous,
      history: item.history.filter(row => row.cardVersion <= 6) },
  ]) {
    render(detail);
    expect(toggle()).toBeUndefined();
  }
  render(limited);
  expect(host.textContent).toContain("当前仅有管理权限");
  expect(host.textContent).not.toContain(previous.result);
  expect(host.textContent).not.toContain(latest.result);
});

it("rechecks the detail deadline on expansion even before the next board refresh", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { render, toggle, panel } = setup();
  vi.setSystemTime(new Date(createdAt));
  render({ ...card(), accessExpiresAt: deadline });
  expect(toggle()).toBeDefined();
  vi.setSystemTime(new Date(deadline));
  act(() => toggle()!.click());
  expect(panel()).toBeNull();
  expect(toggle()).toBeUndefined();
});

it("uses the actual submission in a completion proposal and verifies the separate acceptance record", () => {
  const { host, render, button, toggle, expand, run } = setup();
  const item = card();
  const decision: CoordinationDecision = { decision: "accept", reviewerUserId: "reviewer", reason: "核对完毕", decidedAt: createdAt };
  const proposal: CoordinationProposal = {
    id: "proposal", issueId: item.issueId, goalId: item.goalId, version: 1, kind: "complete", expectedVersion: 10,
    issueVersion: 2, digest: "a".repeat(64), beforeSpec: item.spec, spec: null, reason: "申请完成", status: "pending",
    proposerUserId: "reviewer", approverUserId: "reviewer", canDecide: true, canReturn: true, blocksResubmission: true,
    createdAt: "2098-12-31T04:00:00Z", expiresAt: deadline, decidedAt: null, decisionReason: null,
    impact: { goalUpdatedAt: createdAt, issueUpdatedAt: createdAt, dependencies: [], blockers: [], quoteVersion: null,
      quoteFinalized: null, spentCents: latest.spentCents, inFlight: false, executedActions: 0, hasPendingConflict: false },
  };
  const accepted: CoordinationCardDetail = {
    ...item, version: 10, decision, status: "accepted", actions: ["propose"], proposals: [proposal],
    history: [event(10, latest, decision), ...item.history],
  };
  render(accepted);
  const review = host.querySelector('[aria-label="需要我处理的申请"]')!;
  act(() => button("核对范围与风险", review)!.click());
  const anchor = review.querySelector('[data-journey-action="approval"]');
  expect(anchor).toBeTruthy();
  const comparison = expand(review);
  expect(comparison.textContent).toContain("本次提交 · 卡版本 9");
  expect(comparison.textContent).not.toContain("卡版本 10");
  expect(review.querySelector('[data-journey-action="approval"]')).toBe(anchor);
  expect(button("授权完成责任卡", review)?.disabled).toBe(false);
  expect(run).not.toHaveBeenCalled();
  for (const history of [
    item.history, accepted.history.filter(row => row.cardVersion !== 9),
    [event(10, previous, decision), ...item.history],
    [event(10, latest, { ...decision, reason: "其他结论" }), ...item.history],
  ]) {
    render({ ...accepted, history });
    expect(toggle()).toBeUndefined();
  }
});

it("scans a long visible history once and compares large evidence sets without nested scans", () => {
  const { root, expand, panel } = setup();
  const size = 400;
  let versionReads = 0;
  let sourceReads = 0;
  const evidence = Array.from({ length: size }, (_, i) => ({
    get source() {
      if (++sourceReads > size * 15) throw new Error("Repeated evidence scan");
      return "检测记录";
    },
    version: String(i + 1),
  }));
  const item = card({ ...latest, evidence }, { ...previous, evidence: [...evidence].reverse() });
  const history = Array.from({ length: size }, (_, i) => ({
    ...event(i + 1, previous, i % 2 ? earlier : null),
    get cardVersion() {
      if (++versionReads > size * 3) throw new Error("Repeated history scan");
      return i + 1;
    },
  }));
  const detail = {
    ...item, version: size + 9,
    history: [...history, ...item.history.map(row => ({ ...row, id: `latest-${row.id}`, cardVersion: size + row.cardVersion }))],
  };
  const render = () => act(() => root.render(<DeliveryChanges detail={detail} current={detail} />));
  render();
  expect(panel()).toBeNull();
  expect(versionReads).toBeGreaterThan(0);
  const reads = versionReads;
  render();
  expect(expand().querySelectorAll("li")).toHaveLength(size);
  expect(versionReads).toBe(reads);
});
