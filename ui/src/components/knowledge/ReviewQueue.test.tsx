// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { KnowledgeBoard, KnowledgeDecision, KnowledgeLine, KnowledgePreview } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "@/api/client";
import { knowledgeApi, type KnowledgeTarget } from "@/api/knowledge";
import { queryKeys } from "@/lib/queryKeys";
import KnowledgePanel from "./KnowledgePanel";
import { indexBoard, reviewRows } from "./model";

vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: true }) }));

const id = () => crypto.randomUUID();
const knownAt = "2026-03-04T00:00:00.000Z";
const later = "2026-03-05T00:00:00.000Z";

function fixture(count = 4) {
  const keys = { companyId: id(), quoteId: id(), issueId: id(), quoteVersion: 3 };
  const lines = Array.from({ length: count }, (_, i) => ({
    quoteId: keys.quoteId, lineId: id(), lineNo: i + 1, lineVersion: 3, quantity: i + 1,
    evidenceDigest: "a".repeat(64), evidenceVersionDigest: "b".repeat(64),
  }));
  const target: KnowledgeTarget = {
    ...keys, userId: id(), owner: true,
    lines: new Map(lines.map(({ lineId, lineNo, lineVersion, quantity }) => [lineId, {
      lineNo, version: lineVersion, quantity, unit: "m", sku: lineNo % 2 ? "Bolt" : "VALVE",
    }])),
  };
  const board: KnowledgeBoard = {
    ...keys, viewerRevision: "c".repeat(64), accessExpiresAt: null, canManage: true, lines,
    candidates: [], decisions: [], versions: [], moreCandidates: false, moreDecisions: false, moreVersions: false,
  };
  return { target, board, lines };
}

function source({ lineId, quoteId, lineVersion, evidenceDigest, evidenceVersionDigest }: KnowledgeLine) {
  return { lineId, quoteId, lineVersion, evidenceDigest, evidenceVersionDigest };
}

function entry(line: KnowledgeLine, impact: KnowledgeDecision["impact"], at = knownAt): KnowledgeDecision {
  const versionIds = impact === "manual" ? [] : [id()];
  return {
    id: id(), source: source(line), knownAt: at, effectiveAt: at, versionIds, impact,
    reassessment: {
      effectiveAt: at, knownAt: later, conflict: null, versionIds: impact === "unchanged" ? versionIds : [],
      status: impact === "manual" ? "manual" : impact === "changed" ? "none" : "allow",
    },
  };
}

it("uses the latest visible decision per signed line, including revocation and equal-clock ties", () => {
  const { target, board, lines: [a, b, c, d] } = fixture();
  const revoked = entry(a, "changed", later);
  const lower = { ...entry(b, "changed"), id: "00000000-0000-4000-8000-000000000001" };
  const higher = { ...entry(b, "unchanged"), id: "00000000-0000-4000-8000-000000000002" };
  board.decisions = [
    entry(a, "unchanged"), higher, lower, revoked, revoked, entry(c, "manual"),
    entry({ ...d, quoteId: id() }, "unchanged"), entry({ ...d, lineId: id() }, "unchanged"),
  ];
  board.moreDecisions = true;
  expect(reviewRows(indexBoard(board, target)).map(item => item.state))
    .toEqual(["changed", "visible", "incomplete", "missing"]);
});

it("never falls back to an older matching allow when a line or either digest differs", () => {
  const { target, board, lines } = fixture(3);
  const changed = [{ lineVersion: 2 }, { evidenceVersionDigest: "d".repeat(64) }, { evidenceDigest: "e".repeat(64) }];
  board.decisions = lines.flatMap((line, i) => [
    entry(line, "unchanged"), entry({ ...line, ...changed[i] }, "unchanged", later),
  ]);
  expect(reviewRows(indexBoard(board, target)).map(item => item.state))
    .toEqual(["incomplete", "incomplete", "incomplete"]);
});

it("indexes a truncated window once for a large quote", () => {
  const { target, board, lines } = fixture(1024);
  let visits = 0;
  board.moreDecisions = true;
  board.decisions = lines.slice(-20).map(line => ({
    ...entry(line, "changed"),
    get source() {
      if (++visits > 80) throw new Error("Repeated history scan");
      return source(line);
    },
  }));
  const rows = reviewRows(indexBoard(board, target));
  expect(rows).toHaveLength(1024);
  expect(rows.filter(item => item.state === "changed")).toHaveLength(20);
  expect(rows.filter(item => item.state === "missing")).toHaveLength(1004);
});

async function mount(data = fixture()) {
  const { target, board } = data;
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
  const { userId, companyId, quoteId, issueId, quoteVersion, owner } = target;
  client.setQueryData(queryKeys.auth.session, { user: { id: userId }, session: { id: id(), userId } });
  client.setQueryData(queryKeys.quotes.detail(companyId, userId, quoteId), {
    companyId, issueId, id: quoteId, version: quoteVersion, status: "finalized", accessExpiresAt: null,
    capabilities: { read: true, grant: owner, finalize: true },
  });
  const read = vi.spyOn(knowledgeApi, "board").mockImplementation(async () => ({ ...board }));
  const preview = vi.spyOn(knowledgeApi, "preview").mockImplementation(async (_, view, line): Promise<KnowledgePreview> => {
    const now = new Date().toISOString();
    return {
      companyId, viewerRevision: view.viewerRevision, accessExpiresAt: view.accessExpiresAt, source: source(line),
      mode: "current", status: "allow", versionIds: [id()], conflict: null,
      effectiveAt: now, knownAt: now, previewedAt: now, previewDigest: "d".repeat(64),
    };
  });
  const submit = vi.spyOn(knowledgeApi, "submit").mockResolvedValue({ id: id(), targetId: id(), replayed: false, version: 1 });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const close = vi.fn();
  await act(async () => root.render(<QueryClientProvider client={client}>
    <KnowledgePanel {...target} close={close} />
  </QueryClientProvider>));
  const field = (label: string) => host.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  const picker = () => field("已验收明细") as HTMLSelectElement;
  const ids = () => [...picker().options].map(option => option.value).filter(Boolean);
  const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent === label)!;
  const click = async (label: string) => { await act(async () => button(label).click()); };
  const change = (node: HTMLInputElement | HTMLSelectElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value")!.set!.call(node, value);
    node.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const date = (name: "effective" | "known") => host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  return { ...data, host, read, preview, submit, confirm, close, field, picker, ids, button, click, change, date };
}

it("intersects visible history, projected SKU and row numbers without selecting or previewing a hidden row", async () => {
  const data = fixture();
  const [a, b, c, d] = data.lines;
  data.board.moreDecisions = true;
  data.board.decisions = [entry(a, "unchanged"), entry(b, "changed"), entry(c, "manual")];
  const { host, field, picker, ids, button, click, change, read, preview, submit } = await mount(data);
  expect(host.textContent).toContain("仅显示部分历史");
  change(field("按留档状态筛选"), "visible");
  expect(ids()).toEqual([a.lineId]);
  change(field("按留档状态筛选"), "incomplete");
  expect(ids()).toEqual([c.lineId]);
  change(field("按留档状态筛选"), "changed");
  expect(ids()).toEqual([b.lineId]);
  change(field("查找签验行"), " bolt ");
  expect(ids()).toEqual([]);
  expect(picker().disabled).toBe(true);
  expect(button("下一行").disabled).toBe(true);
  expect(button("核对当下规则").closest("[hidden]")).toBeTruthy();
  await click("清除筛选");
  expect(picker().value).toBe(a.lineId);
  change(field("查找签验行"), "r02");
  expect(ids()).toEqual([b.lineId]);
  change(field("查找签验行"), "VaLvE");
  expect(ids()).toEqual([b.lineId, d.lineId]);
  change(field("按留档状态筛选"), "missing");
  await click("下一行");
  expect(picker().value).toBe(d.lineId);
  expect(read).toHaveBeenCalledOnce();
  expect(preview).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("leaves a line, switches tabs and closes without a prompt after both history inputs are cleared", async () => {
  const { date, lines, picker, field, click, change, confirm, close, preview, submit } = await mount();
  function clearDates() {
    change(date("effective"), "2026-03-01T10:00");
    change(date("known"), "2026-03-02T10:00");
    change(date("effective"), "");
    change(date("known"), "");
  }
  clearDates();
  await click("下一行");
  expect(picker().value).toBe(lines[1].lineId);
  clearDates();
  change(field("采购核对事项"), "history");
  expect(field("采购核对事项").value).toBe("history");
  change(field("采购核对事项"), "line");
  clearDates();
  await click("收起");
  expect(close).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("protects either remaining history input, then only the active proposal or preview", async () => {
  const { date, host, lines, picker, field, click, button, change, confirm, close, submit } = await mount();
  change(date("effective"), "2026-03-01T10:00");
  await click("下一行");
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("历史时点输入"));
  expect(picker().value).toBe(lines[0].lineId);
  change(date("known"), "2026-03-02T10:00");
  change(date("effective"), "");
  change(field("采购核对事项"), "history");
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(date("known").value).toBe("2026-03-02T10:00");
  change(date("known"), "");
  await click("按此行提出规则");
  const max = host.querySelector<HTMLInputElement>('[name="max"]')!;
  change(max, "729");
  await click("收起");
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("未提交的提案"));
  expect(confirm).not.toHaveBeenLastCalledWith(expect.stringContaining("历史时点输入"));
  expect(close).not.toHaveBeenCalled();
  expect(max.value).toBe("729");
  await click("取消");
  await click("核对当下规则");
  await click("下一行");
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("预览"));
  expect(confirm).not.toHaveBeenLastCalledWith(expect.stringMatching(/历史时点输入|未提交的提案/));
  expect(button("核实并留档")).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
});

it("does not describe a hidden draft while the signed source cannot be reverified", async () => {
  const { host, date, picker, read, click, change, confirm, close } = await mount();
  change(date("known"), "2026-03-02T10:00");
  await click("按此行提出规则");
  read.mockRejectedValueOnce(new ApiError("busy", 429, null));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="重新核对权限和规则"]')!.click());
  expect(picker()).toBeNull();
  await click("收起");
  expect(confirm).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("preserves drafts and previews when cancelling a move, and unmounts both on an explicit switch", async () => {
  const { host, lines, picker, field, click, button, change, confirm, submit, close } = await mount();
  await click("按此行提出规则");
  const max = () => host.querySelector<HTMLInputElement>('[name="max"]')!;
  change(max(), "729");
  await click("核对当下规则");
  await click("核实并留档");
  await click("确认内部留档");
  expect(submit).not.toHaveBeenCalled();
  change(field("查找签验行"), "R2");
  await click("下一行");
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("预览"));
  await click("清除筛选");
  change(picker(), lines[1].lineId);
  change(field("采购核对事项"), "history");
  await click("收起");
  expect(close).not.toHaveBeenCalled();
  expect(picker().value).toBe(lines[0].lineId);
  expect(max().value).toBe("729");
  expect(button("确认内部留档")).toBeTruthy();
  confirm.mockReturnValueOnce(true);
  await click("下一行");
  expect(picker().value).toBe(lines[1].lineId);
  expect(button("确认内部留档")).toBeUndefined();
  expect(max()).toBeNull();
  await click("按此行提出规则");
  expect(max().value).toBe(String(lines[1].quantity));
  expect(submit).not.toHaveBeenCalled();
});

it("resumes the filtered order after explicit confirmation and a fresh board", async () => {
  const { board, lines, field, picker, ids, click, change, preview, submit, read } = await mount();
  change(field("查找签验行"), "Bolt");
  change(field("按留档状态筛选"), "missing");
  await click("核对当下规则");
  await click("核实并留档");
  expect(submit).not.toHaveBeenCalled();
  board.decisions = [entry(lines[0], "unchanged")];
  await click("确认内部留档");
  expect(submit.mock.calls.map(([, request, path]) => [path, request.input])).toEqual([
    ["commands", expect.objectContaining({ action: "confirm", lineId: lines[0].lineId })],
  ]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(ids()).toEqual([lines[2].lineId]);
  await click("下一行");
  expect(picker().value).toBe(lines[2].lineId);
  expect(preview).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
});

it("keeps an uncertain write behind the original receipt lookup without advancing or resending", async () => {
  const { submit, picker, button, click } = await mount();
  submit.mockRejectedValueOnce(new ApiError("unavailable", 503, null))
    .mockResolvedValueOnce({ id: id(), targetId: id(), replayed: true, version: 1 });
  await click("核对当下规则");
  await click("核实并留档");
  await click("确认内部留档");
  expect(picker()).toBeNull();
  expect(button("只读核对原回执")).toBeTruthy();
  expect(submit).toHaveBeenCalledOnce();
  await click("只读核对原回执");
  expect(submit.mock.calls.map(([, request, path]) => [path, request.key])).toEqual([
    ["commands", submit.mock.calls[0][1].key], ["receipt", submit.mock.calls[0][1].key],
  ]);
  expect(picker()).toBeTruthy();
});

it("clears the last viewed row, search and preview when the authorized viewer revision changes", async () => {
  const { host, board, lines, picker, field, click, change, button } = await mount();
  await click("下一行");
  change(field("查找签验行"), "valve");
  await click("核对当下规则");
  expect(picker().value).toBe(lines[1].lineId);
  expect(button("核实并留档")).toBeTruthy();
  board.viewerRevision = "e".repeat(64);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="重新核对权限和规则"]')!.click());
  expect(picker().value).toBe(lines[0].lineId);
  expect(field("查找签验行").value).toBe("");
  expect(button("核实并留档")).toBeUndefined();
});

it("leaves limited viewers with only their existing signed-line proposal picker", async () => {
  const data = fixture();
  data.board.canManage = data.target.owner = false;
  const { host, field, ids, button } = await mount(data);
  expect(ids()).toHaveLength(4);
  expect(field("查找签验行")).toBeNull();
  expect(host.textContent).not.toContain("留档");
  expect(button("核对当下规则")).toBeUndefined();
  expect(button("按此行提出规则")).toBeTruthy();
});

it("removes the filtered projection and preview on expiry", async () => {
  const data = fixture();
  data.board.accessExpiresAt = new Date(Date.now() + 10_000).toISOString();
  const { field, date, picker, click, change, button, read, close, confirm } = await mount(data);
  change(field("查找签验行"), "Bolt");
  change(date("known"), "2026-03-02T10:00");
  await click("核对当下规则");
  read.mockRejectedValueOnce(new ApiError("denied", 403, null));
  await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
  expect(picker()).toBeNull();
  expect(field("查找签验行")).toBeNull();
  expect(button("核实并留档")).toBeUndefined();
  await click("收起");
  expect(confirm).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
