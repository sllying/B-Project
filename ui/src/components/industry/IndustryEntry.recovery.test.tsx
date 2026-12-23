// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IndustryBoard, IndustryDetail, IndustryResult } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { ApiError } from "@/api/client";
import { industryApi } from "@/api/industry";
import { queryKeys } from "@/lib/queryKeys";
import { IndustryEntry } from "./IndustryEntry";

vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: true }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}

async function mount() {
  vi.useFakeTimers();
  const app = new QueryClient();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    app.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const userId = "reviewer";
  app.setQueryData(queryKeys.auth.session, { session: { id: "one", userId }, user: { id: userId } });
  const dueAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const quote = { id: crypto.randomUUID(), issueId: crypto.randomUUID(), version: 1, updatedAt: dueAt };
  const snapshot = { registered: 0, failed: 0, unknown: 0, totals: [] };
  const board: IndustryBoard = {
    companyId: crypto.randomUUID(), viewerRevision: "a".repeat(64), accessExpiresAt: expiresAt, canManage: false,
    batches: [{
      ...snapshot, id: crypto.randomUUID(), issueId: quote.issueId, quoteId: quote.id, version: 2,
      roles: ["review"], createdAt: dueAt, timeZone: "UTC", report: {
        due: 1, submitted: 1, accepted: 0, overdue: 0, returned: 0, awaitingReview: 1, reviewable: 1,
        rate: 1, nextDueAt: null, nextSubmitAt: null,
      },
    }],
  };
  const batch = board.batches[0];
  const detail: IndustryDetail = {
    ...board, quoteId: quote.id, issueId: quote.issueId, quoteVersion: 1, candidates: [], lines: [],
    batches: [{
      ...batch, quoteVersion: 1, assignments: [{ userId, role: "review", expiresAt }], lines: [],
      schedule: { weekday: 5, hour: 9, minute: 0, timeZone: "UTC", template: "quality", escalateAfterHours: 1, endsAt: expiresAt },
      report: { ...batch.report!, periods: [{
        dueAt, status: "submitted", canSubmit: false, canReview: true, escalated: false, changed: false,
        history: [{ id: crypto.randomUUID(), batchVersion: 2, actorUserId: "other", createdAt: dueAt,
          status: "submitted", minutes: 0, evidence: null, correction: null, reason: null, snapshot }],
      }] },
    }],
  };
  const load = vi.spyOn(industryApi, "load").mockImplementation(async (_, target) => ({ board, detail: target && detail }));
  const command = vi.spyOn(industryApi, "command").mockRejectedValue(new ApiError("offline", 503, null));
  const render = async (suspended: boolean) => {
    await act(async () => root.render(<QueryClientProvider client={app}>
      <IndustryEntry companyId={board.companyId} userId={userId} quotes={[quote]} suspended={suspended} />
    </QueryClientProvider>));
    await settle();
  };
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
  const click = async (label: string) => {
    await act(async () => button(label).click());
    await settle();
  };
  await render(false);
  await click("采购跟办 · 1 批");
  await click("查看批次");
  const draft = () => host.querySelector<HTMLSelectElement>("form select")!;
  act(() => {
    draft().value = "accept";
    draft().dispatchEvent(new Event("change", { bubbles: true }));
  });
  return { host, board, detail, render, click, button, draft, load, command };
}

it("keeps the review draft inert until a fresh industry read and drops it on denial", async () => {
  const { host, board, detail, render, draft, load, command } = await mount();
  const stale = deferred<{ board: IndustryBoard; detail: IndustryDetail }>();
  load.mockReturnValueOnce(stale.promise);
  act(() => { window.dispatchEvent(new Event("focus")); });
  const signal = load.mock.calls.at(-1)![2];
  await render(true);
  expect(signal.aborted).toBe(true);
  const count = load.mock.calls.length;
  act(() => { window.dispatchEvent(new Event("online")); });
  stale.resolve({ board: { ...board, viewerRevision: "b".repeat(64) }, detail });
  await settle();
  expect(load).toHaveBeenCalledTimes(count);
  expect(draft().closest("[hidden][inert]")).toBeTruthy();
  const fresh = deferred<{ board: IndustryBoard; detail: IndustryDetail }>();
  load.mockReturnValueOnce(fresh.promise);
  await render(false);
  expect(load.mock.calls.at(-1)![0]).toEqual({ companyId: board.companyId, userId: "reviewer" });
  expect(draft().closest("[hidden][inert]")).toBeTruthy();
  act(() => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(command).not.toHaveBeenCalled();
  fresh.resolve({ board, detail });
  await settle();
  expect(draft().closest("[hidden]")).toBeNull();
  expect(draft().value).toBe("accept");
  await render(true);
  load.mockRejectedValueOnce(new ApiError("denied", 403, null));
  await render(false);
  expect(draft()).toBeNull();
});

it("keeps a late POST pending manual verification across suspension and retries only the original key", async () => {
  const { board, render, click, button, draft, command } = await mount();
  const late = deferred<IndustryResult>();
  command.mockReturnValueOnce(late.promise);
  await click("确认验收");
  const [viewer, input, key, signal] = command.mock.calls[0];
  expect(viewer).not.toHaveProperty("suspended");
  await render(true);
  expect(signal.aborted).toBe(false);
  await render(false);
  late.resolve({ action: "reviewReport", receipt: {
    id: crypto.randomUUID(), batchId: board.batches[0].id, version: 3, replayed: false,
  } });
  await settle();
  expect(draft().value).toBe("accept");
  expect(button("用原请求重试").disabled).toBe(true);
  await render(true);
  await render(false);
  expect(command).toHaveBeenCalledTimes(1);
  await click("刷新记录");
  expect(command).toHaveBeenCalledTimes(1);
  await click("用原请求重试");
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[1].slice(0, 3)).toEqual([viewer, input, key]);
});

it("clears the draft and outstanding request at expiry even while reads are suspended", async () => {
  const { render, click, button, draft, load, command } = await mount();
  await click("确认验收");
  expect(button("用原请求重试").disabled).toBe(true);
  await render(true);
  const count = load.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
  expect(load).toHaveBeenCalledTimes(count);
  expect(draft()).toBeNull();
  expect(button("用原请求重试")).toBeUndefined();
  expect(command).toHaveBeenCalledTimes(1);
});
