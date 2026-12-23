// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BoardBootstrapSession, CoordinationBoard } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistantHandoffsApi } from "@/api/assistantHandoffs";
import { authApi, AuthApiError } from "@/api/auth";
import { ApiError } from "@/api/client";
import { continuityApi } from "@/api/continuity";
import { coordinationApi } from "@/api/coordination";
import { devicesApi } from "@/api/devices";
import { executionApi } from "@/api/execution";
import { healthApi } from "@/api/health";
import { useAssistantSession } from "@/components/assistant-handoffs/AssistantSession";
import { useDeviceSession } from "@/components/devices/DeviceSession";
import { ExecutionRequests } from "@/components/execution/ExecutionRequests";
import { LiveUpdatesProvider } from "@/context/LiveUpdatesProvider";
import * as coordination from "@/hooks/useCoordination";
import { useExecution } from "@/hooks/useExecution";
import { ConnectivityProvider, createConnectivityStore } from "@/lib/connectivity";
import { bindConnectivity, createAppQueryClient, TRANSIENT_RETRY_DELAYS_MS } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import * as router from "@/lib/router";
import Coordination from "./Coordination";

vi.mock("@/lib/router", () => ({
  Link: "a", NavLink: "a", useLocation: () => window.location, useParams: () => ({ companyPrefix: "A" }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/components/PageTabBar", () => ({ PageTabBar: () => null }));
vi.mock("@/components/coordination/SlackChannel", () => ({ SlackChannel: () => null }));
vi.mock("@/context/ToastContext", () => {
  const pushToast = vi.fn();
  return { useToastActions: () => ({ pushToast }) };
});
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({
  selectedCompanyId: "company", selectedCompany: { id: "company", issuePrefix: "A" },
}) }));

function queueAttempts(
  assistant: NonNullable<ReturnType<typeof useAssistantSession>>,
  device: NonNullable<ReturnType<typeof useDeviceSession>>,
) {
  const scope = { companyId: "company", userId: "user", viewerRevision: "a".repeat(64), until: Infinity };
  act(() => {
    assistant.update([{ ...scope, key: "handoff", input: { action: "revoke", handoffId: "item", handoffVersion: 1 } }]);
    device.update([{ ...scope, key: "device", input: { action: "revoke", bindingId: "binding", generation: 1 } }]);
  });
}

it.each(["same", "other", "switched-back", "denied", "board-denied"] as const)("retries a failed login in place with %s access", async next => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  onTestFinished(() => {
    act(() => root.unmount());
    client.clear();
    vi.restoreAllMocks();
  });
  const login = (id: string) => ({ session: { id, userId: "user" }, user: { id: "user" } } as BoardBootstrapSession);
  client.setQueryData(queryKeys.auth.session, login("S1"));
  const read = vi.spyOn(authApi, "getSession")
    .mockRejectedValueOnce(new AuthApiError("Unavailable", 503, null))
    .mockResolvedValue(login(next === "other" ? "S2" : "S1"));
  const execution = vi.spyOn(ExecutionRequests.prototype, "nextExpiry");
  let assistant: NonNullable<ReturnType<typeof useAssistantSession>>;
  let device: NonNullable<ReturnType<typeof useDeviceSession>>;
  let boardError: ApiError | null = null;
  const board = vi.spyOn(coordination, "useCoordinationBoard").mockImplementation(function useProbe() {
    assistant = useAssistantSession()!;
    device = useDeviceSession()!;
    return {
      client, board: undefined, error: boardError, fetching: true, checking: false, refresh: vi.fn(),
      reset: vi.fn(), recheck: vi.fn(), resetMessage: "", dismissReset: vi.fn(),
    };
  });
  const render = () => act(async () => { root.render(<QueryClientProvider client={client}><Coordination /></QueryClientProvider>); });
  await render();
  const original = execution.mock.contexts[0];
  queueAttempts(assistant!, device!);
  await act(async () => { await client.refetchQueries({ queryKey: queryKeys.auth.session }); });
  await render();
  board.mockClear();
  await render();
  expect(board).not.toHaveBeenCalled();
  expect(host.querySelector("[hidden][inert]")).toBeTruthy();
  const retry = () => act(async () => { host.querySelector("button")!.click(); });
  if (next === "switched-back") {
    // Both changes can land before React renders the restored board.
    read.mockImplementationOnce(async () => {
      client.setQueryData(queryKeys.auth.session, login("S2"));
      return login("S1");
    });
  }
  if (next === "denied") {
    read.mockRejectedValueOnce(new AuthApiError("Denied", 403, null));
    await retry();
    await render();
    expect(host.querySelector("[hidden][inert]")).toBeNull();
    expect(board).not.toHaveBeenCalled();
  }
  if (next === "board-denied") boardError = new ApiError("Denied", 403, null);
  await retry();
  await render();
  if (boardError) {
    expect(host.querySelector("[hidden][inert]")).toBeNull();
    boardError = null;
    await retry();
    await render();
  }
  expect(read).toHaveBeenCalledTimes(next === "denied" ? 3 : 2);
  expect(board).toHaveBeenCalled();
  expect(assistant!.attempts.map(item => item.key)).toEqual(next === "same" ? ["handoff"] : []);
  expect(device!.attempts.map(item => item.key)).toEqual(next === "same" ? ["device"] : []);
  expect(execution.mock.contexts.at(-1) === original).toBe(next === "same");
});

async function mountWithRetries(live = false, initialBoard?: CoordinationBoard) {
  vi.useFakeTimers();
  const sockets: { onopen?: () => void; onclose?: () => void }[] = [];
  if (live) {
    vi.spyOn(healthApi, "get").mockResolvedValue({ status: "ok", deploymentMode: "authenticated" });
    vi.stubGlobal("WebSocket", class {
      readyState = 1;
      onopen?: () => void;
      constructor() { sockets.push(this); }
      send() {}
      close() {}
    });
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  const connectivity = createConnectivityStore({ probe: async () => ({ reachable: true }) });
  const client = createAppQueryClient({ connectivity }, { defaultOptions: { queries: { staleTime: 30_000 } } });
  const unbind = bindConnectivity(client, connectivity);
  onTestFinished(() => {
    act(() => root.unmount());
    unbind();
    connectivity.dispose();
    client.clear();
    onlineManager.setOnline(true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const queryKey = queryKeys.auth.session;
  const login = { session: { id: "S1", userId: "user" }, user: { id: "user" } } as BoardBootstrapSession;
  client.setQueryData(queryKey, login);
  const read = vi.spyOn(authApi, "getSession").mockResolvedValue(login);
  const board = vi.spyOn(coordinationApi, "board").mockImplementation(() => new Promise<never>(() => {}));
  if (initialBoard) board.mockResolvedValue(initialBoard);
  const execution = vi.spyOn(ExecutionRequests.prototype, "nextExpiry");
  const render = (key: string) => act(async () => {
    const page = <Coordination key={key} />;
    root.render(<QueryClientProvider client={client}>
      <ConnectivityProvider store={connectivity}>
        {live ? <LiveUpdatesProvider>{page}</LiveUpdatesProvider> : page}
      </ConnectivityProvider>
    </QueryClientProvider>);
  });
  await render("initial");
  if (live) await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
    sockets[0].onopen!();
  });
  expect(board).toHaveBeenCalledTimes(1);
  return {
    host, login, read, board, execution, render, client, connectivity, sockets,
    state: () => client.getQueryState(queryKey),
    holdReply() {
      let finish!: (value: BoardBootstrapSession) => void;
      read.mockReturnValueOnce(new Promise<BoardBootstrapSession>(resolve => { finish = resolve; }));
      return (value = login) => act(async () => {
        finish(value);
        await vi.advanceTimersByTimeAsync(2_000);
      });
    },
    refetch: (ms = 1) => act(async () => {
      void client.refetchQueries({ queryKey, exact: true });
      await vi.advanceTimersByTimeAsync(ms);
    }),
    retry: () => act(async () => {
      host.querySelector("button")!.click();
      await vi.advanceTimersByTimeAsync(1);
    }),
  };
}

it.each(["active", "read_only", "denied"] as const)("reconciles pending withdrawals after a policy 503 and %s", async outcome => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(router, "useSearchParams").mockReturnValue([new URLSearchParams("section=assistance"), vi.fn()]);
  const scope = { companyId: "company", userId: "user", viewerRevision: "a".repeat(64), accessExpiresAt: null };
  const viewer: CoordinationBoard = {
    ...scope, roles: ["employee"], canBind: false, canPropose: false, members: [], agents: [], goals: [],
    issues: [], bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
  };
  const useBoard = coordination.useCoordinationBoard;
  let device!: NonNullable<ReturnType<typeof useDeviceSession>>;
  let assistant!: NonNullable<ReturnType<typeof useAssistantSession>>;
  vi.spyOn(coordination, "useCoordinationBoard").mockImplementation(function useProbe(scope, visit) {
    device = useDeviceSession()!;
    assistant = useAssistantSession()!;
    return useBoard(scope, visit);
  });
  const tools = { ...scope, enabled: false, canManage: false };
  vi.spyOn(devicesApi, "board").mockResolvedValue({ ...tools, bindings: [], jobs: [] });
  vi.spyOn(assistantHandoffsApi, "board").mockResolvedValue({ ...tools, handoffs: [] });
  let fail!: (error: ApiError) => void;
  const late = new Promise<never>((_, reject) => { fail = reject; });
  const deviceLookup = vi.spyOn(devicesApi, "receipt").mockReturnValue(late);
  const assistantLookup = vi.spyOn(assistantHandoffsApi, "receipt").mockReturnValue(late);
  const { host, board, execution, retry } = await mountWithRetries(false, viewer);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  const original = execution.mock.contexts[0];
  const canLeave = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  queueAttempts(assistant, device);
  const click = (label: string) => act(async () => {
    [...host.querySelectorAll("button")].find(button => button.textContent === label)!.click();
  });
  await click("桌面设备");
  await click("自带助手");
  const lookups = [...host.querySelectorAll("button")].filter(button => button.textContent === "核对原回执");
  await act(async () => { for (const button of lookups) button.click(); });
  expect(deviceLookup.mock.calls[0][1].aborted).toBe(false);
  expect(assistantLookup.mock.calls[0][1].aborted).toBe(false);

  // The same membership can gain a finite grant or enter the read-only period.
  const at = (delta: number) => new Date(Date.now() + delta).toISOString();
  const accessExpiresAt = at(60_000);
  board.mockResolvedValue({ ...viewer, accessExpiresAt });
  const policy = vi.spyOn(continuityApi, "board").mockRejectedValueOnce(new ApiError("Busy", 503, null));
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[aria-label="刷新工作台"]')!.click();
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(policy).toHaveBeenCalledOnce();
  expect(deviceLookup.mock.calls[0][1].aborted).toBe(true);
  expect(assistantLookup.mock.calls[0][1].aborted).toBe(true);
  expect(device.attempts.map(item => item.key)).toEqual(["device"]);
  expect(assistant.attempts.map(item => item.key)).toEqual(["handoff"]);
  expect(canLeave()).toBe(false);

  if (outcome === "denied") policy.mockRejectedValueOnce(new ApiError("Denied", 403, null));
  else policy.mockResolvedValueOnce({
    ...scope, accessExpiresAt, asOf: at(0), canExport: false, ledger: null,
    policy: outcome === "read_only"
      ? { state: outcome, effectiveAt: at(-1), readOnlyUntil: accessExpiresAt, retainUntil: at(70_000),
        backupRotateAt: at(80_000), pointsPolicy: "manual_review" }
      : { state: outcome, effectiveAt: null, readOnlyUntil: null, retainUntil: null, backupRotateAt: null, pointsPolicy: null },
  });
  await retry();
  await act(async () => fail(new ApiError("Late response", 503, null)));
  expect(policy).toHaveBeenCalledTimes(2);
  expect(deviceLookup).toHaveBeenCalledOnce();
  expect(assistantLookup).toHaveBeenCalledOnce();
  expect(device.attempts.map(item => item.key)).toEqual(outcome === "active" ? ["device"] : []);
  expect(assistant.attempts.map(item => item.key)).toEqual(outcome === "active" ? ["handoff"] : []);
  expect(canLeave()).toBe(outcome !== "active");
  expect(execution.mock.contexts.at(-1)).toBe(original);
});

it.each([401, 403, "logout", "expired grant"] as const)("keeps the editor, POST and receipt through fallback polls until %s", async loss => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(router, "useSearchParams").mockReturnValue([new URLSearchParams("section=people"), vi.fn()]);
  vi.spyOn(coordinationApi, "notes").mockResolvedValue([]);
  let fail!: () => void;
  const send = vi.spyOn(coordinationApi, "command").mockImplementation(() => new Promise<never>((_, reject) => {
    fail = () => reject(new ApiError("Timeout", 504, null));
  }));
  const viewer: CoordinationBoard = {
    companyId: "company", userId: "user", viewerRevision: "a".repeat(64), accessExpiresAt: null,
    roles: ["employee"], canBind: false, canPropose: false, members: [], agents: [], goals: [],
    issues: [], bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
  };
  const { host, read, sockets, holdReply, connectivity, board } = await mountWithRetries(true, viewer);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  const field = host.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "待核笔记");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  });
  const answer = holdReply();
  await act(async () => {
    sockets[0].onclose!();
    await vi.advanceTimersByTimeAsync(15_001);
  });
  expect(connectivity.getSnapshot().status).toBe("online");
  expect(read).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][3].aborted).toBe(false);
  expect(host.querySelector("textarea")).toBe(field);
  await act(async () => fail());
  await answer();
  await act(async () => vi.advanceTimersByTimeAsync(15_001));
  expect(read).toHaveBeenCalledTimes(2);
  expect(host.querySelector("textarea")).toBe(field);
  expect(field.value).toBe("待核笔记");
  expect(host.querySelector('[aria-label="待核对的提交"]')).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();

  // The board refreshes every 30s and the shared login every 15s.
  if (loss === "expired grant") board.mockResolvedValue({ ...viewer, accessExpiresAt: new Date(0).toISOString() });
  else if (loss === "logout") read.mockResolvedValueOnce(null);
  else read.mockRejectedValueOnce(new AuthApiError("Denied", loss, null));
  await act(async () => vi.advanceTimersByTimeAsync(loss === "expired grant" ? 30_001 : 15_001));
  expect(host.querySelector("textarea")).toBeNull();
  expect(host.querySelector('[aria-label="待核对的提交"]')).toBeNull();
  expect(send).toHaveBeenCalledOnce();
});

it.each([
  ["ordinary", "S2"], ["recovering", "S2"], ["recovering", "S1"],
])("keeps receipts hidden across a pre-reconnect %s read until login %s is confirmed", async (when, next) => {
  const useBoard = coordination.useCoordinationBoard;
  let device!: NonNullable<ReturnType<typeof useDeviceSession>>;
  let assistant!: NonNullable<ReturnType<typeof useAssistantSession>>;
  vi.spyOn(coordination, "useCoordinationBoard").mockImplementation(function useProbe(scope) {
    device = useDeviceSession()!;
    assistant = useAssistantSession()!;
    return useBoard(scope);
  });
  const { host, login, read, board, refetch, holdReply, sockets, connectivity } = await mountWithRetries(true);
  queueAttempts(assistant, device);
  const old = holdReply();
  const current = holdReply();
  await act(async () => sockets[0].onclose!());
  if (when === "ordinary") await refetch();
  else await act(async () => {
    connectivity.setBrowserOnline(false);
    connectivity.setBrowserOnline(true);
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_001);
    sockets[1].onopen!();
  });
  await old();
  expect(host.querySelector("[hidden][inert]")).toBeTruthy();
  expect(board).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
  await current({ ...login, session: { ...login.session, id: next } });
  expect(board).toHaveBeenCalledTimes(2);
  expect(device.attempts.map(item => item.key)).toEqual(next === "S1" ? ["device"] : []);
  expect(assistant.attempts.map(item => item.key)).toEqual(next === "S1" ? ["handoff"] : []);
});

it.each(["idle", "in flight", "page return"] as const)("suspends sensitive reads and writes on recovery when the session was %s", async when => {
  const scope = { companyId: "company", userId: "user", sessionId: "S1", requests: new ExecutionRequests() };
  const budget = { scope: "company", scopeId: "company" } as const;
  const loads = vi.spyOn(executionApi, "board").mockResolvedValue({
    companyId: scope.companyId, userId: scope.userId, viewerRevision: "a".repeat(64), accessExpiresAt: null,
    canManage: true, blockers: [], budgetOptions: [{ ...budget, label: "Company" }], seatOptions: [],
    asOf: new Date().toISOString(), ledgerTruncated: false, wallet: null, budgets: [], ledger: [], members: [],
    subscription: {
      version: 1, plan: "Plan", status: "active", validFrom: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(), memberLimit: 1, memberCount: 1, agentLimit: 0, agentCount: 0,
    },
  });
  const send = vi.spyOn(executionApi, "command").mockRejectedValue(new Error("Unexpected command"));
  let controls!: ReturnType<typeof useExecution>["controls"];
  const useBoard = coordination.useCoordinationBoard;
  vi.spyOn(coordination, "useCoordinationBoard").mockImplementation(function useProbe(viewer) {
    controls = useExecution(scope, undefined, false).controls;
    return useBoard(viewer);
  });
  const { host, read, board, state, refetch, holdReply, connectivity } = await mountWithRetries(when === "page return");
  const old = when === "in flight" ? holdReply() : null;
  if (old) await refetch();
  const answer = holdReply();
  expect(loads).toHaveBeenCalledTimes(1);
  expect(board.mock.calls[0][1].aborted).toBe(false);
  expect(controls.pending).toBe(false);
  // Exercise an already enabled control before React has detached the panel.
  const run = controls.run;
  const submit = () => { void run({ action: "setBudget", ...budget, expectedVersion: 0, limitUnits: "1" }); };
  if (when === "page return") {
    const visibility = vi.spyOn(document, "visibilityState", "get");
    await act(async () => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(controls.pending).toBe(true);
    await act(async () => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(1);
    });
    submit();
  } else await act(async () => {
    connectivity.onRecover(submit);
    connectivity.setBrowserOnline(false);
    connectivity.setBrowserOnline(true);
    await vi.advanceTimersByTimeAsync(1);
  });
  // The health probe is the only recovery signal here. A pre-outage reply
  // cannot authorize the board again, even if the socket never comes back.
  if (old) await old();
  expect(state()).toMatchObject({ status: "success", fetchStatus: "fetching", isInvalidated: false });
  expect(loads).toHaveBeenCalledTimes(1);
  expect(board.mock.calls[0][1].aborted).toBe(true);
  expect(host.querySelector("[hidden][inert]")).toBeTruthy();
  await answer();
  expect(read).toHaveBeenCalledTimes(old ? 2 : 1);
  expect(board).toHaveBeenCalledTimes(2);
  expect(loads).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it.each(["same", "new login", "other user", "invalidated"] as const)("waits for the paused session on reconnect with %s access", async next => {
  const useBoard = coordination.useCoordinationBoard;
  let assistant: NonNullable<ReturnType<typeof useAssistantSession>>;
  let device: NonNullable<ReturnType<typeof useDeviceSession>>;
  vi.spyOn(coordination, "useCoordinationBoard").mockImplementation(function useProbe(scope) {
    assistant = useAssistantSession()!;
    device = useDeviceSession()!;
    return useBoard(scope);
  });
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const { host, login, read, board, execution, state, refetch, holdReply, client, connectivity } = await mountWithRetries();
  const original = execution.mock.contexts[0];
  queueAttempts(assistant!, device!);
  const answer = holdReply();
  connectivity.setBrowserOnline(false);
  await refetch();
  expect(state()?.fetchStatus).toBe("paused");
  expect(read).not.toHaveBeenCalled();
  expect(board.mock.calls[0][1].aborted).toBe(true);
  expect(host.querySelector("[hidden][inert]")).toBeTruthy();

  if (next === "invalidated") {
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true, refetchType: "none" });
    });
  }
  await act(async () => {
    connectivity.setBrowserOnline(true);
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(state()?.fetchStatus).toBe("fetching");
  expect(board).toHaveBeenCalledTimes(1);
  const userId = next === "other user" ? "other" : "user";
  await answer(next === "new login" || next === "other user"
    ? { ...login, user: { ...login.user, id: userId }, session: { ...login.session, id: "S2", userId } }
    : login);
  expect(read).toHaveBeenCalledTimes(1);
  expect(board).toHaveBeenCalledTimes(2);
  expect(board.mock.calls[1][0].userId).toBe(userId);
  expect(assistant!.attempts.map(item => item.key)).toEqual(next === "same" ? ["handoff"] : []);
  expect(device!.attempts.map(item => item.key)).toEqual(next === "same" ? ["device"] : []);
  expect(execution.mock.contexts.at(-1) === original).toBe(next === "same");
  expect(network).not.toHaveBeenCalled();
});

it.each(["unknown", "temporary", "changed"] as const)("waits for a fresh login when retry interrupts %s backoff", async kind => {
  const { login, read, board, execution, state, refetch, retry, holdReply } = await mountWithRetries();
  const original = execution.mock.contexts[0];
  const error = kind === "temporary" ? new AuthApiError("Unavailable", 503, null) : new TypeError("Body stream interrupted");
  read.mockRejectedValueOnce(error);
  const answer = holdReply();
  await refetch();
  expect(state()).toMatchObject({ status: "success", fetchStatus: "fetching", fetchFailureReason: error, error: null });
  expect(board.mock.calls[0][1].aborted).toBe(true);
  await retry();
  expect(state()).toMatchObject({ status: "success", fetchStatus: "fetching", fetchFailureReason: null, error: null });
  expect(board).toHaveBeenCalledTimes(1);
  await answer(kind === "changed"
    ? { ...login, user: { ...login.user, id: "other" }, session: { id: "S2", userId: "other" } }
    : login);
  expect(read).toHaveBeenCalledTimes(2);
  expect(board).toHaveBeenCalledTimes(2);
  expect(board.mock.calls[1][0].userId).toBe(kind === "changed" ? "other" : "user");
  expect(execution.mock.contexts.at(-1) === original).toBe(kind === "temporary");
});

it.each(["previous", "latest"])("honors the %s denial even alongside a temporary failure", async when => {
  const { host, read, board, state, refetch, retry } = await mountWithRetries();
  const temporary = new AuthApiError("Unavailable", 503, null);
  // The app retries this gateway code even on a 403. Receipt access still ends immediately.
  const denied = new AuthApiError("Denied", 403, { code: "tenant_app_unavailable" });
  const [previous, latest] = when === "previous" ? [denied, temporary] : [temporary, denied];
  read.mockRejectedValue(previous);
  await refetch(TRANSIENT_RETRY_DELAYS_MS.reduce((total, ms) => total + ms, 0) + 1);
  expect(!!host.querySelector("[hidden][inert]")).toBe(when === "latest");
  read.mockRejectedValueOnce(latest);
  await retry();
  expect(state()).toMatchObject({ status: "error", fetchStatus: "fetching", error: previous, fetchFailureReason: latest });
  expect(host.querySelector("[hidden][inert]")).toBeNull();
  expect(board).toHaveBeenCalledTimes(1);
});

it.each(["in flight", "on mount"])("waits for a refresh started %s before opening a new board", async when => {
  const { read, board, state, refetch, render, holdReply } = await mountWithRetries();
  const answer = holdReply();
  if (when === "in flight") {
    await refetch();
    expect(state()?.fetchStatus).toBe("fetching");
    // A routine refresh must not unmount the already open board.
    expect(board.mock.calls[0][1].aborted).toBe(false);
  } else {
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  }
  await render("reopened");
  expect(state()?.fetchStatus).toBe("fetching");
  expect(board.mock.calls[0][1].aborted).toBe(true);
  expect(board).toHaveBeenCalledTimes(1);
  await answer();
  expect(board).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(1);
});
