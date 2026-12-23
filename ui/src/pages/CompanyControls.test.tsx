// @vitest-environment jsdom

import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { guardKnowledgeReload } from "@/components/knowledge/exit";
import { Companies } from "./Companies";
import { CompanyExport } from "./CompanyExport";
import { CompanySettings } from "./CompanySettings";

const calls = vi.hoisted(() => ({
  health: vi.fn(), access: vi.fn(), members: vi.fn(), signOut: vi.fn(), navigate: vi.fn(),
  agents: vi.fn(), projects: vi.fn(), fidelity: vi.fn(), preview: vi.fn(), bundle: vi.fn(),
  update: vi.fn(), archive: vi.fn(), remove: vi.fn(), select: vi.fn(), create: vi.fn(), stats: vi.fn(),
}));
const company = { id: "one", name: "One", issuePrefix: "ONE", status: "active", createdAt: new Date() };
const archived = { ...company, id: "two", name: "Two", status: "archived" };
const closed = { id: "end", name: "Closed", status: "archived", issuePrefix: "END",
  continuityReadOnlyUntil: "2099-12-01T00:00:00.000Z" };
let selected: typeof company | typeof closed = company;
const controlled = { status: "ok", deploymentMode: "authenticated", bprojectCompanyControls: true };
const session = (id: string) => ({ user: { id }, session: { userId: id, id: `session-${id}` } });
const owner = { companyId: "one", membershipRole: "owner", status: "active" };
const board = { userId: "a", user: { id: "a" }, source: "session", keyId: null, isInstanceAdmin: true };

vi.mock("@/api/health", () => ({ healthApi: { get: calls.health } }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: calls.access, listMembers: calls.members } }));
vi.mock("@/api/companies", () => ({ companiesApi: {
  stats: calls.stats, update: calls.update, remove: calls.remove, archive: calls.archive,
  exportFidelity: calls.fidelity, exportPreview: calls.preview, exportBundle: calls.bundle,
} }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: calls.agents } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: calls.projects } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getGeneral: async () => ({}) } }));
vi.mock("@/hooks/useSignOut", () => ({ useSignOut: () => ({ mutate: calls.signOut }) }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: () => {} }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({
  selectedCompanyId: selected.id, selectedCompany: selected, companies: [company, archived, closed], setSelectedCompanyId: calls.select,
}) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openOnboarding: calls.create }) }));
vi.mock("@/context/ToastContext", () => ({ useOptionalToastActions: () => null, useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({ useNavigate: () => calls.navigate, useLocation: () => ({ pathname: "/ONE/company/export" }) }));
vi.mock("@/hooks/useAgentOrder", () => ({ useAgentOrder: () => ({ orderedAgents: [] }) }));
vi.mock("@/hooks/useProjectOrder", () => ({ useProjectOrder: () => ({ orderedProjects: [] }) }));
vi.mock("@/components/observability/AgentObservabilitySettings", () => ({ AgentObservabilitySettingsSection: () => null }));
vi.mock("@/components/InteractionGovernancePanel", () => ({ InteractionGovernancePanel: () => null }));
vi.mock("@/components/CompanyPatternIcon", () => ({ CompanyPatternIcon: () => null }));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: () => null }));
vi.mock("@/components/agent-config-primitives", () => ({
  Field: ({ children }: { children: ReactNode }) => <div>{children}</div>, HintIcon: () => null, ToggleField: () => null,
}));
vi.mock("@/components/ui/dropdown-menu", () => {
  const menu = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    DropdownMenu: menu, DropdownMenuTrigger: menu, DropdownMenuContent: menu, DropdownMenuSeparator: () => null,
    DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick: () => void }) =>
      <button onClick={onClick}>{children}</button>,
  };
});

describe("company controls", () => {
  let client: QueryClient;
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    selected = company;
    calls.stats.mockResolvedValue({});
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(queryKeys.auth.session, session("a"));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    calls.health.mockResolvedValue(controlled);
    calls.access.mockResolvedValue({ ...board, memberships: [owner] });
    calls.members.mockResolvedValue({ members: [] });
    calls.agents.mockResolvedValue([]);
    calls.projects.mockResolvedValue([]);
    calls.fidelity.mockResolvedValue(null);
    calls.preview.mockReturnValue(new Promise(() => {}));
    calls.update.mockResolvedValue(company);
  });
  afterEach(() => {
    root.unmount();
    container.remove();
    client.clear();
    vi.clearAllMocks();
  });

  function render(page: ReactNode) {
    root.render(<MemoryRouter><QueryClientProvider client={client}>{page}</QueryClientProvider></MemoryRouter>);
  }
  const button = (label: string) => Array.from(container.querySelectorAll("button"))
    .find((item) => item.textContent?.trim() === label);
  function expectNoExportReads() {
    for (const call of [calls.agents, calls.projects, calls.fidelity, calls.preview, calls.bundle]) {
      expect(call).not.toHaveBeenCalled();
    }
  }

  it("does not start any export reads with stale, failed or restricted health", async () => {
    client.setQueryData(queryKeys.health, { status: "ok" });
    let reject!: (error: Error) => void;
    calls.health.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    render(<CompanyExport />);
    await vi.waitFor(() => expect(calls.health).toHaveBeenCalled());
    expectNoExportReads();
    reject(new Error("offline"));
    await vi.waitFor(() => expect(button("重试")).toBeDefined());
    expectNoExportReads();
    button("重试")!.click();
    await vi.waitFor(() => expect(button("前往询价单")).toBeDefined());
    expectNoExportReads();
    button("前往询价单")!.click();
    expect(calls.navigate).toHaveBeenCalledWith("/quotes");
  });

  it.each([{ status: "ok" }, { status: "ok", cloud: { managed: true }, bprojectCompanyControls: false }])(
    "keeps native export when health permits it (%j)", async (health) => {
      calls.health.mockResolvedValue(health);
      render(<CompanyExport />);
      await vi.waitFor(() => expect(calls.preview).toHaveBeenCalled());
      expect(calls.fidelity).toHaveBeenCalledWith("one");
      expect(calls.access).not.toHaveBeenCalled();
    },
  );

  it.each([
    { memberships: [] },
    { memberships: [{ ...owner, membershipRole: "admin" }] },
    { memberships: [{ ...owner, status: "suspended" }] },
    { memberships: [{ ...owner, companyId: "two" }] },
    { memberships: [owner], source: "board_key" },
    { memberships: [owner], user: { id: "other" } },
  ])("retains sign-out without mounting the company editor for %j", async (access) => {
    calls.access.mockResolvedValue({ ...board, ...access });
    render(<CompanySettings />);
    await vi.waitFor(() => expect(button("Sign out")).toBeDefined());
    expect(calls.members).not.toHaveBeenCalled();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(button("Archive organization")).toBeUndefined();
    button("Sign out")!.click();
    expect(calls.signOut).toHaveBeenCalledOnce();
  });

  it("does not grant access from a previously cached owner role when the current request fails", async () => {
    client.setQueryData([...queryKeys.access.currentBoardAccess, "a", "company-controls", "one"], ["one"]);
    calls.access.mockRejectedValueOnce(new Error("offline"));
    render(<CompanySettings />);
    await vi.waitFor(() => expect(button("重试")).toBeDefined());
    expect(calls.members).not.toHaveBeenCalled();
    expect(button("Archive organization")).toBeUndefined();
    button("重试")!.click();
    await vi.waitFor(() => expect(button("Archive organization")).toBeDefined());
  });

  it("drops the owner editor on account change and never consults the old role", async () => {
    render(<CompanySettings />);
    await vi.waitFor(() => expect(button("Archive organization")).toBeDefined());
    expect(calls.members).toHaveBeenCalledWith("one");
    calls.access.mockResolvedValue({ ...board, user: { id: "b" }, userId: "b", memberships: [] });
    client.setQueryData(queryKeys.auth.session, session("b"));
    await vi.waitFor(() => expect(calls.access).toHaveBeenCalledTimes(2));
    expect(button("Archive organization")).toBeUndefined();
    expect(calls.archive).not.toHaveBeenCalled();
  });

  it("limits rename and restore to owned companies and preserves selection and onboarding", async () => {
    calls.access.mockResolvedValue({ ...board, memberships: [{ ...owner, companyId: "two" }] });
    render(<Companies />);
    await vi.waitFor(() => expect(button("Unarchive")).toBeDefined());
    expect(container.querySelector('[aria-label="Rename One"]')).toBeNull();
    expect(container.querySelector('[aria-label="Rename Two"]')).not.toBeNull();
    expect(button("Delete Organization")).toBeUndefined();
    container.querySelector("h3")!.click();
    expect(calls.select).toHaveBeenCalledWith("one");
    button("New Organization")!.click();
    expect(calls.create).toHaveBeenCalledOnce();
    button("Unarchive")!.click();
    await vi.waitFor(() => expect(calls.update).toHaveBeenCalledWith("two", { status: "active" }));
    expect(calls.remove).not.toHaveBeenCalled();
  });

  it("offers a guarded direct switch without statistics or management actions on the compact projection", async () => {
    function Path() { return <output>{useLocation().pathname}</output>; }
    calls.health.mockResolvedValue({ status: "ok" });
    const abandon = vi.fn();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const release = guardKnowledgeReload(client, next => next !== company.id, abandon, () => null);
    try {
      render(<><Companies /><Path /></>);
      await vi.waitFor(() => expect(button("Delete Organization")).toBeDefined());
      const open = button("对账与导出")!;
      const card = open.closest('[data-slot="card"]')!;
      expect(card.textContent).toContain("只读");
      expect(card.textContent).not.toMatch(/NaN|Invalid Date|agents|tasks|budget|Created|Unarchive|Delete/i);
      expect(card.querySelectorAll("button")).toHaveLength(1);
      open.click();
      expect(calls.select).not.toHaveBeenCalled();
      expect(abandon).not.toHaveBeenCalled();
      open.click();
      await vi.waitFor(() => expect(container.querySelector("output")?.textContent).toBe("/END/coordination"));
      expect(calls.select).toHaveBeenCalledWith(closed.id, { source: "route_sync" });
      expect(abandon).toHaveBeenCalledWith(closed.id);
    } finally {
      release();
      confirm.mockRestore();
    }
  });

  it("keeps a switch-only company list while the current company is read-only", async () => {
    selected = closed;
    render(<Companies />);
    await vi.waitFor(() => expect(button("对账与导出")).toBeDefined());
    expect(button("切换公司")).toBeDefined();
    expect(button("New Organization")).toBeUndefined();
    expect(button("Unarchive")).toBeUndefined();
    expect(calls.stats).not.toHaveBeenCalled();
    expect(calls.access).not.toHaveBeenCalled();
  });

  it("keeps native delete and withdraws a pending confirmation when controls turn on", async () => {
    calls.health.mockResolvedValue({ status: "ok" });
    render(<Companies />);
    await vi.waitFor(() => expect(button("Delete Organization")).toBeDefined());
    button("Delete Organization")!.click();
    await vi.waitFor(() => expect(button("Delete")).toBeDefined());
    client.setQueryData(queryKeys.health, controlled);
    button("Delete")?.click();
    await vi.waitFor(() => expect(button("Delete")).toBeUndefined());
    expect(calls.remove).not.toHaveBeenCalled();
  });
});
