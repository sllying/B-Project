// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BoardBootstrapSession, Issue, IssueSummary, Quote } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { accessApi, type CurrentBoardAccess } from "@/api/access";
import { authApi, AuthApiError } from "@/api/auth";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { quotesApi } from "@/api/quotes";
import { refreshActiveQueries } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import Quotes from "./Quotes";

vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({
  selectedCompany: { id: "company", issuePrefix: "ABC" },
}) }));
vi.mock("@/components/industry/IndustryEntry", () => ({
  IndustryEntry: ({ suspended }: { suspended?: boolean }) => <input name="industry" disabled={suspended} />,
}));
vi.mock("@/components/knowledge/KnowledgeEntry", () => ({
  KnowledgeEntry: ({ suspended }: { suspended?: boolean }) => <input name="knowledge" disabled={suspended} />,
}));
// Issue links can render an open preview outside the route's hidden subtree.
vi.mock("@/components/IssueLinkQuicklook", () => ({
  IssueLinkQuicklook: ({ children }: { children: ReactNode }) =>
    <>{children}{createPortal(<aside data-preview="" />, document.body)}</>,
}));

const issueId = "00000000-0000-4000-8000-000000000001";
const quoteId = "00000000-0000-4000-8000-000000000002";
const detail = queryKeys.quotes.detail("company", "user", quoteId);
const login = (id: string) => ({ session: { id, userId: "user" }, user: { id: "user" } } as BoardBootstrapSession);
const unavailable = () => new ApiError("unavailable", 503, null);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  // Access, list and eligible-task observers are enabled in successive commits.
  for (let turn = 0; turn < 5; turn++) await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}

async function mount(create = false, retrySession = false) {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (retrySession) client.setQueryDefaults(queryKeys.auth.session, { retry: 1, retryDelay: 15_000 });
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  client.setQueryData(queryKeys.auth.session, login("one"));
  const session = vi.spyOn(authApi, "getSession").mockResolvedValue(login("one"));
  const quote: Quote = {
    id: quoteId, companyId: "company", issueId, version: 1, customer: "customer", status: "open",
    lineCount: 1, acceptedCount: 0, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(),
    finalizedAt: null, finalizedByUserId: null,
    capabilities: { read: true, price: true, quantity: true, decide: true, export: true,
      grant: false, finalize: false, supplement: false },
    accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    lines: [{
      id: "00000000-0000-4000-8000-000000000003", version: 1, lineNo: 1, sku: "SKU", quantity: 1,
      unit: "u", status: "pending", source: { source: "source", version: "v" }, pricingValidUntil: null,
      firstDecision: null, decision: null, reason: null, correction: null,
      requirement: null, responderUserId: null, supplement: null,
    }],
  };
  const read = vi.spyOn(quotesApi, "get").mockResolvedValue(quote);
  const command = vi.spyOn(quotesApi, "command").mockRejectedValue(unavailable());
  const submit = vi.spyOn(quotesApi, "create").mockRejectedValue(unavailable());
  const download = vi.spyOn(quotesApi, "export").mockRejectedValue(unavailable());
  const list = vi.spyOn(quotesApi, "list").mockResolvedValue([]);
  const access = vi.spyOn(accessApi, "getCurrentBoardAccess").mockResolvedValue({
    userId: "user", memberships: [{ companyId: "company", membershipRole: "owner", status: "active" }],
  } as CurrentBoardAccess);
  const task = { id: issueId, companyId: "company", scope: "board", status: "todo" } as Issue;
  vi.spyOn(issuesApi, "summaries").mockResolvedValue([{ id: issueId, companyId: "company" } as IssueSummary]);
  const core = vi.spyOn(issuesApi, "getCore").mockResolvedValue(task);
  const start = create ? `new?issueId=${issueId}` : quoteId;
  await act(async () => root.render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[`/ABC/quotes/${start}`]}>
      <Routes>
        <Route path="/:companyPrefix/quotes/new" element={<Quotes create />} />
        <Route path="/:companyPrefix/quotes/:quoteId" element={<Quotes />} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>));
  await settle();
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
  const input = (name: string) => host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const click = (label: string) => act(() => button(label).click());
  function edit(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const refetch = async (queryKey: readonly unknown[]) => {
    await act(async () => { await client.refetchQueries({ queryKey, exact: true }); });
    await settle();
  };
  const expand = () => act(() => host.querySelector<HTMLButtonElement>("th button[aria-expanded]")!.click());
  return { client, host, session, read, quote, command, submit, download, access, list, task, core, input, click, edit, expand, refetch };
}

it.each(["改量重开", "退回重找"])("retains %s through detail and login failures without resending", async action => {
  const { host, session, read, command, download, input, click, edit, expand, refetch, client } = await mount();
  expand();
  click(action);
  if (action === "改量重开") {
    edit(input("quantity"), "2");
    edit(input("evidence"), "e");
    edit(input("evidenceVersion"), "v");
  }
  edit(input("reason"), "draft-only");
  click("确认" + action);
  await settle();
  expect(command).toHaveBeenCalledTimes(1);
  read.mockRejectedValueOnce(unavailable());
  await refetch(detail);
  expect(client.getQueryData(detail)).toBeNull();
  expect(input("reason").closest("[hidden][inert]")).toBeTruthy();
  expect(document.querySelector("[data-preview]")).toBeNull();
  act(() => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  click("内部底稿 CSV");
  expect(download).not.toHaveBeenCalled();
  click("重新核对");
  await settle();
  session.mockRejectedValueOnce(new AuthApiError("offline", 503, null));
  await refetch(queryKeys.auth.session);
  expect(input("reason").closest("[hidden][inert]")).toBeTruthy();
  click("重试");
  await settle();
  expect(input("reason").closest("[hidden]")).toBeNull();
  expect(input("reason").value).toBe("draft-only");
  expect(command).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(client.getQueryCache().getAll().map(q => q.state.data))).not.toContain("draft-only");
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  click("确认" + action);
  await settle();
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[1][2]).toBe(command.mock.calls[0][2]);
});

it.each(["two", null])("drops the detail draft and retry key on focus after a login change to %s", async id => {
  const { session, input, edit, click, expand, command, host } = await mount();
  function submitReturn() {
    expand();
    click("退回重找");
    edit(input("reason"), "draft");
    click("确认退回重找");
  }
  submitReturn();
  await settle();
  const check = deferred<BoardBootstrapSession | null>();
  session.mockReturnValueOnce(check.promise);
  // Two visible windows can switch focus while the session is still fresh.
  act(() => { window.dispatchEvent(new Event("focus")); });
  await settle();
  expect(session).toHaveBeenCalledTimes(1);
  expect(input("reason").closest("[hidden][inert]")).toBeTruthy();
  check.resolve(id ? login(id) : null);
  await settle();
  expect(input("reason")).toBeNull();
  expect(command).toHaveBeenCalledTimes(1);
  if (!id) {
    expect(host.querySelector("h1")).toBeNull();
    return;
  }
  submitReturn();
  await settle();
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[1][2]).not.toBe(command.mock.calls[0][2]);
});

it("keeps finalized panels suspended through both focus checks and resets them on a new version", async () => {
  const { quote, read, session, input, refetch } = await mount();
  const finalized: Quote = {
    ...quote, status: "finalized", finalizedAt: quote.updatedAt, finalizedByUserId: "user", acceptedCount: 1,
    lines: [{ ...quote.lines[0], status: "accepted", firstDecision: "accept", decision: "accept" }],
    capabilities: { ...quote.capabilities, finalize: true },
  };
  read.mockResolvedValue(finalized);
  await refetch(detail);
  const panels = [input("industry"), input("knowledge")];
  function checkPanels(suspended: boolean) {
    for (const panel of panels) {
      expect(input(panel.name)).toBe(panel);
      expect(panel.disabled).toBe(suspended);
      if (suspended) expect(panel.closest("[hidden][inert]")).toBeTruthy();
      else expect(panel.closest("[hidden], [inert]")).toBeNull();
    }
  }
  checkPanels(false);
  const loginRead = deferred<BoardBootstrapSession>();
  const fresh = deferred<Quote>();
  session.mockReturnValueOnce(loginRead.promise);
  read.mockClear().mockReturnValueOnce(fresh.promise);
  act(() => { window.dispatchEvent(new Event("focus")); });
  await settle();
  checkPanels(true);
  loginRead.resolve(login("one"));
  await settle();
  checkPanels(true);
  fresh.resolve(finalized);
  await settle();
  checkPanels(false);
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValueOnce({ ...finalized, version: 2 });
  await refetch(detail);
  for (const panel of panels) {
    expect(panel.isConnected).toBe(false);
    expect(input(panel.name).disabled).toBe(false);
  }
});

it("cancels a pre-recovery detail read even when the same login returns in one batch", async () => {
  const { client, quote, read, input, edit, click, expand, command } = await mount();
  expand();
  click("退回重找");
  edit(input("reason"), "draft");
  click("确认退回重找");
  await settle();
  const old = deferred<Quote>();
  const fresh = deferred<Quote>();
  read.mockClear().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  act(() => { void client.refetchQueries({ queryKey: detail, exact: true }); });
  await settle();
  const signal = read.mock.calls[0][2];
  await act(async () => {
    refreshActiveQueries(client, query => query.queryKey[0] === "auth");
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getQueryState(queryKeys.auth.session)?.fetchStatus).toBe("idle");
  });
  await settle();
  expect(signal.aborted).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  old.resolve({ ...quote, version: 2 });
  await settle();
  expect(client.getQueryData(detail)).toBeNull();
  expect(input("reason").closest("[hidden][inert]")).toBeTruthy();
  fresh.resolve(quote);
  await settle();
  expect(input("reason").closest("[hidden]")).toBeNull();
  expect(input("reason").value).toBe("draft");
  expect(command).toHaveBeenCalledTimes(1);
  click("确认退回重找");
  await settle();
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[1][2]).toBe(command.mock.calls[0][2]);
});

it("reuses the create key only on manual retry after rechecking this task", async () => {
  const { submit, session, click, input, edit, refetch } = await mount(true);
  for (const name of ["customer", "sku", "unit", "source", "version"]) edit(input(name), name);
  click("创建询价单");
  await settle();
  expect(submit).toHaveBeenCalledTimes(1);
  session.mockRejectedValueOnce(new AuthApiError("offline", 503, null));
  await refetch(queryKeys.auth.session);
  click("重试");
  await settle();
  expect(submit).toHaveBeenCalledTimes(1);
  click("创建询价单");
  await settle();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1][2]).toBe(submit.mock.calls[0][2]);
});

it("ignores reads started before login recovery and keeps the draft frozen until a fresh task decision", async () => {
  const { client, host, session, access, list, core, task, input, edit, submit } = await mount(true);
  for (const name of ["customer", "sku", "unit", "source", "version"]) edit(input(name), name);
  const oldTask = deferred<Issue>();
  const freshTask = deferred<Issue>();
  const loginRead = deferred<BoardBootstrapSession>();
  core.mockReturnValueOnce(oldTask.promise).mockReturnValueOnce(freshTask.promise);
  session.mockReturnValueOnce(loginRead.promise);
  act(() => { void client.refetchQueries({ queryKey: ["quotes", "company", "user", "eligible-tasks"] }); });
  await settle();
  expect(core).toHaveBeenCalledTimes(2);
  act(() => refreshActiveQueries(client, query => query.queryKey[0] === "auth"));
  await settle();
  expect(input("customer").closest("[hidden][inert]")).toBeTruthy();
  access.mockClear();
  list.mockClear();
  loginRead.resolve(login("one"));
  await settle();
  oldTask.resolve(task);
  await settle();
  expect(access).toHaveBeenCalled();
  expect(list).toHaveBeenCalled();
  expect(input("customer").closest("[hidden][inert]")).toBeTruthy();
  expect(input("customer").matches(":disabled")).toBe(true);
  expect(document.querySelector("[data-preview]")).toBeNull();
  act(() => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(submit).not.toHaveBeenCalled();
  freshTask.resolve({ ...task, status: "done" });
  await settle();
  expect(input("customer")).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it("retries the login during backoff without trusting the previous create permissions", async () => {
  const { client, session, core, task, input, edit, click } = await mount(true, true);
  edit(input("customer"), "draft");
  const loginRead = deferred<BoardBootstrapSession>();
  const taskRead = deferred<Issue>();
  session.mockRejectedValueOnce(new AuthApiError("offline", 503, null)).mockReturnValueOnce(loginRead.promise);
  core.mockReturnValueOnce(taskRead.promise);
  act(() => { void client.refetchQueries({ queryKey: queryKeys.auth.session }); });
  await settle();
  click("重试");
  await settle();
  expect(session).toHaveBeenCalledTimes(2);
  expect(input("customer").closest("[hidden][inert]")).toBeTruthy();
  loginRead.resolve(login("one"));
  await settle();
  expect(input("customer").closest("[hidden][inert]")).toBeTruthy();
  taskRead.resolve(task);
  await settle();
  expect(input("customer").closest("[hidden]")).toBeNull();
  expect(input("customer").value).toBe("draft");
});

it("discards the form when access is revoked during the task check on window focus", async () => {
  const { host, session, access, core, task, input, edit, submit, refetch } = await mount(true);
  for (const name of ["customer", "sku", "unit", "source", "version"]) edit(input(name), name);
  const pending = deferred<Issue>();
  core.mockReturnValueOnce(pending.promise);
  act(() => { window.dispatchEvent(new Event("focus")); });
  await settle();
  expect(session).toHaveBeenCalledTimes(1);
  expect(core).toHaveBeenCalledTimes(2);
  expect(input("customer").closest("[hidden][inert]")).toBeTruthy();
  act(() => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  access.mockRejectedValueOnce(new ApiError("denied", 403, null));
  await refetch([...queryKeys.access.currentBoardAccess, "user", "quotes", "company"]);
  pending.resolve(task);
  await settle();
  expect(input("customer")).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it("keeps pasted import text only for this login and an eligible task", async () => {
  const { host, input, click, edit, session, core, client, refetch } = await mount(true);
  edit(input("customer"), "draft");
  click("从表格批量粘贴或导入 CSV / TSV");
  edit(host.querySelector("textarea")!, "pasted");
  session.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await refetch(queryKeys.auth.session);
  expect(host.querySelector("textarea")!.closest("[hidden][inert]")).toBeTruthy();
  expect(document.querySelector("[data-preview]")).toBeNull();
  core.mockRejectedValueOnce(unavailable());
  click("重试");
  await settle();
  expect(host.querySelector("textarea")!.closest("[hidden][inert]")).toBeTruthy();
  click("重新核对");
  await settle();
  expect(host.querySelector("textarea")!.value).toBe("pasted");
  expect(input("customer").value).toBe("draft");
  act(() => {
    client.setQueryData(queryKeys.auth.session, login("two"));
    client.setQueryData(queryKeys.auth.session, login("one"));
  });
  await settle();
  expect(host.querySelector("textarea")).toBeNull();
  expect(input("customer").value).toBe("");
});

it.each(["denied", "expiry", "version", "invalidate", "permission", "leave"])("discards pricing inputs after %s", async reason => {
  const { client, read, quote, host, input, click, edit, expand, refetch } = await mount();
  expand();
  click("核价");
  edit(input("basis"), "private");
  read.mockRejectedValueOnce(unavailable());
  await refetch(detail);
  expect(input("basis").closest("[hidden][inert]")).toBeTruthy();
  if (reason === "expiry") {
    read.mockResolvedValue({ ...quote, accessExpiresAt: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  } else if (reason === "invalidate") {
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.auth.session }); });
  } else if (reason === "leave") {
    act(() => { window.dispatchEvent(new window.PageTransitionEvent("pagehide", { persisted: true })); });
    expect(input("basis")).toBeNull();
    act(() => { window.dispatchEvent(new window.PageTransitionEvent("pageshow", { persisted: true })); });
  } else {
    if (reason === "denied") read.mockRejectedValueOnce(new ApiError("denied", 403, null));
    else if (reason === "permission") read.mockResolvedValue({ ...quote, capabilities: { ...quote.capabilities, price: false } });
    else read.mockResolvedValue({ ...quote, version: 2 });
    await refetch(detail);
    if (reason === "denied") await refetch(detail);
  }
  await settle();
  expect(host.querySelector("h1")).toBeTruthy();
  expect(input("basis")).toBeNull();
});

it("does not deliver a late CSV while reconnect joins an in-flight session check", async () => {
  const { session, download, client, click, host } = await mount();
  const file = deferred<Blob>();
  const loginRead = deferred<BoardBootstrapSession>();
  download.mockReturnValueOnce(file.promise);
  session.mockReturnValueOnce(loginRead.promise);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const createObjectURL = vi.fn(() => "blob:test");
  vi.stubGlobal("URL", class extends URL { static override createObjectURL = createObjectURL; });
  click("内部底稿 CSV");
  expect(download).toHaveBeenCalledTimes(1);
  act(() => { void client.refetchQueries({ queryKey: queryKeys.auth.session }); });
  await settle();
  act(() => refreshActiveQueries(client, query => query.queryKey[0] === "auth"));
  await settle();
  expect(host.querySelector("[hidden][inert]")).toBeTruthy();
  file.resolve(new Blob());
  await settle();
  loginRead.resolve(login("one"));
  await settle();
  expect(createObjectURL).not.toHaveBeenCalled();
  expect(download).toHaveBeenCalledTimes(1);
});
