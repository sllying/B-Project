// @vitest-environment jsdom

import { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boardGate } from "../api/board-access-query";
import { healthApi } from "../api/health";
import { CompanyProvider, useCompany } from "../context/CompanyContext";
import { DialogProvider, useDialog } from "../context/DialogContext";
import { onboardingDraftStorage } from "../lib/onboarding-state";
import { queryKeys } from "../lib/queryKeys";
import { CloudAccessGate } from "./CloudAccessGate";
import { OnboardingWizard } from "./OnboardingWizard";


const COMPANY = { id: "company-burst", name: "Initech", issuePrefix: "INI", status: "active" };
const SETUP_AGENT = {
  id: "agent-burst",
  companyId: COMPANY.id,
  name: "CEO",
  status: "paused",
  pauseReason: "setup",
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  metadata: { setupAdapterPending: true },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function respond(pathname: string, method: string): Response {
  if (pathname === "/api/health") return json({ status: "ok", deploymentMode: "local_trusted" });
  if (pathname.endsWith("/ai-connections")) return json({ currentUserId: "user-1", canManageConnections: true, connections: [] });
  if (pathname.endsWith("/agents")) return json(method === "POST" ? SETUP_AGENT : []);
  if (pathname.includes(`/agents/${SETUP_AGENT.id}`)) return json(SETUP_AGENT);
  if (pathname.endsWith("/secrets") || pathname.endsWith("/me/user-secrets")) return json([]);
  if (pathname.endsWith("/models") || pathname.endsWith("/environments")) return json([]);
  if (pathname.endsWith("/environments/capabilities")) return json({ sandboxProviders: {} });
  if (pathname.endsWith("/auth-signal")) return json({ status: "absent" });
  if (pathname.endsWith("/adapters")) {
    return json([["claude_local", "Claude Code"], ["codex_local", "Codex"]].map(([type, label]) => ({
      type, label, defaultRunner: "legacy", source: "builtin", modelsCount: 0, loaded: true, disabled: false,
      capabilities: {
        supportsInstructionsBundle: true, supportsSkills: true, supportsLocalAgentJwt: true,
        requiresMaterializedRuntimeSkills: false, supportsAcp: true,
      },
    })));
  }
  if (pathname.endsWith("/companies")) return json(method === "POST" ? COMPANY : [COMPANY]);
  return json({});
}

const originalFetch = window.fetch;
const originalDraftStorage = { ...onboardingDraftStorage };
const originalActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
let onWindowError: ((event: ErrorEvent) => void) | null = null;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function waitFor<T>(read: () => T | null | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function button(label: string) {
  return [...document.querySelectorAll("button")]
    .find((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent?.trim()) === label);
}

function OpenOnConnectStep() {
  const { openOnboarding } = useDialog();
  useEffect(() => {
    openOnboarding({ initialStep: 4, companyId: COMPANY.id });
  }, [openOnboarding]);
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return respond(new URL(url, "http://localhost").pathname, (init?.method ?? "GET").toUpperCase());
  }) as typeof window.fetch;
  let draft: string | null = JSON.stringify({ createdCompanyId: COMPANY.id, agentName: "CEO", step: 4 });
  onboardingDraftStorage.read = () => draft;
  onboardingDraftStorage.write = (value) => { draft = value; };
  onboardingDraftStorage.clear = () => { draft = null; };
});

afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
  document.body.innerHTML = "";
  window.fetch = originalFetch;
  if (onWindowError) window.removeEventListener("error", onWindowError);
  onWindowError = null;
  Object.assign(onboardingDraftStorage, originalDraftStorage);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
});

function Destination() {
  const { selectedCompanyId } = useCompany();
  const { openOnboarding } = useDialog();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return <>
    <output>{selectedCompanyId} {pathname}</output>
    <button onClick={() => navigate("/")}>Leave setup</button>
    <button onClick={() => navigate("/onboarding")}>Resume setup</button>
    <button onClick={() => navigate("/INI/onboarding")}>Company setup</button>
    <button onClick={() => navigate("/OTH/onboarding")}>Other setup</button>
    <button onClick={() => navigate("/auth")}>Sign in</button>
    <button onClick={() => openOnboarding()}>New Organization</button>
    <button onClick={() => openOnboarding({ companyId: COMPANY.id, initialStep: 3 })}>Company dialog</button>
  </>;
}

function renderOnboarding(client: QueryClient, path = "/onboarding") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>
        <CompanyProvider>
          <DialogProvider>
            <Routes>
              <Route path="/auth" element={<Link to="/onboarding">Return to setup</Link>} />
              <Route path="*" element={<CloudAccessGate />} />
            </Routes>
            <Destination />
            <OnboardingWizard />
          </DialogProvider>
        </CompanyProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function privateClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.health, {
    status: "ok", deploymentMode: "authenticated", bootstrapStatus: "ready", signUpDisabled: true,
  });
  client.setQueryData(queryKeys.auth.session, { user: { id: "operator" } });
  return client;
}

async function enterCompanyName(value = COMPANY.name) {
  const name = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "company name");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
  name.dispatchEvent(new Event("input", { bubbles: true }));
  return waitFor(() => {
    const action = button("创建企业");
    return action?.disabled ? null : action;
  }, "create");
}

describe("OnboardingWizard manual work", () => {
  const login = (id: string) => ({ user: { id: "operator" }, session: { userId: "operator", id } });
  const admin = { userId: "operator", isInstanceAdmin: true, companyIds: [] };
  const boardKey = [...queryKeys.access.currentBoardAccess, "operator"];
  function manualClient() {
    const client = privateClient();
    client.setQueryData(queryKeys.health, {
      status: "ok", deploymentMode: "authenticated", deploymentExposure: "private",
      bootstrapStatus: "ready", signUpDisabled: true, bprojectCompanyControls: true,
    });
    client.setQueryData(queryKeys.auth.session, {
      ...login("first"), boardBootstrap: { userId: "operator", companies: [], boardAccess: admin },
    });
    onboardingDraftStorage.clear();
    return client;
  }

  it.each(["401", "in place"])("waits for the gate's one check after the same account signs back in (%s)", async mode => {
    const client = manualClient();
    const pending: Array<(response: Response) => void> = [];
    const protectedReads: string[] = [];
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/auth/get-session") return json({}, 401);
      if (path === "/api/cli-auth/me") return new Promise<Response>(resolve => pending.push(resolve));
      if (path === "/api/companies") return json([]);
      if (path === "/api/adapters") protectedReads.push(path);
      return original(input, init);
    };
    renderOnboarding(client);
    await enterCompanyName();
    expect(pending).toHaveLength(0);
    if (mode === "401") {
      await client.refetchQueries({ queryKey: queryKeys.auth.session });
      await waitFor(() => document.querySelector("a[href='/onboarding']"), "sign-in route");
      client.removeQueries({ queryKey: queryKeys.companies.list("operator"), exact: true });
    }
    expect(client.getQueryData(boardKey)).toEqual(admin);
    client.removeQueries({ queryKey: queryKeys.adapters.all });
    protectedReads.length = 0;
    client.setQueryData(queryKeys.auth.session, login("replacement"));
    if (mode === "401") {
      // The activated overlay is still mounted beside /auth, with requested=false.
      await waitFor(() => client.getQueryState(queryKeys.companies.list("operator"))?.status === "success", "account list");
      expect(protectedReads).toEqual([]);
      expect(pending).toHaveLength(0);
      document.querySelector<HTMLAnchorElement>("a[href='/onboarding']")!.click();
    }
    await waitFor(() => pending[0], "fresh board access");
    expect(document.querySelector("#onboarding-company-name")).toBeNull();
    expect(protectedReads).toEqual([]);
    pending[0]!(json({ ...admin, isInstanceAdmin: false }));
    await waitFor(() => document.body.textContent?.includes("暂无企业访问权限"), "access refused");
    expect(pending).toHaveLength(1);
    expect(protectedReads).toEqual([]);
    expect(document.querySelector('[data-testid="onboarding-wizard"]')).toBeNull();
  });

  it("does not restore a closed company's draft from its read-only navigation row", async () => {
    const client = manualClient();
    client.setQueryData(queryKeys.auth.session, login("replacement"));
    const closed = { ...COMPANY, status: "archived", continuityReadOnlyUntil: new Date(Date.now() + 60_000).toISOString() };
    onboardingDraftStorage.write(JSON.stringify({ createdCompanyId: COMPANY.id, companyName: COMPANY.name, step: 3 }));
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/cli-auth/me") return json(admin);
      if (path === "/api/companies") return json([closed]);
      return original(input, init);
    };
    renderOnboarding(client);
    const field = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "new company");
    expect(field.value).toBe("");
    expect(button("以人工方式开始")).toBeUndefined();
    expect(onboardingDraftStorage.read() ?? "").not.toContain(COMPANY.id);
  });

  it("rechecks an invalidated grant without losing the current company name or accepting a late grant", async () => {
    const client = manualClient();
    const pending: Array<(response: Response) => void> = [];
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/cli-auth/me") return new Promise<Response>(resolve => pending.push(resolve));
      if (path === "/api/companies") return json([]);
      return original(input, init);
    };
    renderOnboarding(client);
    await enterCompanyName();
    await waitFor(() => onboardingDraftStorage.read()?.includes(COMPANY.name), "saved company name");
    const recheck = client.invalidateQueries({ queryKey: boardKey, exact: true });
    await waitFor(() => !document.querySelector("#onboarding-company-name"), "withheld draft");
    pending[0]!(json(admin));
    await recheck;
    const field = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "restored draft");
    expect(field.value).toBe(COMPANY.name);
    const prior = client.refetchQueries({ queryKey: boardKey, exact: true });
    await waitFor(() => pending[1], "prior read");
    client.setQueryData(queryKeys.auth.session, login("replacement"));
    await waitFor(() => pending[2], "replacement read");
    // Silent cancellation makes the prior refetch follow the replacement.
    // Observe the old response directly while the new grant is still pending.
    const lateGrant = json(admin);
    pending[1]!(lateGrant);
    await waitFor(() => lateGrant.bodyUsed, "late grant response read");
    expect(client.getQueryData(boardKey)).toBeUndefined();
    expect(document.querySelector("#onboarding-company-name")).toBeNull();
    pending[2]!(json(admin));
    await prior;
    await waitFor(() => document.querySelector("#onboarding-company-name"), "fresh authorization");
    expect(client.getQueryData(boardKey)).toEqual(admin);
    expect(pending).toHaveLength(3);
  });

  it.each(["session", "lookup"])("leaves a signed-in nonmember on the access page (%s)", async (source) => {
    const client = privateClient();
    const denied = { userId: "operator", isInstanceAdmin: false, companyIds: [] };
    const protectedRequests: string[] = [];
    onboardingDraftStorage.clear();
    if (source === "session") {
      // The session snapshot supersedes older administrator access for this account.
      client.setQueryData([...queryKeys.access.currentBoardAccess, "operator"], { ...denied, isInstanceAdmin: true });
      client.setQueryData(queryKeys.auth.session, {
        user: { id: "operator" }, boardBootstrap: { userId: "operator", companies: [], boardAccess: denied },
      });
    } else {
      client.setQueryData([...queryKeys.access.currentBoardAccess, "other"], { userId: "other", isInstanceAdmin: true, companyIds: [] });
    }
    let resolveAccess!: (value: Response) => void;
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, "http://localhost").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === "/api/cli-auth/me") return new Promise<Response>((resolve) => { resolveAccess = resolve; });
      if (path === "/api/adapters" || (path === "/api/companies" && method === "POST")) protectedRequests.push(path);
      if (path === "/api/companies") return json([]);
      return respond(path, method);
    };
    renderOnboarding(client);
    if (source === "lookup") {
      await waitFor(() => resolveAccess, "board access check");
      expect(document.querySelector('[data-testid="onboarding-wizard"]')).toBeNull();
      expect(protectedRequests).toEqual([]);
      resolveAccess(json(denied));
    }
    await waitFor(() => document.body.textContent?.includes("暂无企业访问权限"), "no access page");
    expect(document.querySelector('[data-testid="onboarding-wizard"]')).toBeNull();
    expect(document.querySelector("#onboarding-company-name")).toBeNull();
    expect(protectedRequests).toEqual([]);
    expect(onboardingDraftStorage.read()).toBeNull();
  });

  it("refuses an already rendered create button when the administrator becomes a regular member", async () => {
    const client = privateClient();
    const key = [...queryKeys.access.currentBoardAccess, "operator"];
    const member = { userId: "operator", isInstanceAdmin: false, companyIds: [COMPANY.id] };
    client.setQueryData(key, { ...member, isInstanceAdmin: true });
    onboardingDraftStorage.clear();
    const previousFetch = window.fetch;
    const writes: string[] = [];
    window.fetch = async (input, init) => {
      const request = typeof input === "string" || input instanceof URL ? undefined : input;
      const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
      const url = new URL(request?.url ?? String(input), window.location.href);
      // The wizard reports opening, viewing and submitting a step even when creation is blocked.
      const telemetry = method === "POST" && url.origin === window.location.origin && url.pathname === "/api/onboarding/telemetry";
      if (!telemetry && !["GET", "HEAD", "OPTIONS"].includes(method)) writes.push(`${method} ${url.pathname}`);
      return previousFetch(input, init);
    };
    try {
      renderOnboarding(client);
      const create = await enterCompanyName();
      client.setQueryData(key, member);
      create.click();
      await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name")?.disabled, "member permissions");
      expect(writes).toEqual([]);
    } finally {
      window.fetch = previousFetch;
    }
  });

  const owner = { ...admin, companyIds: [COMPANY.id] };
  const otherCompany = { ...COMPANY, id: "other", name: "Other", issuePrefix: "OTH" };
  const sessionReply = {
    ...login("first"), user: { id: "operator", name: null, email: null, image: null }, sentryDsn: null,
  };

  function coldDraft() {
    const client = manualClient();
    client.setQueryData(queryKeys.auth.session, {
      ...login("first"), boardBootstrap: { userId: "operator", companies: [COMPANY], boardAccess: owner },
    });
    const draft = JSON.stringify({ createdCompanyId: COMPANY.id, companyName: COMPANY.name, step: 3 });
    onboardingDraftStorage.write(draft);
    return { client, draft };
  }

  function retryCheck(label: string) {
    return waitFor(() => {
      const action = button("重新核对");
      return action?.disabled ? null : action;
    }, label);
  }

  async function createWithPendingAccess(dialog = false) {
    const client = manualClient();
    const reads: Array<(response: Response) => void> = [];
    const writes: string[] = [];
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/cli-auth/me") return new Promise<Response>(resolve => reads.push(resolve));
      if (path === "/api/companies") {
        if (init?.method === "POST") {
          writes.push(path);
          return json(COMPANY, 201);
        }
        return json(writes.length ? [COMPANY, otherCompany] : []);
      }
      return original(input, init);
    };
    renderOnboarding(client, dialog ? "/INI/companies" : "/onboarding");
    if (dialog) (await waitFor(() => button("New Organization"), "companies launcher")).click();
    const create = await enterCompanyName();
    create.click();
    create.click();
    await waitFor(() => reads.length || button("以人工方式开始"), "post-create access check");
    expect(reads).toHaveLength(1);
    expect(client.getQueryData(boardKey)).toEqual(admin);
    expect(button("以人工方式开始")).toBeUndefined();
    expect(onboardingDraftStorage.read() ?? "").not.toContain(COMPANY.id);
    return { client, reads, writes };
  }

  async function interruptHealth(client: QueryClient) {
    const healthy = client.getQueryData(queryKeys.health);
    const original = window.fetch;
    window.fetch = async (input, init) => new URL(String(input), window.location.href).pathname === "/api/health"
      ? json({}, 503) : original(input, init);
    try {
      await expect(client.fetchQuery({
        queryKey: queryKeys.health, queryFn: healthApi.get, staleTime: 0, retry: false,
      })).rejects.toMatchObject({ status: 503 });
      await waitFor(() => !document.querySelector('[data-testid="onboarding-wizard"]') &&
        !button("用原请求重试") && !document.body.textContent?.includes("正在创建") &&
        !document.body.textContent?.includes("企业权限"), "health check");
    } finally {
      window.fetch = original;
    }
    return () => client.setQueryData(queryKeys.health, healthy);
  }

  async function beginCreation() {
    const client = manualClient();
    const posts: Array<{
      headers: Headers;
      body: RequestInit["body"];
      reply: (response: Response) => void;
      drop: (error?: Error) => void;
    }> = [];
    const checks: Array<(response: Response) => void> = [];
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/cli-auth/me") return new Promise<Response>(resolve => checks.push(resolve));
      if (path !== "/api/companies") return original(input, init);
      if (init?.method !== "POST") return json(posts.length ? [COMPANY] : []);
      return new Promise<Response>((reply, reject) => posts.push({
        headers: new Headers(init.headers), body: init.body, reply,
        drop: (error = new TypeError("Failed to fetch")) => reject(error),
      }));
    };
    renderOnboarding(client, "/INI/companies");
    (await waitFor(() => button("New Organization"), "companies launcher")).click();
    const create = await enterCompanyName(`  ${COMPANY.name}  `);
    create.click();
    create.click();
    await waitFor(() => posts.length, "first creation");
    expect(posts.length).toBe(1);
    return { client, posts, checks };
  }

  it("replays only the original manual request on explicit retry after a lost response and health interruption", async () => {
    const { client, posts, checks } = await beginCreation();
    const first = posts[0]!;
    const key = first.headers.get("Idempotency-Key") ?? "";
    expect(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key)).toBe(true);
    const restore = await interruptHealth(client);
    button("New Organization")!.click();
    restore();
    await waitFor(() => document.body.textContent?.includes("正在创建") || button("创建企业"), "pending POST");
    expect(button("创建企业")).toBeUndefined();
    expect(button("Close")).toBeUndefined();
    first.drop();
    await waitFor(() => button("用原请求重试"), "lost response");
    const resume = await interruptHealth(client);
    button("New Organization")!.click();
    resume();
    for (const [index, response] of [json({}, 500), json({}), json(COMPANY)].entries()) {
      const retry = await waitFor(() => button("用原请求重试"), "manual retry");
      expect(document.body.textContent).toContain("可能已创建");
      expect(button("创建企业")).toBeUndefined();
      expect(button("Close")).toBeUndefined();
      expect(posts.length).toBe(index + 1);
      retry.click();
      retry.click();
      (await waitFor(() => posts[index + 1], "single retry")).reply(response);
    }
    (await waitFor(() => checks[0], "membership after replay"))(json(owner));
    await waitFor(() => button("以人工方式开始"), "manual continuation");
    expect(posts.length).toBe(4);
    for (const { headers, body } of posts) {
      expect(headers.get("Idempotency-Key") === key).toBe(true);
      expect(headers.get("X-Company-Session") === login("first").session.id).toBe(true);
      expect(body).toBe(JSON.stringify({ name: COMPANY.name }));
    }
    expect(onboardingDraftStorage.read()?.includes(key)).toBe(false);
    expect(JSON.stringify(client.getQueryCache().getAll().map(query => query.state)).includes(key)).toBe(false);
  });

  it("holds a late success through a health outage without reusing stale access", async () => {
    const { client, posts, checks } = await beginCreation();
    const restore = await interruptHealth(client);
    const late = json(COMPANY, 201);
    posts[0]!.reply(late);
    await waitFor(() => late.bodyUsed, "late receipt");
    expect(checks).toHaveLength(0);
    expect(onboardingDraftStorage.read() ?? "").not.toContain(COMPANY.id);
    restore();
    (await waitFor(() => checks[0], "fresh access after health recovery"))(json(owner));
    await waitFor(() => button("以人工方式开始"), "confirmed late creation");
    expect(posts.length).toBe(1);
  });

  it("withholds a retry during membership checks and drops it on a new login", async () => {
    const { client, posts, checks } = await beginCreation();
    posts[0]!.drop(new DOMException("Response interrupted", "AbortError"));
    const retry = await waitFor(() => button("用原请求重试"), "pending request");
    void client.invalidateQueries({ queryKey: boardKey, exact: true });
    retry.click();
    await waitFor(() => checks.length && !button("用原请求重试"), "withheld retry");
    checks[0]!(json(admin));
    await waitFor(() => button("用原请求重试"), "recovered retry");
    client.setQueryData(queryKeys.auth.session, login("replacement"));
    (await waitFor(() => checks[1], "new login check"))(json(admin));
    const field = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "new draft");
    expect(field.value).toBe("");
    const next = await enterCompanyName();
    next.click();
    const second = await waitFor(() => posts[1], "fresh request");
    expect(second.headers.get("Idempotency-Key") === posts[0]!.headers.get("Idempotency-Key")).toBe(false);
    expect(second.headers.get("X-Company-Session") === login("replacement").session.id).toBe(true);
    expect(posts.length).toBe(2);
  });

  it("allows correction only after a definite initial rejection", async () => {
    const { posts } = await beginCreation();
    posts[0]!.reply(json({}, 400));
    await waitFor(() => document.querySelector('[role="alert"]'), "invalid request");
    const field = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "rejected name");
    expect(field.value.trim()).toBe(COMPANY.name);
    (await enterCompanyName(otherCompany.name)).click();
    const corrected = await waitFor(() => posts[1], "corrected creation");
    expect(corrected.body).toBe(JSON.stringify({ name: otherCompany.name }));
    expect(corrected.headers.get("Idempotency-Key") === posts[0]!.headers.get("Idempotency-Key")).toBe(false);
  });

  it("discards a late POST result after admin access is revoked", async () => {
    const { client, posts, checks } = await beginCreation();
    client.setQueryData(boardKey, { ...admin, isInstanceAdmin: false, companyIds: [otherCompany.id] });
    const late = json(COMPANY, 201);
    posts[0]!.reply(late);
    await waitFor(() => late.bodyUsed, "late receipt after demotion");
    const field = () => document.querySelector<HTMLInputElement>("#onboarding-company-name");
    await waitFor(() => field()?.disabled, "demoted member form");
    expect(button("创建企业")?.disabled).toBe(true);
    expect(checks).toHaveLength(0);
    client.setQueryData(boardKey, admin);
    // Submission clears the draft. A fresh form requires a new name before
    // its action can be enabled, even after the administrator is restored.
    await waitFor(() => field()?.disabled === false, "restored administrator");
    expect(field()?.value).toBe("");
    expect(button("创建企业")?.disabled).toBe(true);
    await enterCompanyName(otherCompany.name);
    await waitFor(() => button("创建企业")?.disabled === false, "fresh admin form");
    expect(button("以人工方式开始")).toBeUndefined();
    expect(checks).toHaveLength(0);
    expect(posts.length).toBe(1);
  });

  it.each([401, 403, 409, 412])("does not offer another write on a %s response to replay", async status => {
    const { posts } = await beginCreation();
    posts[0]!.drop();
    (await waitFor(() => button("用原请求重试"), "pending request")).click();
    (await waitFor(() => posts[1], "replay")).reply(json({}, status));
    await waitFor(() => document.body.textContent?.includes(status === 409 ? "无法确认创建回执" : "登录或权限已变更"),
      "replay refused");
    expect(button("用原请求重试")).toBeUndefined();
    expect(button("创建企业")).toBeUndefined();
    expect(posts.length).toBe(2);
  });

  it("keeps the creation receipt when Companies opens the same dialog again during the check", async () => {
    const { client, reads, writes } = await createWithPendingAccess(true);
    await waitFor(() => !button("创建企业"), "withheld form");
    const restore = await interruptHealth(client);
    button("New Organization")!.click();
    restore();
    reads[0]!(json(owner));
    await waitFor(() => button("以人工方式开始") || button("创建企业")?.disabled === false, "reopened dialog");
    button("创建企业")?.click();
    await waitFor(() => writes.length > 1 || button("以人工方式开始"), "manual continuation or duplicate write");
    expect(writes).toEqual(["/api/companies"]);
    expect(button("以人工方式开始")).toBeDefined();
    expect(reads).toHaveLength(1);
  });

  it.each([500, 503])("retries only membership after a %s and repeated Companies clicks, and stays off sign-in", async status => {
    const { client, reads, writes } = await createWithPendingAccess(true);
    await waitFor(() => document.body.textContent?.includes("企业已创建"), "creation notice");
    expect(button("重新核对")?.disabled).toBe(true);
    reads[0]!(json({}, status));
    if (status === 503) {
      await waitFor(() => document.body.textContent?.includes("正在自动重试"), "automatic membership retry");
      expect(button("重新核对")?.disabled).toBe(true);
      expect(reads).toHaveLength(1);
    } else {
      await retryCheck("membership retry");
    }
    const retry = button("重新核对")!;
    button("New Organization")!.click();
    retry.click();
    retry.click();
    const recover = await waitFor(() => button("重新核对")?.disabled ? reads[1] : null, "one membership retry");
    expect(button("重新核对")?.disabled).toBe(true);
    button("重新核对")!.click();
    expect(button("创建企业")).toBeUndefined();
    expect(button("以人工方式开始")).toBeUndefined();
    recover(json(owner));
    await waitFor(() => button("以人工方式开始"), "manual start");
    expect(reads).toHaveLength(2);
    expect(writes).toEqual(["/api/companies"]);
    const recheck = client.invalidateQueries({ queryKey: boardKey, exact: true });
    await waitFor(() => button("重新核对")?.disabled && reads[2], "another access check");
    button("Sign in")!.click();
    await waitFor(() => document.querySelector("a[href='/onboarding']"), "sign-in page");
    expect(button("重新核对")).toBeUndefined();
    reads[2]!(json(owner));
    await recheck;
    expect(document.querySelector('[data-testid="onboarding-wizard"]')).toBeNull();
    expect(reads).toHaveLength(3);
  });

  it("withholds the draft and retries only the session after a 503 on the open route", async () => {
    const client = manualClient();
    const reads: Array<(response: Response) => void> = [];
    const unexpected: string[] = [];
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/auth/get-session") return new Promise<Response>(resolve => reads.push(resolve));
      if (path === "/api/cli-auth/me" || (path === "/api/companies" && init?.method === "POST")) unexpected.push(path);
      return original(input, init);
    };
    renderOnboarding(client);
    await enterCompanyName();
    await waitFor(() => onboardingDraftStorage.read()?.includes(COMPANY.name), "saved name");
    void client.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
    (await waitFor(() => reads[0], "session check"))(json({}, 503));
    const retry = await waitFor(() => {
      const action = button("重新核对");
      return action && (!action.disabled || document.body.textContent?.includes("正在自动重试")) ? action : null;
    }, "session retry");
    expect(retry.disabled).toBe(client.getQueryState(queryKeys.auth.session)?.fetchStatus === "fetching");
    expect(document.body.textContent).toContain("登录状态");
    expect(document.querySelector("#onboarding-company-name")).toBeNull();
    retry.click();
    retry.click();
    (await waitFor(() => reads[1], "one session retry"))(json({
      ...sessionReply,
      boardBootstrap: { userId: "operator", companies: [], boardAccess: admin },
    }));
    const field = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "restored name");
    expect(field.value).toBe(COMPANY.name);
    expect(reads).toHaveLength(2);
    expect(unexpected).toEqual([]);
  });

  it("keeps a cold draft private and retries only the directory before restoring manual setup", async () => {
    const { client, draft } = coldDraft();
    const reads: Array<(response: Response) => void> = [];
    const unexpected: string[] = [];
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/companies" && init?.method === "GET") return new Promise<Response>(resolve => reads.push(resolve));
      if (path === "/api/companies" || path === "/api/cli-auth/me" || path === "/api/auth/get-session") unexpected.push(path);
      return original(input, init);
    };
    renderOnboarding(client);
    (await waitFor(() => reads[0], "draft check"))(json({}, 500));
    const retry = await retryCheck("directory retry");
    expect(document.body.textContent).toContain("企业列表");
    expect(document.body.textContent).not.toContain(COMPANY.name);
    expect(document.querySelector('[data-testid="onboarding-wizard"]')).toBeNull();
    expect(onboardingDraftStorage.read()).toBe(draft);
    retry.click();
    retry.click();
    (await waitFor(() => reads[1], "one directory retry"))(json([COMPANY]));
    await waitFor(() => button("以人工方式开始"), "restored manual start");
    expect(reads).toHaveLength(2);
    expect(unexpected).toEqual([]);
  });

  function renderDeniedDirectory(status: number) {
    const { client, draft } = coldDraft();
    const sessions: Array<(response: Response) => void> = [];
    const grants: Array<(response: Response) => void> = [];
    const unexpected: string[] = [];
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/auth/get-session") return new Promise<Response>(resolve => sessions.push(resolve));
      if (path === "/api/cli-auth/me") return new Promise<Response>(resolve => grants.push(resolve));
      if (path === "/api/companies" && init?.method === "GET") return json({}, status);
      if (path === "/api/companies" || path === "/api/adapters") unexpected.push(path);
      return original(input, init);
    };
    renderOnboarding(client);
    function expectWithheld() {
      expect(document.body.textContent).not.toContain(COMPANY.name);
      expect(document.querySelector('[data-testid="onboarding-wizard"]')).toBeNull();
      expect(onboardingDraftStorage.read()).toBe(draft);
      expect(unexpected).toEqual([]);
    }
    return { client, sessions, grants, expectWithheld };
  }

  it.each([401, 403])("hands a cold draft directory %s back to the login and membership gate", async status => {
    const { client, sessions, grants, expectWithheld } = renderDeniedDirectory(status);
    const check = await waitFor(() => sessions[0], "fresh login check after directory refusal");
    expect(boardGate(client).getSnapshot()).toBeNull();
    expectWithheld();
    if (status === 401) {
      check(json({}, 401));
      await waitFor(() => document.querySelector("a[href='/onboarding']"), "sign-in route");
      expect(grants).toHaveLength(0);
    } else {
      check(json(sessionReply));
      const resolve = await waitFor(() => grants[0], "fresh same-login membership");
      expect(boardGate(client).getSnapshot()).toBeNull();
      expectWithheld();
      resolve(json({ ...admin, isInstanceAdmin: false }));
      await waitFor(() => document.body.textContent?.includes("暂无企业访问权限"), "access refused");
      expect(grants).toHaveLength(1);
    }
    expect(sessions).toHaveLength(1);
    expect(button("重新核对")).toBeUndefined();
    expectWithheld();
  });

  it("bounds automatic login checks and lets the user dismiss a persistent directory refusal", async () => {
    const { sessions, grants, expectWithheld } = renderDeniedDirectory(403);
    (await waitFor(() => sessions[0], "login recheck"))(json(sessionReply));
    (await waitFor(() => grants[0], "membership recheck"))(json(owner));
    const retry = await waitFor(() => button("重新核对登录和权限"), "persistent refusal");
    expect(sessions).toHaveLength(1);
    expect(grants).toHaveLength(1);
    expectWithheld();
    retry.click();
    retry.click();
    (await waitFor(() => sessions[1], "one explicit login recheck"))(json(sessionReply));
    (await waitFor(() => grants[1], "same-login membership recheck"))(json(owner));
    const close = await waitFor(() => button("Close"), "dismissible refusal");
    close.click();
    await waitFor(() => !document.querySelector('[role="dialog"]'), "closed setup");
    expect(sessions).toHaveLength(2);
    expect(grants).toHaveLength(2);
    expectWithheld();
  });

  it("can close a cold draft after repeated directory errors without discarding it", async () => {
    const { client, expectWithheld } = renderDeniedDirectory(500);
    (await retryCheck("directory retry")).click();
    await waitFor(() => (client.getQueryState(queryKeys.companies.list("operator"))?.errorUpdateCount ?? 0) >= 2,
      "repeated directory failure");
    await retryCheck("directory retry still available");
    expectWithheld();
    expect(button("Close")).toBeDefined();
    button("Close")!.click();
    await waitFor(() => !document.querySelector('[role="dialog"]'), "closed setup");
    expectWithheld();
  });

  it("resumes the new company on both routes and in its dialog after checking membership", async () => {
    const { client, reads, writes } = await createWithPendingAccess();
    reads[0]!(json(owner));
    await waitFor(() => button("以人工方式开始"), "first manual start");
    expect(client.getQueryData(boardKey)).toEqual(owner);
    for (const entry of ["Resume setup", "Company setup", "Company dialog"]) {
      button("Leave setup")!.click();
      await waitFor(() => !button("以人工方式开始"), "left setup");
      button(entry)!.click();
      await waitFor(() => button("以人工方式开始"), entry);
      expect(JSON.parse(onboardingDraftStorage.read()!)).toMatchObject({ createdCompanyId: COMPANY.id, step: 3 });
    }
    expect(reads).toHaveLength(1);
    expect(writes).toEqual(["/api/companies"]);
  });

  it("recovers a failed membership check without repeating a successful creation", async () => {
    const { client, reads, writes } = await createWithPendingAccess();
    reads[0]!(json({}, 500));
    await waitFor(() => client.getQueryState(boardKey)?.status === "error", "interrupted check");
    expect(button("创建企业")).toBeUndefined();
    expect(button("以人工方式开始")).toBeUndefined();
    const retry = client.refetchQueries({ queryKey: boardKey, exact: true });
    (await waitFor(() => reads[1], "recovery read"))(json(owner));
    await retry;
    await waitFor(() => button("以人工方式开始"), "manual start after recovery");
    expect(writes).toEqual(["/api/companies"]);
  });

  it("does not grant a newly created company through the directory or allow a duplicate submit", async () => {
    const { reads, writes } = await createWithPendingAccess();
    reads[0]!(json(admin));
    await waitFor(() => button("创建企业")?.disabled, "unconfirmed membership");
    expect(button("以人工方式开始")).toBeUndefined();
    expect(onboardingDraftStorage.read() ?? "").not.toContain(COMPANY.id);
    expect(writes).toEqual(["/api/companies"]);
  });

  it("does not carry a pending creation into another login of the same account", async () => {
    const { client, reads, writes } = await createWithPendingAccess();
    client.setQueryData(queryKeys.auth.session, login("replacement"));
    await waitFor(() => reads[1], "replacement access check");
    const late = json(owner);
    reads[0]!(late);
    await waitFor(() => late.bodyUsed, "old check");
    expect(button("以人工方式开始")).toBeUndefined();
    reads[1]!(json(owner));
    await waitFor(() => button("创建企业"), "replacement login");
    expect(onboardingDraftStorage.read() ?? "").not.toContain(COMPANY.id);
    expect(writes).toEqual(["/api/companies"]);
  });

  it("keeps the route chosen while creation access is pending", async () => {
    const { reads, writes } = await createWithPendingAccess();
    button("Other setup")!.click();
    await waitFor(() => document.querySelector("output")?.textContent?.endsWith("/OTH/onboarding"), "new route");
    reads[0]!(json({ ...owner, companyIds: [COMPANY.id, otherCompany.id] }));
    await waitFor(() => button("以人工方式开始"), "other company");
    expect(JSON.parse(onboardingDraftStorage.read()!)).toMatchObject({ createdCompanyId: otherCompany.id });
    expect(writes).toEqual(["/api/companies"]);
  });

  it.each([false, true])("uses the accessible company's current prefix without creating an agent (existing %s)", async (existing) => {
    const client = manualClient();
    client.setQueryData(queryKeys.adapters.all, ["claude_local", "codex_local", "process"].map(type => ({ type, disabled: true })));
    const other = { ...COMPANY, id: "other", name: "Other", issuePrefix: "OTH" };
    const target = { ...COMPANY, issuePrefix: "ORG" };
    const writes: string[] = [];
    let created = existing;
    onboardingDraftStorage.clear();
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, "http://localhost").pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET" && path.startsWith("/api/companies")) writes.push(path);
      if (path === "/api/cli-auth/me") return json({ ...admin, isInstanceAdmin: !existing, companyIds: created ? [COMPANY.id] : [] });
      if (path === "/api/companies") {
        if (method === "POST") {
          created = true;
          return json({ ...COMPANY, issuePrefix: "OLD" });
        }
        return json(created ? [other, target] : []);
      }
      return respond(path, method);
    };
    if (existing) client.setQueryData(queryKeys.auth.session, login("member"));
    renderOnboarding(client, existing ? "/ORG/onboarding" : "/onboarding");
    if (!existing) {
      const create = await enterCompanyName();
      create.click();
      create.click();
    }
    const start = await waitFor(() => button("以人工方式开始"), "manual start");
    expect(document.querySelector("#onboarding-agent-name")).toBeNull();
    expect(button("添加智能体")).toBeUndefined();
    start.click();
    await waitFor(() => document.querySelector("output")?.textContent === "company-burst /ORG/quotes", "company quotes");
    expect(writes).toEqual(existing ? [] : ["/api/companies"]);
    expect(onboardingDraftStorage.read()).toBeNull();
    expect(document.querySelector('[data-testid="onboarding-wizard"]')).toBeNull();
  });

  const puqiHealth = {
    status: "ok", deploymentMode: "authenticated", deploymentExposure: "private",
    bootstrapStatus: "bootstrap_pending", signUpDisabled: false, bprojectCompanyControls: true, puqiWorkspace: true,
  };
  const personal = { ...admin, isInstanceAdmin: false };

  it.each(["empty", "member", "dialog"])("creates a Puqi company as an ordinary account (%s)", async entry => {
    const client = manualClient();
    const initial = entry === "empty" ? [] : [otherCompany];
    const access = { ...personal, companyIds: initial.map(row => row.id) };
    client.setQueryData(queryKeys.health, { ...puqiHealth, bootstrapStatus: entry === "member" ? "ready" : "bootstrap_pending" });
    client.setQueryData(queryKeys.auth.session, {
      ...sessionReply, boardBootstrap: { userId: "operator", companies: initial, boardAccess: access },
    });
    // Neither the agent wizard nor a draft left by another company belongs here.
    const previous = JSON.stringify({ companyName: otherCompany.name, createdCompanyId: otherCompany.id, step: 4 });
    onboardingDraftStorage.write(previous);
    const target = { ...COMPANY, issuePrefix: "ORG" };
    const posts: RequestInit[] = [];
    const unexpected: string[] = [];
    const reads: Array<(response: Response) => void> = [];
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/cli-auth/me") return new Promise<Response>(resolve => reads.push(resolve));
      if (path === "/api/companies" && init?.method === "POST") {
        posts.push(init);
        return posts.length === 1 ? json({}, 500) : json(COMPANY, 201);
      }
      if (path === "/api/companies") return json([...initial, target]);
      unexpected.push(path);
      return json({}, 403);
    };
    renderOnboarding(client, entry === "dialog" ? "/OTH/companies" : entry === "empty" ? "/" : "/onboarding");
    if (entry === "dialog") (await waitFor(() => button("New Organization"), "company launcher")).click();
    const name = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "Puqi setup");
    expect(name.value).toBe("");
    expect(button("退出登录")).toBeDefined();
    expect(document.body.textContent).toContain("邀请链接");
    expect(document.body.textContent).not.toContain("实例管理员");
    expect(document.querySelector("#onboarding-agent-name")).toBeNull();
    if (entry === "empty") {
      expect(document.querySelector("output")?.textContent).toContain("/onboarding");
      expect(boardGate(client).getSnapshot()).toBeNull();
    }
    const create = await enterCompanyName(`  ${COMPANY.name}  `);
    create.click();
    create.click();
    const retry = await waitFor(() => button("用原请求重试"), "explicit Puqi retry");
    expect(posts).toHaveLength(1);
    retry.click();
    retry.click();
    const confirm = await waitFor(() => reads[0], "fresh Puqi membership");
    expect(posts).toHaveLength(2);
    const key = new Headers(posts[0]!.headers).get("Idempotency-Key");
    expect(key).toBeTruthy();
    for (const post of posts) {
      const headers = new Headers(post.headers);
      expect(headers.get("Idempotency-Key")).toBe(key);
      expect(headers.get("X-Company-Session")).toBe(sessionReply.session.id);
      expect(post.body).toBe(JSON.stringify({ name: COMPANY.name }));
    }
    expect(button("创建企业")).toBeUndefined();
    expect(document.querySelector("output")?.textContent).not.toContain("/doubles");
    confirm(json({ ...access, companyIds: [...access.companyIds, target.id] }));
    await waitFor(() => document.querySelector("output")?.textContent === "company-burst /ORG/doubles", "Puqi doubles");
    expect(boardGate(client).getSnapshot()?.isInstanceAdmin).toBe(false);
    expect(onboardingDraftStorage.read()).toBe(previous);
    expect(reads).toHaveLength(1);
    expect(posts).toHaveLength(2);
    expect(unexpected).toEqual([]);
  });

  it("does not enter Puqi through a receipt or a directory row without current membership", async () => {
    const client = manualClient();
    client.setQueryData(queryKeys.health, puqiHealth);
    client.setQueryData(queryKeys.auth.session, sessionReply);
    let posts = 0;
    let confirmed = false;
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (path === "/api/cli-auth/me") return json(confirmed ? { ...personal, companyIds: [COMPANY.id] } : personal);
      if (path === "/api/companies" && init?.method === "POST") {
        posts++;
        return json(COMPANY, 201);
      }
      if (path === "/api/companies") return json(posts ? [COMPANY] : []);
      return json({}, 403);
    };
    renderOnboarding(client);
    (await enterCompanyName()).click();
    const recheck = await retryCheck("unconfirmed Puqi membership");
    expect(button("创建企业")).toBeUndefined();
    expect(boardGate(client).getSnapshot()).toBeNull();
    expect(document.querySelector("output")?.textContent).not.toContain("/doubles");
    confirmed = true;
    recheck.click();
    await waitFor(() => document.querySelector("output")?.textContent === "company-burst /INI/doubles", "confirmed access");
    expect(posts).toBe(1);
  });

  it("drops a Puqi retry on a new login and lets a nonmember sign out", async () => {
    const client = manualClient();
    client.setQueryData(queryKeys.health, puqiHealth);
    client.setQueryData(queryKeys.auth.session, {
      ...sessionReply, boardBootstrap: { userId: "operator", companies: [], boardAccess: personal },
    });
    const writes: string[] = [];
    window.fetch = async (input, init) => {
      const path = new URL(String(input), window.location.href).pathname;
      if (init?.method === "POST") writes.push(path);
      if (path === "/api/auth/sign-out") return json({ success: true });
      if (path === "/api/auth/get-session") return json({}, 401);
      if (path === "/api/health") return json(puqiHealth);
      if (path === "/api/cli-auth/me") return json(personal);
      if (path === "/api/companies") return init?.method === "POST" ? json({}, 500) : json([]);
      return json({}, 403);
    };
    renderOnboarding(client);
    (await enterCompanyName()).click();
    const retry = await waitFor(() => button("用原请求重试"), "Puqi retry");
    client.setQueryData(queryKeys.auth.session, login("replacement"));
    retry.click();
    const field = await waitFor(() => document.querySelector<HTMLInputElement>("#onboarding-company-name"), "replacement form");
    expect(field.value).toBe("");
    expect(button("用原请求重试")).toBeUndefined();
    button("退出登录")!.click();
    await waitFor(() => document.querySelector("a[href='/onboarding']"), "sign-in after Puqi sign-out");
    expect(writes).toEqual(["/api/companies", "/api/auth/sign-out"]);
    expect(document.querySelector("#onboarding-company-name")).toBeNull();
  });
});

describe("OnboardingWizard connect step typing", () => {
  it("accepts a long API key typed one character at a time without exceeding React's update depth", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <CompanyProvider>
            <DialogProvider>
              <OpenOnConnectStep />
              <OnboardingWizard />
            </DialogProvider>
          </CompanyProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    (await waitFor(() => button("Use API key instead"), "the API key link")).click();
    (await waitFor(() => button("ClaudeAPI key"), "the Claude API key tile")).click();
    const field = await waitFor(
      () => document.querySelector<HTMLInputElement>('input[aria-label="API key"]'),
      "the API key field",
    );

    const reported: unknown[] = [];
    onWindowError = (event: ErrorEvent) => { reported.push(event.error); event.preventDefault(); };
    window.addEventListener("error", onWindowError);
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const key = "sk-ant-".padEnd(80, "x");
    for (let length = 1; length <= key.length; length += 1) {
      setValue.call(field, key.slice(0, length));
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(reported.map(String)).toEqual([]);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="API key"]')?.value).toBe(key);
  }, 20_000);
});
