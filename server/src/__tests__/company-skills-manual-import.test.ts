import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { getTableColumns, type Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  companyMemberships, companySkillPolicies, companySkills, companySkillSources,
  companySkillVersions, type Db,
} from "@paperclipai/db";
import { companySkillRoutes } from "../routes/company-skills.js";
import * as timing from "../services/execution-preparation-timing.js";
import * as packageFiles from "../services/skill-package-files.js";

const { audit, broadcast, reader, read, scan, listProjects, githubReadGrantIds } = vi.hoisted(() => ({
  audit: vi.fn(), broadcast: vi.fn(), reader: vi.fn(), read: vi.fn(), scan: vi.fn(), listProjects: vi.fn(), githubReadGrantIds: vi.fn(),
}));
vi.mock("../services/projects.js", () => ({ projectService: () => ({ list: listProjects }) }));
vi.mock("../services/index.js", async () => ({
  companySkillService: (await import("../services/company-skills.js")).companySkillService,
  accessService: () => ({ decide: async () => ({ allowed: true }) }),
  heartbeatService: () => ({}), issueService: () => ({}), logActivity: broadcast,
}));
vi.mock("../services/activity-log.js", () => ({
  persistActivity: audit, publishActivity: broadcast, logActivity: broadcast,
}));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => null }));
vi.mock("../services/skill-source-github-access.js", () => ({ skillSourceGitHubReader: reader }));
vi.mock("../services/tool-access.js", () => ({ toolAccessService: () => ({ githubReadGrantIds, githubReadHeaders: async () => ({}) }) }));
vi.mock("../services/github-skill-source.js", () => ({ scanGitHubSkillsWithPackageFallback: scan }));

const companyId = randomUUID();
const key = `company/${companyId}/protected`;
const direct = "https://example.invalid/SKILL.md";
const managed = "https://github.com/example/skills";
const markdown = `---\nname: unrelated\nkey: ${key}\n---\n# Source`;

function row(table: Table, values: Record<string, unknown>) {
  return Object.keys(getTableColumns(table)).map(field => values[field] ?? null);
}

// Keep acquisition in memory. Run the real router, policy evaluator, session checks
// and publication code, distinguishing outer commits from native savepoints.
function fixture(project = false, connectionId: string | null = null) {
  const state = { generation: "initial", live: true, deniedKey: "", denyInTx: false, revokeProject: false,
    deniedAction: "skills.import", selection: "selected", linked: true,
    loseProject: false, connectionId, denyAfterLease: false, denyAfterVersion: false,
    denyRepository: "", missGrantAfterLease: false, expireOnLease: false, allowSource: false, commits: 0 };
  const statements: string[] = [];
  const sourceId = randomUUID();
  const projectId = randomUUID();
  let source: Record<string, unknown> | undefined = project ? {
    id: sourceId, companyId, accessScope: "projects", repositoryUrl: managed, repositoryId: "42",
    trackingRef: "main", revision: 1, enabled: true, excludedFolders: [], connectionId,
  } : undefined;
  let saved: Record<string, unknown> | undefined = project ? {
    id: randomUUID(), companyId, accessSourceId: sourceId, key, sharingScope: "company", categories: [], slug: "unrelated",
  } : undefined;
  const installed = saved;
  const proxy = (inTx: boolean) => drizzle(async (query, params) => {
    statements.push(query);
    const projection = (values: Record<string, unknown>) => Array.from(
      query.split(" from ")[0]!.matchAll(/"([^"]+)"/g),
      ([, name]) => values[name!.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] ?? null,
    );
    if (project) {
      const grant = !state.loseProject && (!inTx || !state.revokeProject);
      if (query.startsWith('select "source_id", "project_id"')) return { rows: [[sourceId, projectId]] };
      if (query.startsWith('select "projects"."id", "projects"."name"')) return { rows: [[projectId, "Project", "private", true]] };
      if (query.includes('from "projects"') && query.includes("ARRAY[")) return { rows: [[projectId, companyId, null, "private", [grant]]] };
      if (query.includes('from "projects"') && query.includes("for share")) return { rows: [[projectId, "private"]] };
      if (query.includes('from "project_access_members"')) {
        // A grant can reappear after the publication transaction missed its row lock.
        const missed = state.missGrantAfterLease && state.commits > 0 && query.includes("for share");
        return { rows: grant && !missed ? [[projectId]] : [] };
      }
      if (query.includes('from "company_memberships"') && !query.includes("join")) {
        return { rows: [row(companyMemberships, { status: "active", membershipRole: "member" })] };
      }
      if (query.includes('from "company_skill_source_entries"')) return { rows: [projection({
        companyId, sourceId, path: "unrelated/SKILL.md", skillId: state.linked ? installed!.id : null, selection: state.selection, present: true,
      })] };
      if (query.startsWith('update "company_skill_sources"') && query.includes("returning")) {
        if (state.expireOnLease) state.live = false;
        source = { ...source, leaseToken: params[1], leaseExpiresAt: params[2] };
        return { rows: [row(companySkillSources, source)] };
      }
    }
    if (/^select .*? from "(company_memberships|session)"/.test(query.split(" where ")[0]!)) {
      if (query.includes('"session"')) expect(query).toContain("clock_timestamp()");
      if (query.includes("for share")) expect(inTx).toBe(true);
      return { rows: state.live ? [[state.generation]] : [] };
    }
    if (query.includes('from "companies"')) return { rows: [[companyId]] };
    if (query.includes('from "company_skill_policies"')) {
      if (query.endsWith("for share")) expect(inTx).toBe(true);
      const rule = { id: "hidden", priority: 1, subject: { type: "roles", roles: ["board"] },
        actions: [state.deniedAction], effect: "deny", resources: { skillKeys: [state.deniedKey] } };
      if (state.denyRepository && (inTx || !state.denyInTx)) {
        return { rows: [row(companySkillPolicies, { companyId, schemaVersion: 1, revision: 1, defaultEffect: "allow",
          rules: [{ ...rule, actions: [state.denyRepository], resources: { sourceTypes: ["git"], sourceLocators: [managed] } }] })] };
      }
      if (state.allowSource) return { rows: [row(companySkillPolicies, { companyId, schemaVersion: 1, revision: 1,
        defaultEffect: "deny", rules: [{ ...rule, effect: "allow", resources: { sourceLocators: [direct] } }] })] };
      if (!state.deniedKey) return { rows: [] };
      return { rows: [row(companySkillPolicies, { companyId, schemaVersion: 1, revision: 1,
        defaultEffect: "allow", rules: state.deniedKey && (inTx || !state.denyInTx) ? [rule] : [] })] };
    }
    if (query.startsWith('insert into "company_skill_sources"')) {
      source = { id: params[0], companyId, repositoryUrl: managed, revision: 0, accessScope: "company" };
      return { rows: [row(companySkillSources, source)] };
    }
    if (query.includes('from "company_skill_sources"')) {
      if (!source) return { rows: [] };
      return { rows: [projection({ ...source, connectionId: state.connectionId })] };
    }
    if (query.includes('from "company_skills"')) {
      if (!saved || query.startsWith("select 1 ")) return { rows: [] };
      const current = installed && params.includes(installed.id) ? installed : saved;
      return { rows: [projection(current)] };
    }
    if (query.startsWith('insert into "company_skills"')) {
      const skillKey = params.find(value => value === key || String(value).startsWith("github/"));
      saved = { id: randomUUID(), companyId, key: skillKey, sharingScope: "company", categories: [], slug: "unrelated" };
      return { rows: [query.endsWith('returning "id"') ? [saved.id] : row(companySkills, saved)] };
    }
    if (query.includes('from "company_skill_versions"')) return { rows: [[1]] };
    if (query.startsWith('insert into "company_skill_versions"')) {
      if (state.denyAfterVersion) state.deniedKey = key;
      return { rows: [row(companySkillVersions, { id: randomUUID(), revisionNumber: 1 })] };
    }
    if (query.startsWith('update "company_skills"')) return { rows: [row(companySkills, saved!)] };
    return { rows: [] };
  });
  const tx = proxy(true);
  const db = Object.assign(proxy(false), {
    async transaction(work: (database: typeof tx) => Promise<unknown>) {
      const result = await work(Object.assign(tx, {
        transaction: (nested: typeof work) => nested(tx),
      }));
      state.commits++;
      if (state.denyAfterLease) state.deniedKey = key;
      return result;
    },
  }) as unknown as Db;
  const app = express();
  app.use(express.json(), (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.actor = { type: "board", userId: "member", companyIds: [companyId], source: "session", sessionId: "session" };
    next();
  });
  app.use("/api", companySkillRoutes(db));
  app.use((error: { status?: number; details?: unknown }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ details: error.details });
  });
  return { state, statements, projectId, sourceId, post: (source: string) => request(app).post(`/api/companies/${companyId}/skills/import`).send({ source }) };
}

function repository(...names: string[]) {
  const skills = names.map(name => ({ name, path: `${name}/SKILL.md`, files: [{ path: "SKILL.md", kind: "skill", content: markdown }] }));
  return { repositoryId: "42", repositoryUrl: managed, fullName: "example/skills",
    trackingRef: "main", defaultBranch: "main", commitSha: "a".repeat(40), candidates: skills, warnings: [], skills };
}

beforeEach(() => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
  vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
  vi.stubEnv("PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", "false");
  vi.spyOn(timing, "measureRunPhase").mockResolvedValue(undefined);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(markdown)));
  audit.mockResolvedValue({ publication: {} });
  reader.mockReturnValue(read);
  read.mockImplementation(async (apiPath: string) => {
    if (apiPath.endsWith("/commits/main")) return { sha: "a".repeat(40) };
    throw Object.assign(new Error("Unknown ref"), { details: { status: 404 } });
  });
  scan.mockResolvedValue(repository("unrelated"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it.each(["tree", "blob"])("denies the canonical git source before opening a reader for a %s Markdown URL", async kind => {
  const { state, post } = fixture(true);
  state.denyRepository = "skills.import";
  const response = await post(`https://github.com/EXAMPLE/Skills.GIT/${kind}/main/unrelated/SKILL.md`);
  expect(response.status).toBe(403);
  expect(response.body.details).toMatchObject({ code: "skill_policy_denied" });
  expect(reader).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(scan).not.toHaveBeenCalled();
  expect(state.commits).toBe(0);
});

it("stops ref fallback when the repository policy changes during a missing-ref lookup", async () => {
  const { state, post } = fixture(true);
  read.mockImplementationOnce(async () => {
    state.denyRepository = "skills.import";
    throw Object.assign(new Error("Unknown ref"), { details: { status: 404 } });
  });
  expect((await post(`${managed}/blob/main/unrelated/SKILL.md`)).status).toBe(403);
  expect(read).toHaveBeenCalledOnce();
  expect(scan).not.toHaveBeenCalled();
});

it.each(["expired", "rejoined", "project", "connection"])(
  "stops before retrying a saved GitHub reader after a missing ref (%s)", async change => {
    const connectionId = randomUUID();
    const { state, post, statements } = fixture(true, connectionId);
    read.mockImplementationOnce(async () => {
      if (change === "expired") state.live = false;
      if (change === "rejoined") state.generation = "rejoined";
      if (change === "project") state.loseProject = true;
      if (change === "connection") state.connectionId = null;
      throw Object.assign(new Error("Unknown ref"), { details: { status: 404 } });
    });
    const response = await post(`${managed}/tree/main/unrelated`);
    expect(response.status).toBe(change === "project" || change === "connection" ? 404 : 403);
    expect(reader.mock.calls[0]?.[3]).toBe(connectionId);
    expect(read).toHaveBeenCalledOnce();
    expect(scan).not.toHaveBeenCalled();
    expect(statements.some(query => query.startsWith('update "company_skill_sources"'))).toBe(false);
  },
);

it("stops the native reader before a second grant when membership changes during a missing-ref lookup", async () => {
  const native = await vi.importActual<typeof import("../services/skill-source-github-access.js")>("../services/skill-source-github-access.js");
  reader.mockImplementationOnce(native.skillSourceGitHubReader);
  githubReadGrantIds.mockResolvedValue([randomUUID(), randomUUID()]);
  const { state, post } = fixture(true, randomUUID());
  const fetch = vi.fn(async () => {
    state.generation = "rejoined";
    return new Response("", { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  expect((await post(`${managed}/tree/main/unrelated`)).status).toBe(403);
  expect(fetch).toHaveBeenCalledOnce();
  expect(scan).not.toHaveBeenCalled();
  expect(state.commits).toBe(0);
});

it("does not start a repository rescan after losing the resolved project", async () => {
  const { state, post } = fixture(true);
  scan.mockImplementationOnce(async () => { state.loseProject = true; return repository("unrelated"); });
  expect((await post(managed)).status).toBe(404);
  expect(scan).toHaveBeenCalledOnce();
  expect(state.commits).toBe(0);
});

it("rechecks the default branch project before opening the scanner snapshot", async () => {
  const { state, post } = fixture(true);
  const openSnapshot = vi.fn();
  reader.mockReturnValueOnce(Object.assign(async () => {
    state.loseProject = true;
    return { full_name: "example/skills", default_branch: "main" };
  }, { openSnapshot }));
  scan.mockImplementationOnce(async (_input, provider) => {
    await provider("/repos/example/skills");
    await provider.openSnapshot({ repositoryUrl: managed, ref: "main" });
    return repository("unrelated");
  });
  expect((await post(managed)).status).toBe(404);
  expect(openSnapshot).not.toHaveBeenCalled();
  expect(state.commits).toBe(0);
});

it("does not acquire the lease with a different grant after scanning", async () => {
  const connectionId = randomUUID();
  const { post, statements } = fixture(true, connectionId);
  reader.mockReturnValueOnce(Object.assign(vi.fn(), { connectionId, grantId: randomUUID() }));
  githubReadGrantIds.mockResolvedValue([randomUUID()]);
  expect((await post(managed)).status).toBe(403);
  expect(githubReadGrantIds).toHaveBeenCalledWith(companyId, connectionId, "member");
  expect(statements.some(query => query.startsWith('update "company_skill_sources"'))).toBe(false);
});

it("keeps ordinary GitHub ref resolution and refresh independent of manual session locks", async () => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
  const { state, post } = fixture(true);
  state.live = false;
  const response = await post("https://github.com/EXAMPLE/Skills.GIT/blob/main/unrelated/SKILL.md");
  expect(response.status).toBe(201);
  expect(read.mock.calls.map(([url]) => url)).toEqual([
    "/repos/example/skills/commits/main%2Funrelated%2FSKILL.md",
    "/repos/example/skills/commits/main%2Funrelated",
    "/repos/example/skills/commits/main",
  ]);
  expect(audit).toHaveBeenCalledOnce();
});

it("stops a new source before package staging if the member rejoined during the scan", async () => {
  vi.stubEnv("PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", "true");
  const manifest = vi.spyOn(packageFiles, "skillPackageManifest").mockImplementation(() => {
    throw new Error("Unexpected package preparation");
  });
  const { state, post } = fixture();
  scan.mockImplementationOnce(async () => { state.generation = "rejoined"; return repository("unrelated"); });
  expect((await post(managed)).status).toBe(403);
  expect(manifest).not.toHaveBeenCalled();
  expect(state.commits).toBe(0);
});

it.each(["expired", "rejoined", "skills.import", "skills.edit"])(
  "leaves the existing source untouched when access changes during the scan (%s)", async change => {
    const { state, post, statements } = fixture(true);
    scan.mockImplementationOnce(async () => {
      if (change === "expired") state.live = false;
      else if (change === "rejoined") state.generation = "rejoined";
      else { state.denyRepository = change; state.denyInTx = true; }
      return repository("unrelated");
    });
    const response = await post(`${managed}/blob/main/unrelated/SKILL.md`);
    expect(response.status).toBe(403);
    expect(statements.some(query => query.startsWith('update "company_skill_sources"'))).toBe(false);
    expect(state.commits).toBe(0);
    expect(audit).not.toHaveBeenCalled();
  },
);

it("rolls back the lease and attempt timestamp if the session expires while acquiring the lease", async () => {
  const { state, post, statements } = fixture(true);
  state.expireOnLease = true;
  expect((await post(managed)).status).toBe(403);
  expect(statements.some(query => query.startsWith('update "company_skill_sources"') && query.includes("last_attempt_at"))).toBe(true);
  expect(state.commits).toBe(0);
  expect(audit).not.toHaveBeenCalled();
});

it("does not reuse a project grant pinned only in the lease transaction", async () => {
  const { state, post } = fixture(true);
  state.missGrantAfterLease = true;
  expect((await post(managed)).status).toBe(404);
  expect(state.commits).toBe(2); // Lease and cleanup only.
  expect(audit).not.toHaveBeenCalled();
});

it("denies the resolved key even when the source and supplied name were allowed", async () => {
  const { state, post } = fixture();
  state.deniedKey = key;
  const response = await post(direct);
  expect(response.status).toBe(403);
  expect(response.body.details).toMatchObject({ code: "skill_policy_denied" });
  expect(JSON.stringify(response.body)).not.toContain(key);
  expect(state.commits).toBe(0);
  expect(audit).not.toHaveBeenCalled();
});

it.each([direct, managed])("rolls back %s if the session expires during publication", async source => {
  const { state, post } = fixture();
  audit.mockImplementationOnce(async () => { state.live = false; return { publication: {} }; });
  expect((await post(source)).status).toBe(403);
  expect(audit).toHaveBeenCalledOnce();
  expect(state.commits).toBe(0);
  expect(broadcast).not.toHaveBeenCalled();
});

it("rejects a revoke/rejoin while preparing the source", async () => {
  const { state, post } = fixture();
  vi.stubGlobal("fetch", async () => { state.generation = "rejoined"; return new Response(markdown); });
  expect((await post(direct)).status).toBe(403);
  expect(state.commits).toBe(0);
});

it("commits an allowed import with a redacted audit and no company broadcast", async () => {
  const { state, post, statements } = fixture();
  state.allowSource = true;
  const response = await post(direct);
  expect(response.status).toBe(201);
  expect(response.body.imported[0].key).toBe(key);
  expect(state.commits).toBe(1);
  expect(statements.some(query => query.includes('from "company_skill_policies"') && query.endsWith("for share"))).toBe(true);
  expect(audit.mock.calls[0]?.[1].details).toEqual({ importedCount: 1, warningCount: 0 });
  expect(broadcast).not.toHaveBeenCalled();
});

it("preserves ordinary native imports without a manual member session", async () => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
  const { state, post } = fixture();
  state.live = false;
  expect((await post(direct)).status).toBe(201);
  expect(broadcast).toHaveBeenCalledOnce();
});

it.each([direct, managed])("rechecks the stored key for %s against the policy in the publication transaction", async source => {
  const { state, post, statements } = fixture(true);
  state.deniedKey = key;
  state.denyInTx = true;
  const response = await post(source);
  expect(response.status).toBe(403);
  expect(response.body.details).toMatchObject({ code: "skill_policy_denied" });
  expect(statements.some(query => query.startsWith('update "company_skills"'))).toBe(false);
  expect(audit).not.toHaveBeenCalled();
});

it.each([direct, managed])("fails closed when the project grant is lost before publishing %s", async source => {
  const { state, post, statements } = fixture(true);
  state.revokeProject = true;
  const response = await post(source);
  expect(response.status).toBe(404);
  expect(JSON.stringify(response.body)).not.toContain(key);
  expect(statements.some(query => query.includes('from "project_access_members"') && query.includes("for share"))).toBe(true);
  expect(statements.some(query => query.startsWith('update "company_skill_sources"'))).toBe(false);
  expect(state.commits).toBe(0);
  expect(audit).not.toHaveBeenCalled();
});

it.each([direct, managed])("retains the project boundary for an authorized %s reimport", async source => {
  const { post, sourceId } = fixture(true);
  const response = await post(source);
  expect(response.status).toBe(201);
  expect(response.body.imported[0]).toMatchObject({ key, accessSourceId: sourceId });
  expect(audit).toHaveBeenCalledOnce();
  expect(broadcast).not.toHaveBeenCalled();
});

it.each([
  { entry: "retained", afterLease: false },
  { entry: "retained", afterLease: true },
  { entry: "removed", afterLease: false },
  { entry: "error", afterLease: false },
  { entry: "excluded", afterLease: false },
  { entry: "excluded", afterLease: true },
])("checks the $entry skill before lease and staging (revoked after lease $afterLease)", async ({ entry, afterLease }) => {
  vi.stubEnv("PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", entry === "removed" ? "false" : "true");
  const manifest = vi.spyOn(packageFiles, "skillPackageManifest").mockImplementation(() => {
    throw new Error("Unexpected package preparation");
  });
  const { post, state, statements } = fixture(true);
  const result = entry === "removed" ? repository("first") : repository("first", "unrelated");
  if (entry === "error") Object.assign(result.skills[1]!, { error: "Invalid skill" });
  if (entry === "excluded") state.selection = "excluded";
  scan.mockResolvedValue(result);
  state.deniedAction = entry === "retained" ? "skills.import" : "skills.edit";
  if (afterLease) state.denyAfterLease = true;
  else state.deniedKey = key;
  const response = await post(`${managed}/tree/main/first`);
  expect(response.status).toBe(403);
  expect(response.body.details).toMatchObject({ code: "skill_policy_denied" });
  expect(statements.some(query => query.startsWith('update "company_skill_sources"') && query.includes("last_attempt_at"))).toBe(afterLease);
  expect(manifest).not.toHaveBeenCalled();
  expect(state.commits).toBe(afterLease ? 2 : 0);
  expect(audit).not.toHaveBeenCalled();
});

it.each([
  { selection: "selected", linked: true, deniedAction: "skills.edit" },
  { selection: "excluded", linked: true, deniedAction: "skills.import" },
  { selection: "excluded", linked: false, deniedAction: "skills.edit" },
])("allows a $selection entry (linked $linked) when only $deniedAction on its key is denied", async ({ selection, linked, deniedAction }) => {
  const { post, state } = fixture(true);
  state.deniedAction = deniedAction;
  state.deniedKey = key;
  state.linked = linked;
  state.selection = selection;
  scan.mockResolvedValue(repository("first", "unrelated"));
  expect((await post(`${managed}/tree/main/first`)).status).toBe(201);
  expect(audit).toHaveBeenCalledOnce();
});

it("rolls back an earlier GitHub skill and version on a later key denial", async () => {
  const { post, state, statements } = fixture(true);
  scan.mockResolvedValue(repository("first", "unrelated"));
  state.denyAfterVersion = true;
  const response = await post(managed);
  expect(response.status).toBe(403);
  expect(statements.some(query => query.startsWith('insert into "company_skill_versions"'))).toBe(true);
  expect(state.commits).toBe(2); // Native lease acquisition and release only.
  expect(audit).not.toHaveBeenCalled();
});

it("rechecks the workspace binding before a linked-local write", async () => {
  const { post, projectId, statements } = fixture(true);
  const root = path.resolve("workspace");
  vi.stubEnv("PAPERCLIP_HOME", path.resolve("test-home"));
  listProjects.mockResolvedValue([{ id: projectId, codebase: {}, workspaces: [{ id: randomUUID(), cwd: root }] }]);
  vi.spyOn(fs, "realpath").mockImplementation(async file => String(file));
  vi.spyOn(fs, "stat").mockResolvedValue({ isFile: () => true, isDirectory: () => false } as Awaited<ReturnType<typeof fs.stat>>);
  vi.spyOn(fs, "readFile").mockResolvedValue(markdown);
  const response = await post(path.join(root, "SKILL.md"));
  expect(response.status).toBe(404);
  expect(statements.some(query => query.includes('from "project_workspaces"') && query.includes("for share"))).toBe(true);
  expect(audit).not.toHaveBeenCalled();
});
