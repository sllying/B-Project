// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { authApi } from "./api/auth";
import { healthApi, type HealthStatus } from "./api/health";
import { workspacePreferencesApi } from "./api/workspacePreferences";
import { queryKeys } from "./lib/queryKeys";

vi.hoisted(() => {
  const sheetProto = window.CSSStyleSheet.prototype as unknown as {
    insertRule: (rule: string, index?: number) => number;
    __deepLinkRoutingPatched?: boolean;
  };
  if (!sheetProto.__deepLinkRoutingPatched) {
    const original = sheetProto.insertRule;
    sheetProto.insertRule = function patched(this: CSSStyleSheet, rule: string, index?: number) {
      try {
        return original.call(this, rule, index);
      } catch {
        try {
          return original.call(this, ".deep-link-routing-noop{}", index);
        } catch {
          return this.cssRules?.length ?? 0;
        }
      }
    };
    sheetProto.__deepLinkRoutingPatched = true;
  }
});

const shellVisit = vi.hoisted(() => vi.fn());
let inboxRedirectVisits: string[] | undefined;
vi.mock("./components/Layout", async () => {
  const { Outlet, useLocation } = await import("react-router-dom");
  return { Layout: () => {
    const { pathname, search } = useLocation();
    shellVisit(selected.id);
    if (inboxRedirectVisits) {
      inboxRedirectVisits.push(pathname);
      // Run InboxRootRedirect at /PAP/inbox. Stop only at its destination,
      // before the prefetched collection mounts and needs the full shell.
      if (/^\/PAP\/inbox\/[^/]+$/.test(pathname)
        || (pathname === "/PAP/issues" && new URLSearchParams(search).has("view"))) return null;
    }
    return <Outlet />;
  } };
});
vi.mock("./components/Layout.production", async () => {
  const { Outlet } = await import("react-router-dom");
  return { Layout: () => {
    shellVisit(selected.id);
    return <Outlet />;
  } };
});

vi.mock("./components/PageLoadTracker", () => ({ PageLoadTracker: () => null }));
vi.mock("./components/OnboardingWizardVariant", () => ({
  OnboardingWizardVariant: () => null,
}));

vi.mock("./components/CloudAccessGate", async () => {
  const { Outlet } = await import("react-router-dom");
  return { CloudAccessGate: () => <Outlet /> };
});

vi.mock("./pages/Dashboard", () => ({ Dashboard: () => <div>DASHBOARD_PAGE</div> }));
vi.mock("./pages/Doubles", () => ({ Doubles: () => <div>DOUBLES_PAGE</div> }));
vi.mock("./pages/Companies", () => ({ Companies: () => <div>COMPANIES_PAGE</div> }));
vi.mock("./pages/CompanyAccess", () => ({ CompanyAccess: () => <div>MEMBERS_PAGE</div> }));
vi.mock("./pages/CompanySettings", () => ({ CompanySettings: () => <div>SETTINGS_PAGE</div> }));
vi.mock("./pages/OrgChart.production", () => ({ OrgChart: () => <div>ORG_CHART_PAGE</div> }));
const claimPage = vi.hoisted(() => vi.fn(() => <div>CLAIM_PAGE</div>));
vi.mock("./pages/BoardClaim", () => ({ BoardClaimPage: claimPage }));
vi.mock("./api/health", () => ({ healthApi: { get: vi.fn() } }));
vi.mock("./context/DialogContext", () => ({
  useDialogActions: () => ({ openOnboarding: vi.fn() }),
  useDialogState: () => ({ onboardingOpen: false, onboardingRouteDismissed: true }),
}));
vi.mock("./pages/apps/Browse", () => ({ Browse: () => <div>CONNECTORS_PAGE</div> }));
vi.mock("./pages/apps/AppsConnect", () => ({ AppsConnect: () => <div>CONNECT_APP_PAGE</div> }));
vi.mock("./pages/AgentChats", () => ({ AgentChats: () => <div>CHATS_PAGE</div> }));
vi.mock("./pages/Inbox", () => ({ Inbox: () => <div>INBOX_PAGE</div> }));
vi.mock("./pages/Issues", () => ({ Issues: () => <div>TASKS_PAGE</div> }));
vi.mock("./pages/PluginPage", () => ({ PluginPage: () => <div>PLUGIN_FALLBACK</div> }));
vi.mock("./pages/Coordination", () => ({ default: () => <div>COORDINATION_PAGE</div> }));
vi.mock("./pages/Quotes", async () => {
  const { Link, useParams } = await import("./lib/router");
  return { default: function QuotePage({ create }: { create?: boolean }) {
    const { quoteId } = useParams();
    return <div>{create ? "QUOTE_CREATE_PAGE" : "QUOTES_PAGE"}
      {quoteId && <Link to="/quotes" data-testid="quote-list">Back to quotes</Link>}
    </div>;
  } };
});
vi.mock("./pages/UserProfile", () => ({ UserProfile: () => <div>PROFILE_PAGE</div> }));
vi.mock("./hooks/useSignOut", () => ({ useSignOut: () => ({ mutate: vi.fn() }) }));

const PAP_COMPANY = {
  id: "company-1",
  name: "Paperclip",
  issuePrefix: "PAP",
  status: "active",
};
const puqiHealth = {
  status: "ok", deploymentMode: "authenticated", deploymentExposure: "private",
  puqiWorkspace: true, bprojectCompanyControls: true, signUpDisabled: false, bootstrapStatus: "bootstrap_pending",
} as const;
const readOnly = ["END", "ORG", "U"].map(issuePrefix => ({
  id: issuePrefix, name: issuePrefix, issuePrefix, status: "archived", continuityReadOnlyUntil: "2099-12-01T00:00:00Z",
}));
const select = vi.fn();
let selected = PAP_COMPANY;
let directory = [PAP_COMPANY, ...readOnly];
let companyListUnavailable = false;
let loading = false;
let restoringSelection = false;
const unavailableReadOnlyPrefixes = new Set<string>();
vi.mock("./context/CompanyContext", () => ({
  useCompany: () => ({
    companies: directory,
    companyListUnavailable,
    unavailableReadOnlyPrefixes,
    selectedCompanyId: directory.length && !restoringSelection ? selected.id : null,
    selectedCompany: directory.length && !restoringSelection ? selected : null,
    setSelectedCompanyId: select,
    loading,
  }),
  CompanyProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

async function renderAppAt(container: HTMLElement, path: string, health?: HealthStatus, preferencesPending = false) {
  const root = createRoot(container);
  const client = health ? new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }) : null;
  if (client && health) {
    client.setQueryData(queryKeys.health, health);
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    if (preferencesPending) vi.spyOn(workspacePreferencesApi, "get").mockImplementation(() => new Promise<never>(() => {}));
    else client.setQueryData(queryKeys.workspacePreferences.mine("user-1"), { userId: "user-1", coordinatorWorkspaceEnabled: false });
    client.setQueryData(queryKeys.instance.experimentalSettings, { enableResponsibilities: true, enableStreamlinedUi: false });
  }
  async function render() {
    const app = <MemoryRouter initialEntries={[path]}><LocationProbe /><App /></MemoryRouter>;
    await act(async () => {
      // Start React.lazy before waiting for its import. On a cold /auth visit
      // the real AuthPage can still be loading when a queued render's act ends.
      flushSync(() => root.render(client ? <QueryClientProvider client={client}>{app}</QueryClientProvider> : app));
      await vi.dynamicImportSettled();
    });
  }
  try {
    await render();
  } catch (error) {
    // The caller's finally only owns the root after the first mount succeeds.
    await act(async () => root.unmount());
    throw error;
  }
  return { render, unmount: () => root.unmount() };
}

function currentLocation(container: HTMLElement): string {
  return container.querySelector('[data-testid="location"]')?.textContent ?? "";
}

// Exercise AuthPage's real session check, next-path validation and company-aware
// navigate while keeping both of its mount-time reads local to the test.
function renderSignInReturn(container: HTMLElement, path: string, health: HealthStatus) {
  vi.mocked(healthApi.get).mockResolvedValueOnce(health);
  vi.spyOn(authApi, "getSession").mockResolvedValue({
    session: { id: "test-session", userId: "user-1" },
    user: { id: "user-1", name: null, email: null, image: null },
    sentryDsn: null,
  });
  return renderAppAt(container, `/auth?next=${encodeURIComponent(path)}`, health);
}

describe("App deep-link routing for links written outside the app", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    selected = PAP_COMPANY;
    directory = [PAP_COMPANY, ...readOnly];
    companyListUnavailable = false;
    loading = false;
    restoringSelection = false;
    unavailableReadOnlyPrefixes.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    inboxRedirectVisits = undefined;
    container.remove();
    document.body.innerHTML = "";
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it.each(["END", "ORG", "U"])("holds /%s/coordination until the explicit company has been selected", async prefix => {
    const path = `/${prefix}/coordination?section=usage`;
    const root = await renderAppAt(container, path);
    try {
      await vi.waitFor(() => expect(select).toHaveBeenCalledWith(prefix, { source: "route_sync" }));
      expect(container.textContent).not.toContain("COORDINATION_PAGE");
      selected = readOnly.find(company => company.id === prefix)!;
      await root.render();
      await vi.waitFor(() => expect(container.textContent).toContain("COORDINATION_PAGE"));
      expect(currentLocation(container)).toBe(path);
      expect(container.querySelector(`a[href="/${prefix}/companies"]`)).not.toBeNull();
      expect(select).toHaveBeenCalledOnce();
    } finally { flushSync(() => root.unmount()); }
  });

  it.each(["/", "/PAP", "/PAP/doubles", "/doubles"])("opens the Puqi company home from %s before an admin is claimed", async path => {
    const root = await renderAppAt(container, path, puqiHealth);
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("DOUBLES_PAGE"));
      expect(currentLocation(container)).toBe("/PAP/doubles");
      expect(healthApi.get).not.toHaveBeenCalled();
    } finally { flushSync(() => root.unmount()); }
  });

  it.each(["/", "/doubles", "/PAP/doubles", "/coordination", "/PAP/coordination", "/quotes", "/U/quotes/123"])("offers setup to a Puqi account without a company at %s", async path => {
    directory = [];
    const root = await renderAppAt(container, path, puqiHealth);
    try {
      await vi.waitFor(() => expect(currentLocation(container)).toBe("/onboarding"));
      expect(container.textContent).toContain("新建企业");
      expect(container.textContent).toContain("邀请链接");
      expect(select).not.toHaveBeenCalled();
    } finally { flushSync(() => root.unmount()); }
  });

  it.each(["/doubles", "/coordination", "/U/quotes"])("does not offer setup on a failed Puqi company lookup at %s", async path => {
    directory = [];
    companyListUnavailable = true;
    const root = await renderAppAt(container, path, puqiHealth);
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("重试"));
      expect(currentLocation(container)).toBe(path);
      expect(container.textContent).not.toContain("新建企业");
    } finally { flushSync(() => root.unmount()); }
  });

  it.each([
    ["U", "/coordination?section=plans&issueId=123#card", "COORDINATION_PAGE"],
    ["U", "/quotes", "QUOTES_PAGE"],
    ["ORG", "/quotes/new?issueId=123", "QUOTE_CREATE_PAGE"],
    ["B", "/quotes/123#detail", "QUOTES_PAGE"],
  ])("holds the shell until %s is selected for %s, independent of preferences", async (prefix, suffix, page) => {
    const target = { ...PAP_COMPANY, id: prefix, issuePrefix: prefix };
    const path = `/${prefix}${suffix}`;
    directory = [PAP_COMPANY];
    loading = true;
    const root = await renderAppAt(container, path, puqiHealth, true);
    try {
      expect(currentLocation(container)).toBe(path);
      expect(shellVisit).not.toHaveBeenCalled();
      directory = [PAP_COMPANY, target];
      loading = false;
      await root.render();
      await vi.waitFor(() => expect(select).toHaveBeenCalledWith(target.id, { source: "route_sync" }));
      expect(shellVisit).not.toHaveBeenCalled();
      selected = target;
      await root.render();
      await vi.waitFor(() => expect(container.textContent).toContain(page));
      expect(new Set(shellVisit.mock.calls.map(([id]) => id))).toEqual(new Set([target.id]));
      expect(currentLocation(container)).toBe(path);
    } finally { flushSync(() => root.unmount()); }
  });

  it.each(["/MISS/coordination?issueId=123", "/MISS/quotes/123", "/U/quotes", "/U/coordination"])(
    "keeps the previous company out of an unavailable Puqi link at %s", async path => {
      directory = [PAP_COMPANY];
      if (path === "/U/coordination") unavailableReadOnlyPrefixes.add("U");
      const root = await renderAppAt(container, path, puqiHealth);
      try {
        await vi.waitFor(() => expect(container.querySelector('[role="status"]')).not.toBeNull());
        expect(currentLocation(container)).toBe(path);
        expect(shellVisit).not.toHaveBeenCalled();
        expect(select).not.toHaveBeenCalled();
      } finally { flushSync(() => root.unmount()); }
    },
  );

  it.each(["/", "/coordination?section=plans&issueId=123#card", "/quotes", "/quotes/123#detail"])(
    "waits for the restored Puqi company at %s even with the directory already loaded", async path => {
      const target = { ...PAP_COMPANY, id: "two", issuePrefix: "ORG" };
      directory = [PAP_COMPANY, target];
      restoringSelection = true;
      const root = await renderAppAt(container, path, puqiHealth, true);
      try {
        expect(currentLocation(container)).toBe(path);
        expect(shellVisit).not.toHaveBeenCalled();
        selected = target;
        restoringSelection = false;
        await root.render();
        await vi.waitFor(() => expect(currentLocation(container)).toBe(`/ORG${path === "/" ? "/doubles" : path}`));
        expect(container.querySelector('[data-testid="shell-configuration-loading"]')).toBeNull();
        expect(shellVisit).not.toHaveBeenCalledWith(PAP_COMPANY.id);
      } finally { flushSync(() => root.unmount()); }
    },
  );

  it.each(["/U/quotes?issueId=123", "/END/quotes/new?issueId=123", "/END/quotes/123#detail"])(
    "sends read-only Puqi links at %s to the restricted workspace without forwarding quote data", async path => {
      selected = readOnly.find(company => company.id === path.split("/")[1])!;
      const root = await renderAppAt(container, path, puqiHealth, true);
      try {
        await vi.waitFor(() => expect(currentLocation(container)).toBe(`/${selected.issuePrefix}/coordination`));
        expect(container.querySelector('nav[aria-label="只读企业"]')).not.toBeNull();
        expect(shellVisit).not.toHaveBeenCalled();
      } finally { flushSync(() => root.unmount()); }
    },
  );

  it.each([
    ["/u/someone", puqiHealth], ["/U/quotes-team/?from=profile#name", puqiHealth],
    ["/u/quotes", undefined], ["/u/coordination", undefined], ["/u/Companies/?tab=all#name", undefined],
    ["/u/issues", undefined], ["/u/org", undefined],
  ] as const)(
    "keeps the native profile route for %s outside the reserved Puqi destinations", async (path, health) => {
      directory = [PAP_COMPANY, { ...PAP_COMPANY, id: "U", issuePrefix: "U" }];
      const root = await renderAppAt(container, path, health);
      try {
        await vi.waitFor(() => expect(container.textContent).toContain("PROFILE_PAGE"));
        expect(currentLocation(container)).toBe(`/PAP${path}`);
        expect(select).not.toHaveBeenCalled();
      } finally { flushSync(() => root.unmount()); }
    },
  );

  it("keeps the native U quote detail's breadcrumb on the addressed company's list", async () => {
    const target = { ...PAP_COMPANY, id: "two", issuePrefix: "U" };
    directory = [PAP_COMPANY, target];
    const root = await renderAppAt(container, "/u/quotes/123?issueId=456#detail");
    try {
      expect(select).toHaveBeenCalledWith(target.id, { source: "route_sync" });
      expect(shellVisit).not.toHaveBeenCalled();
      selected = target;
      await root.render();
      await vi.waitFor(() => expect(container.querySelector('[data-testid="quote-list"]')).not.toBeNull());
      const link = container.querySelector<HTMLAnchorElement>('[data-testid="quote-list"]');
      expect(link?.getAttribute("href")).toBe("/U/quotes");
      await act(async () => { link!.click(); });
      expect(currentLocation(container)).toBe("/U/quotes");
      expect(container.textContent).toContain("QUOTES_PAGE");
      expect(container.querySelector('[data-testid="quote-list"]')).toBeNull();
      expect(shellVisit).not.toHaveBeenCalledWith(PAP_COMPANY.id);
    } finally { flushSync(() => root.unmount()); }
  });

  it.each([
    ["U", "/U/Company/settings/Members/?tab=invites#row", "MEMBERS_PAGE"],
    ["ORG", "/oRg/company/settings/members?tab=invites#row", "MEMBERS_PAGE"],
    ["U", "/U/companies/?tab=all#company", "COMPANIES_PAGE"],
    ["ORG", "/org/companies/?tab=all#company", "COMPANIES_PAGE"],
    ["U", "/u/quotes/new?issueId=123#form", "QUOTE_CREATE_PAGE"],
    ["U", "/u/Companies/?tab=all#company", "COMPANIES_PAGE", "/U/Companies/?tab=all#company"],
    ["U", "/u/quotes?issueId=123#row", "QUOTES_PAGE", "/U/quotes?issueId=123#row"],
  ])("returns an authenticated session to %s via %s before mounting its shell", async (prefix, path, page, expected = path) => {
    const target = { ...PAP_COMPANY, id: "two", issuePrefix: prefix };
    directory = [PAP_COMPANY, target];
    const root = await renderSignInReturn(container, path, puqiHealth);
    try {
      await vi.waitFor(() => expect(select).toHaveBeenCalledWith(target.id, { source: "route_sync" }));
      expect(currentLocation(container)).toBe(expected);
      expect(shellVisit).not.toHaveBeenCalled();
      selected = target;
      await root.render();
      await vi.waitFor(() => expect(container.textContent).toContain(page));
      expect(currentLocation(container)).toBe(expected);
      expect(shellVisit).not.toHaveBeenCalledWith(PAP_COMPANY.id);
    } finally { await act(async () => root.unmount()); }
  });

  it.each([
    ["/u/quotes/?source=name#bio", { status: "ok" }],
    ["/u/coordination", { status: "ok" }],
    ["/u/companies", { status: "ok" }],
    ["/u/quotes-team/?from=search#name", puqiHealth],
  ] as const)("returns to the current company's profile after authentication at %s", async (path, health) => {
    directory = [PAP_COMPANY, { ...PAP_COMPANY, id: "two", issuePrefix: "U" }];
    const root = await renderSignInReturn(container, path, health);
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("PROFILE_PAGE"));
      expect(currentLocation(container)).toBe(`/PAP${path}`);
      expect(select).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); }
  });

  it.each(["doubles", "issues", "Companies", "coordination", "QUOTES"])(
    "keeps the Puqi sign-in return for /u/%s behind the U directory check", async slug => {
      directory = [PAP_COMPANY];
      const suffix = `/${slug}/?section=plans&issueId=123#card`;
      const root = await renderSignInReturn(container, `/u${suffix}`, puqiHealth);
      try {
        await vi.waitFor(() => expect(currentLocation(container)).toBe(`/U${suffix}`));
        expect(container.querySelector('main [role="status"]')).not.toBeNull();
        expect(container.querySelector('main a[href="/"]')).not.toBeNull();
        expect(shellVisit).not.toHaveBeenCalled();
        expect(select).not.toHaveBeenCalled();
      } finally { await act(async () => root.unmount()); }
    },
  );

  it.each(["/u/DoUbLeS/", "/U/issues/?view=mine#row", "/u/companies/", "/U/coordination", "/u/quotes"])(
    "keeps %s out of another Puqi company while U loads and after it disappears", async path => {
      directory = [PAP_COMPANY];
      loading = true;
      const root = await renderAppAt(container, path, puqiHealth);
      try {
        expect(currentLocation(container)).toBe(path);
        expect(shellVisit).not.toHaveBeenCalled();
        loading = false;
        await root.render();
        expect(container.querySelector('main [role="status"]')).not.toBeNull();
        expect(container.querySelector('main a[href="/"]')).not.toBeNull();
        expect(currentLocation(container)).toBe(path);
        expect(shellVisit).not.toHaveBeenCalled();
        expect(select).not.toHaveBeenCalled();
      } finally { flushSync(() => root.unmount()); }
    },
  );

  it.each([
    ["U", "/org/?view=tree#team", "ORG_CHART_PAGE"],
    ["ORG", "/org/?view=tree#team", "ORG_CHART_PAGE"],
    ["U", "/Coordination/?section=plans&issueId=123#card", "COORDINATION_PAGE"],
    ["U", "/companies/", "COMPANIES_PAGE"],
  ])("holds the native shell for the known company at /%s%s", async (prefix, suffix, page) => {
    const target = { ...PAP_COMPANY, id: "two", issuePrefix: prefix };
    directory = [PAP_COMPANY, target];
    const path = `/${prefix}${suffix}`;
    const root = await renderAppAt(container, path, { status: "ok" });
    try {
      expect(select).toHaveBeenCalledWith(target.id, { source: "route_sync" });
      expect(shellVisit).not.toHaveBeenCalled();
      selected = target;
      await root.render();
      await vi.waitFor(() => expect(container.textContent).toContain(page));
      expect(currentLocation(container)).toBe(path);
    } finally { flushSync(() => root.unmount()); }
  });

  it.each(["U", "ORG"])("keeps the read-only company list restricted when %s becomes unavailable", async prefix => {
    selected = readOnly.find(company => company.id === prefix)!;
    const path = `/${prefix.toLowerCase()}/Companies/?tab=all#company`;
    const root = await renderAppAt(container, path, puqiHealth);
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("COMPANIES_PAGE"));
      expect(container.querySelector('nav[aria-label="只读企业"]')).not.toBeNull();
      directory = [PAP_COMPANY];
      selected = PAP_COMPANY;
      unavailableReadOnlyPrefixes.add(prefix);
      await root.render();
      expect(currentLocation(container)).toBe(path);
      expect(container.textContent).not.toContain("COMPANIES_PAGE");
      expect(container.querySelector('main [role="status"]')).not.toBeNull();
      expect(container.querySelector('main a[href="/companies"]')).not.toBeNull();
      expect(shellVisit).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
    } finally { flushSync(() => root.unmount()); }
  });

  it("keeps the members visibility gate on a U company link", async () => {
    selected = { ...PAP_COMPANY, id: "two", issuePrefix: "U" };
    directory = [PAP_COMPANY, selected];
    const root = await renderAppAt(container, "/U/company/settings/members?tab=invites", {
      ...puqiHealth, hiddenSettings: ["company.members"],
    });
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("SETTINGS_PAGE"));
      expect(currentLocation(container)).toBe("/U/company/settings");
      expect(container.textContent).not.toContain("MEMBERS_PAGE");
    } finally { flushSync(() => root.unmount()); }
  });

  it.each(["U", "ORG"])("waits for the addressed company before opening /%s/doubles", async prefix => {
    const company = { ...PAP_COMPANY, id: prefix, issuePrefix: prefix };
    directory = [PAP_COMPANY, company];
    const path = `/${prefix}/doubles`;
    const root = await renderAppAt(container, path);
    try {
      await vi.waitFor(() => expect(select).toHaveBeenCalledWith(company.id, { source: "route_sync" }));
      expect(container.textContent).not.toContain("DOUBLES_PAGE");
      selected = company;
      await root.render();
      await vi.waitFor(() => expect(container.textContent).toContain("DOUBLES_PAGE"));
      expect(currentLocation(container)).toBe(path);
    } finally { flushSync(() => root.unmount()); }
  });

  it("checks fresh health before opening a legacy ownership link after a switch to Puqi", async () => {
    vi.mocked(healthApi.get).mockResolvedValueOnce(puqiHealth);
    const root = await renderAppAt(container, "/board-claim/unused?code=unused", { status: "ok" });
    try {
      await vi.waitFor(() => expect(currentLocation(container)).toBe("/PAP/doubles"));
      expect(claimPage).not.toHaveBeenCalled();
    } finally { flushSync(() => root.unmount()); }
  });

  it("retains the native ownership route outside Puqi", async () => {
    vi.mocked(healthApi.get).mockResolvedValueOnce({ status: "ok" });
    const path = "/board-claim/unused?code=unused";
    const root = await renderAppAt(container, path, { status: "ok" });
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("CLAIM_PAGE"));
      expect(currentLocation(container)).toBe(path);
    } finally { flushSync(() => root.unmount()); }
  });

  it.each(["/END/dashboard?stale=1", "/END/doubles?stale=1", "/U/doubles"])("keeps read-only links on the allowed workspace from %s", async path => {
    const prefix = path.split("/")[1]!;
    selected = readOnly.find(company => company.id === prefix)!;
    const root = await renderAppAt(container, path);
    try {
      await vi.waitFor(() => expect(currentLocation(container)).toBe(`/${prefix}/coordination`));
      expect(container.textContent).not.toContain("DASHBOARD_PAGE");
      expect(container.textContent).not.toContain("DOUBLES_PAGE");
      expect(select).not.toHaveBeenCalled();
    } finally { flushSync(() => root.unmount()); }
  });

  it.each([
    ["/doubles?view=mine#roles", "/PAP/doubles?view=mine#roles", "DOUBLES_PAGE"],
    ["/dashboard", "/PAP/dashboard", "DASHBOARD_PAGE"],
    ["/apps", "/PAP/apps", "CONNECTORS_PAGE"],
    ["/chats", "/PAP/chats", "CHATS_PAGE"],
  ])("forwards unprefixed %s to %s", async (from, to, sentinel) => {
    const root = await renderAppAt(container, from);
    await vi.waitFor(() => expect(container.textContent).toContain(sentinel));
    expect(currentLocation(container)).toBe(to);
    expect(container.textContent).not.toContain("No organization matches prefix");
    flushSync(() => root.unmount());
  });

  it("keeps the query string, so a docs link can open one connector", async () => {
    const root = await renderAppAt(container, "/apps/connect?source=notion");
    await vi.waitFor(() => expect(container.textContent).toContain("CONNECT_APP_PAGE"));
    expect(currentLocation(container)).toBe("/PAP/apps/connect?source=notion");
    flushSync(() => root.unmount());
  });

  it("sends a connect link with no connector to the Connectors list", async () => {
    const root = await renderAppAt(container, "/apps/connect");
    await vi.waitFor(() => expect(container.textContent).toContain("CONNECTORS_PAGE"));
    expect(currentLocation(container)).toBe("/PAP/apps");
    flushSync(() => root.unmount());
  });

  it("forwards unprefixed /inbox into the reader's company", async () => {
    inboxRedirectVisits = [];
    const root = await renderAppAt(container, "/inbox");
    try {
      await vi.waitFor(() => {
        expect(["/PAP/inbox/mine", "/PAP/issues?view=mine"]).toContain(currentLocation(container));
      });
      expect(inboxRedirectVisits).toContain("/PAP/inbox");
      expect(select).not.toHaveBeenCalled();
    } finally { flushSync(() => root.unmount()); }
  });

  it("leaves a path that is not a registered surface unresolved", async () => {
    const root = await renderAppAt(container, "/apps/not-a-real-page");
    try {
      await vi.waitFor(() => expect(container.textContent).toContain("PLUGIN_FALLBACK"));
      expect(currentLocation(container)).toBe("/apps/not-a-real-page");
      expect(select).not.toHaveBeenCalled();
    } finally { flushSync(() => root.unmount()); }
  });
});
