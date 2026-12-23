// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { KnowledgeBoard, Quote } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "@/api/client";
import { healthApi } from "@/api/health";
import { knowledgeApi } from "@/api/knowledge";
import { queryKeys } from "@/lib/queryKeys";
import { KnowledgeEntry } from "./KnowledgeEntry";
import { knowledgeRequests } from "./recovery";

vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));

function setup() {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => {
    act(() => root.unmount());
    client.clear();
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const scope = { companyId: crypto.randomUUID(), userId: "user", quoteId: crypto.randomUUID() };
  const { companyId, userId, quoteId } = scope;
  const login = { user: { id: userId }, session: { id: "one", userId } };
  const line = {
    quoteId, lineId: crypto.randomUUID(), lineVersion: 1, lineNo: 1, quantity: 3,
    evidenceDigest: "a".repeat(64), evidenceVersionDigest: "b".repeat(64),
  };
  const board: KnowledgeBoard = {
    companyId, quoteId, issueId: crypto.randomUUID(), quoteVersion: 1, viewerRevision: "c".repeat(64),
    accessExpiresAt: new Date(Date.now() + 60_000).toISOString(), canManage: true, lines: [line],
    candidates: [], decisions: [], versions: [], moreCandidates: false, moreDecisions: false, moreVersions: false,
  };
  const now = new Date().toISOString();
  const quote: Quote = {
    id: quoteId, companyId, issueId: board.issueId, version: 1, status: "finalized", accessExpiresAt: null,
    customer: "customer", lineCount: 1, acceptedCount: 1, updatedAt: now, createdAt: now, finalizedAt: now,
    finalizedByUserId: userId, capabilities: { read: true, finalize: true, grant: true, price: false,
      quantity: false, decide: false, export: false, supplement: false },
    lines: [{ id: line.lineId, lineNo: 1, version: 1, sku: "SKU", quantity: 3, unit: "m", status: "accepted",
      source: { source: "source", version: "v" }, pricingValidUntil: null, firstDecision: "accept",
      decision: "accept", reason: null, correction: null, requirement: null, responderUserId: null, supplement: null }],
  };
  client.setQueryData(queryKeys.auth.session, login);
  client.setQueryData(queryKeys.quotes.detail(companyId, userId, quoteId), quote);
  const health = vi.spyOn(healthApi, "get").mockResolvedValue({
    status: "ok", deploymentMode: "authenticated", authReady: true, bprojectCompanyControls: true,
  });
  const read = vi.spyOn(knowledgeApi, "board").mockImplementation(async () => ({ ...board }));
  const submit = vi.spyOn(knowledgeApi, "submit").mockResolvedValue({
    id: crypto.randomUUID(), targetId: crypto.randomUUID(), replayed: true, version: 1,
  });
  const render = async (suspended?: boolean, currentQuote = quote) => {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <KnowledgeEntry quote={currentQuote} userId={userId} suspended={suspended} />
    </QueryClientProvider>));
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  };
  const input = (name: string) => host.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
  const edit = (name: string, value: string) => act(() => {
    const node = input(name);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")!.set!.call(node, value);
    node.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const recheckHealth = async () => {
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.health, exact: true });
      await vi.advanceTimersByTimeAsync(1);
    });
  };
  return { host, client, scope, login, quote, board, health, recheckHealth, read, submit, render, input, button, edit };
}

async function mount() {
  const view = setup();
  const { render, button, edit, host } = view;
  await render();
  await import("./KnowledgePanel");
  await act(async () => button("采购承诺前核对").click());
  act(() => button("按此行提出规则").click());
  edit("max", "729");
  edit("outcome", "hold");
  edit("from", "2026-02-01T10:00");
  act(() => host.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  return view;
}

it("does not open from another visit's cached health when the first check fails", async () => {
  const { client, health, render, host, read } = setup();
  client.setQueryData(queryKeys.health, {
    status: "ok", deploymentMode: "authenticated", authReady: true, bprojectCompanyControls: true,
  });
  health.mockRejectedValueOnce(new ApiError("unavailable", 503, null));
  await render();
  expect(health).toHaveBeenCalledOnce();
  expect(host.querySelector("section")).toBeNull();
  expect(host.textContent).toBe("");
  expect(read).not.toHaveBeenCalled();
});

it("does not offer a health recheck when the panel was never opened", async () => {
  const { host, health, recheckHealth, render, read } = setup();
  await render();
  health.mockRejectedValueOnce(new ApiError("unavailable", 429, null));
  await recheckHealth();
  expect(host.textContent).toBe("");
  expect(read).not.toHaveBeenCalled();
});

it.each([408, 425, 429, 503])("rechecks health %i once and restores the draft only after a fresh board", async status => {
  const { host, health, recheckHealth, board, edit, input, button, read, submit } = await mount();
  edit("known", "2026-03-01T10:00");
  health.mockRejectedValueOnce(new ApiError("unavailable", status, null));
  await recheckHealth();
  expect(input("max")).toBeNull();
  expect(host.textContent).not.toContain("729");
  expect(host.textContent).not.toContain(board.lines[0]!.evidenceDigest);
  expect(host.querySelector('[role="status"]')?.textContent).toContain("采购核对暂不可用");
  expect(button("停止等待")).toBeUndefined();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(30_001);
  });
  expect(read).toHaveBeenCalledTimes(1);

  let release!: (value: KnowledgeBoard) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const retry = button("重新核实");
  await act(async () => {
    retry.click();
    retry.click();
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(health).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenCalledTimes(2);
  expect(input("max")).toBeNull();
  await act(async () => release({ ...board }));
  expect(input("max")?.value).toBe("729");
  expect(input("from").value).toBe("2026-02-01T10:00");
  expect(input("known").value).toBe("2026-03-01T10:00");
  expect(host.querySelector('[role="checkbox"][aria-checked="true"]')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it("hides the recheck during a parent check and after a permission change", async () => {
  const { host, health, recheckHealth, quote, render } = await mount();
  health.mockRejectedValue(new ApiError("unavailable", 503, null));
  await recheckHealth();
  await render(true);
  expect(host.textContent).toBe("");
  await render(false, { ...quote, capabilities: { ...quote.capabilities, grant: false } });
  expect(host.textContent).toBe("");
});

it.each(["denied", "disabled", "non-transient error"])("drops a suspended draft on health %s", async cause => {
  const { host, health, recheckHealth, input, button, read } = await mount();
  health.mockRejectedValueOnce(new ApiError("unavailable", 503, null));
  await recheckHealth();
  if (cause === "disabled") {
    health.mockResolvedValueOnce({ status: "ok", deploymentMode: "authenticated", bprojectCompanyControls: false });
  } else if (cause === "denied") {
    health.mockRejectedValueOnce(new ApiError("denied", 403, { error: "tenant_app_unavailable" }));
  } else health.mockRejectedValueOnce(new ApiError("failed", 500, null));
  await recheckHealth();
  expect(host.textContent).toBe("");
  expect(read).toHaveBeenCalledTimes(1);
  await recheckHealth();
  expect(button("按此行提出规则")).toBeTruthy();
  expect(input("max")).toBeNull();
});

it("drops the projection during login and detail checks and restores only matching draft fields after a new board", async () => {
  const { host, client, login, board, read, submit, render, input, button, edit } = await mount();
  edit("min", "private");
  edit("known", "2026-03-01T10:00");
  act(() => host.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  expect(host.querySelector('[role="checkbox"][aria-checked="true"]')).toBeTruthy();
  await render(true);
  expect(input("max")).toBeNull();
  expect(host.textContent).not.toContain(board.lines[0]!.evidenceDigest);
  await act(async () => {
    client.setQueryData(queryKeys.auth.session, { ...login });
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(30_001);
  });
  expect(read).toHaveBeenCalledTimes(1);
  let release!: (value: KnowledgeBoard) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await render(false);
  expect(input("max")).toBeNull();
  expect(read.mock.calls[1]![0]).not.toHaveProperty("suspended");
  await act(async () => release({ ...board }));
  expect(input("min").value).toBe("");
  expect(input("max").value).toBe("729");
  expect(input("known").value).toBe("2026-03-01T10:00");
  expect(input("outcome").value).toBe("hold");
  expect(input("from").value).toBe("2026-02-01T10:00");
  expect(host.querySelector('[role="checkbox"][aria-checked="true"]')).toBeNull();
  expect(button("提交提案").disabled).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  expect(JSON.stringify(client.getQueryCache().getAll().map(q => q.state.data))).not.toContain('"729"');
});

it.each(["revision", "source", "denied", "expiry", "logout", "leave"])("discards the local draft on %s", async cause => {
  const { client, login, board, read, render, input, button } = await mount();
  await render(true);
  if (cause === "revision") board.viewerRevision = "d".repeat(64);
  if (cause === "source") board.lines[0]!.evidenceVersionDigest = "d".repeat(64);
  if (cause === "denied") read.mockRejectedValueOnce(new ApiError("denied", 403, null));
  if (cause === "expiry") {
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    board.accessExpiresAt = null;
  }
  if (cause === "logout") act(() => {
    client.setQueryData(queryKeys.auth.session, null);
    client.setQueryData(queryKeys.auth.session, login);
  });
  if (cause === "leave") act(() => {
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("pageshow"));
  });
  await render(false);
  if (cause === "denied") {
    expect(input("max")).toBeNull();
    await render(true);
    await render(false);
  }
  expect(input("max")).toBeNull();
  if (cause !== "logout") expect(button("按此行提出规则")).toBeTruthy();
});

it.each(["login", "health"])("aborts a write on %s suspension and only looks up the original key on explicit request", async cause => {
  const { host, scope, client, submit, render, button, health, recheckHealth } = await mount();
  const requests = knowledgeRequests(client);
  submit.mockImplementationOnce(() => new Promise(() => {}));
  act(() => host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]!.click());
  await act(async () => button("提交提案").click());
  const original = requests.get(scope)!;
  expect(submit.mock.calls[0]![2]).toBe("commands");
  if (cause === "health") {
    health.mockRejectedValueOnce(new ApiError("unavailable", 503, null));
    await recheckHealth();
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(host.textContent).toContain("采购核对结果待确认");
    expect(button("重新核实")).toBeTruthy();
  } else await render(true);
  expect(submit.mock.calls[0]![3].aborted).toBe(true);
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  if (cause === "health") {
    await act(async () => {
      button("重新核实").click();
      await vi.advanceTimersByTimeAsync(1);
    });
  } else await render(false);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(requests.get(scope)).toBe(original);
  await act(async () => button("只读核对原回执").click());
  expect(submit.mock.calls.map(([, request, path]) => [request.key, path])).toEqual([
    [original.key, "commands"], [original.key, "receipt"],
  ]);
  expect(requests.get(scope)).toBeNull();
});
