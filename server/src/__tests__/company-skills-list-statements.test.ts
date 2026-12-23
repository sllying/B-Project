import { randomUUID } from "node:crypto";
import request from "supertest";
import { and, eq, getTableColumns, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { expect, it, vi } from "vitest";
import {
  activityLog, agents, authSessions, authUsers, companyMemberships, companySkills, companySkillTestRuns,
  companySkillVersions, folders, type Db,
} from "@paperclipai/db";
import { notFound } from "../errors.js";
import { companySkillRoutes } from "../routes/company-skills.js";
import { companySkillService } from "../services/company-skills.js";
import { executeSkillLibraryTool, SkillLibraryReadCache } from "../services/native-runtime/native-skill-library-tools.js";
import { folderService } from "../services/folders.js";
import { withSkillActor } from "../services/skill-access.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { describeEmbeddedPostgres, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

it("checks access again after waiting for the skill lock, before touching child rows", async () => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
  try {
    const companyId = randomUUID();
    const skillId = randomUUID();
    const actor = { type: "user" as const, userId: randomUUID() };
    let locked = false;
    const tx = {
      select: () => ({ from: (table: unknown) => {
        expect(table).toBe(companySkills);
        return { where: () => Object.assign(Promise.resolve(locked ? [] : [{ id: skillId }]), {
          for: async (mode: string) => {
            expect(mode).toBe("update");
            // Simulate withdrawal while the operation waited for the lock.
            locked = true;
            return [{ id: skillId }];
          },
        }) };
      } }),
    };
    const db = { transaction: (work: (transaction: typeof tx) => unknown) => work(tx) } as unknown as Db;
    const service = companySkillService(db);
    const unexpectedMutation = async () => { throw new Error("Unauthorized harness mutation"); };
    for (const operation of [
      () => service.listComments(companyId, skillId),
      () => service.createComment(companyId, skillId, { body: "note" }, actor),
      () => service.updateComment(companyId, skillId, randomUUID(), { body: "edit" }, actor),
      () => service.deleteComment(companyId, skillId, randomUUID(), actor),
      () => service.listTestInputs(companyId, skillId),
      () => service.createTestInput(companyId, skillId, { name: "test", content: "input" }, actor),
      () => service.updateTestInput(companyId, skillId, randomUUID(), { name: "edit" }),
      () => service.deleteTestInput(companyId, skillId, randomUUID()),
      () => service.starSkill(companyId, skillId, actor),
      () => service.unstarSkill(companyId, skillId, actor),
      () => service.listTestRuns(companyId, skillId),
      () => service.getTestRunDetail(companyId, skillId, randomUUID()),
      () => service.cancelTestRun(companyId, skillId, randomUUID(), { cancelHarnessIssue: unexpectedMutation }),
      () => service.deleteTestRun(companyId, skillId, randomUUID(), { hideHarnessIssue: unexpectedMutation }),
    ]) {
      locked = false;
      await expect(operation()).rejects.toMatchObject({ status: 404 });
      expect(locked).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["complete", "running"])("skips an inaccessible skill test on the %s issue hook", async hook => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
  try {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const skillId = randomUUID();
    const actor = {
      type: "board" as const, source: "session" as const, userId: randomUUID(), sessionId: randomUUID(), companyIds: [companyId],
    };
    const invoke = (service: ReturnType<typeof companySkillService>) => hook === "complete"
      ? service.completeTestRunForIssue({ companyId, issueId, outcome: "succeeded" })
      : service.markTestRunRunning(companyId, issueId);
    // Hide the parent at lock acquisition, after waiting, or after the write.
    for (const deniedAt of [1, 2, 3, null]) {
      let checks = 0;
      let writes = 0;
      let committed = false;
      const run: Record<string, unknown> = { id: randomUUID(), companyId, issueId, skillId, status: "queued" };
      const row = () => Object.keys(getTableColumns(companySkillTestRuns)).map(key => run[key] ?? null);
      const proxy = drizzle(async (sql, params) => {
        if (sql.startsWith('select "skill_id" from "company_skill_test_runs"')) {
          expect(params).toEqual([companyId, issueId]);
          return { rows: [[skillId]] };
        }
        if (sql.includes('from "company_skill_sources"')) return { rows: [["restricted", "projects"]] };
        if (sql.includes('from "project_skill_sources"')) return { rows: [] };
        if (sql.includes('from "company_skills"')) {
          checks++;
          expect(sql.endsWith("for update")).toBe(checks === 1);
          expect(sql).toContain('"access_source_id"');
          expect(params).toEqual(expect.arrayContaining([companyId, skillId, "company"]));
          expect(params).not.toContain("private");
          expect(params).not.toContain("restricted");
          return { rows: checks === deniedAt ? [] : [[skillId]] };
        }
        expect(checks).toBe(2);
        if (sql.includes('from "company_skill_test_runs"')) {
          expect(params).toContain(skillId);
          return { rows: [row()] };
        }
        if (sql.startsWith('update "company_skill_test_runs"')) {
          if (hook === "running") expect(params).toContain(skillId);
          writes++;
          run.status = params[0];
          return { rows: [row()] };
        }
        if (sql.includes('from "issue_documents"') || sql.includes('from "cost_events"')) return { rows: [] };
        throw new Error(`Unexpected query: ${sql}`);
      });
      const db = Object.assign(proxy, { transaction: async (work: (tx: typeof proxy) => Promise<unknown>) => {
        const result = await work(proxy);
        committed = true;
        return result;
      } }) as unknown as Db;
      const service = companySkillService(db);
      const result = await withSkillActor(actor, () => invoke(service));
      expect(checks).toBe(deniedAt ?? 3);
      expect(writes).toBe(deniedAt === 1 || deniedAt === 2 ? 0 : 1);
      expect(committed).toBe(deniedAt === null);
      if (deniedAt) expect(result).toBeNull();
      else expect(result).toMatchObject({ skillId, status: hook === "complete" ? "succeeded" : "running" });
    }
    // Missing or cross-company identities should not even probe for a test.
    const noAccess = companySkillService({} as Db);
    await expect(invoke(noAccess)).resolves.toBeNull();
    await expect(withSkillActor({ ...actor, sessionId: null }, () => invoke(noAccess))).resolves.toBeNull();
    await expect(withSkillActor({ ...actor, companyIds: [] }, () => invoke(noAccess))).resolves.toBeNull();
    await expect(withSkillActor({ type: "none" }, () => invoke(noAccess))).resolves.toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("propagates unrelated failures and keeps native issue hooks independent of skill context", async () => {
  const failure = notFound("Skill not found");
  const actor = {
    type: "board" as const, source: "session" as const, userId: randomUUID(), sessionId: randomUUID(), companyIds: ["company"],
  };
  const input = { companyId: "company", issueId: "issue", outcome: "succeeded" as const };
  const statements: string[] = [];
  const proxy = drizzle(async sql => {
    statements.push(sql);
    return { rows: sql.startsWith('select "skill_id"') ? [["skill"]] : [] };
  });
  const db = Object.assign(proxy, {
    transaction: async () => { throw failure; },
  }) as unknown as Db;
  try {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    const service = companySkillService(db, { actor });
    await expect(service.markTestRunRunning("company", "issue")).rejects.toBe(failure);
    await expect(service.completeTestRunForIssue(input)).rejects.toBe(failure);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    statements.length = 0;
    await expect(companySkillService(db).markTestRunRunning("company", "issue")).resolves.toBeNull();
    await expect(companySkillService(db).completeTestRunForIssue(input)).resolves.toBeNull();
    expect(statements).toEqual([
      expect.stringMatching(/^update "company_skill_test_runs"/),
      expect.stringContaining('from "company_skill_test_runs"'),
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

describeEmbeddedPostgres("GET /api/companies/:companyId/skills statements per request", () => {
  const ctx = useEmbeddedPostgres("company-skills-list-statements-");

  it("keeps an authored private version in its creator's active session and out of shared consumers", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    const cache = new SkillLibraryReadCache();
    try {
      const { db } = ctx;
      const { companyId, actor, userId } = await seedCompanyWithBoardAccess(db, "Private skills");
      const library = `/api/companies/${companyId}/skills`;
      const other = randomUUID();
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: other,
        membershipRole: "owner", status: "active" });
      async function member(id: string) {
        const now = new Date();
        await db.insert(authUsers).values({ id, name: id, email: `${id}@example.invalid`, createdAt: now, updatedAt: now });
        const sessionId = randomUUID();
        await db.insert(authSessions).values({ id: sessionId, userId: id, token: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000), createdAt: now, updatedAt: now });
        return { ...actor, source: "session" as const, userId: id, sessionId };
      }
      const creator = await member(userId);
      const editor = await member(other);
      const app = routeApp(db, creator, database => companySkillRoutes(database));
      const peer = routeApp(db, editor, database => companySkillRoutes(database));
      const owner = companySkillService(db, { actor: creator });
      const folderSvc = folderService(db, creator);
      const personal = await folderSvc.ensureMyFolder(companyId, userId, "Personal");
      const team = await folderSvc.create(companyId, { kind: "skill", name: "Team" });
      await request(app).post(library).send({ name: "Team in personal", folderId: personal.id }).expect(403);
      await request(app).post(library).send({ name: "Private in team", sharingScope: "private", folderId: team.id }).expect(403);
      const input = { name: "Restricted guide", sharingScope: "private", folderId: personal.id, idempotencyKey: randomUUID() };
      const { body: skill } = await request(app).post(library).send(input).expect(201);
      const url = `${library}/${skill.id}`;
      await request(app).post(library).send(input).expect(200);
      await request(app).patch(`${url}/files`).send({ path: "SKILL.md", content: "# Revised",
        expectedVersionId: skill.currentVersionId }).expect(200);
      expect((await request(app).get(url).expect(200)).body.markdown).toBe("# Revised");
      const { body: comment } = await request(app).post(`${url}/comments`).send({ body: "Note" }).expect(201);
      await request(peer).get(url).expect(404);
      await request(peer).get(`${url}/versions/${skill.currentVersionId}`).expect(404);
      await request(peer).post(`${url}/fork`).send({}).expect(404);
      await request(peer).delete(`${url}/comments/${comment.id}`).expect(404);
      expect((await request(peer).get(library).expect(200)).body).not.toContainEqual(expect.objectContaining({ id: skill.id }));
      await request(app).patch(url).send({ sharingScope: "company" }).expect(403);
      await request(app).post(`${url}/fork`).send({ sharingScope: "company" }).expect(403);
      const { body: fork } = await request(app).post(`${url}/fork`).send({}).expect(201);
      expect(fork.skill.sharingScope).toBe("private");
      expect(await owner.listFull(companyId)).not.toContainEqual(expect.objectContaining({ id: skill.id }));
      expect(await owner.readSharedFile(companyId, skill.id, "SKILL.md", skill.currentVersionId)).toBeNull();
      const tool = { db, companyId, cache, authorize: async () => creator };
      expect(await executeSkillLibraryTool({ ...tool, tool: "search_skills", arguments: { query: input.name } }))
        .toMatchObject({ skills: [] });
      expect(await executeSkillLibraryTool({ ...tool, tool: "load_skill", arguments: { skill: skill.id } }))
        .toMatchObject({ code: "runner_skill_not_found" });
      for (const viewer of [{ ...creator, sessionId: undefined }, { ...creator, source: "board_key" },
        { ...creator, type: "agent", companyId }, { ...creator, type: "none" },
        { ...creator, sessionId: editor.sessionId }, { ...editor, isInstanceAdmin: true }] as const) {
        expect(await companySkillService(db, { actor: viewer }).getById(companyId, skill.id)).toBeNull();
      }
      await expect(companySkillService(db, { actor: editor }).deleteComment(companyId, skill.id, comment.id,
        { type: "user", userId: other })).rejects.toMatchObject({ status: 404 });
      const key = routeApp(db, { ...actor, source: "board_key" }, database => companySkillRoutes(database));
      await request(key).post(library).send(input).expect(404);
      expect(await companySkillService(db).getById(companyId, skill.id)).toBeNull();

      const { body: shared } = await request(app).post(library).send({ name: "Team guide", folderId: team.id }).expect(201);
      // A legacy company skill may be filed in another member's personal folder.
      await db.update(companySkills).set({ folderId: personal.id })
        .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, shared.id)));
      const reader = companySkillService(db, { actor: editor });
      expect(await owner.getById(companyId, shared.id)).toMatchObject({ folderId: personal.id });
      expect(await reader.getById(companyId, shared.id)).toMatchObject({ folderId: null, folderPath: null });
      expect((await reader.list(companyId)).find(item => item.id === shared.id)).toMatchObject({ folderId: null, folderPath: null });
      expect((await reader.listFull(companyId)).find(item => item.id === shared.id)?.folderId).toBeNull();
      await db.update(companySkills).set({ folderId: team.id })
        .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, shared.id)));
      await db.insert(agents).values({ companyId, name: "Legacy assignment",
        adapterConfig: { paperclipSkillSync: { desiredSkills: [shared.key, skill.key] } } });
      expect((await owner.list(companyId)).find(item => item.id === shared.id)?.attachedAgentCount).toBe(1);
      expect((await owner.list(companyId)).find(item => item.id === skill.id)?.attachedAgentCount).toBe(0);
      const sharedUrl = `${library}/${shared.id}`;
      expect(await owner.readSharedFile(companyId, shared.id, "SKILL.md", shared.currentVersionId)).toBeTruthy();
      await request(peer).patch(`${sharedUrl}/files`).send({ path: "SKILL.md", content: "# Edited",
        expectedVersionId: shared.currentVersionId }).expect(200);
      expect(await owner.readSharedFile(companyId, shared.id, "SKILL.md", shared.currentVersionId)).toBeNull();
      await request(peer).patch(sharedUrl).send({ sharingScope: "private" }).expect(404);
      await expect(owner.listRuntimeSkillEntries(companyId, {
        onlyKeys: new Set<string>([shared.key]), admittedVersionsOnly: true,
        selectVersions: async () => {
          await request(app).patch(sharedUrl).send({ sharingScope: "private" }).expect(200);
          return new Set<string>([shared.key]);
        },
      })).rejects.toMatchObject({ status: 404 });
      expect(await owner.detail(companyId, shared.id)).toMatchObject({ folderId: null, usedByAgents: [], attachedAgentCount: 0 });
      expect(await owner.forkPrecheck(companyId, shared.id)).toMatchObject({ usedByAgents: [], agentUsageCount: 0 });
      await request(peer).get(sharedUrl).expect(404);
      const current = await owner.getById(companyId, shared.id);
      expect(await owner.readSharedFile(companyId, shared.id, "SKILL.md", current!.currentVersionId)).toBeNull();
      await request(app).delete(sharedUrl).expect(200);

      await db.delete(companySkillVersions).where(eq(companySkillVersions.id, skill.currentVersionId));
      await request(app).get(url).expect(404);
      await db.delete(activityLog).where(eq(activityLog.entityId, fork.skill.id));
      await request(app).get(`${library}/${fork.skill.id}`).expect(404);
      const { body: owned } = await request(app).post(library).send({ name: "One more", sharingScope: "private" }).expect(201);
      await db.update(companyMemberships).set({ status: "inactive" }).where(eq(companyMemberships.principalId, userId));
      expect(await owner.getById(companyId, owned.id)).toBeNull();
      await db.update(companyMemberships).set({ status: "active" }).where(eq(companyMemberships.principalId, userId));
      await db.delete(authSessions).where(eq(authSessions.id, creator.sessionId));
      expect(await owner.getById(companyId, owned.id)).toBeNull();
      vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
      expect(await companySkillService(db).getById(companyId, skill.id)).toMatchObject({ id: skill.id });
    } finally {
      cache.close();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  function meter() {
    const { host, port } = (ctx.db.$client as unknown as { options: { host: string[]; port: number[] } }).options;
    return meterDatabaseStatements(ctx.db, `postgres://${host[0]}:${port[0]}/skills`);
  }

  const bundledFolders = (companyId: string) => ctx.db.select().from(folders)
    .where(and(eq(folders.companyId, companyId), like(folders.systemKey, "bundled%")));

  it("lists skills with plain reads once the bundled folders exist", async () => {
    const statements = meter();
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "Skills list");
      const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
      const first = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      expect(first.body.length).toBeGreaterThan(0);
      const foldersAfterFirst = await bundledFolders(company.companyId);

      const before = statements.read();
      statements.startLog();
      const second = await request(app).get(`/api/companies/${company.companyId}/skills`).expect(200);
      const log = statements.stopLog();
      const after = statements.read();

      expect(second.body).toEqual(first.body);
      expect(after.transactions - before.transactions).toBe(0);
      expect(log.filter((entry) => /pg_advisory/.test(entry.sql))).toEqual([]);
      expect(after.statements - before.statements).toBeLessThanOrEqual(48);
      expect(await bundledFolders(company.companyId)).toEqual(foldersAfterFirst);
    } finally {
      statements.uninstall();
    }
  }, 60_000);

  it("creates exactly one folder when two first requests ensure the same category at once", async () => {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Skills race");
    const [left, right] = await Promise.all([
      folderService(ctx.db).ensureBundledCategory(company.companyId, "Race Category"),
      folderService(ctx.db).ensureBundledCategory(company.companyId, "Race Category"),
    ]);
    expect(left.id).toBe(right.id);
    const rows = await bundledFolders(company.companyId);
    expect(rows.filter((row) => row.systemKey === "bundled:race-category")).toHaveLength(1);
    expect(rows.filter((row) => row.systemKey === "bundled")).toHaveLength(1);

    const app = routeApp(ctx.db, company.actor, (db) => companySkillRoutes(db));
    await Promise.all([
      request(app).get(`/api/companies/${company.companyId}/skills`).expect(200),
      request(app).get(`/api/companies/${company.companyId}/skills`).expect(200),
    ]);
    const systemKeys = (await bundledFolders(company.companyId)).map((row) => row.systemKey);
    expect(new Set(systemKeys).size).toBe(systemKeys.length);
  }, 60_000);

  it("still renames a changed category and prunes an empty one under the lock", async () => {
    const statements = meter();
    try {
      const company = await seedCompanyWithBoardAccess(ctx.db, "Skills repair");
      const svc = folderService(ctx.db);
      const locked = async (write: () => Promise<unknown>) => {
        const before = statements.read();
        statements.startLog();
        await write();
        const log = statements.stopLog();
        const lockIndex = log.findIndex((entry) => /pg_advisory_xact_lock/.test(entry.sql));
        const writes = log.filter((entry) => /^\s*(insert|update|delete)\b/i.test(entry.sql));
        return {
          transactions: statements.read().transactions - before.transactions,
          lockedBeforeWrite: lockIndex >= 0 && writes.every((entry) => entry.inTransaction && log.indexOf(entry) > lockIndex),
          writes: writes.length,
        };
      };

      const created = await locked(() => svc.ensureBundledCategory(company.companyId, "Repair Category"));
      expect(created).toMatchObject({ transactions: 1, lockedBeforeWrite: true });
      expect(created.writes).toBeGreaterThan(0);
      const [category] = (await bundledFolders(company.companyId)).filter((row) => row.systemKey === "bundled:repair-category");
      await ctx.db.update(folders).set({ name: "Renamed by hand" }).where(eq(folders.id, category!.id));
      const renamed = await locked(() => svc.ensureBundledCategory(company.companyId, "Repair Category"));
      expect(renamed).toMatchObject({ transactions: 1, lockedBeforeWrite: true, writes: 1 });
      expect((await bundledFolders(company.companyId)).find((row) => row.id === category!.id)?.name).toBe("Repair Category");

      expect(await locked(() => svc.pruneEmptyBundledCategories(company.companyId, ["Repair Category"])))
        .toEqual({ transactions: 0, lockedBeforeWrite: false, writes: 0 });
      expect((await bundledFolders(company.companyId)).map((row) => row.id)).toContain(category!.id);
      expect(await locked(() => svc.pruneEmptyBundledCategories(company.companyId, [])))
        .toEqual({ transactions: 1, lockedBeforeWrite: true, writes: 1 });
      expect((await bundledFolders(company.companyId)).map((row) => row.id)).not.toContain(category!.id);
    } finally {
      statements.uninstall();
    }
  }, 60_000);
});
