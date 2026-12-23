// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import type { CoordinationBoard, CoordinationCardDetail } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { coordinationApi } from "@/api/coordination";
import { TaskBrief } from "./TaskBrief";
import { taskBriefSource, taskBriefTargets } from "./TaskBriefScope";

vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));

const now = Date.parse("2030-01-01T00:00:00Z");
const at = (delta: number) => new Date(now + delta).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function boardWithLines(count = 2, offset = 0): CoordinationBoard {
  const issueId = id(10 + offset);
  const goalId = id(11 + offset);
  const targetId = id(12 + offset);
  const userId = "执行人甲";
  const scope = {
    executorUserId: userId, ownerUserId: "负责人丙", reviewerUserId: "复核人乙",
    nextCheckinAt: at(5000), finalDeadlineAt: at(9000),
  };
  const quoteLines = Array.from({ length: count }, (_, i) => ({ id: id(100 + offset + i), lineNo: i + 1, version: i + 3 }));
  return {
    companyId: id(1), viewerRevision: "a".repeat(64), userId, accessExpiresAt: null, roles: ["employee"],
    canBind: false, canPropose: false, bindings: [], members: [], agents: [], goals: [], bindingIssues: [], waiting: [],
    issues: [{ id: issueId, goalId, title: "客户名称和底价", identifier: "PQ-100", quoteLines, quoteFinalized: false }],
    cards: [{
      ...scope, id: targetId, issueId, goalId, status: "active", claimedAt: at(-500), createdAt: at(-3000), lastProgressAt: null,
      version: 8, managementOnly: false, actions: ["submit", "ask", "wait"],
    }],
    todo: [{ issueId, kind: "execute", targetId, dueAt: scope.nextCheckinAt }], proposals: [],
  };
}

function detailFor(board: CoordinationBoard): CoordinationCardDetail {
  const card = board.cards[0];
  const { ownerUserId, executorUserId, reviewerUserId, nextCheckinAt, finalDeadlineAt } = card;
  return {
    ...card, accessExpiresAt: null, hasPendingConflict: false, spentBaselineCents: 0,
    spec: {
      ownerUserId, executorUserId, reviewerUserId, nextCheckinAt, finalDeadlineAt, audienceUserIds: [ownerUserId],
      agentId: null, bindingId: null, backupBindingId: null, output: "目标字段值", acceptance: "验收正文", budgetCents: 54321,
      inputs: board.issues[0].quoteLines!.map(line => ({
        lineId: line.id, version: line.version, evidence: { source: "证据原文", version: "资料版本" },
      })),
    },
    delivery: null, decision: null, firstDecision: null, history: [], wait: null, pausedFrom: null, takeover: null,
    followUps: [], facts: [], blockers: [], proposals: [], requests: [],
  };
}

function mount(board: CoordinationBoard, task = "", detail = detailFor(board)) {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const app = new QueryClient();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  // CompanyVisit keeps useCoordinationBoard mounted while the card loads.
  // Keep the same subscription here, with render() supplying the snapshots.
  const stopBoard = new QueryObserver(client, { queryKey: ["board"], enabled: false }).subscribe(() => {});
  const session: ComponentProps<typeof TaskBrief>["session"] = {
    board, client, checking: false, fetching: false, error: null, resetMessage: "", reset: vi.fn(),
    dismissReset: vi.fn(), recheck: vi.fn(), refresh: vi.fn(),
  };
  const read = vi.spyOn(coordinationApi, "card").mockResolvedValue(detail);
  const notes = vi.spyOn(coordinationApi, "notes").mockResolvedValue([]);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const setTask = vi.fn();
  onTestFinished(() => {
    act(() => root.unmount());
    stopBoard();
    host.remove();
    client.clear();
    app.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const render = (next = board, text = task, disabled = false) => act(() => {
    client.setQueryData(["board"], next);
    root.render(<QueryClientProvider client={app}>
      <TaskBrief board={next} session={{ ...session, board: next }} task={text} setTask={setTask} disabled={disabled} />
    </QueryClientProvider>);
  });
  const button = (text: string) => [...host.querySelectorAll("button")].find(node => node.textContent === text)!;
  const click = (text: string) => act(() => button(text).click());
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(2); });
  async function select(index: number) {
    act(() => {
      const picker = host.querySelector("select")!;
      picker.selectedIndex = index;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  }
  const preview = () => host.querySelector('[aria-label="任务预览"]')?.textContent;
  render();
  return { host, render, click, button, select, preview, setTask, read, notes, session, client, settle };
}

it("offers distinct optional templates without manufacturing lines, typing, or submitting the draft", () => {
  const board = boardWithLines();
  board.todo = [];
  const { host, click, button, preview, setTask } = mount(board);
  expect(host.querySelectorAll("button")).toHaveLength(1);
  click("岗位工作模板");
  expect(preview()).toBeUndefined();
  const texts = new Set<string>();
  for (const name of ["询价补件", "逐行核对", "交接清单", "工作小结"]) {
    click(name);
    expect(preview()).toBeTruthy();
    texts.add(preview()!);
  }
  expect(texts.size).toBe(4);
  expect(host.querySelector("textarea, input, select, form")).toBeNull();
  expect(host.textContent).not.toContain("R01");
  expect(setTask).not.toHaveBeenCalled();
  expect(button("填入任务").type).toBe("button");
  const addition = preview();
  click("填入任务");
  expect(setTask).toHaveBeenCalledExactlyOnceWith(addition);
  expect(preview()).toBeUndefined();
});

it("only appends the preview and preserves whitespace, counting the separator and UTF-16 length at the limit", () => {
  const board = boardWithLines();
  const { host, render, click, button, preview, setTask } = mount(board, "  ");
  click("岗位工作模板");
  click("交接清单");
  expect(button("填入任务")).toBeUndefined();
  const addition = preview()!;
  expect(addition.startsWith("\n")).toBe(true);
  const original = "📄".padEnd(1000 - addition.length, " ");
  render(board, original + "x");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("1000");
  expect(button("追加到任务").disabled).toBe(true);
  click("追加到任务");
  expect(setTask).not.toHaveBeenCalled();
  render(board, original);
  expect(preview()).toBe(addition);
  click("追加到任务");
  expect(setTask).toHaveBeenCalledExactlyOnceWith(original + addition);
});

it("uses the current detail for a non-approver and only adds selected line numbers and versions in source order", async () => {
  const board = boardWithLines(16);
  const detail = detailFor(board);
  board.issues[0].quoteLines![0].version++;
  detail.spec.inputs.splice(1, 1);
  const original = "私稿正文  \n";
  const { host, click, select, button, preview, setTask, read, notes, client } = mount(board, original, detail);
  click("岗位工作模板");
  click("逐行核对");
  const generic = preview()!;
  expect(read).not.toHaveBeenCalled();
  await select(1);
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][1]).toBe(board.cards[0].issueId);
  expect(notes).not.toHaveBeenCalled();
  expect(button("追加到任务").disabled).toBe(true);
  expect(host.textContent).not.toMatch(/R01|R02|证据原文|客户名称|私稿正文|00000000-/);
  expect(host.querySelectorAll('[role="checkbox"]')).toHaveLength(12);
  click("下一页");
  click("全选本页");
  click("上一页");
  act(() => host.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  const addition = preview()!;
  expect(addition.startsWith(generic)).toBe(true);
  expect(addition.match(/R\d+（版本 \d+）/g)).toEqual(["R03（版本 5）", "R15（版本 17）", "R16（版本 18）"]);
  expect(addition).not.toMatch(/PQ-100|私稿正文|执行人甲|复核人乙|负责人丙|客户名称|底价|54321|证据原文|资料版本|目标字段值|验收正文|00000000-/);
  expect(setTask).not.toHaveBeenCalled();
  expect(client.getQueryData(["board"])).toBe(board);
  expect(button("追加到任务").disabled).toBe(false);
  click("追加到任务");
  expect(setTask).toHaveBeenCalledExactlyOnceWith(original + addition);
});

it("rejects expired, closed, conflicted or mismatched cards even when the quote is visible", () => {
  const board = boardWithLines();
  const card = board.cards[0];
  const issue = board.issues[0];
  const changes: Partial<CoordinationBoard>[] = [
    { accessExpiresAt: at(0) }, { roles: [] }, { todo: [] }, { todo: [{ ...board.todo[0], targetId: id(90) }] },
    { cards: [{ ...card, actions: ["ask", "wait"] }] }, { cards: [{ ...card, actions: ["submit"] }] },
    { cards: [{ ...card, status: "completed" }] }, { cards: [{ ...card, status: "paused" }] },
    { cards: [{ ...card, executorUserId: "其他人" }] }, { cards: [{ ...card, managementOnly: true }] },
    { cards: [{ ...card, finalDeadlineAt: at(0) }] }, { cards: [{ ...card, claimedAt: null }] },
    { issues: [{ ...issue, quoteLines: null }] }, { issues: [{ ...issue, quoteFinalized: true }] },
    { issues: [{ ...issue, id: id(90) }] }, { issues: [issue, issue] },
  ];
  for (const change of changes) expect(taskBriefTargets({ ...board, ...change }, now)).toEqual([]);

  const [target] = taskBriefTargets(board, now);
  const detail = detailFor(board);
  const denied: Partial<CoordinationCardDetail>[] = [
    { hasPendingConflict: true }, { status: "archived" }, { managementOnly: true }, { pausedFrom: "active" },
    { version: card.version + 1 }, { id: id(70) }, { issueId: id(71) }, { executorUserId: "他人" },
    { accessExpiresAt: at(0) }, { actions: ["ask"] }, { spec: { ...detail.spec, inputs: [] } },
  ];
  for (const change of denied) expect(taskBriefSource(target, { ...detail, ...change }, now)).toBeNull();
  issue.quoteLines![0].lineNo = issue.quoteLines![1].lineNo;
  expect(taskBriefSource(target, detail, now)).toBeNull();
});

it("clears every selection when an input version changes, a card read fails, or the workspace freezes", async () => {
  const board = boardWithLines();
  const { host, click, render, select, preview, read, client, settle, session, setTask } = mount(board);
  click("岗位工作模板");
  click("逐行核对");
  await select(1);
  click("全选");
  const next = boardWithLines();
  next.issues[0].quoteLines![0].version++;
  render(next);
  expect(preview()).toBeUndefined();
  expect(host.textContent).not.toContain("R01");
  expect(host.querySelector('[aria-checked="true"]')).toBeNull();
  click("全选");
  expect(preview()).toContain("R02");
  read.mockRejectedValueOnce(new Error("私密详情错误"));
  await act(async () => { await client.invalidateQueries({ queryKey: ["card"] }); });
  await settle();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.textContent).not.toContain("私密详情错误");
  expect(host.querySelector('[role="checkbox"]')).toBeNull();
  await act(async () => { await client.invalidateQueries({ queryKey: ["card"] }); });
  await settle();
  expect(preview()).toBeUndefined();
  click("全选");
  session.suspended = true;
  render(next);
  expect(preview()).toBeUndefined();
  session.suspended = false;
  render(next);
  expect(host.querySelector('[role="checkbox"]')).toBeNull();
  expect(setTask).not.toHaveBeenCalled();
});

it.each(["removed", "invalidated"])("rejects a preview if the cached board is %s while the card is still current", async reason => {
  const board = boardWithLines();
  const { click, select, setTask, preview, client } = mount(board);
  click("岗位工作模板");
  click("询价补件");
  await select(1);
  click("全选");
  expect(client.getQueryData(["board"])).toBe(board);
  const match = { queryKey: ["board"], exact: true };
  if (reason === "removed") client.removeQueries(match);
  else await client.invalidateQueries({ ...match, refetchType: "none" });
  expect(preview()).toContain("R01");
  click("填入任务");
  expect(setTask).not.toHaveBeenCalled();
  expect(preview()).toBeUndefined();
});

it("rechecks the private cache when a new card version arrives before the observer rerenders", async () => {
  const board = boardWithLines();
  const { click, select, setTask, preview, client } = mount(board);
  click("岗位工作模板");
  click("交接清单");
  await select(1);
  click("全选");
  expect(preview()).toContain("R01");
  expect(client.getQueryData(["board"])).toBe(board);
  const detail = detailFor(board);
  client.setQueryData(["card", board.viewerRevision, detail.issueId], { ...detail, version: detail.version + 1 });
  click("填入任务");
  expect(setTask).not.toHaveBeenCalled();
  expect(preview()).toBeUndefined();
});

it("drops changed sources synchronously without falling back to plain text or restoring old selections", async () => {
  const board = boardWithLines();
  const { host, click, render, select, preview, setTask, button } = mount(board);
  click("岗位工作模板");
  for (const next of [boardWithLines(2, 200), { ...board, viewerRevision: "d".repeat(64) },
    { ...board, cards: [{ ...board.cards[0], actions: [] }] }]) {
    click("询价补件");
    await select(1);
    click("全选");
    expect(preview()).toContain("R01");
    render(next);
    expect(preview()).toBeUndefined();
    expect(host.querySelector('[role="checkbox"]')).toBeNull();
    expect(button("填入任务")).toBeUndefined();
    render();
    expect(preview()).toBeUndefined();
  }
  click("工作小结");
  render(board, "", true);
  expect(button("岗位工作模板").disabled).toBe(true);
  expect(preview()).toBeUndefined();
  expect(setTask).not.toHaveBeenCalled();
});

it("clears the batch at the checkpoint and locks the tools at board expiry without polling", async () => {
  const board = boardWithLines();
  board.accessExpiresAt = at(6000);
  const { click, select, button, preview, setTask } = mount(board);
  click("岗位工作模板");
  click("询价补件");
  await select(1);
  click("全选");
  act(() => { vi.advanceTimersByTime(5000); });
  expect(preview()).toBeUndefined();
  click("工作小结");
  act(() => { vi.advanceTimersByTime(1000); });
  expect(button("岗位工作模板").disabled).toBe(true);
  expect(preview()).toBeUndefined();
  expect(setTask).not.toHaveBeenCalled();
});

it("joins a large personal queue to its own cards without rescanning the issue list", () => {
  const count = 500;
  const board = boardWithLines(1);
  let reads = 0;
  for (let i = 1; i < count; i++) {
    const next = boardWithLines(1, i * 100);
    board.cards.push(next.cards[0]);
    board.todo.push(next.todo[0]);
    const issue = next.issues[0];
    board.issues.push({ ...issue, get id() {
      if (++reads > count * 3) throw new Error("Repeated issue scan");
      return issue.id;
    } });
  }
  expect(taskBriefTargets(board, now)).toHaveLength(count);
  expect(reads).toBeLessThanOrEqual(count * 3);
});

it("indexes a large authorized input list once and bounds the rendered controls while editing", async () => {
  const count = 1000;
  const board = boardWithLines(count);
  const detail = detailFor(board);
  let reads = 0;
  for (const input of detail.spec.inputs) {
    const { lineId } = input;
    Object.defineProperty(input, "lineId", { get() {
      if (++reads > count * 2) throw new Error("Repeated input scan");
      return lineId;
    } });
  }
  const { host, click, select, render } = mount(board, "", detail);
  expect(reads).toBe(0);
  click("岗位工作模板");
  click("逐行核对");
  await select(1);
  click("全选本页");
  for (let i = 1; i < 10; i++) render(board, "a".repeat(i));
  expect(reads).toBe(count);
  expect(host.querySelectorAll('[role="checkbox"]')).toHaveLength(12);
});
