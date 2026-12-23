// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { CoordinationBoard, SlackChannelBoard, SlackChannelResult } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { slackChannelApi } from "@/api/slackChannel";
import { refreshActiveQueries } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import { SlackChannel } from "./SlackChannel";

vi.mock("@/lib/router", () => ({ NavLink: "a" }));
vi.mock("@/api/slackChannel", () => ({ slackChannelApi: { board: vi.fn(), command: vi.fn(), receipt: vi.fn() } }));

const viewer: CoordinationBoard = {
  companyId: crypto.randomUUID(), userId: crypto.randomUUID(), viewerRevision: "a".repeat(64),
  accessExpiresAt: null, roles: ["owner"], canBind: true, canPropose: true, members: [], agents: [],
  goals: [], issues: [], bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
};
const identity = { user: { id: viewer.userId }, session: { userId: viewer.userId, id: "session" } };
const groupId = crypto.randomUUID();
const expiresAt = new Date(Date.now() + 600_000).toISOString();
const board: SlackChannelBoard = {
  companyId: viewer.companyId, userId: viewer.userId, viewerRevision: viewer.viewerRevision,
  enabled: true, canManage: true, installationRevision: "b".repeat(64), accessExpiresAt: expiresAt,
  installationExpiresAt: expiresAt,
  groups: [{
    id: groupId, version: 1, channelHint: "***5678", status: "active", expiresAt,
    direction: "inbound_ephemeral", messageType: "slash_command", hourlyLimit: 10,
  }],
  bindings: [{
    id: crypto.randomUUID(), groupId, userId: viewer.userId, version: 1, mine: true, userHint: "***1234",
    status: "pending", expiresAt, nonceExpiresAt: null, lastReceivedAt: null, receipt: null,
  }],
};
const nonce = { value: "x".repeat(43), expiresAt: new Date(Date.now() + 120_000).toISOString() };
const issued = { ...board, bindings: [{ ...board.bindings[0], version: 2, nonceExpiresAt: nonce.expiresAt }] };
const result = { board: issued, nonce, receipt: { id: crypto.randomUUID(), replayed: false } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

let client: QueryClient;
let host: HTMLDivElement;
let root: Root;
let visibility: DocumentVisibilityState;
const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!;
const input = () => host.querySelector<HTMLInputElement>("input[name=externalId]");
const render = (pending = false, suspended = false, blocked = false) => root.render(
  <QueryClientProvider client={client}>
    <div hidden={suspended} inert={suspended}>
      <div hidden={blocked} inert={blocked}><SlackChannel board={viewer} pending={pending} /></div>
    </div>
  </QueryClientProvider>,
);

// useContinuity hides Workspace on blur. It can stay hidden after focus
// until the board check settles, independently of BoardTabs' own guard.
function blurWorkspace() {
  vi.mocked(document.hasFocus).mockReturnValue(false);
  window.dispatchEvent(new Event("blur"));
  render(true, true);
}

function focusWorkspace() {
  vi.mocked(document.hasFocus).mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
}

beforeEach(async () => {
  visibility = "visible";
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  client = new QueryClient();
  client.setQueryData(queryKeys.auth.session, identity);
  vi.mocked(slackChannelApi.board).mockResolvedValue(board);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => render());
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("keeps the same owner's fields through a refetch, blocks submission and clears them on a session switch", async () => {
  act(() => button("授权群").click());
  const field = input()!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "C12345678");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    client.setQueryData(queryKeys.auth.session, { ...identity });
    render(true);
  });
  expect(input()).toBe(field);
  expect(button("确认授权群").disabled).toBe(true);
  await act(async () => render());
  const refresh = deferred<typeof identity>();
  act(() => { void client.fetchQuery({ queryKey: queryKeys.auth.session, queryFn: () => refresh.promise }); });
  expect(input()).toBeNull();
  await act(async () => refresh.resolve(identity));
  expect(input()?.value).toBe("C12345678");
  expect(button("确认授权群").disabled).toBe(false);
  await act(async () => {
    client.setQueryData(queryKeys.auth.session, { ...identity, session: { ...identity.session, id: "new" } });
    expect(input()).toBeNull();
    client.setQueryData(queryKeys.auth.session, identity);
  });
  expect(input()).toBeNull();
  expect(slackChannelApi.command).not.toHaveBeenCalled();
});

it("accepts an in-flight reply during a same-session refresh and never reveals it on focus", async () => {
  const write = deferred<SlackChannelResult>();
  vi.mocked(slackChannelApi.command).mockReturnValueOnce(write.promise);
  act(() => button("申请本人绑定码").click());
  const refresh = deferred<typeof identity>();
  act(blurWorkspace);
  act(() => {
    focusWorkspace();
    void client.fetchQuery({ queryKey: queryKeys.auth.session, queryFn: () => refresh.promise });
  });
  expect(vi.mocked(slackChannelApi.command).mock.calls[0][3].aborted).toBe(false);
  vi.mocked(slackChannelApi.board).mockResolvedValue(issued);
  await act(async () => write.resolve(result));
  expect(host.textContent).not.toContain(nonce.value);
  await act(async () => refresh.resolve(identity));
  expect(slackChannelApi.board).toHaveBeenCalledOnce();
  await act(async () => render());
  expect(host.textContent).not.toContain(nonce.value);
  await act(async () => button("核对并显示绑定码").click());
  expect(host.textContent).toContain(nonce.value);
  act(() => {
    blurWorkspace();
    expect(host.textContent).not.toContain(nonce.value);
  });
  act(focusWorkspace);
  await act(async () => render());
  expect(host.textContent).not.toContain(nonce.value);
  expect(button("核对并显示绑定码")).toBeDefined();
  await act(async () => {
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("pageshow"));
  });
  expect(button("核对并显示绑定码")).toBeUndefined();
  expect(slackChannelApi.command).toHaveBeenCalledOnce();
});

it.each(["group", "installation"])("stops a pending nonce at the %s deadline with the board detached", async parent => {
  vi.useFakeTimers({ shouldClearNativeTimers: true });
  const until = new Date(Date.now() + 1_000).toISOString();
  const limit = parent === "group" ? { groups: [{ ...board.groups[0], expiresAt: until }] } : { installationExpiresAt: until };
  vi.mocked(slackChannelApi.board).mockResolvedValueOnce({ ...board, ...limit, accessExpiresAt: until });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新渠道状态"]')!.click());
  const write = deferred<SlackChannelResult>();
  vi.mocked(slackChannelApi.command).mockReturnValueOnce(write.promise);
  act(() => button("申请本人绑定码").click());
  const signal = vi.mocked(slackChannelApi.command).mock.calls[0][3];
  act(blurWorkspace);
  expect(signal.aborted).toBe(false);
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(signal.aborted).toBe(true);
  await act(async () => write.resolve(result));
  vi.mocked(slackChannelApi.board).mockResolvedValue({ ...board, groups: [], bindings: [] });
  act(focusWorkspace);
  await act(async () => render());
  expect(button("核对并显示绑定码")).toBeUndefined();
  expect(button("只读查询原回执")).toBeUndefined();
  expect(slackChannelApi.receipt).not.toHaveBeenCalled();
  expect(slackChannelApi.command).toHaveBeenCalledOnce();
});

it("reconciles an interrupted request only on explicit lookup with its original input and key", async () => {
  const write = deferred<SlackChannelResult>();
  vi.mocked(slackChannelApi.command).mockReturnValueOnce(write.promise);
  act(() => button("申请本人绑定码").click());
  const [, command, key, signal] = vi.mocked(slackChannelApi.command).mock.calls[0];
  act(() => {
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(signal.aborted).toBe(true);
  await act(async () => {
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    write.resolve({ board, nonce: null, receipt: { id: crypto.randomUUID(), replayed: false } });
  });
  expect(slackChannelApi.receipt).not.toHaveBeenCalled();
  vi.mocked(slackChannelApi.receipt).mockResolvedValueOnce({
    board, nonce: null, receipt: { id: crypto.randomUUID(), replayed: true },
  });
  await act(async () => button("只读查询原回执").click());
  expect(slackChannelApi.receipt).toHaveBeenCalledWith(viewer, command, key, expect.any(AbortSignal));
  expect(slackChannelApi.command).toHaveBeenCalledOnce();
});

it.each(["recovery", "board failure", "board failure while blurred", "login failure"])("fences an in-flight nonce on %s and keeps only its lookup", async cause => {
  const write = deferred<SlackChannelResult>();
  vi.mocked(slackChannelApi.command).mockReturnValueOnce(write.promise);
  act(() => button("申请本人绑定码").click());
  const [, command, key, signal] = vi.mocked(slackChannelApi.command).mock.calls[0];
  if (cause === "recovery") {
    // Joining a poll emits no new fetch event. The login may settle before
    // React renders the workspace's mandatory hidden board check.
    const login = deferred<typeof identity>();
    const observer = new QueryObserver(client, {
      queryKey: queryKeys.auth.session, queryFn: () => login.promise, staleTime: Infinity,
    });
    const stop = observer.subscribe(() => {});
    await act(async () => {
      refreshActiveQueries(client, undefined, "poll");
      expect(signal.aborted).toBe(false);
      refreshActiveQueries(client);
      expect(signal.aborted).toBe(true);
      login.resolve(identity);
      render(true, true);
    });
    stop();
  } else if (cause === "login failure") {
    await act(async () => {
      await expect(client.fetchQuery({
        queryKey: queryKeys.auth.session, retry: false,
        queryFn: async () => { throw new ApiError("Unavailable", 503, null); },
      })).rejects.toMatchObject({ status: 503 });
      render(true, true);
    });
    // Retry the login read as Coordination does. A manual cache write can
    // leave the previous fetchFailureReason in place and cannot prove access.
    await act(async () => {
      await client.fetchQuery({ queryKey: queryKeys.auth.session, queryFn: async () => identity, retry: false });
    });
    expect(client.getQueryState(queryKeys.auth.session)).toMatchObject({
      status: "success", fetchStatus: "idle", fetchFailureReason: null,
    });
  } else if (cause === "board failure while blurred") {
    act(blurWorkspace);
    expect(signal.aborted).toBe(false);
    act(() => render(true, true, true));
    expect(signal.aborted).toBe(true);
    act(focusWorkspace);
  } else {
    // BoardTabs is already pending for a normal refresh when the board
    // fails and Coordination hides the still-mounted workspace.
    act(() => render(true));
    expect(signal.aborted).toBe(false);
    act(() => render(true, true));
  }
  expect(signal.aborted).toBe(true);
  vi.mocked(slackChannelApi.board).mockResolvedValue(issued);
  await act(async () => write.resolve(result));
  expect(slackChannelApi.board).toHaveBeenCalledOnce();
  expect(button("只读查询原回执")).toBeUndefined();
  await act(async () => render());
  expect(slackChannelApi.board).toHaveBeenCalledTimes(2);
  expect(button("核对并显示绑定码")).toBeUndefined();
  expect(slackChannelApi.receipt).not.toHaveBeenCalled();
  vi.mocked(slackChannelApi.receipt).mockResolvedValueOnce({
    board: issued, nonce: null, receipt: { id: crypto.randomUUID(), replayed: true },
  });
  await act(async () => button("只读查询原回执").click());
  expect(slackChannelApi.receipt).toHaveBeenCalledWith(viewer, command, key, expect.any(AbortSignal));
  expect(slackChannelApi.command).toHaveBeenCalledOnce();
});

it("cancels a reveal read on suspension and never restores the old code or copy action", async () => {
  vi.mocked(slackChannelApi.command).mockResolvedValueOnce(result);
  vi.mocked(slackChannelApi.board).mockResolvedValue(issued);
  await act(async () => button("申请本人绑定码").click());
  const reveal = deferred<SlackChannelBoard>();
  vi.mocked(slackChannelApi.board).mockReturnValueOnce(reveal.promise);
  act(() => button("核对并显示绑定码").click());
  const signal = vi.mocked(slackChannelApi.board).mock.calls.at(-1)![1];
  act(() => render(true, true));
  expect(signal.aborted).toBe(true);
  await act(async () => reveal.resolve(issued));
  await act(async () => render());
  expect(host.textContent).not.toContain(nonce.value);
  expect(button("复制整行命令")).toBeUndefined();
  expect(button("核对并显示绑定码")).toBeUndefined();
});

it("does not poll an empty disabled channel on routine workspace or login refreshes", async () => {
  vi.mocked(slackChannelApi.board).mockResolvedValue({
    ...board, enabled: false, groups: [], bindings: [], installationRevision: null,
    installationExpiresAt: null, accessExpiresAt: null,
  });
  const refresh = () => host.querySelector<HTMLButtonElement>('[aria-label="刷新渠道状态"]')!.click();
  await act(async () => refresh());
  vi.mocked(slackChannelApi.board).mockClear();
  act(blurWorkspace);
  act(focusWorkspace);
  act(() => render(true));
  await act(async () => render());
  await act(async () => {
    await client.fetchQuery({ queryKey: queryKeys.auth.session, queryFn: async () => identity });
  });
  expect(slackChannelApi.board).not.toHaveBeenCalled();
  await act(async () => refresh());
  expect(slackChannelApi.board).toHaveBeenCalledOnce();
});
