import { getTableColumns, type Table } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { afterEach, expect, it, vi } from 'vitest';
import { companyMemberships, companySkillSourceEntries, companySkillSources, folders, type Db } from '@paperclipai/db';
import { readOncePerRequest, withFreshAuthorizationReads } from '../services/authorization-read-scope.js';
import { skillAccessService, withSkillActor } from '../services/skill-access.js';
import { skillSourceService, type SkillSourceContext } from '../services/skill-sources.js';

type Tx = Parameters<SkillSourceContext['audit']>[0];
const { getById, prepare, publish, removeSkills } = vi.hoisted(() => ({
  getById: vi.fn(async (_db: Db): Promise<{ key: string } | null> => ({ key: 'imported' })),
  prepare: vi.fn(async () => ({ id: 'skill' })), publish: vi.fn(), removeSkills: vi.fn((ids: string[]) => ids),
}));
vi.mock('../services/company-skills.js', () => ({
  companySkillService: (db: Db) => ({
    getById: () => getById(db),
    prepareImportedSkillEditable: prepare,
    makeImportedSkillEditable: publish,
    deleteSkills: (_company: string, ids: string[], after: (tx: Tx, ids: string[]) => Promise<void>, before: (tx: Tx) => Promise<void>) =>
      db.transaction(async tx => {
        await before(tx);
        const removed = removeSkills(ids);
        await after(tx, removed);
        return removed;
      }),
  }),
}));
vi.mock('../middleware/logger.js', () => ({ logger: { warn: vi.fn() } }));
vi.mock('../services/skill-package-store.js', () => ({ skillPackageStore: () => ({}) }));
vi.mock('../services/skill-package-files.js', () => ({}));
vi.mock('../services/github-skill-source.js', () => ({}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function row(table: Table, values: Record<string, unknown>) {
  return Object.keys(getTableColumns(table)).map(key => values[key] ?? null);
}

function harness({ revoked = false, accessScope = 'company', empty = false, expireOnSourceLock = false,
  isInstanceAdmin = false, ignoreInstanceAdmin = false,
  actor = { type: 'user', userId: 'member' } as SkillSourceContext['actor'] } = {}) {
  vi.stubEnv('PAPERCLIP_ISSUE_PRIVACY_MODE', 'enforce');
  const statements: string[] = [];
  const events: string[] = [];
  const member = { live: !revoked, generation: 'original' };
  const project = { admin: false, grant: false, visibility: 'private' };
  const onSourceLock = vi.fn();
  const source = { companyId: 'company', id: 'source', revision: 1, accessScope, repositoryUrl: 'repo' };
  const tree = [row(folders, { id: 'root', kind: 'skill', systemKey: 'my', slug: 'my' })];
  const proxy = (inTx: boolean) => drizzle(async (sql, params) => {
    statements.push(sql);
    if (sql.includes('paperclip_skill_runtime_changed IMMEDIATE')) events.push('flush');
    if (sql.startsWith('select "id", "access_scope"')) return { rows: [['source', accessScope]] };
    if (sql.startsWith('select "source_id", "project_id" from "project_skill_sources"')) {
      if (inTx) expect(params).toEqual(['company', 'source']);
      return { rows: accessScope === 'projects' ? [['source', 'project']] : [] };
    }
    if (sql.startsWith('select "projects"."id", "projects"."name"')) {
      return { rows: accessScope === 'projects' ? [['project', 'Project', project.visibility, true]] : [] };
    }
    // Exercise native project:read, including its request cache and admin shortcut.
    if (sql.includes('from "projects"') && sql.includes('ARRAY[')) {
      expect(params).toEqual(expect.arrayContaining(['member', 'user', 'project']));
      return { rows: [['project', 'company', null, project.visibility, [project.visibility === 'open' || project.grant]]] };
    }
    if (sql.includes('from "instance_user_roles"')) {
      expect(params.slice(0, 2)).toEqual(['member', 'instance_admin']);
      if (sql.includes('for share')) expect(inTx).toBe(true);
      events.push(sql.includes('for share') ? 'lock admin' : inTx ? 'read admin' : 'preflight admin');
      return { rows: project.admin ? [['role']] : [] };
    }
    if (sql.includes('from "projects"') && sql.includes('for share')) {
      expect(inTx).toBe(true);
      expect(params).toEqual(['company', 'project']);
      expect(sql).toContain('order by "projects"."id"');
      events.push('lock project');
      return { rows: [['project', project.visibility]] };
    }
    if (sql.includes('from "project_access_members"') && sql.includes('for share')) {
      expect(inTx).toBe(true);
      expect(params).toEqual(['company', 'project', 'user', 'member']);
      expect(sql).toContain('order by "project_access_members"."project_id"');
      events.push('lock access');
      return { rows: project.grant ? [['project']] : [] };
    }
    if (sql.includes('from "project_skill_sources"') && sql.includes('for update')) {
      expect(inTx).toBe(true);
      expect(params).toEqual(['company', 'source']);
      expect(sql).toContain('order by "project_skill_sources"."id"');
      events.push('lock bindings');
      return { rows: [['binding']] };
    }
    if (sql.includes('from "company_memberships"') && !sql.includes('join')) {
      expect(params).toEqual(['company', 'user', 'member', 'active']);
      return { rows: member.live ? [row(companyMemberships, { membershipRole: 'member', status: 'active' })] : [] };
    }
    if (sql.startsWith('select') && sql.includes('from "company_skill_sources"')) {
      if (sql.includes('for update')) {
        expect(inTx).toBe(true);
        events.push('lock source');
        onSourceLock();
        if (expireOnSourceLock) member.live = false;
        return { rows: [[source.revision, null, accessScope]] };
      }
      return { rows: [row(companySkillSources, source)] };
    }
    if (sql.includes('from "company_skill_source_entries"')) return { rows: empty ? [] : [row(companySkillSourceEntries, { skillId: 'skill' })] };
    if (sql.includes('from "session"') || sql.includes('from "company_memberships"')) {
      const session = sql.includes('"session"');
      if (session) {
        expect(sql).toContain('clock_timestamp()');
        expect(params).toEqual(expect.arrayContaining(['member', 'session']));
      }
      if (sql.includes('"company_memberships"')) {
        expect(params).toEqual(expect.arrayContaining(['member', 'company', 'user', 'active']));
        expect(sql).toContain('"membership_role"');
      }
      if (sql.includes('for share')) {
        expect(inTx).toBe(true);
        events.push(session ? 'lock session' : 'lock member');
      } else {
        expect(session && sql.includes('"company_memberships"')).toBe(true);
        events.push(inTx ? 'recheck' : 'preflight');
      }
      return { rows: member.live ? [[member.generation]] : [] };
    }
    if (sql.startsWith('delete from "company_skill_sources"')) events.push('remove');
    if (sql.startsWith('select "name" from "user"')) return { rows: [['Member']] };
    if (sql.startsWith('insert into "folders"')) {
      expect(params).toContain('my:member');
      tree.push(row(folders, { id: 'mine', parentId: 'root', kind: 'skill', systemKey: 'my:member', slug: 'member' }));
      return { rows: [['mine']] };
    }
    if (sql.includes('from "folders"') && sql.startsWith('select "id",')) {
      return { rows: sql.includes('"folders"."id" =') ? tree.filter(item => item[0] === params[1]) : tree };
    }
    return { rows: [] };
  });
  const tx = proxy(true);
  const db = Object.assign(proxy(false), {
    async transaction(run: (transaction: typeof tx) => Promise<unknown>) {
      try {
        const result = await run(tx);
        events.push('commit');
        return result;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
    },
  }) as unknown as Db;
  const context = {
    actor, read: vi.fn(), authorize: vi.fn(), audit: vi.fn(async () => { events.push('audit'); }),
  } satisfies SkillSourceContext;
  const disconnect = (skills: 'copy' | 'delete', source: 'session' | 'board_key' = 'session') => withSkillActor(actor.type === 'agent' ? {
    type: 'agent', source: 'agent_key', agentId: actor.agentId, companyId: 'company',
  } : {
    type: 'board', source, userId: 'member', companyIds: ['company'], isInstanceAdmin, ignoreInstanceAdmin,
    ...(source === 'session' ? { sessionId: 'session' } : { keyId: 'key' }),
  }, () => skillSourceService(db).disconnect('company', 'source', context, { revision: 1, skills }));
  return { disconnect, context, statements, events, member, project, onSourceLock };
}

it('keeps manual copies unfiled without looking up the user name or touching personal folders', async () => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, statements } = harness();
  await expect(disconnect('copy')).resolves.toEqual({ id: 'source', copiedCount: 1, deletedCount: 0 });
  expect(context.authorize.mock.calls.map(([action]) => action)).toEqual(['skills.edit', 'skills.edit', 'skills.create']);
  expect(statements.filter(sql => sql.includes('"folders"') || sql.includes('select "name" from "user"'))).toEqual([]);
  expect(publish).toHaveBeenCalledWith({ id: 'skill' }, context.actor, null, expect.anything());
  expect(context.audit).toHaveBeenCalledOnce();
});

it.each(['copy', 'delete'] as const)('requires a matching human session before manual %s, even with no skills', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  for (const actor of [
    { type: 'agent', agentId: 'agent' }, { type: 'system' }, { type: 'user' }, { type: 'user', userId: 'other' },
    { type: 'user', userId: 'member', agentId: 'agent' },
  ] as const) {
    const { disconnect } = harness({ actor });
    await expect(disconnect(skills)).rejects.toMatchObject({ status: 403 });
  }
  await expect(harness({ empty: true }).disconnect(skills, 'board_key')).rejects.toMatchObject({ status: 403 });
  await expect(harness({ empty: true, revoked: true }).disconnect(skills)).rejects.toMatchObject({ status: 403 });
  expect(prepare).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(removeSkills).not.toHaveBeenCalled();
});

it.each(['copy', 'delete'] as const)('pins the human session and membership in the manual %s transaction', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, events, context } = harness();
  await disconnect(skills);
  expect(events).toEqual(['preflight', 'lock session', 'lock member', 'lock source', 'recheck',
    'remove', 'audit', ...(skills === 'copy' ? ['flush'] : []), 'recheck', 'commit']);
  if (skills === 'delete') {
    expect(context.authorize.mock.calls.map(([action]) => action)).toEqual(['skills.edit', 'skills.remove']);
    expect(removeSkills).toHaveBeenCalledWith(['skill']);
  }
  expect(context.read).not.toHaveBeenCalled();
});

it.each(['expired', 'rejoined'])('rejects a session or membership changed during copy preparation (%s)', async change => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, member, events } = harness();
  prepare.mockImplementationOnce(async () => {
    if (change === 'expired') member.live = false;
    else member.generation = 'replacement';
    return { id: 'skill' };
  });
  await expect(disconnect('copy')).rejects.toMatchObject({ status: 403 });
  expect(publish).not.toHaveBeenCalled();
  expect(events.at(-1)).toBe('rollback');
});

it.each(['copy', 'delete'] as const)('aborts manual %s before changing skills if the source lock outlasts the session', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, events, context } = harness({ expireOnSourceLock: true });
  await expect(disconnect(skills)).rejects.toMatchObject({ status: 403 });
  expect(publish).not.toHaveBeenCalled();
  expect(removeSkills).not.toHaveBeenCalled();
  expect(context.audit).not.toHaveBeenCalled();
  expect(events.at(-1)).toBe('rollback');
});

it.each(['copy', 'delete'] as const)('rolls back manual %s if the session expires while auditing', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, member, events } = harness();
  context.audit.mockImplementationOnce(async () => { member.live = false; });
  await expect(disconnect(skills)).rejects.toMatchObject({ status: 403 });
  expect(events).toContain('remove');
  expect(events.slice(-2)).toEqual(['recheck', 'rollback']);
});

it.each(['copy', 'delete'] as const)('rejects lost project access before committing manual %s on an empty source', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, events, project } = harness({ accessScope: 'projects', empty: true });
  project.grant = true;
  context.audit.mockImplementationOnce(async () => { project.grant = false; });
  await expect(disconnect(skills)).rejects.toMatchObject({ status: 404 });
  expect(context.audit).toHaveBeenCalledOnce();
  expect(events.at(-1)).toBe('rollback');
});

it.each(['copy', 'delete'] as const)('rejects stale admin authority before exposing a private source for manual %s', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, statements } = harness({ accessScope: 'projects', isInstanceAdmin: true });
  await expect(withFreshAuthorizationReads(async () => {
    await readOncePerRequest('admin:member', async () => true);
    return disconnect(skills);
  })).rejects.toMatchObject({ status: 404 });
  expect(statements.some(sql => sql.includes('from "company_skill_source_entries"'))).toBe(false);
  expect(context.authorize).not.toHaveBeenCalled();
  expect(context.read).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(context.audit).not.toHaveBeenCalled();
});

it.each(['copy', 'delete'] as const)('stops manual %s when admin is revoked after preflight without a membership change', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, events, project } = harness({ accessScope: 'projects', isInstanceAdmin: true });
  project.admin = true;
  if (skills === 'copy') {
    prepare.mockImplementationOnce(async () => { project.admin = false; return { id: 'skill' }; });
  } else {
    context.authorize.mockImplementation(async action => { if (action === 'skills.remove') project.admin = false; });
  }
  await expect(withFreshAuthorizationReads(() => disconnect(skills))).rejects.toMatchObject({ status: 404 });
  expect(project.admin).toBe(false);
  expect(publish).not.toHaveBeenCalled();
  expect(removeSkills).not.toHaveBeenCalled();
  expect(context.read).not.toHaveBeenCalled();
  expect(context.audit).not.toHaveBeenCalled();
  expect(events.at(-1)).toBe('rollback');
});

it.each(['copy', 'delete'] as const)('rechecks native admin authority after audit before committing manual %s', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, events, project } = harness({ accessScope: 'projects', isInstanceAdmin: true });
  project.admin = true;
  context.audit.mockImplementationOnce(async () => { project.admin = false; });
  await expect(withFreshAuthorizationReads(() => disconnect(skills))).rejects.toMatchObject({ status: 404 });
  expect(context.audit).toHaveBeenCalledOnce();
  expect(events.at(-1)).toBe('rollback');
});

it('cannot substitute a new, unlocked project grant while waiting for the source lock', async () => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, events, project, onSourceLock } = harness({ accessScope: 'projects' });
  project.grant = true;
  prepare.mockImplementationOnce(async () => { project.grant = false; return { id: 'skill' }; });
  onSourceLock.mockImplementationOnce(() => { project.grant = true; });
  await expect(disconnect('copy')).rejects.toMatchObject({ status: 404 });
  expect(onSourceLock).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
  expect(context.audit).not.toHaveBeenCalled();
  expect(events.at(-1)).toBe('rollback');
});

it.each(['copy', 'delete'] as const)('never skips per-skill policy when a project disappears briefly during manual %s', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, project } = harness({ accessScope: 'projects', isInstanceAdmin: true });
  project.admin = true;
  getById.mockImplementationOnce(async db => {
    project.admin = false;
    const visible = await skillAccessService(db).projectIds('company', 'source');
    project.admin = true;
    return visible.length ? { key: 'imported' } : null;
  });
  await expect(withFreshAuthorizationReads(() => disconnect(skills))).rejects.toMatchObject({ status: 404 });
  expect(getById).toHaveBeenCalledOnce();
  expect(prepare).not.toHaveBeenCalled();
  expect(removeSkills).not.toHaveBeenCalled();
  expect(context.audit).not.toHaveBeenCalled();
});

it('rolls back a partial project deletion before disconnecting or auditing skipped skills', async () => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, project, events } = harness({ accessScope: 'projects' });
  project.visibility = 'open';
  removeSkills.mockReturnValueOnce([]);
  await expect(disconnect('delete')).rejects.toMatchObject({ status: 404 });
  expect(removeSkills).toHaveBeenCalledWith(['skill']);
  expect(context.audit).not.toHaveBeenCalled();
  expect(events.at(-1)).toBe('rollback');
});

it.each(['copy', 'delete'] as const)('pins a current project permission for manual %s even with stale session flags', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context, events, project } = harness({ accessScope: 'projects', isInstanceAdmin: true });
  project.grant = true;
  await withFreshAuthorizationReads(async () => {
    await readOncePerRequest('membership:company:user:member', async () => null);
    await disconnect(skills);
  });
  expect(events.slice(events.indexOf('lock session'))).toEqual([
    'lock session', 'lock member', 'lock admin', 'lock project', 'lock access', 'lock source', 'lock bindings',
    'read admin', 'recheck', 'audit', ...(skills === 'copy' ? ['flush'] : []), 'read admin', 'recheck', 'commit',
  ]);
  expect(context.read).not.toHaveBeenCalled();
  expect(context.audit).toHaveBeenCalledWith(expect.anything(), 'source', 'company.skill_source_disconnected',
    { skills, skillIds: ['skill'], copiedCount: skills === 'copy' ? 1 : 0, deletedCount: skills === 'delete' ? 1 : 0 });
});

it('preserves live native admin access but never overrides a restricted principal', async () => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  for (const ignoreInstanceAdmin of [false, true]) {
    const { disconnect, project, events } = harness({ accessScope: 'projects', isInstanceAdmin: true, ignoreInstanceAdmin });
    project.admin = true;
    if (ignoreInstanceAdmin) {
      await expect(disconnect('copy')).rejects.toMatchObject({ status: 404 });
      expect(events).toEqual(['preflight']);
    } else {
      await expect(withFreshAuthorizationReads(async () => {
        await readOncePerRequest('admin:member', async () => false);
        return disconnect('copy');
      })).resolves.toMatchObject({ copiedCount: 1 });
      expect(events).toContain('lock admin');
    }
  }
});

it('still hides a project source when the member has no project access', async () => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '1');
  const { disconnect, context } = harness({ accessScope: 'projects' });
  await expect(disconnect('copy')).rejects.toMatchObject({ status: 404 });
  expect(context.authorize).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it('still creates and supplies the personal folder outside manual mode', async () => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '0');
  const { disconnect, context } = harness();
  await disconnect('copy');
  expect(publish).toHaveBeenCalledWith({ id: 'skill' }, context.actor, 'mine', expect.anything());
});

it.each(['copy', 'delete'] as const)('keeps ordinary %s available to authorized agents without session locks', async skills => {
  vi.stubEnv('BPROJECT_MANUAL_ONLY', '0');
  const { disconnect, events } = harness({ actor: { type: 'agent', agentId: 'agent' }, revoked: true });
  await disconnect(skills);
  expect(events).toEqual(['lock source', 'remove', 'audit', 'commit']);
});
