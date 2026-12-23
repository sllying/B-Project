// @vitest-environment jsdom

import { randomUUID, webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ContinuityBoard, ContinuityCatalog, CoordinationBoard } from "@paperclipai/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { continuityApi } from "@/api/continuity";
import { useContinuity } from "@/hooks/useContinuity";
import { queryKeys } from "@/lib/queryKeys";
import { downloadVolume, SelectionChanged } from "./archive";
import { ContinuityEntry } from "./ContinuityEntry";

vi.mock("@/lib/router", () => ({
  Link: "a", NavLink: "a", useLocation: () => window.location, useParams: () => ({ companyPrefix: "A" }),
  useSearchParams: () => [new URLSearchParams(window.location.search), vi.fn()],
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({
  companies: [], selectedCompany: { id: viewer.companyId, issuePrefix: "A", status: "active" },
}) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));
vi.mock("./archive", async original => ({ ...await original<typeof import("./archive")>(), downloadVolume: vi.fn() }));

const viewer: CoordinationBoard = {
  companyId: randomUUID(), userId: randomUUID(), viewerRevision: "a".repeat(64), accessExpiresAt: null,
  roles: ["owner"], canBind: true, canPropose: true, members: [], agents: [], goals: [], issues: [],
  bindingIssues: [], bindings: [], cards: [], proposals: [], todo: [], waiting: [],
};
const identity = { user: { id: viewer.userId }, session: { userId: viewer.userId, id: "session" } };
const scope = { companyId: viewer.companyId, userId: viewer.userId, viewerRevision: viewer.viewerRevision, accessExpiresAt: null };
const board: ContinuityBoard = {
  ...scope, asOf: new Date().toISOString(), canExport: true,
  policy: { state: "active", effectiveAt: null, readOnlyUntil: null, retainUntil: null, backupRotateAt: null, pointsPolicy: null },
  ledger: { opened: true, issuedUnits: "0", availableUnits: "0", spentUnits: "0", expiredUnits: "0",
    heldUnits: "0", pendingCount: "0", entryCount: "0" },
};
const catalog: ContinuityCatalog = {
  ...scope, kind: "issue", nextCursor: "next", items: Array.from({ length: 6 }, (_, index) => ({
    id: randomUUID(), version: "b".repeat(64), label: `文件-${index}`,
  })),
};
const refreshWorkspace = vi.fn();
const recheckWorkspace = vi.fn();
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
const button = (text: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes(text))!;
const choices = () => host.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]');
const click = (text: string) => act(async () => button(text).click());
function Panel({ person, refreshing }: { person: CoordinationBoard; refreshing: boolean }) {
  const controls = useContinuity(person, {
    checking: false, fetching: refreshing, refresh: refreshWorkspace, recheck: recheckWorkspace,
  });
  if (controls.failureState?.denied || controls.expired) return null;
  if (controls.failureState) return <button onClick={controls.retry}>重试核对</button>;
  if (controls.checking || controls.suspended) return null;
  return <ContinuityEntry viewer={person} controls={controls} />;
}
const render = (person = viewer, refreshing = false) => root.render(
  <QueryClientProvider client={client}>
    <Panel person={person} refreshing={refreshing} />
  </QueryClientProvider>,
);

beforeEach(async () => {
  vi.stubGlobal("crypto", webcrypto);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  client = new QueryClient();
  // Mount Coordination with a verified session without triggering a background login check.
  client.setQueryDefaults(queryKeys.auth.session, { staleTime: Infinity });
  client.setQueryData(queryKeys.auth.session, identity);
  vi.spyOn(continuityApi, "board").mockResolvedValue(board);
  vi.spyOn(continuityApi, "catalog").mockResolvedValue(catalog);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => render());
});

afterEach(() => {
  act(() => root.unmount());
  window.history.replaceState(null, "", "/");
  client.clear();
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function renderUsage(person: CoordinationBoard) {
  const { default: Coordination } = await import("@/pages/Coordination");
  const coordination = await import("@/hooks/useCoordination");
  const { executionApi } = await import("@/api/execution");
  const session = {
    client, board: person, error: null, fetching: false, checking: false, refresh: refreshWorkspace,
    reset: vi.fn(), recheck: recheckWorkspace, resetMessage: "", dismissReset: vi.fn(),
  };
  vi.spyOn(coordination, "useCoordinationBoard").mockReturnValue(session);
  const wallet = vi.spyOn(executionApi, "board").mockResolvedValue({
    ...scope, asOf: new Date().toISOString(), accessExpiresAt: person.accessExpiresAt, subscription: null, canManage: true,
    blockers: ["subscription"], members: [], budgetOptions: [], seatOptions: [], budgets: [], wallet: null,
    ledger: [], ledgerTruncated: false,
  });
  window.history.replaceState(null, "", "/A/coordination?section=usage");
  const rerender = () => act(async () => root.render(<QueryClientProvider client={client}><Coordination /></QueryClientProvider>));
  await rerender();
  const usage = () => host.querySelector('section[aria-label="积分与名额"]');
  return { session, rerender, wallet, usage };
}

it("gates a direct usage URL on the live contract, keeps the wallet and removes it at the cutoff", async () => {
  const at = (delta: number) => new Date(Date.now() + delta).toISOString();
  vi.useFakeTimers();
  const person = { ...viewer, accessExpiresAt: at(5000) };
  let resolve!: (value: ContinuityBoard) => void;
  vi.mocked(continuityApi.board).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const { wallet, usage } = await renderUsage(person);
  expect(continuityApi.board).toHaveBeenCalledOnce();
  expect(usage()).toBeNull();
  expect(wallet).not.toHaveBeenCalled();
  const closed: ContinuityBoard = {
    ...board, asOf: at(0), accessExpiresAt: person.accessExpiresAt,
    policy: { state: "read_only", effectiveAt: at(-5000), readOnlyUntil: at(5000), retainUntil: at(6000),
      backupRotateAt: at(7000), pointsPolicy: "manual_review" },
  };
  vi.mocked(continuityApi.board).mockResolvedValue(closed);
  await act(async () => resolve(closed));
  expect(host.textContent).toContain("不能签收");
  expect(usage()).not.toBeNull();
  expect(continuityApi.catalog).not.toHaveBeenCalled();
  expect(downloadVolume).not.toHaveBeenCalled();
  const mounted = usage();
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  vi.mocked(downloadVolume).mockRejectedValueOnce(new ApiError("changed", 412, null));
  await click("校验并下载");
  expect(usage()).toBe(mounted);
  expect(host.textContent).toContain("不能签收");
  expect(button("校验并下载").disabled).toBe(true);
  expect(downloadVolume).toHaveBeenCalledOnce();
  expect(refreshWorkspace).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(5000); });
  expect(usage()).toBeNull();
  expect(host.textContent).toContain("期限已到");
});

it("keeps a zero balance usable, requires an explicit selection and never carries it to the next page", async () => {
  expect(continuityApi.board).not.toHaveBeenCalled();
  await click("服务、对账与导出");
  expect(host.textContent).not.toContain("合同已终止");
  expect(continuityApi.catalog).not.toHaveBeenCalled();
  await click("任务与附件");
  expect(button("校验并下载").disabled).toBe(true);
  for (let i = 0; i < 5; i++) act(() => choices()[i].click());
  expect(choices()[5].disabled).toBe(true);
  expect(button("校验并下载").disabled).toBe(false);
  await click("下一页");
  expect(continuityApi.catalog).toHaveBeenLastCalledWith(board, { kind: "issue", cursor: "next" }, expect.any(AbortSignal));
  expect(button("校验并下载").disabled).toBe(true);
  expect(downloadVolume).not.toHaveBeenCalled();
});

it.each([404, 412, "selection"])("drops the entire volume on %s and rechecks just the board and current page", async reason => {
  await click("服务、对账与导出");
  await click("任务与附件");
  await click("下一页");
  act(() => choices()[0].click());
  act(() => choices()[1].click());
  const changed = { ...catalog.items[0], version: "c".repeat(64), label: "新版" };
  vi.mocked(continuityApi.catalog).mockResolvedValueOnce({ ...catalog, items: [changed, catalog.items[1]] });
  vi.mocked(downloadVolume).mockRejectedValueOnce(typeof reason === "number"
    ? new ApiError("changed", reason, null) : new SelectionChanged());
  await click("校验并下载");
  expect(continuityApi.board).toHaveBeenCalledTimes(4);
  expect(continuityApi.catalog).toHaveBeenCalledTimes(3);
  expect(continuityApi.catalog).toHaveBeenLastCalledWith(board, { kind: "issue", cursor: "next" }, expect.any(AbortSignal));
  expect(host.textContent).not.toContain(catalog.items[0].label);
  expect(host.textContent).toContain(changed.label);
  expect(host.textContent).toContain("重新选择");
  expect(button("校验并下载").disabled).toBe(true);
  expect(choices()[1].getAttribute("aria-checked")).toBe("false");
  expect(refreshWorkspace).not.toHaveBeenCalled();
  expect(downloadVolume).toHaveBeenCalledOnce();
});

it.each([404, 412])("stops a persistently changing catalog (%i) after one recheck without denying the workspace", async status => {
  await click("服务、对账与导出");
  vi.mocked(continuityApi.catalog).mockRejectedValue(new ApiError("changed", status, null));
  await click("任务与附件");
  expect(continuityApi.board).toHaveBeenCalledTimes(3);
  expect(continuityApi.catalog).toHaveBeenCalledTimes(2);
  expect(button("服务、对账与导出")).toBeDefined();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("目录");
  expect(choices()).toHaveLength(0);
  expect(refreshWorkspace).not.toHaveBeenCalled();
  expect(downloadVolume).not.toHaveBeenCalled();
});

it.each([401, 403, 404])("blocks a real board denial (%i) while rechecking an ambiguous volume", async status => {
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  vi.mocked(downloadVolume).mockRejectedValueOnce(new ApiError("changed", 404, null));
  vi.mocked(continuityApi.board).mockRejectedValueOnce(new ApiError("denied", status, null));
  await click("校验并下载");
  expect(button("服务、对账与导出")).toBeUndefined();
  expect(button("重试核对")).toBeUndefined();
  expect(continuityApi.board).toHaveBeenCalledTimes(3);
  expect(continuityApi.catalog).toHaveBeenCalledOnce();
  expect(refreshWorkspace).toHaveBeenCalledOnce();
  expect(downloadVolume).toHaveBeenCalledOnce();
});

it.each(["reselect", "final check"])("holds a board 412 during %s until P2 and policy are verified in place", async phase => {
  const { session, rerender, usage } = await renderUsage(viewer);
  const mounted = usage()!;
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  const conflict = new ApiError("changed", 412, null);
  vi.mocked(downloadVolume).mockImplementationOnce(async (expected, _catalog, _page, _input, signal, _check, readBoard) => {
    if (phase === "final check") await readBoard!(expected, signal);
    throw conflict;
  });
  vi.mocked(continuityApi.board).mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
  await click("校验并下载");
  expect(recheckWorkspace).toHaveBeenCalledOnce();
  expect(usage()).toBe(mounted);
  expect(mounted.closest("[hidden][inert]")).not.toBeNull();
  expect(choices()).toHaveLength(0);
  expect(host.querySelector('[aria-label="企业积分对账"]')).toBeNull();

  session.checking = true;
  await rerender();
  session.checking = false;
  await rerender();
  expect(continuityApi.board).toHaveBeenCalledTimes(3);
  expect(mounted.closest("[hidden][inert]")).not.toBeNull();
  await click("重新核对");
  expect(recheckWorkspace).toHaveBeenCalledTimes(2);
  expect(continuityApi.board).toHaveBeenCalledTimes(4);
  expect(mounted.closest("[hidden][inert]")).not.toBeNull();

  let resolve!: (value: ContinuityBoard) => void;
  vi.mocked(continuityApi.board).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await click("重新核对");
  expect(mounted.closest("[hidden][inert]")).not.toBeNull();
  await act(async () => resolve(board));
  expect(usage()).toBe(mounted);
  expect(mounted.closest("[hidden]")).toBeNull();
  expect(session.reset).not.toHaveBeenCalled();
  expect(continuityApi.catalog).toHaveBeenCalledOnce();
  expect(downloadVolume).toHaveBeenCalledOnce();
});

it("keeps a temporary board failure blocked until explicit retry, without reviving the failed volume", async () => {
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  vi.mocked(downloadVolume).mockRejectedValueOnce(new ApiError("changed", 412, null));
  vi.mocked(continuityApi.board).mockRejectedValueOnce(new ApiError("busy", 503, null));
  await click("校验并下载");
  expect(button("服务、对账与导出")).toBeUndefined();
  await click("重试核对");
  expect(button("任务与附件")).toBeDefined();
  expect(choices()).toHaveLength(0);
  expect(continuityApi.catalog).toHaveBeenCalledOnce();
  expect(refreshWorkspace).not.toHaveBeenCalled();
  expect(downloadVolume).toHaveBeenCalledOnce();
});

it.each(["volume", "board retry"])("aborts %s recovery on sign-out before any new catalog read", async phase => {
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  let resolve!: (value: ContinuityBoard) => void;
  vi.mocked(downloadVolume).mockRejectedValueOnce(new ApiError("changed", 412, null));
  if (phase === "board retry") vi.mocked(continuityApi.board).mockRejectedValueOnce(new ApiError("changed", 412, null));
  vi.mocked(continuityApi.board).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await click("校验并下载");
  if (phase === "board retry") await click("重试核对");
  const signal = vi.mocked(continuityApi.board).mock.calls.at(-1)![1];
  expect(choices()).toHaveLength(0);
  act(() => { client.setQueryData(queryKeys.auth.session, null); });
  expect(signal.aborted).toBe(true);
  await act(async () => resolve(board));
  expect(button("服务、对账与导出")).toBeUndefined();
  expect(continuityApi.catalog).toHaveBeenCalledOnce();
  expect(downloadVolume).toHaveBeenCalledOnce();
});

it("disables export while the workspace is refreshing and drops the whole selection if one version changed", async () => {
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  act(() => choices()[1].click());
  await act(async () => render(viewer, true));
  expect(button("校验并下载").disabled).toBe(true);
  expect(choices()[0].disabled).toBe(true);
  expect(button("下一页").disabled).toBe(true);
  await click("校验并下载");
  vi.mocked(continuityApi.catalog).mockResolvedValueOnce({ ...catalog, items: catalog.items.slice(1) });
  await act(async () => render(viewer));
  expect(choices()[0].getAttribute("aria-checked")).toBe("false");
  expect(button("校验并下载").disabled).toBe(true);
  expect(downloadVolume).not.toHaveBeenCalled();
});

it("retains choices for splitting an oversized volume without a partial download or retry", async () => {
  vi.mocked(downloadVolume).mockRejectedValueOnce(new ApiError("too large", 413, null));
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  await click("校验并下载");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("分卷导出");
  expect(choices()[0].getAttribute("aria-checked")).toBe("true");
  expect(downloadVolume).toHaveBeenCalledOnce();
  const { id, version } = catalog.items[0];
  expect(vi.mocked(downloadVolume).mock.calls[0][3]).toEqual({ kind: "issue", items: [{ id, version }] });
});

it("keeps administration separate from company owner access", async () => {
  vi.mocked(continuityApi.board).mockResolvedValue({ ...board, canExport: false, ledger: null });
  await act(async () => render({ ...viewer, roles: ["admin"] }));
  await click("服务、对账与导出");
  expect(button("任务与附件")).toBeUndefined();
  expect(host.querySelector('[aria-label="企业积分对账"]')).toBeNull();
  expect(continuityApi.catalog).not.toHaveBeenCalled();
});

it("clears a read-only panel at the earlier catalog grant deadline", async () => {
  vi.useFakeTimers();
  const at = (delta: number) => new Date(Date.now() + delta).toISOString();
  vi.mocked(continuityApi.board).mockResolvedValue({
    ...board, asOf: at(0), accessExpiresAt: at(2000),
    policy: { state: "read_only", effectiveAt: at(-5000), readOnlyUntil: at(2000), retainUntil: at(3000),
      backupRotateAt: at(4000), pointsPolicy: "manual_review" },
  });
  vi.mocked(continuityApi.catalog).mockResolvedValue({ ...catalog, accessExpiresAt: at(1000) });
  await click("服务、对账与导出");
  expect(host.textContent).toContain("合同已终止");
  await click("任务与附件");
  expect(host.textContent).toContain(catalog.items[0].label);
  await act(async () => render(viewer, true));
  await act(async () => render(viewer));
  expect(continuityApi.board).toHaveBeenCalledTimes(2);
  expect(continuityApi.catalog).toHaveBeenCalledOnce();
  expect(downloadVolume).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(1000); });
  expect(host.textContent).not.toContain(catalog.items[0].label);
  expect(button("校验并下载")).toBeUndefined();
  expect(refreshWorkspace).toHaveBeenCalledOnce();
});

it("checks a bounded viewer even with no archive hint, hides the ledger and expires while collapsed", async () => {
  vi.useFakeTimers();
  const at = (delta: number) => new Date(Date.now() + delta).toISOString();
  const person = { ...viewer, accessExpiresAt: at(5000) };
  vi.mocked(continuityApi.board).mockResolvedValue({
    ...board, asOf: at(1000), accessExpiresAt: at(3000),
    policy: { state: "read_only", effectiveAt: at(-5000), readOnlyUntil: at(5000), retainUntil: at(6000),
      backupRotateAt: at(7000), pointsPolicy: "manual_review" },
  });
  await act(async () => render(person));
  expect(host.textContent).toContain("不能签收");
  expect(host.querySelector('[aria-label="企业积分对账"]')).toBeNull();
  await act(async () => render(person, true));
  await act(async () => render(person));
  expect(continuityApi.board).toHaveBeenCalledOnce();
  expect(continuityApi.catalog).not.toHaveBeenCalled();
  expect(downloadVolume).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(2000); });
  expect(button("服务、对账与导出")).toBeUndefined();
  expect(refreshWorkspace).toHaveBeenCalledOnce();
});

it("keeps a failed check closed until a retry, with no unsolicited export or retry loop", async () => {
  const person = { ...viewer, accessExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  vi.mocked(continuityApi.board).mockRejectedValueOnce(new ApiError("busy", 503, null));
  await act(async () => render(person));
  await act(async () => render(person, true));
  await act(async () => render(person));
  expect(continuityApi.board).toHaveBeenCalledOnce();
  expect(button("服务、对账与导出")).toBeUndefined();
  await click("重试核对");
  expect(button("服务、对账与导出")).toBeDefined();
  expect(host.textContent).not.toContain("合同已终止");
  expect(continuityApi.board).toHaveBeenCalledTimes(2);
  expect(continuityApi.catalog).not.toHaveBeenCalled();
  expect(downloadVolume).not.toHaveBeenCalled();
});

it("removes a verified projection on revocation without reissuing the failed request", async () => {
  await click("服务、对账与导出");
  await click("任务与附件");
  vi.mocked(continuityApi.board).mockRejectedValueOnce(new ApiError("revoked", 404, null));
  await act(async () => render(viewer, true));
  await act(async () => render(viewer));
  expect(host.textContent).not.toContain(catalog.items[0].label);
  expect(button("服务、对账与导出")).toBeUndefined();
  expect(refreshWorkspace).toHaveBeenCalledOnce();
  expect(continuityApi.board).toHaveBeenCalledTimes(3);
  expect(continuityApi.catalog).toHaveBeenCalledOnce();
});

it("drops a pending policy read on pagehide and ignores its result after restoration", async () => {
  const person = { ...viewer, accessExpiresAt: new Date(Date.now() + 60_000).toISOString() };
  let resolve!: (value: ContinuityBoard) => void;
  vi.mocked(continuityApi.board).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await act(async () => render(person));
  const signal = vi.mocked(continuityApi.board).mock.calls[0][1];
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(signal.aborted).toBe(true);
  expect(button("服务、对账与导出")).toBeUndefined();
  await act(async () => { window.dispatchEvent(new Event("pageshow")); });
  await act(async () => resolve({
    ...board, policy: { state: "read_only", effectiveAt: board.asOf, readOnlyUntil: person.accessExpiresAt,
      retainUntil: person.accessExpiresAt, backupRotateAt: person.accessExpiresAt, pointsPolicy: "manual_review" },
  }));
  expect(button("服务、对账与导出")).toBeDefined();
  expect(host.textContent).not.toContain("合同已终止");
  expect(continuityApi.board).toHaveBeenCalledTimes(2);
  expect(continuityApi.catalog).not.toHaveBeenCalled();
  expect(downloadVolume).not.toHaveBeenCalled();
});

it.each(["offline", "pagehide", "blur", "session", "close"])("cancels work on %s and discards late results", async event => {
  let resolve!: (value: Awaited<ReturnType<typeof downloadVolume>>) => void;
  vi.mocked(downloadVolume).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  await click("服务、对账与导出");
  await click("任务与附件");
  act(() => choices()[0].click());
  await click("校验并下载");
  const signal = vi.mocked(downloadVolume).mock.calls[0][4];
  act(() => {
    if (event === "session") client.setQueryData(queryKeys.auth.session, { ...identity, session: { ...identity.session, id: "other" } });
    else if (event === "close") button("服务、对账与导出").click();
    else window.dispatchEvent(new Event(event));
  });
  expect(signal.aborted).toBe(true);
  await act(async () => resolve({ board, catalog, missingAttachments: false, fileCount: 1, totalBytes: 2 }));
  expect(host.textContent).not.toContain(catalog.items[0].label);
  expect(host.textContent).not.toContain("已请求浏览器下载");
  expect(downloadVolume).toHaveBeenCalledOnce();
});
