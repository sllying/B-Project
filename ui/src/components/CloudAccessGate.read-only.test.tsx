// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardAccessQueryOptions } from "@/api/board-access-query";
import { CompanyProvider } from "@/context/CompanyContext";
import { markCachedSession } from "@/lib/cached-session";
import { queryKeys } from "@/lib/queryKeys";
import { CloudAccessGate } from "./CloudAccessGate";

vi.mock("@/lib/router", () => import("react-router-dom"));
vi.mock("@/components/AnimatedPaperclipIcon", () => ({ PaperclipLoading: () => null }));

const health = {
  status: "ok", deploymentMode: "authenticated", deploymentExposure: "private",
  bootstrapStatus: "ready", signUpDisabled: true, bprojectCompanyControls: true,
};
const puqi = { ...health, puqiWorkspace: true, signUpDisabled: false, bootstrapStatus: "bootstrap_pending" };
const login = (userId = "one", id = "first") => ({ user: { id: userId }, session: { userId, id } });
const access = (userId = "one") => ({ userId, companyIds: [], isInstanceAdmin: false });
const member = { ...access(), companyIds: ["active"] };
const withBootstrap = (boardAccess = member) => ({
  ...login(), boardBootstrap: { userId: "one", companies: [], boardAccess },
});
const closed = (issuePrefix: string, until = Date.now() + 60_000) => ({
  id: issuePrefix, name: issuePrefix, status: "archived", issuePrefix,
  continuityReadOnlyUntil: new Date(until).toISOString(),
});
const listPath = "/api/companies?scope=accessible";
const listKey = queryKeys.companies.list("one");
const boardKey = [...queryKeys.access.currentBoardAccess, "one"];

describe("CloudAccessGate private read-only access", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const directory = vi.fn<() => Promise<Response>>();
  const board = vi.fn<() => Promise<Response>>();
  const session = vi.fn<() => Promise<Response>>();
  const visits = vi.fn();

  function Destination() {
    const { pathname, search, hash } = useLocation();
    const path = pathname + search + hash;
    visits(path);
    return <output>{path}</output>;
  }

  async function render(path: string, withProvider = true, invite = false) {
    const routes = <Routes>
      <Route path="/auth" element={<Destination />} />
      <Route element={<CloudAccessGate allowMembershipRequest={invite} />}>
        <Route path="*" element={<Destination />} />
      </Route>
    </Routes>;
    await act(async () => root.render(<QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        {withProvider ? <CompanyProvider>{routes}</CompanyProvider> : routes}
      </MemoryRouter>
    </QueryClientProvider>));
  }

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    client.setQueryData(queryKeys.health, health);
    client.setQueryData(queryKeys.auth.session, login());
    container = document.createElement("div");
    root = createRoot(container);
    localStorage.removeItem("paperclip.selectedCompanyId");
    directory.mockImplementation(async () => Response.json([closed("END"), closed("U")]));
    session.mockImplementation(async () => Response.json({}, { status: 401 }));
    board.mockImplementation(async () => {
      const account = client.getQueryData<ReturnType<typeof login>>(queryKeys.auth.session);
      return Response.json(access(account?.user.id));
    });
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "GET") throw new Error("Unexpected write");
      if (path === "/api/auth/get-session") return session();
      if (path === "/api/cli-auth/me") return board();
      if (path === listPath) return directory();
      throw new Error("Unexpected request");
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    localStorage.removeItem("paperclip.selectedCompanyId");
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each([
    ["/", "/END/coordination"],
    ["/onboarding", "/END/coordination"],
    ["/companies", "/END/companies"],
    ["/coordination?section=usage", "/END/coordination?section=usage"],
    ["/U/companies", "/U/companies"],
    ["/u/coordination?section=usage#detail", "/u/coordination?section=usage#detail"],
    ["/U/dashboard?private=1", "/U/coordination"],
    ["/OTHER/coordination?issue=other", "/END/coordination"],
  ])("opens only the restricted destination for %s", async (path, target) => {
    await render(path);
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe(target));
    expect(new Set(visits.mock.calls.map(([url]) => url))).toEqual(new Set([target]));
    expect(client.getQueryData(boardKey)).toEqual(access());
    expect(vi.mocked(fetch).mock.calls.every(([url, init]) =>
      (url === listPath || url === "/api/cli-auth/me") && init?.method === "GET")).toBe(true);
  });

  it("never opens onboarding from a cached, ordinary, expired or malformed archive", async () => {
    client.setQueryData(listKey, { companies: [closed("OLD")], unauthorized: false });
    directory.mockImplementation(async () => Response.json([
      { ...closed("ARC"), continuityReadOnlyUntil: undefined },
      closed("END", Date.now()), { ...closed("BAD"), continuityReadOnlyUntil: "2099-02-31T12:00:00Z" },
      { ...closed("ACT"), status: "active" },
    ]));
    await render("/onboarding");
    await vi.waitFor(() => expect(container.textContent).toContain("暂无企业访问权限"));
    expect(directory).toHaveBeenCalled();
    expect(visits).not.toHaveBeenCalled();
  });

  it.each([true, false])("limits Puqi nonmembers to unprefixed setup (with bootstrap %s)", async snapshot => {
    client.setQueryData(queryKeys.health, puqi);
    if (snapshot) client.setQueryData(queryKeys.auth.session, withBootstrap(access()));
    directory.mockImplementation(async () => Response.json([]));
    await render("/OTHER/doubles?company=private#detail");
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/onboarding"));
    expect(new Set(visits.mock.calls.map(([url]) => url))).toEqual(new Set(["/onboarding"]));
    expect(client.getQueryData(boardKey)).toEqual(access());
    expect(vi.mocked(fetch).mock.calls.every(([url, init]) =>
      (url === listPath || url === "/api/cli-auth/me") && init?.method === "GET")).toBe(true);
  });

  it("preserves Puqi read-only navigation without opening a closed company's doubles", async () => {
    client.setQueryData(queryKeys.health, puqi);
    await render("/END/doubles");
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/END/coordination"));
    expect(new Set(visits.mock.calls.map(([url]) => url))).toEqual(new Set(["/END/coordination"]));
    expect(client.getQueryData(boardKey)).toEqual(access());
  });

  it("uses sign-in instead of administrator claim for an unclaimed Puqi instance", async () => {
    client.setQueryData(queryKeys.health, puqi);
    client.setQueryData(queryKeys.auth.session, null);
    await render("/onboarding", false);
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/auth?next=%2Fonboarding"));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("removes the outlet at the last deadline without a navigation or another request", async () => {
    vi.useFakeTimers();
    const row = closed("END", Date.now() + 2_000);
    directory.mockImplementation(async () => Response.json([row]));
    await render("/END/coordination");
    await vi.waitFor(() => expect(container.querySelector("output")).not.toBeNull());
    const reads = directory.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(Date.parse(row.continuityReadOnlyUntil) - Date.now()); });
    expect(container.querySelector("output")).toBeNull();
    expect(directory).toHaveBeenCalledTimes(reads);
  });

  it("does not inherit an active grant on replacement or show a previous user's read-only company", async () => {
    board.mockResolvedValueOnce(Response.json(member));
    await render("/onboarding");
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/onboarding"));
    visits.mockClear();
    await act(async () => { client.setQueryData(queryKeys.auth.session, login("one", "replacement")); });
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/END/coordination"));
    expect(visits).not.toHaveBeenCalledWith("/onboarding");
    expect(client.getQueryData(boardKey)).toEqual(access());

    directory.mockImplementation(async () => Response.json([]));
    visits.mockClear();
    await act(async () => { client.setQueryData(queryKeys.auth.session, login("two", "another")); });
    await vi.waitFor(() => expect(container.textContent).toContain("暂无企业访问权限"));
    expect(visits).not.toHaveBeenCalled();
  });

  it("rechecks after a 401 unmount even when the previous bootstrap is still fresh", async () => {
    client.setQueryData(queryKeys.auth.session, withBootstrap());
    await render("/onboarding");
    expect(container.querySelector("output")?.textContent).toBe("/onboarding");
    expect(board).not.toHaveBeenCalled();
    await act(async () => { await client.refetchQueries({ queryKey: queryKeys.auth.session }); });
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toContain("/auth?next="));
    expect(client.getQueryData(boardKey)).toEqual(member);

    await act(async () => root.render(null));
    client.setQueryData(queryKeys.auth.session, login("one", "replacement"));
    await client.resetQueries({ queryKey: queryKeys.companies.all });
    visits.mockClear();
    // The setup overlay can remain subscribed outside the gate's route.
    const overlay = new QueryObserver(client, {
      ...boardAccessQueryOptions("one", undefined, 0, vi.fn()), enabled: false,
    });
    const unsubscribe = overlay.subscribe(() => {});
    try {
      await render("/onboarding");
      await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/END/coordination"));
      expect(visits).not.toHaveBeenCalledWith("/onboarding");
      expect(board).toHaveBeenCalledTimes(1);
      expect(overlay.getCurrentResult().data).toEqual(access());
      expect(client.getQueryData(boardKey)).toEqual(access());
    } finally {
      unsubscribe();
    }
  });

  it("waits for the new login and discards an earlier in-flight grant even without cached data", async () => {
    let finish!: (response: Response) => void;
    board.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    const old = client.prefetchQuery(boardAccessQueryOptions("one", undefined, 0, vi.fn()));
    client.removeQueries({ queryKey: queryKeys.auth.session });
    session.mockResolvedValueOnce(Response.json({
      ...login("one", "replacement"), user: { id: "one", name: null, email: null, image: null }, sentryDsn: null,
    }));
    directory.mockImplementation(async () => Response.json([closed("END", Date.now() - 1)]));
    await render("/onboarding");
    await vi.waitFor(() => expect(container.textContent).toContain("暂无企业访问权限"));
    await act(async () => { finish(Response.json(member)); await old; });
    expect(board).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(boardKey)).toEqual(access());
    expect(visits).not.toHaveBeenCalled();
  });

  it("does not publish an invalidated bootstrap while a session retry ends in a real 401", async () => {
    vi.useFakeTimers();
    client.setQueryData(queryKeys.auth.session, withBootstrap());
    await client.invalidateQueries({ queryKey: queryKeys.auth.session, refetchType: "none" });
    session.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await render("/onboarding", false);
    await vi.waitFor(() => expect(container.textContent).toContain("Reconnecting"));
    expect(visits).not.toHaveBeenCalled();
    expect(client.getQueryData(boardKey)).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toContain("/auth?next="));
    expect(visits).not.toHaveBeenCalledWith("/onboarding");
    expect(board).not.toHaveBeenCalled();
  });

  it("keeps a cached admin grant closed through a temporary error and accepts a fresh member grant", async () => {
    vi.useFakeTimers();
    client.setQueryData(boardKey, { ...access(), isInstanceAdmin: true });
    board.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await render("/onboarding", false);
    await vi.waitFor(() => expect(container.textContent).toContain("Reconnecting"));
    expect(visits).not.toHaveBeenCalled();
    board.mockResolvedValueOnce(Response.json(member));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/onboarding"));
    expect(client.getQueryData(boardKey)).toEqual(member);
    expect(directory).not.toHaveBeenCalled();
  });

  it("discards a late directory after a new login for the same account, a revocation and sign-out", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    directory.mockImplementation(async () => { await pending; return Response.json([closed("END")]); });
    await render("/END/companies");
    await vi.waitFor(() => expect(client.getQueryData(boardKey)).toEqual(access()));
    await vi.waitFor(() => expect(directory).toHaveBeenCalled());
    directory.mockImplementation(async () => Response.json([]));
    await act(async () => { client.setQueryData(queryKeys.auth.session, login("one", "replacement")); });
    await vi.waitFor(() => expect(container.textContent).toContain("暂无企业访问权限"));
    await act(async () => { finish(); });
    expect(client.getQueryData(listKey)).toEqual({ companies: [], unauthorized: false });
    expect(visits).not.toHaveBeenCalled();

    directory.mockImplementation(async () => Response.json([closed("END")]));
    await act(async () => { await client.invalidateQueries({ queryKey: listKey }); });
    await vi.waitFor(() => expect(container.querySelector("output")).not.toBeNull());
    directory.mockImplementation(async () => Response.json({}, { status: 403 }));
    await act(async () => { await client.invalidateQueries({ queryKey: listKey }); });
    await vi.waitFor(() => expect(container.querySelector("output")).toBeNull());
    await act(async () => { client.setQueryData(queryKeys.auth.session, null); });
    await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toContain("/auth?next="));
  });

  it.each([
    { cloud: { managed: true } }, { deploymentExposure: "public" }, { bprojectCompanyControls: false },
    { authReady: false }, { bootstrapStatus: undefined },
  ])("keeps the existing denial without consulting the directory for %j", async override => {
    client.setQueryData(queryKeys.health, { ...health, ...override });
    await render("/", false);
    await vi.waitFor(() => expect(container.querySelector("h1")).not.toBeNull());
    expect(visits).not.toHaveBeenCalled();
    expect(directory).not.toHaveBeenCalled();
  });

  it.each(["cached", "mismatched", "local-board", "bootstrap"])("does not probe from a %s session", async kind => {
    const userId = kind === "local-board" ? kind : "one";
    if (kind === "cached") markCachedSession(client);
    client.setQueryData(queryKeys.auth.session, {
      ...login(userId),
      ...(kind === "mismatched" ? { session: { userId: "two", id: "first" } } : {}),
      ...(kind === "bootstrap" ? { boardBootstrap: { userId, companies: [], boardAccess: access(userId) } } : {}),
    });
    await render("/onboarding", false);
    await vi.waitFor(() => expect(container.textContent).toContain("暂无企业访问权限"));
    expect(visits).not.toHaveBeenCalled();
    expect(directory).not.toHaveBeenCalled();
  });

  it.each(["member", "admin", "invitation"])("does not add a directory check for %s", async kind => {
    if (kind === "invitation") client.setQueryData(boardKey, access());
    else client.setQueryData(queryKeys.auth.session, withBootstrap(
      kind === "admin" ? { ...access(), isInstanceAdmin: true } : member,
    ));
    await render("/chat-identity/confirm", false, kind === "invitation");
    expect(container.querySelector("output")?.textContent).toBe("/chat-identity/confirm");
    expect(board).not.toHaveBeenCalled();
    expect(directory).not.toHaveBeenCalled();
  });
});
