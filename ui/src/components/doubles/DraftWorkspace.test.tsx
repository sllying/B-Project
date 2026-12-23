// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CoordinationBoard, CoordinationNote, CoordinationWriteResult } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "@/api/client";
import { coordinationApi } from "@/api/coordination";
import * as model from "@/lib/puqi-model";
import { queryKeys } from "@/lib/queryKeys";
import type { DoubleBinding } from "./access";
import { DraftWorkspace } from "./DraftWorkspace";

vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const createdAt = new Date(0).toISOString();
const grant: DoubleBinding = {
  id: id(1), agentId: id(2), userId: "a", version: 1, position: "采购", role: "primary",
  double: { name: "采购助手", instructions: "整理要点" }, issueId: null, revokedAt: null, canRevoke: false,
  createdAt, expiresAt: "2099-01-01T00:00:00.000Z", grantedByUserId: "b",
};
const board: CoordinationBoard = {
  companyId: id(3), userId: grant.userId, viewerRevision: "a".repeat(64), accessExpiresAt: null,
  roles: ["employee"], canBind: false, canPropose: false, members: [], goals: [], agents: [], bindings: [grant],
  issues: [], bindingIssues: [], proposals: [], cards: [], todo: [], waiting: [],
};
const first: CoordinationNote = {
  id: id(4), agentId: grant.agentId, bindingId: grant.id, conversationId: id(5),
  content: "初稿", createdAt, version: 1, remindAt: null,
};
const latest = { ...first, id: id(6), content: "上文句子下文" };
const remote = { ...latest, id: id(7), content: "另一设备保存" };
const success = { board, receipt: { id: id(8), replayed: false } };
type Props = ComponentProps<typeof DraftWorkspace>;

function input(element: HTMLTextAreaElement | HTMLInputElement, text: string) {
  act(() => {
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, text);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}

async function mount(notes: CoordinationNote[] = [latest, first]) {
  vi.useFakeTimers();
  const app = new QueryClient();
  app.setQueryData(queryKeys.auth.session, { session: { id: "s", userId: "a" }, user: { id: "a" } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["board"], board);
  const session: Props["session"] = {
    board, client, checking: false, fetching: false, error: null, resetMessage: "", reset: vi.fn(),
    dismissReset: vi.fn(), recheck: vi.fn(), refresh: () => { void client.invalidateQueries({ queryKey: ["notes"] }); },
  };
  const history = vi.spyOn(coordinationApi, "notes").mockResolvedValue(notes);
  const command = vi.spyOn(coordinationApi, "command").mockResolvedValue(success);
  const generate = vi.spyOn(model, "generateDraft").mockResolvedValue("新内容");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const state = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    client.clear();
    app.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const render = (overrides: Partial<Props> = {}) => act(async () => {
    root.render(<QueryClientProvider client={app}>
      <DraftWorkspace session={session} board={board} grant={grant} interrupted={false} pending={false}
        onDraftStateChange={state}
        renderTaskTools={({ setTask, disabled }) => <button disabled={disabled} onClick={() => setTask("整理")}>套用任务</button>}
        renderNoteActions={(note, disabled) => <button data-note={note.id} disabled={disabled}>概括事实</button>}
        {...overrides} />
    </QueryClientProvider>);
  });
  const button = (label: string) => [...host.querySelectorAll("button")].find(item => item.textContent === label)!;
  const click = async (label: string) => {
    await act(async () => button(label).click());
    await settle();
  };
  const draft = () => host.querySelector<HTMLTextAreaElement>('[aria-label="草稿正文"]')!;
  const request = () => host.querySelector<HTMLTextAreaElement>('[aria-label="修改要求"]')!;
  await render();
  expect(history).not.toHaveBeenCalled();
  await click("本人记录");
  return { host, app, session, command, generate, history, confirm, state, render, click, button, draft, request };
}

it("resumes a searched older draft manually, preserving the newest version as the write base", async () => {
  const unrelated = { ...first, id: id(9), bindingId: id(10), content: "其他任务初稿" };
  const { host, draft, click, button, command, generate, confirm, state } = await mount([unrelated, latest, first]);
  const actions = () => [...host.querySelectorAll("button[data-note]")].map(b => b.getAttribute("data-note"));
  expect(actions()).toEqual([latest.id]);
  input(host.querySelector<HTMLInputElement>('input[type="search"]')!, "初稿");
  expect(actions()).toEqual([latest.id, first.id]);
  expect(host.textContent).not.toContain(unrelated.content);
  await click("基于此版编辑");
  expect(draft().value).toBe(first.content);
  expect(button("套用任务").disabled).toBe(true);
  input(draft(), "本机改写");
  await click("继续编辑");
  expect(confirm).toHaveBeenCalledOnce();
  expect(draft().value).toBe("本机改写");
  expect(state).toHaveBeenLastCalledWith("dirty");
  expect(command).not.toHaveBeenCalled();
  await click("保存为新版本");
  expect(generate).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledOnce();
  expect(command.mock.calls[0][1]).toEqual({
    action: "addNote", expectedVersion: 0, agentId: grant.agentId, bindingId: grant.id,
    conversationId: first.conversationId, content: "本机改写", previousNoteId: latest.id, remindAt: null,
  });
  expect(draft().readOnly).toBe(true);
  expect(button("已保存").disabled).toBe(true);
  expect(state).toHaveBeenLastCalledWith("clean");
});

it.each(["rebase", "fork"])("never adopts a background update without a decision after a conflict (%s)", async choice => {
  const { history, command, draft, click, button, host } = await mount();
  await click("继续编辑");
  input(draft(), "保留这段");
  history.mockResolvedValue([remote, latest, first]);
  await click("刷新记录");
  expect(host.textContent).toContain(remote.content);
  command.mockRejectedValueOnce(new ApiError("conflict", 409, null));
  await click("保存为新版本");
  expect(command.mock.calls[0][1]).toMatchObject({ previousNoteId: latest.id });
  expect(draft().value).toBe("保留这段");
  expect(button("保存为新版本").disabled).toBe(true);
  expect(button("套用任务").disabled).toBe(true);
  await click(choice === "rebase" ? "已核对，保留我的修改" : "转为新会话");
  expect(command).toHaveBeenCalledOnce();
  expect(draft().value).toBe("保留这段");
  await click(choice === "rebase" ? "保存为新版本" : "保存到本人记录");
  expect(command.mock.calls[1][1]).toMatchObject({
    content: "保留这段",
    conversationId: choice === "rebase" ? latest.conversationId : expect.not.stringMatching(latest.conversationId),
    previousNoteId: choice === "rebase" ? remote.id : null,
  });
  expect(command.mock.calls[1][2]).not.toBe(command.mock.calls[0][2]);
});

it("locks the exact submitted text, head and key through timeout, refresh and a rejected replay", async () => {
  const { host, command, draft, click, button, history, state } = await mount();
  await click("继续编辑");
  input(draft(), "待确认");
  let reject!: (reason: Error) => void;
  command.mockReturnValueOnce(new Promise<CoordinationWriteResult>((_, fail) => { reject = fail; }));
  await click("保存为新版本");
  expect(button("保存中…").disabled).toBe(true);
  expect(button("继续编辑").disabled).toBe(true);
  expect(draft().readOnly).toBe(true);
  expect(button("套用任务").disabled).toBe(true);
  await click("保存中…");
  expect(command).toHaveBeenCalledOnce();
  history.mockResolvedValue([remote, latest, first]);
  await act(async () => reject(new ApiError("timeout", 504, null)));
  await settle();
  expect(host.textContent).toContain(remote.content);
  expect(state).toHaveBeenLastCalledWith("locked");
  expect(button("概括事实").disabled).toBe(true);
  expect(button("从最新版重新修改").disabled).toBe(true);
  expect(button("转为新会话")).toBeUndefined();
  expect(draft().readOnly).toBe(true);
  expect(command).toHaveBeenCalledOnce();
  command.mockRejectedValueOnce(new ApiError("conflict", 409, null));
  await click("用原请求重试保存");
  expect(draft().readOnly).toBe(true);
  expect(draft().value).toBe("待确认");
  await click("用原请求重试保存");
  expect(command).toHaveBeenCalledTimes(3);
  for (const call of command.mock.calls) expect(call.slice(0, 3)).toEqual(command.mock.calls[0].slice(0, 3));
  expect(button("已保存").disabled).toBe(true);
});

const versionConflict = "会话笔记版本不一致，请刷新核对后再保存";
const channelConflict = "会话的岗位或智能体已变化，请新建会话";

async function retryAfterTimeout(rejection: ApiError) {
  const mounted = await mount();
  const { click, command, draft, history, state } = mounted;
  await click("继续编辑");
  input(draft(), "本机改写");
  command.mockRejectedValueOnce(new ApiError("timeout", 504, null)).mockRejectedValueOnce(rejection);
  await click("保存为新版本");
  expect(state).toHaveBeenLastCalledWith("locked");
  history.mockResolvedValue([remote, latest, first]);
  await click("用原请求重试保存");
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[1].slice(0, 3)).toEqual(command.mock.calls[0].slice(0, 3));
  expect(command.mock.calls[1][1]).toMatchObject({ previousNoteId: latest.id, content: "本机改写" });
  expect(draft().value).toBe("本机改写");
  return mounted;
}

it.each([versionConflict, channelConflict])("resolves a replay only for an exact private-note conflict code (%s)", async code => {
  const { host, click, button, state, draft, command } = await retryAfterTimeout(new ApiError("conflict", 409, { error: code }));
  expect(host.textContent).toContain(code + "。");
  expect(state).toHaveBeenLastCalledWith("dirty");
  expect(draft().readOnly).toBe(false);
  expect(button("用原请求重试保存")).toBeUndefined();
  expect(button("保存为新版本").disabled).toBe(true);
  const fork = code === channelConflict;
  await click(fork ? "转为新会话" : "已核对，保留我的修改");
  expect(command).toHaveBeenCalledTimes(2);
  await click(fork ? "保存到本人记录" : "保存为新版本");
  expect(command.mock.calls[2][1]).toMatchObject({
    content: "本机改写", previousNoteId: fork ? null : remote.id,
    conversationId: fork ? expect.not.stringMatching(first.conversationId) : first.conversationId,
  });
  expect(command.mock.calls[2][2]).not.toBe(command.mock.calls[0][2]);
});

it.each([
  new ApiError(versionConflict, 409, null),
  new ApiError("conflict", 409, { error: versionConflict + "（未知内容）" }),
  new ApiError("bad request", 400, null),
  new ApiError("too long", 413, null),
  new ApiError("invalid", 422, { error: versionConflict }),
])("keeps a rejected replay locked until a fresh review and explicit release (%s)", async rejection => {
  const { host, history, confirm, click, button, draft, command, state } = await retryAfterTimeout(rejection);
  expect(host.textContent).not.toContain("未知内容");
  expect(button("已核对，停止重试")).toBeUndefined();
  expect(draft().readOnly).toBe(true);
  expect(state).toHaveBeenLastCalledWith("locked");
  history.mockClear();
  await click("刷新记录");
  expect(history).toHaveBeenCalledOnce();
  expect(host.textContent).toContain(remote.content);
  await click("已核对，停止重试");
  expect(confirm).toHaveBeenCalledOnce();
  expect(draft().readOnly).toBe(true);
  expect(button("用原请求重试保存").disabled).toBe(false);
  confirm.mockReturnValueOnce(true);
  await click("已核对，停止重试");
  expect(host.textContent).toContain("可能已保存");
  expect(state).toHaveBeenLastCalledWith("dirty");
  expect(draft().readOnly).toBe(false);
  expect(draft().value).toBe("本机改写");
  expect(button("用原请求重试保存")).toBeUndefined();
  expect(button("保存为新版本").disabled).toBe(true);
  await click("已核对，保留我的修改");
  expect(command).toHaveBeenCalledTimes(2);
  await click("保存为新版本");
  expect(command.mock.calls[2][1]).toMatchObject({ content: "本机改写", previousNoteId: remote.id });
  expect(command.mock.calls[2][2]).not.toBe(command.mock.calls[1][2]);
});

it("keeps an absent or truncated conversation ambiguous and allows a separate manual save after release", async () => {
  const { history, confirm, click, host, command, button, draft } = await retryAfterTimeout(new ApiError("conflict", 409, null));
  history.mockResolvedValue([{ ...remote, bindingId: id(90) }]);
  await click("刷新记录");
  expect(host.textContent).not.toContain(remote.content);
  expect(host.textContent).toContain("尚未查到本会话的记录");
  confirm.mockReturnValueOnce(true);
  await click("已核对，停止重试");
  expect(button("已核对，保留我的修改")).toBeUndefined();
  expect(button("保存为新版本").disabled).toBe(true);
  await click("转为新会话");
  expect(command).toHaveBeenCalledTimes(2);
  expect(draft().value).toBe("本机改写");
  await click("保存到本人记录");
  expect(command.mock.calls[2][1]).toMatchObject({
    conversationId: expect.not.stringMatching(first.conversationId), previousNoteId: null, content: "本机改写",
  });
});

it("never unlocks from cached, failed or in-flight notes, and requires a new review after every retry", async () => {
  const { history, click, button, draft, command, host } = await retryAfterTimeout(new ApiError("conflict", 409, null));
  history.mockRejectedValueOnce(new ApiError("unavailable", 503, null));
  await click("刷新记录");
  expect(host.textContent).toContain("个人记录加载失败");
  expect(button("已核对，停止重试")).toBeUndefined();
  let finish!: (notes: CoordinationNote[]) => void;
  history.mockReturnValueOnce(new Promise<CoordinationNote[]>(resolve => { finish = resolve; }));
  await click("刷新记录");
  expect(button("已核对，停止重试")).toBeUndefined();
  expect(button("用原请求重试保存").disabled).toBe(true);
  await act(async () => finish([remote, latest, first]));
  await settle();
  expect(button("已核对，停止重试")).toBeTruthy();
  command.mockRejectedValueOnce(new ApiError("timeout", 504, null));
  await click("用原请求重试保存");
  expect(command.mock.calls[2].slice(0, 3)).toEqual(command.mock.calls[0].slice(0, 3));
  expect(button("已核对，停止重试")).toBeUndefined();
  expect(draft().readOnly).toBe(true);
});

it("ignores an interrupted review and forgets the private editor if the next read is denied", async () => {
  const { history, click, button, render, draft, session, command } = await retryAfterTimeout(new ApiError("error", 400, null));
  let finish!: (notes: CoordinationNote[]) => void;
  history.mockReturnValueOnce(new Promise<CoordinationNote[]>(resolve => { finish = resolve; }));
  await click("刷新记录");
  await render({ interrupted: true });
  await render();
  await act(async () => finish([remote, latest, first]));
  await settle();
  expect(button("已核对，停止重试")).toBeUndefined();
  expect(draft().readOnly).toBe(true);
  history.mockRejectedValueOnce(new ApiError("denied", 412, null));
  await click("刷新记录");
  expect(session.reset).toHaveBeenCalled();
  expect(draft()).toBeNull();
  expect(command).toHaveBeenCalledTimes(2);
});

it.each(["notes", "grant", "login", "expiry"])("rechecks %s after confirmation, before releasing the retry", async cause => {
  const { app, session, confirm, click, command, button, draft } = await retryAfterTimeout(new ApiError("invalid", 422, null));
  await click("刷新记录");
  confirm.mockImplementationOnce(() => {
    if (cause === "notes") session.client.setQueryData(["notes", board.viewerRevision, true], [latest, first]);
    if (cause === "grant") session.client.setQueryData(["board"], { ...board, bindings: [] });
    if (cause === "login") app.setQueryData(queryKeys.auth.session, null);
    if (cause === "expiry") vi.setSystemTime(Date.parse(grant.expiresAt));
    return true;
  });
  await click("已核对，停止重试");
  expect(command).toHaveBeenCalledTimes(2);
  expect(button("转为新会话")).toBeUndefined();
  if (cause === "notes") {
    expect(draft().readOnly).toBe(true);
    expect(button("已核对，停止重试")).toBeUndefined();
  } else {
    expect(session.reset).toHaveBeenCalled();
    expect(draft()).toBeNull();
  }
});

it("ignores a late receipt after interruption and never substitutes a new attempt on resume", async () => {
  const { render, click, command, draft, button } = await mount();
  await click("继续编辑");
  let finish!: (value: CoordinationWriteResult) => void;
  command.mockReturnValueOnce(new Promise<CoordinationWriteResult>(resolve => { finish = resolve; }));
  await click("保存为新版本");
  await render({ pending: true });
  expect(command.mock.calls[0][3].aborted).toBe(false);
  await render({ pending: true, interrupted: true });
  expect(command.mock.calls[0][3].aborted).toBe(true);
  await act(async () => finish(success));
  await render();
  expect(button("已保存")).toBeUndefined();
  expect(draft().readOnly).toBe(true);
  expect(command).toHaveBeenCalledOnce();
  await click("用原请求重试保存");
  expect(command.mock.calls[1].slice(0, 3)).toEqual(command.mock.calls[0].slice(0, 3));
});

it("requires an explicit local selection and instructions, then previews before replacing just that selection", async () => {
  const text = latest.content + "尾".repeat(1000);
  const { draft, request, click, generate, command, button } = await mount([{ ...latest, content: text }]);
  await click("继续编辑");
  await click("使用全文");
  input(request(), "简洁");
  expect(button("生成修改建议").disabled).toBe(true);
  await click("取消修改");
  draft().setSelectionRange(2, 4);
  await click("使用选段");
  expect(button("生成修改建议").disabled).toBe(true);
  input(request(), "改".repeat(1000));
  expect(button("生成修改建议").disabled).toBe(true);
  input(request(), "简洁");
  expect(generate).not.toHaveBeenCalled();
  generate.mockRejectedValueOnce(new Error("生成失败"));
  await click("生成修改建议");
  expect(draft().value).toBe(text);
  await click("重试修改");
  expect(generate).toHaveBeenCalledTimes(2);
  for (const [options] of generate.mock.calls) {
    expect(options).toEqual({
      mode: "edit", command: "简洁", original: "句子",
      signal: expect.any(AbortSignal), onProgress: expect.any(Function), onText: expect.any(Function),
    });
  }
  expect(draft().value).toBe(text);
  await click("采纳修改");
  expect(draft().value).toBe("上文新内容下文" + "尾".repeat(1000));
  expect(command).not.toHaveBeenCalled();
});

it("stops a full-text rewrite without applying late output, even without optional page tools", async () => {
  const { click, render, draft, request, generate, command, host } = await mount();
  await render({ renderTaskTools: undefined, renderNoteActions: undefined });
  await click("继续编辑");
  await click("使用全文");
  input(request(), "补充说明");
  let finish!: (value: string) => void;
  generate.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
  await click("生成修改建议");
  const [worker] = generate.mock.calls[0];
  expect(worker).toMatchObject({ mode: "edit", original: latest.content, command: "补充说明" });
  expect(worker).not.toHaveProperty("task");
  act(() => worker.onProgress(0.35));
  expect(host.textContent).toContain("35%");
  act(() => worker.onText("未完成的修改"));
  expect(host.textContent).toContain("正在生成修改建议");
  expect(host.textContent).toContain("未完成的修改");
  expect(draft()).toBeNull();
  await click("停止生成");
  expect(worker.signal.aborted).toBe(true);
  await act(async () => finish("迟到的建议"));
  expect(host.textContent).not.toContain("未完成的修改");
  expect(host.textContent).not.toContain("迟到的建议");
  expect(request().value).toBe("补充说明");
  expect(draft().value).toBe(latest.content);
  expect(command).not.toHaveBeenCalled();
});

it("keeps a generated task and unsaved content on cancelled replacement and explicitly starts an empty thread", async () => {
  const { click, host, command, button, draft, generate } = await mount();
  await click("套用任务");
  const task = host.querySelector("textarea")!;
  expect(task.value).toBe("整理");
  input(task, "长".repeat(1001));
  expect(task.value).toHaveLength(1001);
  expect(button("生成草稿").disabled).toBe(true);
  input(task, "整理");
  await click("生成草稿");
  await click("重新生成");
  await click("继续编辑");
  expect(generate).toHaveBeenCalledOnce();
  expect(generate.mock.calls[0][0]).toMatchObject({ ...grant.double, position: grant.position, task: "整理" });
  expect(generate.mock.calls[0][0]).not.toHaveProperty("original");
  expect(draft().value).toBe("新内容");
  await click("保存到本人记录");
  expect(command.mock.calls[0][1]).toMatchObject({ previousNoteId: null, content: "新内容" });
});

it.each([
  ["删除", "补充第 5 行的参考版本。", "请补充参考版本。"],
  ["新增", "请复核。", "请复核 3 次。"],
  ["重复", "第 5 行", "第 5 行和第 5 行"],
  ["调序", "先 3 后 2", "先 2 后 3"],
  ["符号", "金额 -3.50", "金额 +3.50"],
  ["负号", "金额 −3.50", "金额 3.50"],
  ["精度", "金额 -3.50", "金额 -3.5"],
  ["小数点", "参考值 .50", "参考值 50"],
  ["编号", "批号 0005", "批号 5"],
])("asks for manual review when an edit changes numeric text (%s) and keeps the original on decline", async (_, source, proposal) => {
  const { click, host, command, draft, request, generate } = await mount([{ ...latest, content: source }]);
  generate.mockResolvedValueOnce(proposal);
  await click("继续编辑");
  await click("使用全文");
  input(request(), "精简");
  await click("生成修改建议");
  expect(host.querySelector('[aria-label="本地 AI 修改"] [role="alert"]')?.textContent).toContain("逐项核对");
  expect(host.textContent).toContain(proposal);
  expect(draft().value).toBe(source);
  await click("保留原文");
  expect(draft().value).toBe(source);
  expect(command).not.toHaveBeenCalled();
});

it("flags the missing 全部 from the local edit without counting qualifiers outside the selection", async () => {
  const original = "请在确认之前仔细检查收到的全部资料。";
  const proposal = "请确认前仔细检查收到的资料。";
  const prefix = "仅限本人。";
  const content = prefix + original + "不得外发。";
  const { click, host, command, draft, request, generate } = await mount([{ ...latest, content }]);
  generate.mockResolvedValueOnce(proposal);
  await click("继续编辑");
  draft().setSelectionRange(prefix.length, prefix.length + original.length);
  await click("使用选段");
  input(request(), "改写为简短的一句中文提醒。");
  await click("生成修改建议");
  const preview = host.querySelector('[aria-label="本地 AI 修改"]')!;
  expect(preview.querySelector('[role="status"]')?.textContent).toBe("建议中“全部”少了 1 次。");
  expect(preview.querySelector('[role="alert"]')).toBeNull();
  expect(preview.textContent).toContain("核对事实、动作和否定");
  expect(draft().value).toBe(content);
  expect(command).not.toHaveBeenCalled();
  await click("采纳修改");
  expect(draft().value).toBe(prefix + proposal + "不得外发。");
  expect(command).not.toHaveBeenCalled();
});

it.each([
  ["核查资料。", "必须核查每一份资料。", "“必须”多了 1 次，“每一”多了 1 次"],
  ["仅限核查所有资料。", "仅限核查部分资料。", "“所有”少了 1 次，“部分”多了 1 次"],
  ["严禁转发全部门店资料。", "禁止转发门店资料。", "“严禁”少了 1 次，“全部”少了 1 次，“禁止”多了 1 次"],
  ["不得转发，不得复制，不得公开。", "不得转发、复制或公开。", "“不得”少了 2 次"],
  ["不超过上限，不少于下限。", "超过上限，少于下限。", "“不超过”少了 1 次，“不少于”少了 1 次，“超过”多了 1 次，“少于”多了 1 次"],
  ["安全部门每一年核查所有权。", "请按年核查权属。", ""],
])("reports only changed qualifier counts for %s", async (content, proposal, changes) => {
  const { click, host, command, draft, request, generate } = await mount([{ ...latest, content }]);
  generate.mockResolvedValueOnce(proposal);
  await click("继续编辑");
  await click("使用全文");
  input(request(), "精简");
  await click("生成修改建议");
  const preview = host.querySelector('[aria-label="本地 AI 修改"]')!;
  expect(preview.querySelector('[role="status"]')?.textContent).toBe(changes ? `建议中${changes}。` : undefined);
  expect(preview.querySelector('[role="alert"]')).toBeNull();
  await click("保留原文");
  expect(draft().value).toBe(content);
  expect(command).not.toHaveBeenCalled();
});

it("bounds the qualifier list alongside a single numeric warning without echoing free text", async () => {
  const content = "至少 2 份，至多 5 份。仅限指定部门使用，禁止转发，严禁复制，必须登记内部编号。";
  const { click, host, command, draft, request, generate } = await mount([{ ...latest, content }]);
  generate.mockResolvedValueOnce("请登记 4 份。");
  await click("继续编辑");
  await click("使用全文");
  input(request(), "精简");
  await click("生成修改建议");
  const preview = host.querySelector('[aria-label="本地 AI 修改"]')!;
  expect(preview.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(preview.querySelector('[role="alert"]')?.textContent).toContain("逐项核对");
  expect(preview.querySelectorAll('[role="status"]')).toHaveLength(1);
  const summary = preview.querySelector('[role="status"]')!.textContent!;
  expect(summary.match(/“[^”]+”/g)).toEqual(["“至少”", "“至多”", "“仅限”", "“禁止”"]);
  expect(summary).toContain("另有 2 个词");
  expect(summary).not.toMatch(/指定部门|内部编号/);
  expect(draft().value).toBe(content);
  expect(command).not.toHaveBeenCalled();
});

it.each([true, false])("does not imply correctness from matching numbers (identical = %s)", async identical => {
  const source = "请核对所有记录。第 5 行尚未签收，请不要发给对方。";
  const { click, host, draft, request, generate, command } = await mount([{ ...latest, content: source }]);
  generate.mockResolvedValueOnce(identical ? source : "请核对所有记录。第 5 行已签收，请发给对方。");
  await click("继续编辑");
  await click("使用全文");
  input(request(), "精简");
  await click("生成修改建议");
  const preview = host.querySelector('[aria-label="本地 AI 修改"]')!;
  expect(preview.querySelector('[role="alert"]')).toBeNull();
  expect(preview.querySelectorAll('[role="status"]')).toHaveLength(identical ? 1 : 0);
  expect(preview.textContent).toContain(identical ? "与原文相同" : "核对事实、动作和否定");
  expect(draft().value).toBe(source);
  expect(command).not.toHaveBeenCalled();
});

it("drops the editor, search and selected private version when the grant or employee role changes", async () => {
  const { render, draft, click, host, command } = await mount();
  await click("继续编辑");
  input(draft(), "本机私稿");
  await click("使用全文");
  await render({ board: { ...board, roles: ["admin"] } });
  expect(host.textContent).toBe("");
  await render();
  expect(draft()).toBeNull();
  expect(host.textContent).not.toContain(latest.content);
  await click("本人记录");
  await click("继续编辑");
  const replacement = { ...grant, version: 2 };
  await render({ board: { ...board, bindings: [replacement] }, grant: replacement });
  expect(draft()).toBeNull();
  expect(host.textContent).not.toContain(latest.content);
  expect(command).not.toHaveBeenCalled();
});

it("forgets the private workspace on a denied write instead of allowing an unscoped retry", async () => {
  const { session, command, draft, click, host } = await mount();
  await click("继续编辑");
  command.mockRejectedValueOnce(new ApiError("denied", 412, null));
  await click("保存为新版本");
  expect(session.reset).toHaveBeenCalledOnce();
  expect(draft()).toBeNull();
  expect(host.textContent).not.toContain(latest.content);
});
