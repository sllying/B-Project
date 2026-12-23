// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BoardBootstrapSession, CoordinationBoard, CoordinationWriteResult } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { authApi, AuthApiError } from "@/api/auth";
import { ApiError } from "@/api/client";
import { coordinationApi } from "@/api/coordination";
import { recheckActiveSession } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import Coordination from "./Coordination";

vi.mock("@/lib/router", () => ({
  Link: "a", NavLink: "a", useLocation: () => window.location, useParams: () => ({ companyPrefix: "A" }),
  useSearchParams: () => [new URLSearchParams("section=people"), vi.fn()],
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({
  selectedCompanyId: "company", selectedCompany: { id: "company", issuePrefix: "A" },
}) }));
vi.mock("@/components/PageTabBar", () => ({ PageTabBar: () => null }));
vi.mock("@/components/coordination/SlackChannel", () => ({ SlackChannel: () => null }));
vi.mock("@/components/devices/DeviceEntry", () => ({ DeviceEntry: () => null }));
vi.mock("@/components/assistant-handoffs/AssistantEntry", () => ({ AssistantEntry: () => null }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  // Session, board and notebook observers can each enable the next read.
  for (let turn = 0; turn < 4; turn++) await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}

async function mount(inFlight = false) {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    client.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const login = { session: { id: "S1", userId: "user" }, user: { id: "user" } } as BoardBootstrapSession;
  client.setQueryData(queryKeys.auth.session, login);
  const session = vi.spyOn(authApi, "getSession").mockResolvedValue(login);
  const viewer: CoordinationBoard = {
    companyId: "company", userId: "user", viewerRevision: "a".repeat(64), accessExpiresAt: null,
    roles: ["employee"], canBind: false, canPropose: false, members: [], agents: [], goals: [],
    issues: [], bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
  };
  const board = vi.spyOn(coordinationApi, "board").mockResolvedValue(viewer);
  const notes = vi.spyOn(coordinationApi, "notes").mockResolvedValue([]);
  const late = deferred<CoordinationWriteResult>();
  const result = { board: viewer, receipt: { id: crypto.randomUUID(), replayed: true } };
  const send = vi.spyOn(coordinationApi, "command").mockResolvedValue(result);
  if (inFlight) send.mockReturnValueOnce(late.promise);
  else send.mockRejectedValueOnce(new ApiError("Timeout", 504, null));
  await act(async () => root.render(<QueryClientProvider client={client}><Coordination /></QueryClientProvider>));
  await settle();
  const field = host.querySelector("textarea")!;
  const edit = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  edit("待核笔记");
  await act(async () => {
    field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  });
  const click = (label: string) => act(async () => {
    [...host.querySelectorAll("button")].find(button => button.textContent === label)!.click();
  });
  const waiting = () => host.querySelector('[aria-label="待核对的提交"]');
  return { host, field, client, session, board, notes, login, viewer, send, late, result, edit, click, waiting };
}

it("keeps the original in-flight note hidden until both login and board have been rechecked", async () => {
  const { host, field, client, session, board, notes, login, viewer, send, late, result, click, waiting } = await mount(true);
  const answer = deferred<BoardBootstrapSession>();
  const access = deferred<CoordinationBoard>();
  session.mockReturnValueOnce(answer.promise);
  board.mockReturnValueOnce(access.promise);
  act(() => { recheckActiveSession(client); });
  await settle();
  expect(send.mock.calls[0][3].aborted).toBe(true);
  expect(field.closest("[hidden][inert]")).toBeTruthy();
  expect(field.disabled).toBe(true);
  expect(board).toHaveBeenCalledOnce();
  expect(notes).toHaveBeenCalledOnce();
  await act(async () => { answer.resolve(login); });
  await settle();
  expect(board).toHaveBeenCalledTimes(2);
  expect(field.closest("[hidden][inert]")).toBeTruthy();
  await act(async () => { access.resolve(viewer); });
  await settle();
  await act(async () => { late.resolve(result); });
  expect(host.querySelector("textarea")).toBe(field);
  expect(field.closest("[hidden][inert]")).toBeNull();
  expect(field.value).toBe("待核笔记");
  expect(waiting()).toBeTruthy();
  expect(JSON.stringify(client.getQueryCache().getAll().map(query => query.state))).not.toContain(field.value);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  await click("不重发，刷新核对");
  await settle();
  expect(send).toHaveBeenCalledOnce();
  await click("用原请求重试");
  await settle();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][1]).toBe(send.mock.calls[0][1]);
  expect(send.mock.calls[1][2]).toBe(send.mock.calls[0][2]);
  expect(waiting()).toBeNull();
  expect(field.value).toBe("");
});

it("preserves a later draft and an uncertain note through a temporary session failure", async () => {
  const { field, client, session, send, edit, click, waiting } = await mount();
  edit("未提交的新笔记");
  session.mockRejectedValueOnce(new AuthApiError("Unavailable", 503, null));
  await act(async () => { await client.refetchQueries({ queryKey: queryKeys.auth.session }); });
  await settle();
  expect(field.closest("[hidden][inert]")).toBeTruthy();
  await click("重试");
  await settle();
  expect(field.closest("[hidden][inert]")).toBeNull();
  expect(waiting()).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
  await click("用原请求重试");
  await settle();
  expect(waiting()).toBeNull();
  expect(field.value).toBe("未提交的新笔记");
});

it.each(["login", "revision", "role", "denial", "pagehide"])("discards the note and queue on %s", async change => {
  const { host, field, client, board, login, viewer, send, waiting } = await mount();
  expect(waiting()).toBeTruthy();
  if (change === "login") {
    act(() => {
      client.setQueryData(queryKeys.auth.session, { ...login, session: { ...login.session, id: "S2" } });
      client.setQueryData(queryKeys.auth.session, login);
    });
  } else if (change === "pagehide") {
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(host.querySelector("textarea")).toBeNull();
    act(() => { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
  } else {
    if (change === "denial") board.mockRejectedValueOnce(new ApiError("Denied", 403, null));
    else if (change === "role") board.mockResolvedValue({ ...viewer, roles: ["employee", "supervisor"] });
    else board.mockResolvedValue({ ...viewer, viewerRevision: "b".repeat(64) });
    await act(async () => { recheckActiveSession(client); });
  }
  await settle();
  expect(host.contains(field)).toBe(false);
  expect(waiting()).toBeNull();
  expect(send).toHaveBeenCalledOnce();
});
