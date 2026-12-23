import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { folderService } from "../services/folders.js";

vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({
    decideReads: async (_actor: unknown, resources: { projectId: string }[]) =>
      resources.map(({ projectId }) => ({ allowed: projectId === allowedProject || projectId === secondProject })),
  }),
}));

const companyId = "company";
const actor = { type: "board", source: "session", userId: "member", sessionId: "session" } as const;
const allowedProject = "11111111-1111-4111-8111-111111111111";
const deniedProject = "22222222-2222-4222-8222-222222222222";
const secondProject = "33333333-3333-4333-8333-333333333333";
function folder(id: string, parent: string | null = null, key: string | null = null) {
  return [id, companyId, "skill", parent, id, id, key, null, 0, new Date(0), new Date(0)];
}

const tree = [
  folder("company"), folder("child", "company"), folder("my", null, "my"),
  folder("mine", "my", "my:member"), folder("personal", "mine"),
  folder("other", "my", "my:other"), folder("hidden", "other"),
  folder("projects", null, "projects"), folder("first", "projects", "project:" + allowedProject),
  folder("nested", "first"), folder("second", "projects", "project:" + secondProject),
  folder("blocked", "projects", "project:" + deniedProject), folder("bundled", null, "bundled"),
];

type Placement = { folderId: string | null; sharingScope: string; accessSourceId?: string | null };
function harness(rows = [folder("root")], visible = false, skill?: Placement, revokeOn?: string) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  let session = true;
  const proxy = drizzle(async (sql, params) => {
    statements.push({ sql, params });
    if (revokeOn && sql.includes(revokeOn)) session = false;
    if (sql.includes('from "company_skill_sources"')) {
      const sources = [["allowed", "projects"], ["denied", "projects"], ["both", "projects"], ["general", "company"]];
      return { rows: params.length > 1 ? sources.filter(([id]) => id === params[1]) : sources };
    }
    if (sql.includes('from "project_skill_sources"')) {
      const links = [["allowed", allowedProject], ["denied", deniedProject], ["both", allowedProject], ["both", secondProject]];
      return { rows: params.length > 1 ? links.filter(([id]) => id === params[1]) : links };
    }
    if (sql.startsWith('select "id" from "user"')) return { rows: session ? [["member"]] : [] };
    if (sql.includes('from "folders"')) {
      if (sql.startsWith('select "id" from') && sql.includes('"parent_id"')) return { rows: [] };
      if (sql.includes('"folders"."system_key" =')) return { rows: rows.filter(row => row[6] === params[2]) };
      return { rows: sql.includes('"folders"."id" =') ? rows.filter(row => row[0] === params[1]) : rows };
    }
    if (sql.includes('from "company_skills"')) {
      if (sql.includes("group by")) return { rows: [["root", 2], [null, 1]] };
      if (sql.includes('"folder_id" =')) return { rows: sql.includes("is not true") && !visible ? [[1]] : [] };
      return { rows: visible ? [["skill", skill?.folderId ?? null, skill?.sharingScope ?? "company", skill?.accessSourceId ?? null]] : [] };
    }
    if (sql.startsWith('update "company_skills"') && skill) return { rows: [["skill", params[0]]] };
    if (sql.startsWith('insert into "folders"')) {
      const inserted = folder("new", "mine");
      rows.push(inserted);
      return { rows: [inserted] };
    }
    return { rows: [] };
  });
  const db = Object.assign(proxy, { transaction: (run: (tx: typeof proxy) => unknown) => run(proxy) }) as unknown as Db;
  return { service: folderService(db, { ...actor, companyIds: [companyId] }), statements };
}

function expectScoped(statement: { sql: string; params: unknown[] }) {
  expect(statement.sql).toContain('"company_id"');
  expect(statement.sql).toContain('"sharing_scope"');
  expect(statement.sql).toContain('"access_source_id"');
  expect(statement.params).toEqual(expect.arrayContaining([companyId, "allowed", "member", "session", "private"]));
  expect(statement.params).not.toContain("denied");
}

describe("skill folder access", () => {
  beforeEach(() => { vi.stubEnv("BPROJECT_MANUAL_ONLY", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("filters personal and project trees and scopes counts before aggregation", async () => {
    const { service, statements } = harness([
      folder("root"), folder("mine", null, "my:member"), folder("other", null, "my:other"),
      folder("nested", "other"), folder("allowed", null, "project:" + allowedProject),
      folder("restricted", null, "project:" + deniedProject), folder("sub", "restricted"),
    ]);
    const list = await service.list(companyId, "skill");
    expect(list.folders.map(row => row.id)).toEqual(["root", "mine", "allowed"]);
    expect(list).toMatchObject({ allCount: 3, unfiledCount: 1 });
    expect(list.folders[0]?.itemCount).toBe(2);
    expectScoped(statements.find(statement => statement.sql.includes("group by"))!);
    expect(await service.getFolder(companyId, "nested")).toBeNull();
    await expect(service.validateSkillFolder(companyId, "restricted")).rejects.toMatchObject({ status: 404 });
    await expect(service.descendantIds(companyId, "skill", "other")).rejects.toMatchObject({ status: 404 });
    await expect(service.ensureProjectFolder(companyId, deniedProject, "denied")).rejects.toMatchObject({ status: 404 });
    await expect(service.ensureMyFolder(companyId, "other", null)).rejects.toMatchObject({ status: 403 });
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: "sub" }))
      .rejects.toMatchObject({ status: 404, message: "Folder not found" });
  });

  it.each([true, false])("guards both the lookup and a move losing visibility (initially visible %s)", async visible => {
    const { service, statements } = harness([], visible);
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: null }))
      .rejects.toMatchObject({ status: 404, message: "Skill not found" });
    const access = statements.filter(({ sql }) => sql.includes('from "company_skills"') || sql.startsWith('update "company_skills"'));
    expect(access).toHaveLength(visible ? 2 : 1);
    access.forEach(expectScoped);
  });

  it("locks and rejects an opaque leaf before delete can detach hidden skills", async () => {
    const { service, statements } = harness();
    await expect(service.deleteFolder(companyId, "root")).rejects.toMatchObject({ status: 404, message: "Folder not found" });
    const locks = statements.filter(({ sql }) => sql.includes("for update"));
    expect(locks[0]?.sql).toContain('from "folders"');
    expect(locks[1]?.sql).toContain('from "company_skills"');
    const guard = statements.find(statement => statement.sql.includes("is not true"))!;
    expect(statements.indexOf(guard)).toBeGreaterThan(statements.indexOf(locks[1]!));
    expectScoped(guard);
    expect(statements.some(({ sql }) => /^(update|delete)/.test(sql))).toBe(false);
  });

  it("keeps visible same-domain trees manageable without enumerating inaccessible skills", async () => {
    const { service, statements } = harness([...tree, folder("sibling")]);
    await expect(service.update(companyId, "company", { name: "new" })).resolves.toMatchObject({ id: "company" });
    await expect(service.moveFolder(companyId, "company", { parentId: "sibling", position: 1 }))
      .resolves.toMatchObject({ id: "company" });
    expect(statements.filter(({ sql }) => sql.includes("pg_advisory_xact_lock"))).toHaveLength(2);
    expect(statements.some(({ sql }) => sql.includes('"company_skills"'))).toBe(false);
  });

  it.each([
    ["company", "mine"], ["child", "nested"], ["personal", null], ["personal", "first"],
    ["nested", "company"], ["nested", "second"],
  ] as const)("rejects folder move %s to %s across domains", async (id, parentId) => {
    const { service, statements } = harness(tree, true);
    await expect(service.moveFolder(companyId, id, { parentId, position: 0 })).rejects.toMatchObject({ status: 403 });
    expect(statements.some(({ sql }) => sql.startsWith("update"))).toBe(false);
  });

  it("hides malformed branches without breaking the remaining tree or activity visibility", async () => {
    const { service } = harness([...tree, folder("orphan", "missing"), folder("loop", "loop"),
      folder("wrong", "my"), folder("mixed", "mine", "project:" + allowedProject)]);
    expect(await service.readableSkillFolderIds(companyId)).toEqual([
      "company", "child", "my", "mine", "personal", "projects", "first", "nested", "second", "bundled",
    ]);
  });

  it.each([
    ["company", null, "mine"], ["company", null, "personal"], ["company", null, "my"],
    ["company", null, "projects"], ["company", null, "nested"], ["company", "general", "first"],
    ["private", null, "child"], ["private", null, "nested"], ["company", "allowed", "company"],
    ["company", "allowed", "second"], ["company", "allowed", "personal"], ["company", null, "bundled"],
    ["company", "missing", "company"], ["company", "missing", "first"],
  ] as const)("rejects %s source %s in %s at creation and move", async (sharingScope, accessSourceId, folderId) => {
    const skill = { sharingScope, accessSourceId, folderId: null };
    const { service, statements } = harness(tree, true, skill);
    await expect(service.validateSkillFolder(companyId, folderId, skill)).rejects.toMatchObject({ status: 403 });
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId })).rejects.toMatchObject({ status: 403 });
    expect(statements.some(({ sql }) => sql.startsWith("update"))).toBe(false);
  });

  it.each([
    ["company", null, "child"], ["company", "general", "company"],
    ["private", null, "personal"], ["private", "allowed", "mine"], ["company", "allowed", "nested"],
  ] as const)("files %s source %s in %s after the advisory and skill locks", async (sharingScope, accessSourceId, folderId) => {
    const { service, statements } = harness(tree, true, { sharingScope, accessSourceId, folderId: null });
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId })).resolves.toMatchObject({ folderId });
    const lock = statements.findIndex(({ sql }) => sql.includes("for update"));
    expect(statements[0]?.sql).toContain("pg_advisory_xact_lock");
    expect(lock).toBeGreaterThan(0);
    expectScoped(statements[lock]!);
    expectScoped(statements.at(-1)!);
  });

  it("blocks even a multi-project source from moving directly between projects", async () => {
    const { service } = harness(tree, true, { sharingScope: "company", accessSourceId: "both", folderId: "nested" });
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: "second" }))
      .rejects.toMatchObject({ status: 403 });
  });

  it.each(["hidden", "blocked", "child"])("allows a visible skill to leave a legacy folder %s without disclosing it", async folderId => {
    const { service, statements } = harness(tree, true, { sharingScope: "private", folderId });
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: null }))
      .resolves.toEqual({ kind: "skill", itemId: "skill", folderId: null });
    expectScoped(statements.at(-1)!);
  });

  it("does not refile directly from another person's folder or detach a bundled skill", async () => {
    const hidden = harness(tree, true, { sharingScope: "private", folderId: "hidden" });
    const bundled = harness(tree, true, { sharingScope: "company", folderId: "bundled" });
    await expect(hidden.service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: "personal" }))
      .rejects.toMatchObject({ status: 404 });
    await expect(bundled.service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: null }))
      .rejects.toMatchObject({ status: 403 });
    expect([...hidden.statements, ...bundled.statements].some(({ sql }) => sql.startsWith("update"))).toBe(false);
  });

  it("rechecks the personal target after waiting for the skill lock", async () => {
    const { service, statements } = harness(tree, true, { sharingScope: "private", folderId: null }, "for update");
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: "personal" }))
      .rejects.toMatchObject({ status: 404 });
    expect(statements.some(({ sql }) => sql.startsWith("update"))).toBe(false);
  });

  it.each(["create", "update", "move"])("aborts when a personal folder becomes unreadable after %s", async operation => {
    const { service, statements } = harness([...tree], true, undefined, operation === "create" ? 'insert into "folders"' : 'update "folders"');
    const result = operation === "create" ? service.create(companyId, { kind: "skill", name: "new", parentId: "mine" })
      : operation === "update" ? service.update(companyId, "personal", { position: 1 })
      : service.moveFolder(companyId, "personal", { position: 1 });
    await expect(result).rejects.toMatchObject({ status: 404 });
    expect(statements.some(({ sql }) => /^(update|insert)/.test(sql))).toBe(true);
  });

  it("deletes a visible leaf and never prunes based on a partial inventory", async () => {
    const { service, statements } = harness([folder("root")], true);
    await expect(service.deleteFolder(companyId, "root")).resolves.toMatchObject({ id: "root" });
    expect(statements.some(({ sql }) => sql.startsWith('delete from "folders"'))).toBe(true);
    statements.length = 0;
    await service.pruneEmptyBundledCategories(companyId, []);
    expect(statements).toEqual([]);
  });

  it("preserves native folder enumeration outside manual mode", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    const { service } = harness([folder("root"), folder("other", null, "my:other")]);
    expect((await service.list(companyId, "skill")).folders.map(row => row.id)).toEqual(["root", "other"]);
  });

  it("preserves native cross-domain moves outside manual mode", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    const { service } = harness(tree, true, { sharingScope: "company", folderId: "child" });
    await expect(service.moveFolder(companyId, "child", { parentId: "mine", position: 0 }))
      .resolves.toMatchObject({ id: "child" });
    await expect(service.moveItem(companyId, { kind: "skill", itemId: "skill", folderId: "hidden" }))
      .resolves.toMatchObject({ folderId: "hidden" });
  });
});
