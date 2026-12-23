// @vitest-environment jsdom

import { act, useLayoutEffect, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  BoardBootstrapSession, CoordinationBoard, CoordinationCard, CoordinationCardDetail, CoordinationItem, CoordinationNote,
  CoordinationWriteResult,
} from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { authApi } from "@/api/auth";
import { ApiError } from "@/api/client";
import { coordinationApi } from "@/api/coordination";
import { healthApi, type HealthStatus } from "@/api/health";
import { WorkJourney } from "@/components/coordination/WorkJourney";
import { activeDoubles } from "@/components/doubles/access";
import { draftFactTargets } from "@/components/doubles/DraftFactScope";
import { workInbox } from "@/components/doubles/WorkInbox";
import { ConnectivityProvider, createConnectivityStore } from "@/lib/connectivity";
import { recheckActiveSession } from "@/lib/live-query-recovery";
import * as model from "@/lib/puqi-model";
import { queryKeys } from "@/lib/queryKeys";
import { Doubles } from "./Doubles";

const company = vi.hoisted(() => ({ id: "company", issuePrefix: "A", status: "active" }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: company }) }));

const puqi: HealthStatus = {
  status: "ok", deploymentMode: "authenticated", deploymentExposure: "private", bootstrapStatus: "ready",
  puqiWorkspace: true, bprojectCompanyControls: true, signUpDisabled: false,
};
const login = { session: { id: "S1", userId: "user" }, user: { id: "user" } } as BoardBootstrapSession;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  // Flush the login and private board observers, including any re-enabled reads.
  for (let turn = 0; turn < 4; turn++) await act(async () => { await vi.advanceTimersByTimeAsync(1); });
}

function personalGrant(id = "grant", agentId = "agent", name = "采购助理"): CoordinationBoard["bindings"][number] {
  return {
    id, version: 1, agentId, position: "采购", role: "primary", issueId: null,
    userId: "user", grantedByUserId: "owner", canRevoke: false, revokedAt: null,
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10_000).toISOString(),
    double: { name, instructions: "整理要点" },
  };
}

function sampleBoard(overrides: Partial<CoordinationBoard>): CoordinationBoard {
  return {
    companyId: company.id, userId: "user", viewerRevision: "a".repeat(64), accessExpiresAt: null,
    roles: ["employee"], canBind: false, canPropose: false, members: [], agents: [], goals: [],
    issues: [], bindingIssues: [], cards: [], proposals: [], todo: [], waiting: [],
    bindings: [personalGrant()], ...overrides,
  };
}

async function mountDoubles(overrides: Partial<CoordinationBoard> = {}, notes: CoordinationNote[] = [], path = "/A/doubles") {
  vi.useFakeTimers();
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const connection = createConnectivityStore();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    client.clear();
    connection.dispose();
    company.id = "company";
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  client.setQueryData(queryKeys.auth.session, login);
  client.setQueryData(queryKeys.health, puqi);
  const auth = vi.spyOn(authApi, "getSession").mockResolvedValue(login);
  const board = sampleBoard(overrides);
  const read = vi.spyOn(coordinationApi, "board").mockResolvedValue(board);
  const history = vi.spyOn(coordinationApi, "notes").mockResolvedValue(notes);
  const card = vi.spyOn(coordinationApi, "card").mockRejectedValue(new ApiError("unavailable", 403, null));
  const save = deferred<CoordinationWriteResult>();
  const command = vi.spyOn(coordinationApi, "command").mockReturnValue(save.promise);
  const output = deferred<string>();
  const generate = vi.spyOn(model, "generateDraft").mockReturnValue(output.promise);
  const visits: string[] = [];
  let navigate: ReturnType<typeof useNavigate>;
  function RouteProbe() {
    const location = useLocation();
    const action = useNavigationType();
    const go = useNavigate();
    useLayoutEffect(() => {
      navigate = go;
      visits.push(action + " " + location.pathname + location.search + location.hash);
    }, [location, action, go]);
    return null;
  }
  async function visit(to: string) {
    await act(async () => { await navigate(to); });
    await settle();
  }
  const render = () => root.render(<QueryClientProvider client={client}>
    <ConnectivityProvider store={connection}>
      <MemoryRouter initialEntries={[path]}>
        <RouteProbe />
        <Routes>
          <Route path="/:companyPrefix/doubles" element={<Doubles />} />
          <Route path="/:companyPrefix/coordination" element={null} />
        </Routes>
      </MemoryRouter>
    </ConnectivityProvider>
  </QueryClientProvider>);
  await act(async () => render());
  await settle();
  const task = host.querySelector("textarea")!;
  const draft = () => host.querySelector<HTMLTextAreaElement>('[aria-label="草稿正文"]');
  const button = (label: string, parent: Element = host) =>
    [...parent.querySelectorAll("button")].find(item => item.textContent === label)!;
  const click = (label: string, parent?: Element) => act(async () => { button(label, parent).click(); });
  const blur = () => act(() => {
    focused.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
  });
  const focus = async () => {
    act(() => {
      focused.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
    });
    await settle();
  };
  return { host, task, draft, button, click, blur, focus, generate, output, read, board, save, command,
    auth, login, client, connection, render, root, history, card, visits, visit };
}

async function startDraft() {
  const mounted = await mountDoubles();
  const { task, read, click, generate } = mounted;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(task, "整理需求");
    task.dispatchEvent(new Event("input", { bubbles: true }));
  });
  read.mockClear();
  await click("生成草稿");
  await settle();
  expect(read).toHaveBeenCalledOnce();
  expect(generate).toHaveBeenCalledOnce();
  const [worker] = generate.mock.calls[0];
  return { ...mounted, worker };
}

it("hides on blur without interrupting the download, inference or submitted save", async () => {
  const { host, task, draft, blur, focus, worker, output, read, board, click, save, command } = await startDraft();
  act(() => worker.onProgress(0.42));
  blur();
  expect(task.closest("[hidden][inert]")).toBeTruthy();
  expect(worker.signal.aborted).toBe(false);
  await focus();
  expect(task.closest("[hidden]")).toBeNull();
  expect(host.textContent).toContain("42%");
  act(() => worker.onText("生成中"));
  blur();
  expect(worker.signal.aborted).toBe(false);
  read.mockClear();
  const check = deferred<CoordinationBoard>();
  read.mockReturnValueOnce(check.promise);
  await act(async () => output.resolve("核准后可见"));
  expect(read).toHaveBeenCalledOnce();
  expect(draft()).toBeNull();
  await act(async () => check.resolve(board));
  await focus();
  expect(draft()?.value).toBe("核准后可见");
  expect(host.textContent).not.toContain("已停止生成");

  read.mockClear();
  await click("保存到本人记录");
  expect(read).toHaveBeenCalledOnce();
  expect(command).toHaveBeenCalledOnce();
  blur();
  expect(command.mock.calls[0][3].aborted).toBe(false);
  await act(async () => save.resolve({ board, receipt: { id: "receipt", replayed: false } }));
  await focus();
  expect(host.textContent).toContain("已保存");
  expect(host.textContent).not.toContain("保存结果未确认");
  expect(command).toHaveBeenCalledOnce();
});

it.each(["generate", "save"])("discards private text when the final %s check sees revocation", async action => {
  const { host, task, draft, blur, output, read, board, click, command } = await startDraft();
  if (action === "save") {
    await act(async () => output.resolve("未保存"));
    expect(draft()?.value).toBe("未保存");
  }
  read.mockResolvedValue({ ...board, bindings: [] });
  if (action === "generate") {
    blur();
    await act(async () => output.resolve("迟到的结果"));
  } else {
    await click("保存到本人记录");
  }
  // The refetch has settled but React Query may still owe a board notification.
  expect(draft()).toBeNull();
  expect(command).not.toHaveBeenCalled();
  await settle();
  expect(host.contains(task)).toBe(false);
  expect(draft()).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it.each(["offline", "recovery", "failure", "revoked", "replaced", "expired", "login", "company", "pagehide", "unmount"])(
  "aborts and clears in-flight output on %s even after blur", async cause => {
    const { host, task, draft, blur, focus, worker, output, read, board,
      auth, login, client, connection, render, root } = await startDraft();
    act(() => worker.onText("私有片段"));
    blur();
    expect(worker.signal.aborted).toBe(false);
    if (cause === "offline") act(() => connection.setBrowserOnline(false));
    if (cause === "recovery") {
      auth.mockReturnValueOnce(deferred<BoardBootstrapSession>().promise);
      act(() => { recheckActiveSession(client); });
    }
    if (cause === "failure" || cause === "revoked" || cause === "replaced") {
      if (cause === "failure") read.mockRejectedValueOnce(new ApiError("Unavailable", 503, null));
      else if (cause === "replaced") read.mockResolvedValue({ ...board, bindings: [{ ...board.bindings[0], version: 2 }] });
      else read.mockResolvedValue({ ...board, bindings: [] });
      await focus();
    }
    if (cause === "expired") act(() => { vi.advanceTimersByTime(10_000); });
    if (cause === "login") act(() => {
      client.setQueryData(queryKeys.auth.session, { ...login, session: { ...login.session, id: "S2" } });
    });
    if (cause === "company") {
      company.id = "other";
      read.mockResolvedValue({ ...board, companyId: company.id, bindings: [] });
      act(render);
    }
    if (cause === "pagehide") act(() => { window.dispatchEvent(new Event("pagehide")); });
    if (cause === "unmount") act(() => root.render(null));
    expect(worker.signal.aborted).toBe(true);
    expect(host.textContent).not.toContain("私有片段");
    if (!["offline", "recovery", "failure"].includes(cause)) expect(host.contains(task)).toBe(false);
    await act(async () => output.resolve("迟到的结果"));
    expect(draft()).toBeNull();
  },
);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const createdAt = new Date(0).toISOString();
const first: CoordinationNote = {
  id: id(1), conversationId: id(2), version: 1, agentId: "agent", bindingId: "grant",
  content: "第一版私密草稿原文", createdAt, remindAt: null,
};
const latest = { ...first, id: id(3), content: "最新一版的私人想法" };
const target: CoordinationCard = {
  id: id(4), issueId: id(5), version: 3, goalId: id(6), createdAt, status: "active",
  ownerUserId: "owner", executorUserId: "user", reviewerUserId: "reviewer",
  claimedAt: null, lastProgressAt: null, nextCheckinAt: createdAt, finalDeadlineAt: createdAt,
  actions: ["proposeFact"], managementOnly: false,
};
const detail: CoordinationCardDetail = {
  ...target, accessExpiresAt: null, spentBaselineCents: 0, hasPendingConflict: false,
  spec: {
    ownerUserId: "owner", executorUserId: "user", reviewerUserId: "reviewer", audienceUserIds: ["owner"],
    bindingId: null, backupBindingId: null, agentId: null, nextCheckinAt: createdAt, finalDeadlineAt: createdAt,
    output: "清单", acceptance: "核对数量", budgetCents: 0,
    inputs: [{ lineId: id(7), version: 2, evidence: { source: "采购清单", version: "2" } }],
  },
  delivery: null, firstDecision: null, decision: null, history: [], wait: null, takeover: null, pausedFrom: null,
  followUps: [], requests: [], facts: [], proposals: [], blockers: [],
};
const issue = {
  id: target.issueId, identifier: "A-1", title: "核对需求", goalId: target.goalId, quoteFinalized: false,
  quoteLines: [{ id: id(7), lineNo: 1, version: 2 }],
};
const proposal = {
  action: "proposeFact", issueId: target.issueId, expectedVersion: target.version,
  noteId: first.id, conversationId: first.conversationId, lineId: id(7), lineVersion: 2,
  audienceUserIds: ["reviewer"], fact: "请核实采购清单中的数量为二十件",
} as const;

function change(field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  act(() => {
    const select = field instanceof HTMLSelectElement;
    const prototype = select ? HTMLSelectElement.prototype
      : field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });
}

function item(kind: CoordinationItem["kind"], card = target, targetId = card.id): CoordinationItem {
  return { kind, issueId: card.issueId, targetId, dueAt: card.nextCheckinAt };
}

const grantPicker = (host: Element) => host.querySelector<HTMLSelectElement>('select[aria-label="我的替身"]')!;
const inbox = (host: Element) => host.querySelector<HTMLElement>('[aria-label="本人待办"]');

function claimedWork() {
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const active: CoordinationCard = {
    ...target, claimedAt: createdAt, nextCheckinAt: deadline, finalDeadlineAt: deadline, actions: ["submit", "ask"],
  };
  const other = { ...active, id: id(20), issueId: id(21) };
  const board = sampleBoard({
    bindings: [personalGrant(), personalGrant("another", "second", "跟单助理")],
    cards: [other, active], todo: [item("execute", other), item("execute", active)],
    issues: [{ ...issue, id: other.issueId, identifier: "A-2" }, issue],
  });
  const card = { ...detail, ...active, spec: { ...detail.spec, nextCheckinAt: deadline, finalDeadlineAt: deadline } };
  return { board, card };
}

function mountJourney({ board, card }: ReturnType<typeof claimedWork>) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.auth.session, login);
  client.setQueryData(queryKeys.health, puqi);
  const health = vi.spyOn(healthApi, "get").mockResolvedValue(puqi);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    client.clear();
    vi.restoreAllMocks();
  });
  const open = vi.fn();
  const render = (overrides: Partial<ComponentProps<typeof WorkJourney>> = {}) => act(() => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/A/coordination?section=assistance&issueId=${card.issueId}`]}>
        <Routes><Route path="/:companyPrefix/coordination" element={
          <WorkJourney board={board} card={card} tab="assistance" open={open} panels={{ current: null }}
            memberName={name => name} pending={false} readOnly={false} unsettled={false} {...overrides} />
        } /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  render();
  return { render, client, health, open, link: () => host.querySelector("a") };
}

const briefPath = `/A/doubles?issueId=${issue.id}&cardVersion=${target.version}`;
const chooseCard = "选择 A-1 并展开模板";

it("follows a company-prefixed card link without selecting a grant, reading lines or filling text on arrival", async () => {
  const work = claimedWork();
  const journey = mountJourney(work);
  const link = journey.link()!;
  expect(link.getAttribute("href")).toBe(briefPath);
  expect(link.target).toBe("_blank");
  expect(link.rel).toContain("noopener");
  expect(link.rel).toContain("noreferrer");
  let allowed = false;
  document.addEventListener("click", event => {
    allowed = !event.defaultPrevented;
    event.preventDefault();
  }, { once: true });
  act(() => link.click());
  expect(allowed).toBe(true);
  expect(journey.open).not.toHaveBeenCalled();
  expect(journey.health).not.toHaveBeenCalled();

  const { host, task, card, button, click, command, generate } = await mountDoubles(work.board, [], link.getAttribute("href")!);
  card.mockResolvedValue(work.card);
  expect(button("岗位工作模板").getAttribute("aria-expanded")).toBe("false");
  expect(grantPicker(host).value).toBe("grant");
  await click(chooseCard);
  expect(host.querySelector('[aria-pressed="true"], [aria-label="任务预览"]')).toBeNull();
  expect(card).not.toHaveBeenCalled();
  await click("逐行核对");
  await settle();
  expect(card).toHaveBeenCalledOnce();
  expect(card.mock.calls[0][1]).toBe(issue.id);
  expect(host.querySelector<HTMLSelectElement>("select:not([aria-label])")!.selectedIndex).toBe(2);
  expect(button("填入任务").disabled).toBe(true);
  expect(host.querySelector('[aria-checked="true"]')).toBeNull();
  await click("全选");
  const preview = host.querySelector('[aria-label="任务预览"]')!.textContent;
  expect(preview).toContain("R01（版本 2）");
  expect(task.value).toBe("");
  await click("填入任务");
  expect(task.value).toBe(preview);
  expect(button(chooseCard)).toBeUndefined();
  await click("岗位工作模板");
  await click("询价补件");
  expect(host.querySelector<HTMLSelectElement>("select:not([aria-label])")!.selectedIndex).toBe(0);
  expect(grantPicker(host).value).toBe("grant");
  expect(task.value).toBe(preview);
  expect(card).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it("requires a live personal double, a matching authorized row and a writable Puqi card without pending receipts", () => {
  const { board, card } = claimedWork();
  const { render, link, client } = mountJourney({ board, card });
  expect(link()).toBeTruthy();
  for (const props of [
    { pending: true }, { readOnly: true }, { unsettled: true }, { card: { ...card, version: 4 } },
    { card: { ...card, hasPendingConflict: true } }, { card: { ...card, pausedFrom: "active" as const } },
    { card: { ...card, spec: { ...card.spec, inputs: [] } } }, { card: { ...card, accessExpiresAt: createdAt } },
    { board: { ...board, todo: board.todo.slice(0, 1) } }, { board: { ...board, roles: [] } },
    { board: { ...board, companyId: "another" } }, { board: { ...board, userId: "another" } },
    { board: { ...board, bindings: [{ ...personalGrant(), expiresAt: createdAt }] } },
    { board: { ...board, canBind: true, bindings: [{ ...personalGrant(), userId: "other" }] } },
  ]) {
    render(props);
    expect(link()).toBeNull();
  }
  render();
  expect(link()).toBeTruthy();
  const mounted = link()!;
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  act(() => {
    client.setQueryData(queryKeys.auth.session, { ...login, session: { ...login.session, id: "S2" } });
    mounted.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  client.setQueryData(queryKeys.auth.session, login);
  render();
  expect(link()).toBeTruthy();
  client.setQueryData(queryKeys.health, { ...puqi, puqiWorkspace: false });
  render();
  expect(link()).toBeNull();
});

it("blocks an already rendered shortcut at the detail deadline, including middle-click", () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const { board, card } = claimedWork();
  const expires = Date.now() + 500;
  const { link } = mountJourney({ board, card: { ...card, accessExpiresAt: new Date(expires).toISOString() } });
  const anchor = link()!;
  const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
  vi.setSystemTime(expires);
  act(() => { anchor.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
});

it.each([
  ["no search", "/A/doubles"],
  ["unrelated query", "/A/doubles?tab=work#editor"],
  ["extra parameter", briefPath + "&tab=work#editor"],
  ["old version", briefPath.replace("cardVersion=3", "cardVersion=2")],
  ["duplicate ID", briefPath + `&issueId=${issue.id}`],
  ["duplicate version", briefPath + "&cardVersion=3"],
  ["invalid version", briefPath + ".0"],
  ["invalid ID", briefPath.replace(issue.id, "invalid")],
])("never offers a fallback card with %s", async (reason, path) => {
  const { host, card, click, task, visits } = await mountDoubles(claimedWork().board, [], path);
  expect(visits).toEqual(reason === "old version" ? ["POP " + path, "REPLACE /A/doubles"] : ["POP " + path]);
  expect(host.textContent).not.toContain("并展开模板");
  await click("岗位工作模板");
  await click("询价补件");
  expect(host.querySelector<HTMLSelectElement>("select:not([aria-label])")!.selectedIndex).toBe(0);
  expect(card).not.toHaveBeenCalled();
  expect(task.value).toBe("");
});

it("replaces the shortcut in history and offers it again only on a fresh explicit visit", async () => {
  const path = briefPath + "#editor";
  const clean = "/A/doubles#editor";
  const { visits, visit, button, click, card, read, host } = await mountDoubles(claimedWork().board, [], path);
  expect(visits).toEqual(["POP " + path, "REPLACE " + clean]);
  await click(chooseCard);
  expect(button("逐行核对")).toBeTruthy();
  await visit("/A/coordination");
  await visit(clean);
  expect(button(chooseCard)).toBeUndefined();
  const task = host.querySelector("textarea")!;
  change(task, "保留输入");
  read.mockClear();
  await visit(briefPath);
  expect(visits.at(-1)).toBe("REPLACE /A/doubles");
  expect(button(chooseCard)).toBeUndefined();
  expect(host.querySelector("textarea")).toBe(task);
  expect(task.value).toBe("保留输入");
  expect(read).not.toHaveBeenCalled();
  await visit("/A/coordination");
  await visit(briefPath);
  expect(button(chooseCard)).toBeTruthy();
  expect(visits.at(-1)).toBe("REPLACE /A/doubles");
  expect(card).not.toHaveBeenCalled();
});

it.each(["untouched", "selected", "closed"])("does not transfer a %s suggestion between doubles", async state => {
  const { host, click, button, card } = await mountDoubles(claimedWork().board, [], briefPath);
  expect(button(chooseCard)).toBeTruthy();
  if (state !== "untouched") await click(chooseCard);
  if (state === "closed") await click("岗位工作模板");
  for (const grant of ["another", "grant"]) {
    change(grantPicker(host), grant);
    expect(grantPicker(host).value).toBe(grant);
    expect(button(chooseCard)).toBeUndefined();
    expect(button("岗位工作模板").getAttribute("aria-expanded")).toBe("false");
  }
  expect(card).not.toHaveBeenCalled();
});

it.each(["viewer", "binding", "no grant", "expired"])("does not reissue the first arrival after a %s change", async cause => {
  const { board } = claimedWork();
  const initial = cause === "no grant" ? { ...board, bindings: [] }
    : cause === "expired" ? { ...board, todo: board.todo.map(row => ({ ...row, dueAt: createdAt })) } : board;
  const { host, button, card, read, task } = await mountDoubles(initial, [], briefPath);
  expect(!!button(chooseCard)).toBe(initial === board);
  read.mockResolvedValue(cause === "binding" ? { ...board, bindings: [{ ...board.bindings[0], version: 2 }] }
    : { ...board, viewerRevision: "b".repeat(64) });
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="刷新替身"]')!.click());
  await settle();
  expect(host.querySelector("textarea")).toBeTruthy();
  expect(host.querySelector("textarea")).not.toBe(task);
  expect(button(chooseCard)).toBeUndefined();
  expect(card).not.toHaveBeenCalled();
});

it("stops a link for a different company before opening any personal board", async () => {
  const { host, read, card } = await mountDoubles(claimedWork().board, [], briefPath.replace("/A/", "/B/"));
  expect(host.querySelector("textarea")).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(card).not.toHaveBeenCalled();
});

it("retires the offer on lost execution rights and never replays it into a task after refresh", async () => {
  const { board, host, read, card, task, button } = await mountDoubles(claimedWork().board, [], briefPath);
  expect(button(chooseCard)).toBeTruthy();
  const refresh = async (next: CoordinationBoard) => {
    read.mockResolvedValue(next);
    act(() => host.querySelector<HTMLButtonElement>('[aria-label="刷新替身"]')!.click());
    await settle();
  };
  await refresh({ ...board, todo: board.todo.slice(0, 1) });
  expect(host.textContent).not.toContain("并展开模板");
  change(task, "原任务保留");
  await refresh(board);
  expect(host.querySelector("textarea")).toBe(task);
  expect(task.value).toBe("原任务保留");
  expect(button("岗位工作模板").getAttribute("aria-expanded")).toBe("false");
  expect(button(chooseCard)).toBeUndefined();
  expect(card).not.toHaveBeenCalled();
});

it("checks the live grant again before selecting from a still-mounted link", async () => {
  const { board, click, card, button } = await mountDoubles(claimedWork().board, [], briefPath);
  vi.setSystemTime(Date.parse(board.bindings[0].expiresAt));
  await click(chooseCard);
  expect(button("岗位工作模板").getAttribute("aria-expanded")).toBe("false");
  expect(card).not.toHaveBeenCalled();
});

it("rejects a stale detail on the shortcut and leaves an existing task untouched", async () => {
  const work = claimedWork();
  const { host, card, task, click, button } = await mountDoubles(work.board, [], briefPath);
  card.mockResolvedValue({ ...work.card, version: work.card.version + 1 });
  await click(chooseCard);
  change(task, "保留这段任务");
  await click("交接清单");
  await settle();
  expect(card).toHaveBeenCalledOnce();
  expect(host.querySelector('[aria-label="任务预览"], [role="checkbox"]')).toBeNull();
  expect(button("追加到任务")).toBeUndefined();
  expect(task.value).toBe("保留这段任务");
});

it("fills the task from a preview and confirms discarding it only when switching to another grant", async () => {
  const { task, host, command, generate, click, button } = await mountDoubles({
    bindings: [personalGrant(), personalGrant("other", "second", "跟单助理")],
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  expect(inbox(host)).toBeNull();
  await click("岗位工作模板");
  await click("交接清单");
  const preview = host.querySelector('[aria-label="任务预览"]')!.textContent;
  expect(task.value).toBe("");
  await click("填入任务");
  expect(task.value).toBe(preview);
  await click("岗位工作模板");
  change(grantPicker(host), "other");
  expect(grantPicker(host).value).toBe("grant");
  expect(task.value).toBe(preview);
  change(grantPicker(host), "other");
  expect(grantPicker(host).value).toBe("other");
  expect(host.contains(task)).toBe(false);
  expect(host.querySelector("textarea")!.value).toBe("");
  expect(button("岗位工作模板").getAttribute("aria-expanded")).toBe("false");
  change(grantPicker(host), "grant");
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(generate).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("reads the chosen task detail on demand and inserts only the preview without approval history", async () => {
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const active: CoordinationCard = {
    ...target, claimedAt: createdAt, nextCheckinAt: deadline, finalDeadlineAt: deadline, actions: ["submit", "ask"],
  };
  const { host, task, card, click, command, generate } = await mountDoubles({
    cards: [active], issues: [issue], todo: [item("execute", active)],
  });
  card.mockResolvedValue({ ...detail, ...active, spec: { ...detail.spec, nextCheckinAt: deadline, finalDeadlineAt: deadline } });
  await click("岗位工作模板");
  await click("逐行核对");
  expect(card).not.toHaveBeenCalled();
  change(host.querySelector("select")!, "1");
  await settle();
  expect(card).toHaveBeenCalledOnce();
  expect(card.mock.calls[0][1]).toBe(issue.id);
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="选择询价行"] [role="checkbox"]')!.click());
  const preview = host.querySelector('[aria-label="任务预览"]')!.textContent;
  expect(preview).toContain("版本 2");
  await click("填入任务");
  expect(task.value).toBe(preview);
  expect(task.value).not.toContain(issue.title);
  expect(task.value).not.toContain("采购清单");
  expect(command).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it("locks switching during inference and an uncertain save without blocking the original retry", async () => {
  const { task, host, command, generate, click, button, output, board } = await mountDoubles({
    bindings: [personalGrant(), personalGrant("other", "second", "跟单助理")],
    cards: [target], issues: [issue], todo: [item("execute")],
  });
  change(task, "整理需求");
  await click("生成草稿");
  expect(grantPicker(host).disabled).toBe(true);
  expect(button("岗位工作模板").disabled).toBe(true);
  expect(button("停止生成").disabled).toBe(false);
  expect(inbox(host)?.querySelector("a")).toBeNull();
  change(grantPicker(host), "other");
  expect(generate.mock.calls[0][0].signal.aborted).toBe(false);
  await act(async () => output.resolve("本机草稿"));
  command.mockRejectedValueOnce(new ApiError("timeout", 504, null));
  await click("保存到本人记录");
  await settle();
  expect(grantPicker(host).disabled).toBe(true);
  expect(button("用原请求重试保存").disabled).toBe(false);
  command.mockResolvedValue({ board, receipt: { id: id(10), replayed: true } });
  await click("用原请求重试保存");
  await settle();
  expect(command.mock.calls[1].slice(0, 3)).toEqual(command.mock.calls[0].slice(0, 3));
  expect(grantPicker(host).disabled).toBe(false);
  expect(inbox(host)?.querySelector("a")).toBeTruthy();
});

it("clears an interrupted editor and its lock when the selected grant is withdrawn", async () => {
  const { task, host, read, board, generate, output, click, draft } = await mountDoubles({
    bindings: [personalGrant(), personalGrant("other", "second", "跟单助理"), personalGrant("third", "third", "质检助理")],
  });
  change(task, "原岗位输入");
  await click("生成草稿");
  await settle();
  read.mockResolvedValue({ ...board, bindings: board.bindings.slice(1) });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新替身"]')!.click());
  await settle();
  expect(generate.mock.calls[0][0].signal.aborted).toBe(true);
  await act(async () => output.resolve("原岗位结果"));
  expect(grantPicker(host).value).toBe("other");
  expect(grantPicker(host).disabled).toBe(false);
  expect(host.querySelector("textarea")!.value).toBe("");
  expect(draft()).toBeNull();
});

it("links the first personal decision through the company route without exposing other work or discarding input", async () => {
  const managed = { ...target, id: id(11), issueId: id(12), managementOnly: true };
  const review: CoordinationCard = {
    ...target, id: id(13), issueId: id(14), reviewerUserId: "user", executorUserId: "other", actions: ["reviewFact"],
  };
  const { host, task, card, command, generate, blur, focus } = await mountDoubles({
    cards: [target, managed, review],
    issues: [issue, { ...issue, id: managed.issueId, title: "仅管理范围" },
      { ...issue, id: review.issueId, identifier: "A-2", title: "核对行数" }],
    todo: [item("execute"), item("review", managed), item("fact", review, id(15))],
    waiting: [item("transfer", target, id(16))],
  });
  change(task, "未保存的任务");
  const panel = inbox(host)!;
  expect(panel.textContent).toContain("需我处理 2 · 等他人 1");
  expect(panel.textContent).toContain("核对待核事实");
  expect(panel.textContent).toContain("核对行数");
  expect(panel.textContent).not.toContain("仅管理范围");
  const link = panel.querySelector("a")!;
  expect(link.getAttribute("href")).toBe(`/A/coordination?section=people&issueId=${review.issueId}`);
  expect(link.target).toBe("_blank");
  expect(link.rel).toContain("noopener");
  expect(link.rel).toContain("noreferrer");
  // Observe the real Link's decision, then stop jsdom from opening a tab.
  let allowed = false;
  document.addEventListener("click", event => {
    allowed = !event.defaultPrevented;
    event.preventDefault();
  }, { once: true });
  act(() => link.click());
  expect(allowed).toBe(true);
  blur();
  expect(inbox(host)).toBeNull();
  await focus();
  expect(task.value).toBe("未保存的任务");
  expect(card).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it.each(["expiry", "login", "refresh"])("guards even a mounted waiting link at the instant of %s", async cause => {
  const { host, board, client, login } = await mountDoubles({
    cards: [{ ...target, status: "waiting" }], issues: [issue], waiting: [item("help", target, id(18))],
  });
  const panel = inbox(host)!;
  expect(panel.textContent).toContain("等待补充资料");
  const link = panel.querySelector("a")!;
  expect(link.getAttribute("href")).toBe(`/A/coordination?section=assistance&issueId=${issue.id}`);
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  act(() => {
    if (cause === "expiry") vi.setSystemTime(Date.parse(board.bindings[0].expiresAt));
    else if (cause === "refresh") host.querySelector<HTMLButtonElement>('[aria-label="刷新替身"]')!.click();
    else client.setQueryData(queryKeys.auth.session, { ...login, session: { ...login.session, id: "S2" } });
    link.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
});

it("keeps the inbox out of management-only, missing and malformed task projections", async () => {
  const { host } = await mountDoubles({
    canBind: true, bindings: [{ ...personalGrant(), userId: "other" }],
    cards: [target], issues: [issue], todo: [item("execute")],
  });
  expect(inbox(host)).toBeNull();
  const bad = { ...target, issueId: "not-an-id" };
  expect(workInbox(sampleBoard({
    bindingIssues: [issue], issues: [{ ...issue, id: bad.issueId }], cards: [target, bad],
    todo: [item("execute"), item("review", bad)],
  }), 0)).toBeNull();
});

it("permits a current personal creation proposal before a card exists, never after expiry or for another signer", () => {
  const approval: CoordinationBoard["proposals"][number] = {
    id: id(90), kind: "create", status: "pending", issueId: issue.id, goalId: target.goalId, version: 1,
    expectedVersion: 0, issueVersion: 1, createdAt, expiresAt: new Date(500).toISOString(), decidedAt: null,
    proposerUserId: "other", approverUserId: "user", canDecide: true, canReturn: true, blocksResubmission: true,
    digest: "d".repeat(64), reason: "申请", decisionReason: null, beforeSpec: null, spec: detail.spec,
    impact: { goalUpdatedAt: createdAt, issueUpdatedAt: createdAt, dependencies: [], blockers: [], quoteVersion: null,
      quoteFinalized: null, spentCents: 0, inFlight: false, executedActions: 0, hasPendingConflict: false },
  };
  const board = sampleBoard({ issues: [issue], proposals: [approval],
    todo: [{ ...item("approval", target, approval.id), dueAt: approval.expiresAt }] });
  expect(workInbox(board, 499)).toMatchObject({
    todo: 1, step: "核对计划并决定", to: `/coordination?section=plans&issueId=${issue.id}`,
  });
  expect(workInbox(board, 500)).toBeNull();
  expect(workInbox({ ...board, userId: "someone-else" }, 499)).toBeNull();
  expect(workInbox({ ...board, cards: [{ ...target, managementOnly: true }] }, 499)).toBeNull();
  expect(workInbox({ ...board, proposals: [{ ...approval, kind: "modify" }] }, 499)).toBeNull();
  const stale = { ...approval, status: "superseded" as const, canDecide: false };
  expect(workInbox({ ...board, proposals: [stale] }, 499)?.step).toBe("范围已变化，请核对并退回");
  expect(workInbox({ ...board, proposals: [{ ...stale, canReturn: false }] }, 499)).toBeNull();
});

it("indexes large queues once and keeps overdue checkpoints visible while the viewer still has access", () => {
  const cards = Array.from({ length: 1_000 }, (_, i) => ({ ...target, issueId: id(i + 100), id: id(i + 2_000) }));
  let reads = 0;
  const issues = cards.map(card => ({
    ...issue, get id() {
      if (++reads > cards.length * 2) throw new Error("Repeated scan of visible tasks");
      return card.issueId;
    },
  }));
  const board = sampleBoard({ cards, issues, todo: cards.map(card => item("execute", card)),
    waiting: cards.map(card => item("transfer", card, id(40))), accessExpiresAt: new Date(100).toISOString() });
  expect(workInbox(board, 99)).toMatchObject({
    todo: 1_000, waiting: 1_000, to: `/coordination?section=plans&issueId=${cards[0].issueId}`,
  });
  expect(workInbox(board, 100)).toBeNull();
});

async function openHistory(overrides: Partial<CoordinationBoard> = {}) {
  const mounted = await mountDoubles({
    cards: [target], issues: [issue],
    members: ["user", "owner", "reviewer", "outsider"].map(userId => ({ userId, name: userId, canApprove: false })),
    ...overrides,
  }, [latest, first, { ...first, id: id(8), bindingId: "other", content: "不相关的草稿" }]);
  const { host, click, card, history } = mounted;
  expect(history).not.toHaveBeenCalled();
  card.mockResolvedValue(detail);
  await click("本人记录");
  await settle();
  expect(host.textContent).not.toContain("不相关的草稿");
  const search = (value: string) => change(host.querySelector<HTMLInputElement>('[aria-label="搜索本人草稿"]')!, value);
  search("第一版");
  const articles = () => host.querySelectorAll('[aria-label="本人草稿记录"] article');
  const share = () => host.querySelector<HTMLElement>('[aria-label="从笔记提请核对"]')!;
  const open = async () => {
    await click("提请核对", articles()[1]);
    expect(share().querySelector("input")).toBeNull();
    expect(card).not.toHaveBeenCalled();
    change(share().querySelector("select")!, target.issueId);
    await settle();
    expect(card).toHaveBeenCalledOnce();
    expect(card.mock.calls[0][1]).toBe(target.issueId);
  };
  return { ...mounted, search, articles, share, open };
}

async function previewFact() {
  const mounted = await openHistory();
  const { click, share, open, button, command } = mounted;
  await open();
  change(share().querySelectorAll("select")[1], proposal.lineId);
  const reviewer = [...share().querySelectorAll("label")].find(item => item.textContent?.includes("（复核人）"))!;
  act(() => reviewer.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  expect(share().textContent).not.toContain("outsider");
  const fact = share().querySelector<HTMLInputElement>("input[required]")!;
  expect(fact.value).toBe("");
  change(fact, first.content);
  await click("预览分享范围");
  expect(share().textContent).toContain("不能转发整条私人笔记");
  change(fact, proposal.fact);
  await click("预览分享范围");
  expect(share().textContent).toContain(proposal.fact);
  expect(share().textContent).not.toContain(first.content);
  expect(button("确认并提请核对").disabled).toBe(true);
  act(() => share().querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  expect(button("确认并提请核对").disabled).toBe(false);
  expect(command).not.toHaveBeenCalled();
  return mounted;
}

it("proposes only a separately confirmed fact from the selected old version and reads the author's task history", async () => {
  const { click, command, card, host, share, board, client, blur, focus, generate } = await previewFact();
  blur();
  expect(share().closest("[hidden][inert]")).toBeTruthy();
  await focus();
  expect(command).not.toHaveBeenCalled();
  const record = {
    id: id(9), createdAt, version: 1, issueId: target.issueId, cardVersion: target.version, lineId: id(7), lineVersion: 2,
    fact: proposal.fact, status: "pending" as const, authorUserId: "user", audienceUserIds: ["reviewer"],
    reviewedByUserId: null, reviewedAt: null, reason: null, canReview: false, canReturn: false,
  };
  card.mockResolvedValue({ ...detail, facts: [record,
    { ...record, id: id(10), authorUserId: "owner", audienceUserIds: ["user"], fact: "他人提请", canReview: true },
  ] });
  command.mockResolvedValue({ board, receipt: { id: id(11), replayed: false } });
  await click("确认并提请核对");
  await settle();
  expect(command).toHaveBeenCalledOnce();
  expect(command.mock.calls[0][1]).toEqual(proposal);
  expect(share()).toBeNull();
  const receipts = host.querySelector('[aria-label="本人提请记录"]')!;
  expect(receipts.textContent).toContain("待核对");
  expect(receipts.textContent).toContain(proposal.fact);
  expect(receipts.textContent).not.toContain("他人提请");
  expect(receipts.textContent).not.toContain(first.content);
  expect(generate).not.toHaveBeenCalled();
  const appData = JSON.stringify(client.getQueriesData({})) + window.location.href;
  for (const value of [first.content, latest.content, first.id, first.conversationId, proposal.fact]) {
    expect(appData).not.toContain(value);
  }
});

it("drops a filtered version's preview and never transfers confirmation to a different draft or grant", async () => {
  const { share, search, articles, click, command, read, board, host } = await previewFact();
  search("最新");
  expect(share()).toBeNull();
  search("第一版");
  expect(share()).toBeNull();
  await click("提请核对", articles()[0]);
  expect(share().querySelector("select")!.value).toBe("");
  expect(share().textContent).not.toContain(proposal.fact);
  await click("提请核对", articles()[1]);
  expect(host.querySelectorAll('[aria-label="从笔记提请核对"]')).toHaveLength(1);
  read.mockResolvedValue({ ...board, bindings: [...board.bindings, { ...board.bindings[0], id: "other" }] });
  await click("刷新记录");
  await settle();
  change(grantPicker(host), "other");
  expect(share()).toBeNull();
  expect(host.textContent).not.toContain(first.content);
  expect(command).not.toHaveBeenCalled();
});

it("never loads a task from management, missing actions, absent reviewers or a binding picker", async () => {
  const { host, card, command } = await openHistory({
    canBind: true, bindingIssues: [issue],
    cards: [{ ...target, managementOnly: true }, { ...target, actions: [] },
      { ...target, reviewerUserId: "absent" }, { ...target, issueId: id(13) }],
  });
  expect(host.textContent).not.toContain("提请核对");
  expect(host.querySelector('[aria-label="本人提请记录"]')).toBeNull();
  expect(card).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("indexes eligible tasks and independent reviewers once for a large company", async () => {
  const { board } = await mountDoubles();
  const [grant] = activeDoubles(board, Date.now());
  let reads = 0;
  const indexed = (value: string) => {
    if (++reads > 2_000) throw new Error("Repeated scan of tasks or members");
    return value;
  };
  const cards = Array.from({ length: 1_000 }, (_, i) =>
    ({ ...target, id: id(2_000 + i), issueId: id(i), reviewerUserId: String(i) }));
  const issues = cards.map(card => ({ ...issue, get id() { return indexed(card.issueId); } }));
  const members = cards.map(card => ({
    get userId() { return indexed(card.reviewerUserId); }, name: "复核人", canApprove: false,
  }));
  expect(draftFactTargets({ ...board, cards, issues, members }, grant)).toHaveLength(1_000);
});

it.each(["management", "changed", "expired"])("rejects a %s task detail before offering the fact form", async cause => {
  const { card, open, share, command } = await openHistory();
  card.mockResolvedValue({ ...detail, managementOnly: cause === "management",
    version: cause === "changed" ? detail.version + 1 : detail.version,
    accessExpiresAt: cause === "expired" ? createdAt : null });
  await open();
  expect(share().querySelector("input[required]")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

async function uncertainFact() {
  const mounted = await previewFact();
  const { host, command, button, click, share } = mounted;
  command.mockRejectedValueOnce(new ApiError("timeout", 504, null));
  await click("确认并提请核对");
  await settle();
  expect(host.textContent).toContain("提请核对结果未确认");
  expect(host.textContent).not.toContain("撤销结果未确认");
  expect(share()).toBeNull();
  expect(button("用原请求重试")).toBeUndefined();
  expect(command).toHaveBeenCalledOnce();
  return mounted;
}

it.each(["confirmation", "retry"])("checks the grant clock at %s even before an expiry timer runs", async phase => {
  const { command, click, board } = phase === "confirmation" ? await previewFact() : await uncertainFact();
  if (phase === "retry") {
    await click("刷新核对");
    await settle();
  }
  vi.setSystemTime(Date.parse(board.bindings[0].expiresAt));
  await click(phase === "confirmation" ? "确认并提请核对" : "用原请求重试");
  expect(command).toHaveBeenCalledTimes(phase === "confirmation" ? 0 : 1);
});

it("keeps the original proposal and key through collapsed history, refresh and an explicit retry", async () => {
  const { host, command, board, click, button, blur, focus } = await uncertainFact();
  await click("本人记录");
  blur();
  await focus();
  await click("刷新核对");
  await settle();
  expect(command).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain(first.content);
  expect(host.textContent).toContain(proposal.fact);
  expect(button("用原请求重试").disabled).toBe(false);
  command.mockResolvedValue({ board, receipt: { id: id(12), replayed: true } });
  await click("用原请求重试");
  await settle();
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.calls[1][1]).toEqual(proposal);
  expect(command.mock.calls[1][2]).toBe(command.mock.calls[0][2]);
  expect(host.textContent).toContain("已核对原回执");
  expect(button("用原请求重试")).toBeUndefined();
});

it.each(["binding", "expiry", "version", "line", "recipient", "note", "action"])(
  "keeps abandonment available but blocks a stale retry after a change to the %s", async cause => {
    const { board, read, history, host, command, click, button } = await uncertainFact();
    const grant = board.bindings[0];
    if (cause === "binding") read.mockResolvedValue({ ...board, bindings: [{ ...grant, version: 2 }] });
    if (cause === "expiry") act(() => { vi.advanceTimersByTime(10_000); });
    if (cause === "version") read.mockResolvedValue({ ...board, cards: [{ ...target, version: 4 }] });
    if (cause === "line") read.mockResolvedValue({ ...board,
      issues: [{ ...issue, quoteLines: [{ ...issue.quoteLines[0], version: 3 }] }] });
    if (cause === "recipient") read.mockResolvedValue({ ...board, members: [] });
    if (cause === "note") history.mockResolvedValue([latest]);
    if (cause === "action") read.mockResolvedValue({ ...board, cards: [{ ...target, actions: [] }] });
    await settle();
    await click("刷新核对");
    await settle();
    expect(button("用原请求重试")).toBeUndefined();
    expect(host.textContent).not.toContain(proposal.fact);
    await click("放弃重试");
    expect(host.textContent).not.toContain("提请核对结果未确认");
    expect(command).toHaveBeenCalledOnce();
  },
);
