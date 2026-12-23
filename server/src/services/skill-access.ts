import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import type { SkillPolicyEvaluationResource, SkillSource } from '@paperclipai/shared';
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  activityLog, authSessions, authUsers, companyMemberships, companySkills, companySkillSources, companySkillVersions,
  companies, companySkillPolicies, folders, instanceUserRoles, principalPermissionGrants,
  projectAccessMembers, projectSkillSources, projects, type Db,
} from '@paperclipai/db';
import { isManualOnly } from './agent-invokability.js';
import { authorizationService, projectReadSqlCondition, type AuthorizationActor } from './authorization.js';
import { withFreshAuthorizationReads } from './authorization-read-scope.js';
import { activeHumanMembership } from './quote-access.js';
import { forbidden, notFound } from '../errors.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type ImportSource = Pick<SkillSource, 'id' | 'accessScope'> & { projects?: { id: string }[] };
export type SkillImportGuard = {
  member: Awaited<ReturnType<ReturnType<typeof skillAccessService>['sourceMemberSession']>>;
  authorize(database: Db | Tx, action: 'skills.import' | 'skills.update' | 'skills.edit', resource?: SkillPolicyEvaluationResource): Promise<void>;
};

// Carries the authenticated identity through shared services, including native API dispatch.
// Background operations must install their stored, revalidated setup identity explicitly.
type SkillActor = AuthorizationActor & { freshProjectReads?: true };
const actors = new AsyncLocalStorage<SkillActor>();
export const currentSkillActor = () => actors.getStore();
export function withSkillActor<T>(actor: AuthorizationActor, operation: () => T): T {
  return actors.run(actor, operation);
}
export const skillAccessRequestContext: RequestHandler = (req, _res, next) => withSkillActor(req.actor, next);

// Runtime selections, tools and portable company packages cannot preserve a personal audience.
export function sharedSkillCondition() {
  return isManualOnly() ? eq(companySkills.sharingScope, 'company') : undefined;
}

export function skillAccessService(db: Db, actor = currentSkillActor()) {
  function canReadCompany(companyId: string) {
    return actor?.type !== 'none' && !(actor?.type === 'agent' && actor.companyId !== companyId)
      && !(actor?.type === 'board' && actor.companyIds && !actor.companyIds.includes(companyId)
        && actor.source !== 'local_implicit' && !actor.isInstanceAdmin);
  }
  async function projectIds(companyId: string, sourceId?: string, database: Db | Tx = db) {
    const bindings = await database.select({ sourceId: projectSkillSources.sourceId, projectId: projectSkillSources.projectId })
      .from(projectSkillSources).where(and(eq(projectSkillSources.companyId, companyId), isNotNull(projectSkillSources.sourceId),
        ...(sourceId ? [eq(projectSkillSources.sourceId, sourceId)] : [])));
    if (!actor) return isManualOnly() ? [] : bindings;
    const access = authorizationService(database);
    const ids = [...new Set(bindings.map(binding => binding.projectId))];
    const decide = () => access.decideReads(actor, ids.map(projectId => ({ type: 'project', companyId, projectId })));
    const decisions = await (actor.freshProjectReads ? withFreshAuthorizationReads(decide) : decide());
    const allowed = new Set(ids.filter((_, index) => decisions[index]?.allowed));
    return bindings.filter(binding => allowed.has(binding.projectId));
  }
  async function visibleSourceIds(companyId: string) {
    if (!canReadCompany(companyId)) return [];
    if (!actor) return isManualOnly() ? [] : null;
    const sources = await db.select({ id: companySkillSources.id, scope: companySkillSources.accessScope })
      .from(companySkillSources).where(eq(companySkillSources.companyId, companyId));
    const permitted = new Set((await projectIds(companyId)).map(binding => binding.sourceId));
    return sources.filter(source => source.scope === 'company' || permitted.has(source.id)).map(source => source.id);
  }
  function sessionUser() {
    if (actor?.type !== 'board' || actor.source !== 'session' || !actor.sessionId || !actor.userId
      || actor.userId === 'local-board' || actor.keyId || actor.agentId || actor.runId
      || actor.onBehalfOfUserId || actor.authorizingUserId) return null;
    return { userId: actor.userId, sessionId: actor.sessionId };
  }
  function requireSessionUser(companyId: string, authorId: string | null | undefined) {
    const user = sessionUser();
    if (!user || authorId !== user.userId || !canReadCompany(companyId)) throw forbidden('A member session is required.');
    return user;
  }
  function liveSession(user: { userId: string; sessionId: string }) {
    return and(eq(authSessions.id, user.sessionId), eq(authSessions.userId, user.userId),
      sql`${authSessions.expiresAt} > clock_timestamp()`);
  }
  function validSession(companyId: string, user: { userId: string; sessionId: string }) {
    return sql`exists (
      select 1 from ${authSessions}
      join ${authUsers} on ${authUsers.id} = ${authSessions.userId}
      join ${companyMemberships} on ${companyMemberships.principalId} = ${authUsers.id}
      where ${liveSession(user)}
        and ${companyMemberships.companyId} = ${companyId} and ${activeHumanMembership()})`;
  }
  async function assertPrivateCreator(companyId: string, authorId: string | null | undefined) {
    const user = requireSessionUser(companyId, authorId);
    const [row] = await db.select({ id: authUsers.id }).from(authUsers)
      .where(and(eq(authUsers.id, user.userId), validSession(companyId, user)));
    if (!row) throw forbidden('A member session is required.');
  }
  // Preparation can outlive a session or even a revoke/rejoin cycle. Capture the
  // membership generation before I/O, then pin session -> member before business locks.
  async function sourceMemberSession(companyId: string, authorId: string | null | undefined) {
    const user = requireSessionUser(companyId, authorId);
    const session = liveSession(user);
    const member = and(eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalId, user.userId), activeHumanMembership());
    const membership = (database: Db | Tx) => database.select({ generation: companyMemberships.quoteAccessGeneration })
      .from(companyMemberships).innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId));
    async function currentGeneration(database: Db | Tx) {
      const [row] = await membership(database).innerJoin(authSessions, eq(authSessions.userId, authUsers.id))
        .where(and(member, session));
      if (!row?.generation) throw forbidden('A member session is required.');
      return row.generation;
    }
    const generation = await currentGeneration(db);
    // The request's admin bit and its read memo can both predate a revocation.
    // Use this same session identity for detail, nested skill reads and each
    // transaction check. Let native project:read resolve elevation on every pass.
    const principal: SkillActor = {
      ...user, type: 'board', source: 'session', companyIds: [companyId],
      ignoreInstanceAdmin: actor?.ignoreInstanceAdmin, freshProjectReads: true,
    };
    const pinned = new Set<string>();
    async function checkAccess(database: Db | Tx, sources: ImportSource[], locks?: Set<string>) {
      for (const source of sources) {
        if (source.accessScope !== 'projects') continue;
        const permitted = await skillAccessService(db, principal).projectIds(companyId, source.id, database);
        const audience = new Set(source.projects?.map(project => project.id));
        if (!permitted.some(binding => audience.has(binding.projectId) && (!locks || locks.has(binding.projectId)))) {
          throw notFound('Skill source not found');
        }
      }
      if (await currentGeneration(database) !== generation) throw forbidden('A member session is required.');
    }
    return {
      principal,
      // Re-read the original audience and session before continuing external work.
      // No project lock from an earlier transaction can authorize this read.
      checkRead(sources: ImportSource[]) {
        return checkAccess(db, sources);
      },
      run<T>(operation: () => T) {
        return withSkillActor(principal, operation);
      },
      async lock(tx: Tx, source?: Omit<ImportSource, 'id'>) {
        // A URL import locks twice. Project grants pinned for the lease no
        // longer hold a row lock when the publication transaction begins.
        pinned.clear();
        const [live] = await tx.select({ id: authSessions.id }).from(authSessions).where(session).for('share');
        if (!live) throw forbidden('A member session is required.');
        const [row] = await membership(tx).where(member).for('share');
        if (row?.generation !== generation) throw forbidden('A member session is required.');
        if (source?.accessScope !== 'projects') return;
        const ids = source.projects?.map(project => project.id);
        if (!ids?.length) throw notFound('Skill source not found');
        // Project adoption takes the project before the source. Pin only the
        // preflight audience, in ID order, then recheck its bindings after the
        // source lock. A grant inserted after a missed lock cannot qualify.
        const [admin] = principal.ignoreInstanceAdmin ? [] : await tx.select({ id: instanceUserRoles.id })
          .from(instanceUserRoles).where(and(eq(instanceUserRoles.userId, user.userId),
            eq(instanceUserRoles.role, 'instance_admin'))).for('share');
        const roots = await tx.select({ id: projects.id, visibility: projects.visibility }).from(projects)
          .where(and(eq(projects.companyId, companyId), inArray(projects.id, ids))).orderBy(projects.id).for('share');
        const grants = await tx.select({ projectId: projectAccessMembers.projectId }).from(projectAccessMembers)
          .where(and(eq(projectAccessMembers.companyId, companyId), inArray(projectAccessMembers.projectId, ids),
            eq(projectAccessMembers.subjectType, 'user'), eq(projectAccessMembers.subjectId, user.userId)))
          .orderBy(projectAccessMembers.projectId).for('share');
        const granted = new Set(grants.map(grant => grant.projectId));
        for (const root of roots) {
          if (admin || root.visibility === 'open' || granted.has(root.id)) pinned.add(root.id);
        }
      },
      async recheck(tx: Tx, source?: ImportSource) {
        await checkAccess(tx, source ? [source] : [], pinned);
      },
      async lockImport(tx: Tx, sources: ImportSource[] = [], workspaceProjectIds: string[] = []) {
        const restricted = sources.filter(source => source.accessScope === 'projects');
        await this.lock(tx, restricted.length || workspaceProjectIds.length ? {
          accessScope: 'projects', projects: [...restricted.flatMap(source => source.projects ?? []), ...workspaceProjectIds.map(id => ({ id }))],
        } : undefined);
        if (workspaceProjectIds.some(id => !pinned.has(id))) throw notFound('Skill source not found');
        // An absent policy has no row to pin. In that case serialize its first
        // insert via the company FK, then read again after any lock wait.
        const policy = () => tx.select({ revision: companySkillPolicies.revision }).from(companySkillPolicies)
          .where(eq(companySkillPolicies.companyId, companyId)).for('share');
        if (!(await policy()).length) {
          await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for('update');
          await policy();
        }
        await tx.select({ id: principalPermissionGrants.id }).from(principalPermissionGrants).where(and(
          eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, 'user'),
          eq(principalPermissionGrants.principalId, user.userId),
          inArray(principalPermissionGrants.permissionKey, ['skills:create', 'skills:suggest-changes']),
        )).orderBy(principalPermissionGrants.id).for('share');
        if (restricted.length) {
          const ids = restricted.map(source => source.id);
          const locked = await tx.select({ id: companySkillSources.id }).from(companySkillSources).where(and(
            eq(companySkillSources.companyId, companyId), inArray(companySkillSources.id, ids),
            eq(companySkillSources.accessScope, 'projects'),
          )).orderBy(companySkillSources.id).for('update');
          if (locked.length !== ids.length) throw notFound('Skill source not found');
          await tx.select({ id: projectSkillSources.id }).from(projectSkillSources).where(and(
            eq(projectSkillSources.companyId, companyId), inArray(projectSkillSources.sourceId, ids),
          )).orderBy(projectSkillSources.id).for('share');
        }
        const check = async () => {
          for (const source of restricted) await this.recheck(tx, source);
          if (!restricted.length) await this.recheck(tx);
        };
        await check();
        return async () => {
          await tx.execute(sql`SET CONSTRAINTS paperclip_skill_runtime_changed IMMEDIATE`);
          await check();
        };
      },
    };
  }
  // Only a native creation event corroborating immutable revision 1 proves ownership.
  // A pruned first version, imports and later edits never transfer ownership.
  function ownerCondition(companyId: string) {
    const user = sessionUser();
    if (!user) return sql`false`;
    return and(eq(companySkills.sourceType, 'managed'), validSession(companyId, user), sql`exists (
      select 1 from ${companySkillVersions}
      join ${activityLog} on ${activityLog.companyId} = ${companySkillVersions.companyId}
        and ${activityLog.entityType} = 'company_skill'
        and ${activityLog.entityId} = ${companySkillVersions.companySkillId}::text
      where ${companySkillVersions.companyId} = ${companySkills.companyId}
        and ${companySkillVersions.companySkillId} = ${companySkills.id}
        and ${companySkillVersions.revisionNumber} = 1
        and ${companySkillVersions.authorUserId} = ${user.userId} and ${companySkillVersions.authorAgentId} is null
        and ${activityLog.actorType} = 'user' and ${activityLog.actorId} = ${user.userId}
        and ${activityLog.agentId} is null and ${activityLog.runId} is null
        and ((${activityLog.action} = 'company.skill_created'
              and ${activityLog.details}->>'versionId' = ${companySkillVersions.id}::text)
          or (${activityLog.action} = 'company.skill_forked'
              and ${activityLog.details}->>'sourceSkillId' = ${companySkills.metadata}->>'forkedFromSkillId'
              and (${activityLog.details}->>'versionId' is null
                or ${activityLog.details}->>'versionId' = ${companySkillVersions.id}::text))))`)!;
  }
  async function condition(companyId: string, audience: 'library' | 'shared' | 'owner' = 'library') {
    if (!canReadCompany(companyId)) return sql`false`;
    const ids = await visibleSourceIds(companyId);
    const source = ids === null ? sql`true`
      : or(isNull(companySkills.accessSourceId), ids.length ? inArray(companySkills.accessSourceId, ids) : sql`false`)!;
    if (!isManualOnly()) return source;
    const scope = audience === 'shared' ? sharedSkillCondition() : audience === 'owner'
      ? and(inArray(companySkills.sharingScope, ['private', 'company']), ownerCondition(companyId))
      : or(sharedSkillCondition(), and(eq(companySkills.sharingScope, 'private'), ownerCondition(companyId)));
    return and(eq(companySkills.companyId, companyId), source, scope)!;
  }
  // Use the same authorization in the statement returning a comment or test
  // payload, even when the parent was already resolved by the route.
  async function childCondition(companyId: string, skillId: string) {
    if (!isManualOnly()) return undefined;
    return sql`exists (select 1 from ${companySkills}
      where ${companySkills.id} = ${skillId} and ${await condition(companyId)})`;
  }
  async function assertSkill(companyId: string, skillId: string, audience: 'library' | 'shared' = 'library') {
    const [row] = await db.select({ id: companySkills.id }).from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, skillId), await condition(companyId, audience)));
    if (!row) throw notFound('Skill not found');
  }
  async function assertSource(companyId: string, sourceId: string) {
    const ids = await visibleSourceIds(companyId);
    if (ids !== null && !ids.includes(sourceId)) throw notFound('Skill source not found');
  }
  async function folderActivityCondition(companyId: string, projectCondition: SQL) {
    // Resolve once per feed, not per event. The folder service itself uses skill access.
    const { folderService } = await import('./folders.js');
    const ids = actor && canReadCompany(companyId)
      ? await folderService(db, actor).readableSkillFolderIds(companyId) : [];
    const user = sessionUser();
    const mine = user ? and(eq(folders.systemKey, `my:${user.userId}`), validSession(companyId, user)) : sql`false`;
    // Recheck the live roots and their descendants in the activity statement. A
    // deleted folder, revoked session or lost project must not leave a readable ID.
    const readable = ids.length ? sql`${activityLog.entityId} in (
      with recursive permitted as (
        select ${folders.id}, ${folders.parentId} from ${folders}
        where ${folders.companyId} = ${companyId} and ${folders.kind} = 'skill' and ${inArray(folders.id, ids)}
          and case
            when ${folders.systemKey} like 'my:%' then ${mine}
            when ${folders.systemKey} like 'project:%' then exists (
              select 1 from ${projects} where ${projects.companyId} = ${companyId}
                and 'project:' || ${projects.id}::text = ${folders.systemKey} and ${projectCondition})
            else true end
      ), tree as (
        select id from permitted where parent_id is null
        union all select child.id from permitted child join tree on child.parent_id = tree.id
      ) select id::text from tree)` : sql`false`;
    // Manual skill events carry only the kind. Legacy paths and move destinations
    // can identify a different, no longer readable tree. Keep native routine
    // notices, including deletion, without trusting a kind override on a live skill.
    return sql`and (${activityLog.entityType} != 'folder' or coalesce((
      select ${folders.kind} = 'routine' from ${folders} where ${folders.companyId} = ${companyId}
        and ${folders.id}::text = ${activityLog.entityId}), ${activityLog.details}->>'kind' = 'routine')
      or (${readable} and (${activityLog.details} is null or ${activityLog.details} in ('{}'::jsonb, '{"kind":"skill"}'::jsonb))))
      and (${activityLog.entityType} != 'company_skill' or ${activityLog.action} != 'folder.item_moved'
        or ${activityLog.details}->>'folderId' is null)`;
  }
  async function activityCondition(companyId: string) {
    const manual = isManualOnly();
    if (!actor && !manual) return sql<boolean>`true`;
    const ids = await visibleSourceIds(companyId);
    const skillCondition = await condition(companyId);
    const projectCondition = actor && (!manual || canReadCompany(companyId))
      ? await projectReadSqlCondition(db, actor) : sql`false`;
    const folderActivity = manual ? await folderActivityCondition(companyId, projectCondition) : sql``;
    const childActivity = manual ? sql`and (
      ${activityLog.entityType} not in ('company_skill_version','company_skill_comment','company_skill_test_input','company_skill_test_run')
      or exists (select 1 from ${companySkills} where ${companySkills.companyId} = ${companyId}
        and ${companySkills.id}::text = ${activityLog.details}->>'skillId' and ${skillCondition}))` : sql``;
    return sql<boolean>`(
      (${activityLog.entityType} != 'company_skill' or exists (
        select 1 from ${companySkills} where ${companySkills.companyId} = ${companyId}
          and ${companySkills.id}::text = ${activityLog.entityId} and ${skillCondition}))
      ${childActivity}
      ${folderActivity}
      and (${activityLog.entityType} != 'company_skill_source' or ${ids?.length ? inArray(activityLog.entityId, ids) : sql`false`})
      and (${activityLog.entityType} != 'project' or exists (
        select 1 from ${projects} where ${projects.companyId} = ${companyId}
          and ${projects.id}::text = ${activityLog.entityId} and ${projectCondition})))`;
  }
  return { canReadCompany, condition, childCondition, projectIds, visibleSourceIds, assertSkill, assertSource, assertPrivateCreator, sourceMemberSession, activityCondition };
}

/** Independent editable forks retain the originating project set at creation.
 * Membership/visibility remain dynamic; later repository attachments grant no access.
 */
export async function retainProjectSkillAccess(db: Db, companyId: string, sourceId: string | null | undefined) {
  if (!sourceId) return null;
  return db.transaction(async tx => {
    const [source] = await tx.select().from(companySkillSources).where(and(
      eq(companySkillSources.companyId, companyId), eq(companySkillSources.id, sourceId)));
    if (!source || source.removedAt || source.accessScope !== 'projects') return sourceId;
    const origins = await tx.select({ projectId: projectSkillSources.projectId }).from(projectSkillSources)
      .where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.sourceId, sourceId)));
    const id = randomUUID();
    await tx.insert(companySkillSources).values({ id, companyId, repositoryId: source.repositoryId,
      repositoryUrl: source.repositoryUrl, fullName: source.fullName, trackingRef: source.trackingRef,
      accessScope: 'projects', removedAt: new Date(), enabled: false, automaticUpdates: false });
    const projectIds = [...new Set(origins.map(origin => origin.projectId))];
    if (projectIds.length) await tx.insert(projectSkillSources).values(projectIds.map(projectId => ({
      companyId, projectId, sourceId: id, repositoryUrl: source.repositoryUrl, trackingRef: source.trackingRef,
      active: false, status: 'ready' as const,
    })));
    return id;
  });
}
