// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessApi, type CurrentBoardAccess } from "@/api/access";
import type { CompanyLiveEventHandler } from "@/context/LiveUpdatesProvider";
import { markCachedSession } from "@/lib/cached-session";
import { queryKeys } from "@/lib/queryKeys";
import { PuqiSidebar } from "./PuqiSidebar";

const company = { id: "one", issuePrefix: "U", status: "active" };
const setSidebarOpen = vi.fn();
let onEvent: CompanyLiveEventHandler;
vi.mock("@/context/LiveUpdatesProvider", () => ({
  useCompanyLiveEvent: (handler: CompanyLiveEventHandler) => { onEvent = handler; },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: company, selectedCompanyId: company.id, loading: false }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: true, setSidebarOpen }) }));
vi.mock("./SidebarCompanyMenu", () => ({ SidebarCompanyMenu: () => null }));

const health = {
  status: "ok", puqiWorkspace: true, deploymentMode: "authenticated", deploymentExposure: "private",
  bprojectCompanyControls: true, signUpDisabled: false, bootstrapStatus: "bootstrap_pending",
};
const navigationKey = [...queryKeys.access.currentBoardAccess, "me", "puqi-navigation", "one"];
const login = (id: string, userId = "me") => ({ user: { id: userId }, session: { userId, id } });
type Membership = NonNullable<CurrentBoardAccess["memberships"]>[number];

function board(role: Membership["membershipRole"], overrides: Partial<CurrentBoardAccess> = {}): CurrentBoardAccess {
  return {
    userId: "me", user: { id: "me", email: null, name: null, image: null }, source: "session", keyId: null,
    isInstanceAdmin: false, companyIds: ["one", "two"],
    memberships: [
      { companyId: "one", status: "active", membershipRole: role },
      { companyId: "two", status: "active", membershipRole: "owner" },
    ],
    ...overrides,
  };
}

describe("Puqi sidebar", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.health, health);
    client.setQueryData(queryKeys.auth.session, login("first"));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(accessApi, "getCurrentBoardAccess").mockResolvedValue(board("operator"));
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    client.clear();
    container.remove();
    setSidebarOpen.mockClear();
    vi.restoreAllMocks();
  });

  function render(path = "/U/quotes/123") {
    flushSync(() => root.render(<QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/:companyPrefix/*" element={<PuqiSidebar />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>));
  }
  const link = (path: string) => container.querySelector<HTMLAnchorElement>(`a[href="/U/${path}"]`);
  function expectLinks(work: boolean, members = false, invites = false) {
    expect(!!link("coordination")).toBe(work);
    expect(!!link("quotes")).toBe(work);
    expect(!!link("company/settings/members")).toBe(members);
    expect(!!link("company/settings/members?tab=invites")).toBe(invites);
  }
  const membershipChanged = (companyId: string) => onEvent({
    id: 1, type: "activity.logged", companyId, createdAt: "", payload: { entityType: "company_membership" },
  });

  it.each(["operator", "viewer", "member"] as const)("shows business links to an active %s without manager access", async role => {
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue(board(role));
    render();
    await vi.waitFor(() => expectLinks(true));
    expect(link("quotes")?.textContent).toBe("询价单");
    expect(link("quotes")?.getAttribute("aria-current")).toBe("page");
    expect(link("coordination")?.textContent).toBe("协作工作台");
    expect(accessApi.getCurrentBoardAccess).toHaveBeenCalledOnce();
    expect(accessApi.getCurrentBoardAccess).toHaveBeenCalledWith(
      expect.objectContaining({ fresh: true, cache: "no-store", signal: expect.anything() }),
    );
    link("coordination")!.click();
    await vi.waitFor(() => expect(link("coordination")?.getAttribute("aria-current")).toBe("page"));
    expect(setSidebarOpen).toHaveBeenCalledWith(false);
    expect(accessApi.getCurrentBoardAccess).toHaveBeenCalledOnce();
  });

  it.each([
    ["owner", [], true, true],
    ["admin", ["company.invites"], true, false],
    ["admin", ["company.members"], false, false],
  ] as const)("keeps %s settings subject to %j without hiding work", async (role, hiddenSettings, members, invites) => {
    client.setQueryData(queryKeys.health, { ...health, hiddenSettings });
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue(board(role));
    render("/U/company/settings/members?tab=invites");
    await vi.waitFor(() => expectLinks(true, members, invites));
    if (members) {
      expect(link(invites ? "company/settings/members?tab=invites" : "company/settings/members")?.getAttribute("aria-current")).toBe("page");
    }
    expect(accessApi.getCurrentBoardAccess).toHaveBeenCalledOnce();
  });

  it.each([
    board("owner", { userId: "another" }),
    board("owner", { source: "board_key" }),
    board("owner", { keyId: "key" }),
    board("owner", { isInstanceAdmin: true, memberships: [{ companyId: "two", membershipRole: "owner", status: "active" }] }),
    board("owner", { memberships: [{ companyId: "one", membershipRole: "admin", status: "suspended" }] }),
    board(null),
  ])("rejects an unrelated or inactive board response %#", async answer => {
    vi.mocked(accessApi.getCurrentBoardAccess).mockResolvedValue(answer);
    render();
    await vi.waitFor(() => expect(client.getQueryState(navigationKey)?.status).toBe("success"));
    expectLinks(false);
  });

  it.each(["mismatch", "unverified", "local-board", "disabled"] as const)("skips the navigation read for %s", kind => {
    if (kind === "unverified") markCachedSession(client);
    if (kind === "local-board") client.setQueryData(queryKeys.auth.session, login("local", "local-board"));
    if (kind === "disabled") client.setQueryData(queryKeys.health, { ...health, bprojectCompanyControls: false });
    render(kind === "mismatch" ? "/OTHER/quotes" : "/U/quotes");
    expect(accessApi.getCurrentBoardAccess).not.toHaveBeenCalled();
    expectLinks(false);
  });

  it("withdraws old roles during membership changes and after a failed refresh", async () => {
    const read = vi.mocked(accessApi.getCurrentBoardAccess);
    read.mockResolvedValueOnce(board("admin"));
    render();
    await vi.waitFor(() => expectLinks(true, true, true));
    membershipChanged("two");
    expect(read).toHaveBeenCalledOnce();
    let finish!: (answer: CurrentBoardAccess) => void;
    read.mockImplementationOnce(() => new Promise<CurrentBoardAccess>(resolve => { finish = resolve; }));
    membershipChanged("one");
    await vi.waitFor(() => expectLinks(false));
    finish(board("viewer"));
    await vi.waitFor(() => expectLinks(true));
    read.mockRejectedValueOnce(new Error("unavailable"));
    await client.invalidateQueries({ queryKey: queryKeys.access.currentBoardAccess });
    await vi.waitFor(() => expect(container.textContent).toContain("重新核对成员权限"));
    expectLinks(false);
    container.querySelector("button")!.click();
    await vi.waitFor(() => expectLinks(true));
  });

  it("requires a fresh result for the same account after sign-in changes", async () => {
    const read = vi.mocked(accessApi.getCurrentBoardAccess);
    read.mockResolvedValueOnce(board("owner"));
    render();
    await vi.waitFor(() => expectLinks(true, true, true));
    let finish!: (answer: CurrentBoardAccess) => void;
    read.mockImplementationOnce(() => new Promise<CurrentBoardAccess>(resolve => { finish = resolve; }));
    client.setQueryData(queryKeys.auth.session, login("second"));
    await vi.waitFor(() => expectLinks(false));
    finish(board("operator"));
    await vi.waitFor(() => expectLinks(true));
    expect(read).toHaveBeenCalledTimes(2);
    read.mockResolvedValueOnce(board("admin"));
    membershipChanged("one");
    await vi.waitFor(() => expectLinks(true, true, true));
  });
});
