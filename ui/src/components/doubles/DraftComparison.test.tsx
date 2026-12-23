// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CoordinationBoard, CoordinationNote } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "@/api/client";
import { coordinationApi } from "@/api/coordination";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import * as diff from "@/lib/line-diff";
import * as model from "@/lib/puqi-model";
import { queryKeys } from "@/lib/queryKeys";
import type { DoubleBinding } from "./access";
import { DraftWorkspace } from "./DraftWorkspace";

vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const createdAt = "2026-01-01T00:00:00.000Z";
const grant: DoubleBinding = {
  id: id(1), agentId: id(2), userId: "a", version: 1, position: "采购", role: "primary",
  double: { name: "采购助手", instructions: "整理要点" }, issueId: null, revokedAt: null, canRevoke: false,
  createdAt, expiresAt: "2026-01-01T00:01:00.000Z", grantedByUserId: "b",
};
const board: CoordinationBoard = {
  companyId: id(3), userId: grant.userId, viewerRevision: "a".repeat(64), accessExpiresAt: null,
  roles: ["employee"], canBind: false, canPropose: false, members: [], goals: [], agents: [], bindings: [grant],
  issues: [], bindingIssues: [], proposals: [], cards: [], todo: [], waiting: [],
};
const head: CoordinationNote = {
  id: id(4), agentId: grant.agentId, bindingId: grant.id, conversationId: id(5),
  content: "标题\n新行\n结尾", createdAt, version: 1, remindAt: null,
};
const old = { ...head, id: id(6), content: "标题\n<em>旧行</em>\n结尾" };
const remote = { ...head, id: id(7), content: "别处新增的行" };
type Props = ComponentProps<typeof DraftWorkspace>;

function input(element: HTMLTextAreaElement | HTMLInputElement, text: string) {
  act(() => {
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, text);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function mount(notes: CoordinationNote[] = [head, old]) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(createdAt));
  const app = new QueryClient();
  app.setQueryData(queryKeys.auth.session, { session: { id: "s", userId: "a" }, user: { id: "a" } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["board"], board);
  const session: Props["session"] = {
    board, client, checking: false, fetching: false, error: null, resetMessage: "", reset: vi.fn(),
    dismissReset: vi.fn(), recheck: vi.fn(), refresh: () => { void client.invalidateQueries({ queryKey: ["notes"] }); },
  };
  const history = vi.spyOn(coordinationApi, "notes").mockResolvedValue(notes);
  const command = vi.spyOn(coordinationApi, "command").mockResolvedValue({ board, receipt: { id: id(8), replayed: false } });
  const generate = vi.spyOn(model, "generateDraft").mockResolvedValue("建议替换");
  const compare = vi.spyOn(diff, "buildLineDiff");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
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
      <DraftWorkspace session={session} board={board} grant={grant} interrupted={false} pending={false} {...overrides} />
    </QueryClientProvider>);
  });
  const button = (label: string, parent: Element = host) =>
    [...parent.querySelectorAll("button")].find(item => item.textContent === label)!;
  const click = async (label: string, parent?: Element) => {
    await act(async () => button(label, parent).click());
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  };
  const panel = () => host.querySelector<HTMLElement>('[aria-label="草稿差异对照"]')!;
  const draft = () => host.querySelector<HTMLTextAreaElement>('[aria-label="草稿正文"]')!;
  await render();
  await click("本人记录");
  return { app, host, session, render, click, button, panel, draft, history, confirm, command, generate, compare };
}

it("compares only an opened search hit against its own server-ordered head, using literal numbered lines", async () => {
  const other = { ...head, conversationId: id(20), id: id(21), content: "另一个会话" };
  const middle = { ...head, id: id(22), content: "旧行二" };
  const { host, app, click, panel, command, history, compare, generate } = await mount([
    other, { ...head, bindingId: id(30), content: "其他岗位" }, head, middle, old,
  ]);
  input(host.querySelector<HTMLInputElement>('input[type="search"]')!, "旧行");
  expect(compare).not.toHaveBeenCalled();
  const articles = host.querySelectorAll("article");
  expect(articles).toHaveLength(3);
  await click("与最新版对照", articles[2]);
  expect(compare).toHaveBeenCalledWith(old.content, head.content);
  expect(panel().closest(`.${ANALYTICS_NO_CAPTURE_CLASS}`)).toBeTruthy();
  expect(panel().textContent).toContain("第 1 版 → 新 · 最新版（第 3 版）");
  expect(panel().querySelector("em")).toBeNull();
  expect([...panel().querySelectorAll("tbody tr")].map(row => [...row.children].map(cell => cell.textContent))).toEqual([
    ["1", "1", "= 相同", "标题"],
    ["2", "", "− 删除", "<em>旧行</em>"],
    ["", "2", "+ 新增", "新行"],
    ["3", "3", "= 相同", "结尾"],
  ]);
  await click("与最新版对照", articles[1]);
  expect(compare).toHaveBeenLastCalledWith(middle.content, head.content);
  expect(host.querySelectorAll('[aria-label="草稿差异对照"]')).toHaveLength(1);
  expect(panel().textContent).not.toContain("<em>");
  await click("与最新版对照", articles[1]);
  expect(panel()).toBeNull();
  expect(history).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  expect(JSON.stringify(app.getQueriesData({}))).not.toContain("旧行");
});

it.each(["conflict", "abandoned"])("shows what would be omitted from the saved head only after %s", async outcome => {
  const { click, button, panel, command, history, compare, draft, confirm } = await mount();
  await click("继续编辑");
  input(draft(), "我的修改");
  history.mockResolvedValue([remote, head, old]);
  command.mockRejectedValueOnce(outcome === "conflict"
    ? new ApiError("conflict", 409, { error: "会话笔记版本不一致，请刷新核对后再保存" })
    : new ApiError("timeout", 504, null));
  await click("保存为新版本");
  if (outcome === "abandoned") {
    await click("刷新记录");
    expect(button("对照本机修改")).toBeUndefined();
    expect(draft().readOnly).toBe(true);
    confirm.mockReturnValueOnce(true);
    await click("已核对，停止重试");
  }
  expect(compare).not.toHaveBeenCalled();
  await click("对照本机修改");
  expect(compare).toHaveBeenCalledWith(remote.content, "我的修改");
  expect(panel().textContent).toContain("已保存最新版（第 3 版） → 新 · 本机编辑");
  expect(button("保存为新版本").disabled).toBe(true);
  input(draft(), "重新斟酌");
  expect(panel().textContent).toContain("重新斟酌");
  expect(panel().textContent).not.toContain("我的修改");
  await click("已核对，保留我的修改");
  expect(panel()).toBeNull();
  expect(draft().value).toBe("重新斟酌");
  expect(command).toHaveBeenCalledOnce();
  await click("保存为新版本");
  expect(command.mock.calls[1][1]).toMatchObject({ previousNoteId: remote.id, content: "重新斟酌" });
});

it.each(["选段", "全文"])("compares only the requested %s with the local proposal and never applies it on open", async mode => {
  const content = head.content + " 99";
  const { host, click, draft, panel, compare, generate, command, render } = await mount([{ ...head, content }]);
  await click("继续编辑");
  draft().setSelectionRange(3, 5);
  await click(`使用${mode}`);
  input(host.querySelector<HTMLTextAreaElement>('[aria-label="修改要求"]')!, "精简");
  await click("生成修改建议");
  expect(compare).not.toHaveBeenCalled();
  const original = mode === "选段" ? "新行" : content;
  expect(generate.mock.calls[0][0]).toMatchObject({ mode: "edit", command: "精简", original });
  const warning = host.querySelector('[aria-label="本地 AI 修改"] [role="alert"]');
  expect(!!warning).toBe(mode === "全文");
  await click("对照修改建议");
  expect(compare).toHaveBeenCalledWith(original, "建议替换");
  if (mode === "选段") expect(panel().textContent).not.toMatch(/标题|结尾|99/);
  expect(draft().value).toBe(content);
  await render({ pending: true });
  expect(panel()).toBeNull();
  await render();
  expect(panel()).toBeNull();
  await click("采纳修改");
  expect(draft().value).toBe(mode === "选段" ? "标题\n建议替换\n结尾 99" : "建议替换");
  expect(generate).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
});

it.each(["company", "grant", "login"])("unmounts an open comparison when the %s changes", async cause => {
  const { click, app, panel, render, button } = await mount();
  await click("查看更早版本");
  await click("与最新版对照");
  expect(panel()).toBeTruthy();
  if (cause === "company") await render({ board: { ...board, companyId: id(50) } });
  if (cause === "grant") {
    const replacement = { ...grant, version: 2 };
    await render({ board: { ...board, bindings: [replacement] }, grant: replacement });
  }
  if (cause === "login") {
    app.setQueryData(queryKeys.auth.session, null);
    await render();
  }
  expect(panel()).toBeNull();
  expect(button("与最新版对照")).toBeUndefined();
});

it("drops comparisons during authority checks and rejects a click on an outdated notes snapshot", async () => {
  const { session, click, render, panel, button, compare } = await mount();
  await click("查看更早版本");
  await click("与最新版对照");
  expect(panel()).toBeTruthy();
  await render({ session: { ...session, checking: true } });
  expect(panel()).toBeNull();
  expect(button("与最新版对照")).toBeUndefined();
  await render();
  expect(panel()).toBeNull();
  const previous = button("与最新版对照");
  compare.mockClear();
  act(() => {
    session.client.setQueryData(["notes", board.viewerRevision, true], [remote, head, old]);
    previous.click();
  });
  expect(compare).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  await click("与最新版对照");
  expect(compare).toHaveBeenCalledWith(head.content, remote.content);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(panel()).toBeNull();
  expect(button("与最新版对照")).toBeUndefined();
});

it.each([1, 3000])("falls back before allocating the matrix or creating thousands of rows (%i new lines)", async count => {
  const before = "开头" + "\n".repeat(3000) + "旧末行";
  const after = "新开头" + "\n".repeat(count) + "新末行";
  const { click, panel, compare } = await mount([{ ...head, content: after }, { ...old, content: before }]);
  compare.mockImplementation(() => { throw new Error("Unbounded line diff"); });
  await click("查看更早版本");
  await click("与最新版对照");
  expect(compare).not.toHaveBeenCalled();
  expect(panel().querySelectorAll("*").length).toBeLessThan(20);
  expect([...panel().querySelectorAll('p[tabindex="0"]')].map(p => p.textContent)).toEqual([before, after]);
});
