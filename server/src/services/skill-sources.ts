import { skillPackageManifest } from "./skill-package-files.js";
import { skillPackageStorageEnabled, skillPackageStore } from "./skill-package-store.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from './delivery-work-notifications.js';
import { reserveAutomaticSkillWork, settleAutomaticSkillWork } from './skill-source-refresh-budget.js';
import { skillSourceRepairAction } from './skill-source-problems.js';
import { listSkillSourceBranches } from './skill-source-branches.js';
import { createHash, randomUUID } from 'node:crypto';
import { skillSourceRetryAt } from './skill-source-retry.js';
import path from 'node:path';
import { isManualOnly } from './agent-invokability.js';
import { folderService } from './folders.js';
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { companySkillSources as sources, companySkillSourceEntries as entries, companySkills, companySkillRepositorySnapshots, projectSkillSources, projects, type Db, type SkillPackageRestoreRecipe, authUsers } from '@paperclipai/db';
import type { CompanySkill, SkillSource, SkillSourceCreateRequest, SkillSourceDiscoveryRequest, SkillSourceSelectionRequest, SkillSourceRefreshResult, SkillSourcePreviewRequest, SkillSourceSettingsRequest, SkillSourceDisconnectRequest, SkillSourceDisconnectResult, SkillSourceBranchesQuery } from '@paperclipai/shared';
import { normalizeAgentUrlKey, parseGitHubSkillRepositoryUrl } from '@paperclipai/shared';
import { conflict, forbidden, notFound, unprocessable } from '../errors.js';
import { companySkillService, parseSkillImportSourceInput } from './company-skills.js';
import { scanGitHubSkillsWithPackageFallback as scanGitHubSkills, previewGitHubSkillFile, type GitHubRead, type ScannedSkillSource, type SkillScanOptions } from './github-skill-source.js';
import type { SkillSourceGitHubRead } from './skill-source-github-access.js';
import { sharedSkillCondition, skillAccessService, type SkillImportGuard } from './skill-access.js';
import { insertImportedSkill, skillImportConflict } from './managed-skill-content.js';
import { skillSnapshotHash } from './skill-snapshot.js';

type PreparedPackages = Map<string, { id: string; restore: SkillPackageRestoreRecipe }>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type SourceMember = Awaited<ReturnType<ReturnType<typeof skillAccessService>['sourceMemberSession']>>;
type SourceRow = typeof sources.$inferSelect;
type UrlImport = SkillImportGuard & {
  companyId: string;
  existing?: SkillSource;
  saved?: SkillSource;
  reader: GitHubRead;
  repositoryUrl: string;
  requested: Set<string>;
  imported: CompanySkill[];
};
export type SkillSourceContext = {
  manualImport?: SkillImportGuard;
  signal?: AbortSignal;
  actor: { type: 'user' | 'agent' | 'system'; userId?: string | null; agentId?: string | null };
  setup?: { userId: string | null; agentId?: string | null; localTrusted: boolean; grantId?: string | null };
  projectBindingId?: string;
  projectBindingLeaseToken?: string;
  read: (connectionId: string | null) => SkillSourceGitHubRead;
  authorize: (action: 'skills.import' | 'skills.update' | 'skills.edit' | 'skills.remove' | 'skills.create', resource: { skillId?: string; skillKey?: string; sourceType: 'git'; sourceLocator: string }) => Promise<void>;
  audit: (tx: Tx, sourceId: string, action: string, details: Record<string, unknown>) => Promise<void>;
  publishCommittedActivity?: () => void;
};
const scope = (companyId: string, id: string) => and(eq(sources.companyId, companyId), eq(sources.id, id));

export function skillSourceService(db: Db) {
  const skills = companySkillService(db);
  const packages = skillPackageStore(db);
  async function preparePackages(companyId: string, scan: ScannedSkillSource, selected: string[], sourceId: string, signal?: AbortSignal, guard?: UrlImport): Promise<PreparedPackages> {
    const prepared: PreparedPackages = new Map();
    if (!skillPackageStorageEnabled()) return prepared;
    const paths = new Set(selected);
    const candidates = scan.skills.filter(candidate => paths.has(candidate.path) && !candidate.error);
    if (!candidates.length) return prepared;
    const prepare = async (files: ScannedSkillSource['skills'][number]['files'], candidate?: ScannedSkillSource['skills'][number]) => {
      if (guard) {
        // Check all publication targets before the first upload. After waiting on an
        // upload only the next package needs another key check.
        await authorizeImportTargets(db, guard, sourceId, scan, candidates, prepared.size > 0 ? candidate : undefined);
        await checkImportConnection(guard);
        await checkImportRead(guard, scan.repositoryUrl);
      }
      const restore: SkillPackageRestoreRecipe = { version: 1, sourceId, repositoryId: scan.repositoryId,
        repositoryUrl: scan.repositoryUrl, commitSha: scan.commitSha, skillPath: candidate?.path ?? null, manifest: skillPackageManifest(files) };
      const id = await packages.prepare(companyId, files, true, signal, restore);
      // Deduplication may preserve another version's kind/encoding metadata.
      // Recovery uses the manifest of the actual stored archive.
      return { id, restore: { ...restore, manifest: await packages.manifest(companyId, id) } };
    };
    if (scan.packageMode === 'repository') {
      if (scan.repositoryPackage?.error || !scan.repositoryFiles?.length) throw unprocessable(scan.repositoryPackage?.error ?? 'Repository package has no files.');
      const saved = await prepare(scan.repositoryFiles);
      for (const candidate of candidates) prepared.set(candidate.path, saved);
    } else {
      for (const candidate of candidates) prepared.set(candidate.path, await prepare(candidate.files, candidate));
    }
    return prepared;
  }
  async function row(companyId: string, id: string, database: Db | Tx = db) {
    const [source] = await database.select().from(sources).where(scope(companyId, id));
    if (!source || source.removedAt) throw notFound('Skill source not found.');
    return source;
  }
  async function detail(companyId: string, id: string, database: Db | Tx = db): Promise<SkillSource> {
    await skillAccessService(database as Db).assertSource(companyId, id);
    const { leaseToken, leaseExpiresAt, createdAt: _created, removedAt: _removed, refreshUserId: _user, refreshAgentId: _agent, refreshLocalTrusted: _local, refreshGrantId: _grant, failureCount: _failures, nextSyncAt: _next, lastScanTreeSha: _tree, automaticBudgetBytes: _bytes, automaticBudgetAt: _budgetAt, ...source } = await row(companyId, id, database);
    const permitted = await skillAccessService(database as Db).projectIds(companyId, id);
    const associated = await database.select({ id: projects.id, name: projects.name, visibility: projects.visibility, active: projectSkillSources.active })
      .from(projectSkillSources).innerJoin(projects, eq(projects.id, projectSkillSources.projectId))
      .where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.sourceId, id)));
    const visibleProjects = new Map<string, typeof associated[number]>();
    for (const project of associated) {
      if (!permitted.some(binding => binding.projectId === project.id)) continue;
      const previous = visibleProjects.get(project.id);
      visibleProjects.set(project.id, { ...project, active: project.active || Boolean(previous?.active) });
    }
    const refreshing = leaseToken && leaseExpiresAt && leaseExpiresAt > new Date();
    const trackingActive = source.accessScope === 'company' || associated.some(project => project.active);
    const selected = await database.select().from(entries).where(and(eq(entries.companyId, companyId), eq(entries.sourceId, id))).orderBy(entries.path);
    return { ...source, repairAction: skillSourceRepairAction(source.lastError), trackingActive, entries: selected, projects: [...visibleProjects.values()].map(project => ({ ...project, visibility: project.visibility as 'open' | 'private' })),
      syncState: !source.enabled || !source.automaticUpdates || !trackingActive ? 'paused' : refreshing ? 'refreshing' : source.lastError ? 'error' : source.lastSuccessAt ? 'ready' : 'pending' };
  }
  async function list(companyId: string, repositoryUrl?: string) {
    const rows = await db.select({ id: sources.id }).from(sources).where(and(eq(sources.companyId, companyId), isNull(sources.removedAt),
      repositoryUrl ? sql`lower(${sources.repositoryUrl}) = ${repositoryUrl}` : undefined)).orderBy(sources.fullName);
    const visible = await skillAccessService(db).visibleSourceIds(companyId);
    return Promise.all(rows.filter(source => visible === null || visible.includes(source.id)).map(source => detail(companyId, source.id)));
  }
  async function sourceForSkill(companyId: string, skillId: string) {
    const [entry] = await db.select().from(entries).where(and(eq(entries.companyId, companyId), eq(entries.skillId, skillId)));
    return entry ? detail(companyId, entry.sourceId) : null;
  }
  async function discover(input: SkillSourceDiscoveryRequest, context: SkillSourceContext, options?: SkillScanOptions) {
    await context.authorize('skills.import', { sourceType: 'git', sourceLocator: input.repositoryUrl });
    const { skills: _files, repositoryFiles: _repositoryFiles, repositorySubset: _subset, defaultBranch: _defaultBranch, treeSha: _tree, downloadBytes: _download, scanBytes: _scan, ...result } = await scanGitHubSkills(input, context.read(input.connectionId ?? null), { ...options, retainFiles: false });
    return result;
  }
  async function preview(input: SkillSourcePreviewRequest, context: SkillSourceContext) {
    await context.authorize('skills.import', { sourceType: 'git', sourceLocator: input.repositoryUrl });
    return previewGitHubSkillFile(input, context.read(input.connectionId ?? null));
  }
  async function authorizeScan(source: SourceRow, scan: ScannedSkillSource, selectedPaths: string[], context: SkillSourceContext) {
    const previous = await db.select().from(entries).where(and(eq(entries.companyId, source.companyId), eq(entries.sourceId, source.id)));
    for (const candidate of scan.skills.filter(candidate => selectedPaths.includes(candidate.path) && !candidate.error)) {
      const old = previous.find(entry => entry.path === candidate.path);
      const skill = old?.skillId ? await skills.getById(source.companyId, old.skillId) : null;
      await context.authorize(skill ? 'skills.update' : 'skills.import', {
        sourceType: 'git', sourceLocator: source.repositoryUrl, ...(skill ? { skillId: skill.id, skillKey: skill.key } : { skillKey: newSkillKey(scan, candidate.path, candidate.name, source.id, source.revision) }),
      });
    }
  }
  async function authorizeSelection(source: SourceRow, selectedPaths: string[], context: SkillSourceContext) {
    for (const entry of (await detail(source.companyId, source.id)).entries) {
      if (!entry.skillId || (entry.selection === 'selected') === selectedPaths.includes(entry.path)) continue;
      const skill = await skills.getById(source.companyId, entry.skillId);
      if (skill) await context.authorize('skills.edit', { sourceType: 'git', sourceLocator: source.repositoryUrl, skillId: skill.id, skillKey: skill.key });
    }
  }
  function newSkillKey(scan: ScannedSkillSource, skillPath: string, name: string, sourceId: string, revision = 0) {
    // New imports after removal must not overwrite retained editable copies.
    // Existing entries keep their installed identity across later revisions.
    const identity = createHash('sha256').update(`${scan.repositoryId}:${sourceId}${revision ? `:${revision}` : ''}:${skillPath}`).digest('hex').slice(0, 16);
    return `github/${scan.repositoryId}/${identity}/${normalizeAgentUrlKey(name) || 'skill'}`;
  }
  function importSources({ saved, existing }: UrlImport) {
    // The enabled source supplying the connection may track another branch.
    const known = existing ? [existing] : [];
    if (saved && saved.id !== existing?.id) known.push(saved);
    return known;
  }
  async function authorizeImportUrls(tx: Db | Tx, guard: UrlImport, resolvedUrl: string) {
    // The submitted URL, its Git repository and GitHub's resolved name can have different policies.
    await guard.authorize(tx, 'skills.import');
    await guard.authorize(tx, 'skills.import', { sourceType: 'git', sourceLocator: guard.repositoryUrl });
    if (resolvedUrl !== guard.repositoryUrl) {
      await guard.authorize(tx, 'skills.import', { sourceType: 'git', sourceLocator: resolvedUrl });
    }
    if (guard.existing) await guard.authorize(tx, 'skills.edit', { sourceType: 'git', sourceLocator: guard.existing.repositoryUrl });
  }
  function assertImportSource(source: Pick<SourceRow, 'id' | 'revision' | 'removedAt' | 'repositoryUrl' | 'accessScope' | 'enabled' | 'connectionId'> | undefined, expected?: SkillSource) {
    if (!source || !expected || source.removedAt || source.id !== expected.id || source.revision !== expected.revision
      || source.accessScope !== expected.accessScope || source.repositoryUrl !== expected.repositoryUrl
      || source.enabled !== expected.enabled || source.connectionId !== expected.connectionId) {
      throw notFound('Skill source not found');
    }
  }
  async function checkImportSources(database: Db | Tx, companyId: string, known: SkillSource[]) {
    if (!known.length) return;
    // At most the connection owner and the resolved target. Don't reload
    // repository manifests or enumerate a company's other sources on retries.
    const current = await database.select({
      id: sources.id, revision: sources.revision, removedAt: sources.removedAt, repositoryUrl: sources.repositoryUrl,
      accessScope: sources.accessScope, enabled: sources.enabled, connectionId: sources.connectionId,
    }).from(sources).where(and(eq(sources.companyId, companyId), inArray(sources.id, known.map(source => source.id))));
    for (const source of known) assertImportSource(current.find(row => row.id === source.id), source);
  }
  async function checkImportRead(guard: UrlImport, resolvedUrl: string) {
    const known = importSources(guard);
    await authorizeImportUrls(db, guard, resolvedUrl);
    await checkImportSources(db, guard.companyId, known);
    await guard.member.checkRead(known);
  }
  async function checkImportConnection(guard: UrlImport) {
    // GitHubRead checks current grants on each provider call. Staging and lease
    // acquisition make no such call, so revalidate the chosen grant by ID only.
    const connectionId = guard.reader.connectionId ?? guard.saved?.connectionId;
    if (!connectionId) return;
    const { toolAccessService } = await import('./tool-access.js');
    const grants = await toolAccessService(db).githubReadGrantIds(guard.companyId, connectionId, guard.member.principal.userId ?? null);
    if (!grants.includes(guard.reader.grantId ?? null)) throw forbidden('GitHub authorization is unavailable.');
  }
  async function lockUrlImport(tx: Tx, guard: UrlImport, resolvedUrl: string) {
    const known = importSources(guard);
    const finish = await guard.member.lockImport(tx, known);
    await checkImportSources(tx, guard.companyId, known);
    await authorizeImportUrls(tx, guard, resolvedUrl);
    return finish;
  }
  async function authorizeImportKey(database: Db | Tx, guard: UrlImport,
    resource: { sourceType: 'git'; sourceLocator: string; skillKey: string; skillId?: string }) {
    if (guard.repositoryUrl !== resource.sourceLocator) {
      await guard.authorize(database, 'skills.import', { ...resource, sourceLocator: guard.repositoryUrl });
    }
    await guard.authorize(database, 'skills.import', resource);
  }
  async function authorizeImportTargets(database: Db | Tx, guard: UrlImport, sourceId: string, scan: ScannedSkillSource,
    candidates: ScannedSkillSource['skills'], next?: ScannedSkillSource['skills'][number]) {
    const source = guard.existing;
    // publish also writes metadata on installed paths outside the valid selection,
    // including paths no longer in the scan. Uninstalled exclusions have no target.
    const previous = source ? await database.select({ path: entries.path, skillId: entries.skillId, selection: entries.selection }).from(entries).where(and(
      eq(entries.companyId, guard.companyId), eq(entries.sourceId, sourceId), isNotNull(entries.skillId),
      next ? eq(entries.path, next.path) : undefined,
    )) : [];
    const ids = [...new Set(previous.flatMap(entry => entry.skillId ? [entry.skillId] : []))];
    const targets = source && ids.length ? await database.select({ id: companySkills.id, key: companySkills.key })
      .from(companySkills).where(and(eq(companySkills.companyId, guard.companyId), inArray(companySkills.id, ids),
        sharedSkillCondition(), source.accessScope === 'projects'
          ? eq(companySkills.accessSourceId, source.id) : isNull(companySkills.accessSourceId))) : [];
    const updates = next ? [next] : candidates;
    const installed = new Map<string, { skillId: string; skillKey: string }>();
    if (source) {
      const keys = new Map(targets.map(target => [target.id, target.key]));
      const paths = new Set(updates.map(candidate => candidate.path));
      for (const old of previous) {
        if (!old.skillId) continue;
        const skillKey = keys.get(old.skillId);
        if (!skillKey) throw skillImportConflict();
        const skill = { skillId: old.skillId, skillKey };
        const target = { ...skill, sourceType: 'git' as const, sourceLocator: source.repositoryUrl };
        const updating = paths.has(old.path);
        if (!updating || old.selection !== 'selected') await guard.authorize(database, 'skills.edit', target);
        if (updating) await guard.authorize(database, 'skills.update', target);
        installed.set(old.path, skill);
      }
    }
    for (const candidate of updates) {
      const skill = installed.get(candidate.path) ?? { skillKey: newSkillKey(scan, candidate.path, candidate.name, sourceId, source?.revision) };
      await authorizeImportKey(database, guard, { ...skill, sourceType: 'git', sourceLocator: scan.repositoryUrl });
    }
  }
  async function publish(tx: Tx, source: SourceRow, scan: ScannedSkillSource, selectedPaths: string[], excludedFolders: string[], context: SkillSourceContext, selectionReviewed: boolean, prepared: PreparedPackages, guard?: UrlImport): Promise<Omit<SkillSourceRefreshResult, 'source'>> {
    await tx.execute(sql`SET CONSTRAINTS paperclip_skill_runtime_changed DEFERRED`);
    const mode = scan.packageMode ?? 'skills';
    if (mode === 'repository' && scan.skills.length > 0 && (scan.repositoryPackage?.error || !scan.repositoryFiles?.length)) {
      throw unprocessable(scan.repositoryPackage?.error ?? 'Repository package has no files. Scan it again before importing.');
    }
    let repositorySnapshotId = mode === 'repository' ? prepared.values().next().value?.id : undefined;
    const hasSelected = scan.skills.some(candidate => selectedPaths.includes(candidate.path) && !candidate.error);
    const repositoryHash = mode === 'repository' && hasSelected ? skillSnapshotHash(scan.repositoryFiles!) : null;
    if (repositoryHash && !repositorySnapshotId) {
      // Compatibility writer for a rolling deployment. Never save an otherwise
      // unused repository when no valid skill is selected.
      const [saved] = await tx.insert(companySkillRepositorySnapshots).values({ companyId: source.companyId,
        contentHash: repositoryHash, fileInventory: scan.repositoryFiles! }).onConflictDoNothing().returning({ id: companySkillRepositorySnapshots.id });
      repositorySnapshotId = saved?.id ?? (await tx.select({ id: companySkillRepositorySnapshots.id })
        .from(companySkillRepositorySnapshots).where(and(eq(companySkillRepositorySnapshots.companyId, source.companyId),
          eq(companySkillRepositorySnapshots.contentHash, repositoryHash))))[0]!.id;
    }
    const previous = await tx.select().from(entries).where(and(eq(entries.companyId, source.companyId), eq(entries.sourceId, source.id)));
    const origin = { sourceType: 'git' as const, sourceLocator: scan.repositoryUrl };
    if (guard) {
      // Refresh touches metadata even for unselected and removed entries.
      // Never replace a hidden entry as if its previous skill were absent.
      const ids = [...new Set(previous.flatMap(entry => entry.skillId ? [entry.skillId] : []))];
      if (ids.length) {
        const locked = await tx.select({ id: companySkills.id }).from(companySkills).where(and(
          eq(companySkills.companyId, source.companyId), inArray(companySkills.id, ids),
          await skillAccessService(tx as unknown as Db).condition(source.companyId, 'shared'),
          source.accessScope === 'projects' ? eq(companySkills.accessSourceId, source.id) : isNull(companySkills.accessSourceId),
        )).orderBy(companySkills.id).for('update');
        if (locked.length !== ids.length) throw skillImportConflict();
      }
    }
    const imported: CompanySkill[] = [], updated: CompanySkill[] = [];
    const warnings = [...new Set([...scan.warnings, ...(scan.repositoryPackage?.warnings ?? [])])];
    let unchanged = 0;
    const selected = new Set(selectedPaths);
    const scanned = new Set(scan.skills.map(candidate => candidate.path));
    for (const chosen of selected) {
      if (!scanned.has(chosen) && !previous.some(entry => entry.path === chosen)) throw unprocessable('A selected skill was not found in this repository scan.');
    }
    for (const candidate of scan.skills) {
      const old = previous.find(entry => entry.path === candidate.path);
      const selection = selected.has(candidate.path) ? 'selected' as const
        : (selectionReviewed && (Boolean(old) || source.revision === 0)) || old?.selection === 'excluded' || excludedFolders.some(folder => !folder || candidate.path.startsWith(`${folder}/`)) ? 'excluded' as const : 'new' as const;
      let skillId = old?.skillId ?? null;
      const current = skillId ? await skills.getById(source.companyId, skillId, tx) : null;
      if (guard && skillId && !current) throw skillImportConflict();
      if (guard && current) {
        const target = { ...origin, skillId: current.id, skillKey: current.key, sourceLocator: source.repositoryUrl };
        const updating = selection === 'selected' && !candidate.error;
        if (!updating || selection !== old?.selection) await guard.authorize(tx, 'skills.edit', target);
        if (updating) await guard.authorize(tx, 'skills.update', target);
      }
      if (selection === 'selected' && !candidate.error) {
        const hash = repositoryHash ? createHash('sha256').update(`${repositoryHash}:${candidate.path}`).digest('hex') : skillSnapshotHash(candidate.files);
        const slug = normalizeAgentUrlKey(candidate.name) || 'skill';
        const key = current?.key ?? newSkillKey(scan, candidate.path, candidate.name, source.id, source.revision);
        if (guard) await authorizeImportKey(tx, guard, { ...origin, skillKey: key, ...(current ? { skillId: current.id } : {}) });
        const ownerRepo = scan.fullName.split('/');
        const metadata = { ...(current?.metadata ?? {}), sourceKind: 'github', hostname: 'github.com',
          owner: ownerRepo[0], repo: ownerRepo[1], ref: current?.metadata?.snapshotHash === hash && current.currentVersionId ? current.sourceRef : scan.commitSha, trackingRef: scan.trackingRef,
          repoSkillDir: path.posix.dirname(candidate.path) === '.' ? '' : path.posix.dirname(candidate.path),
          skillSourceId: source.id, skillSourcePath: candidate.path, skillSourceState: 'synced', snapshotHash: hash, packageMode: mode };
        const trustFiles = mode === 'repository' ? scan.repositoryFiles! : candidate.files;
        const values = { name: candidate.name, description: candidate.description, markdown: candidate.files.find(file => file.path === 'SKILL.md')!.content,
          accessSourceId: source.accessScope === 'projects' ? source.id : current?.accessSourceId ?? null,
          sourceType: 'github', sourceLocator: scan.repositoryUrl, sourceRef: current?.metadata?.snapshotHash === hash && current.currentVersionId ? current.sourceRef : scan.commitSha,
          fileInventory: candidate.files.map(({ path, kind }) => ({ path, kind })),
          trustLevel: trustFiles.some(file => file.kind === 'script' || file.executable) ? 'scripts_executables' : trustFiles.some(file => file.kind === 'asset' || file.kind === 'other') ? 'assets' : 'markdown_only',
          metadata, updatedAt: new Date() };
        const changed = !current?.currentVersionId || current.metadata?.snapshotHash !== hash;
        if (current && changed) await tx.update(companySkills).set(values).where(and(eq(companySkills.companyId, source.companyId), eq(companySkills.id, current.id)));
        else if (!current) {
          const input = { ...values, companyId: source.companyId, key, slug, installCount: 1 };
          const created = guard ? await insertImportedSkill(tx, input)
            : (await tx.insert(companySkills).values(input).returning({ id: companySkills.id }))[0];
          skillId = created!.id;
        }
        else if (current.metadata?.skillSourceState !== 'synced' || current.trustLevel !== values.trustLevel) {
          await tx.update(companySkills).set({ metadata, trustLevel: values.trustLevel }).where(and(eq(companySkills.companyId, source.companyId), eq(companySkills.id, current.id)));
        }
        const installed = (await skills.getById(source.companyId, skillId!, tx))!;
        if (guard && !installed) throw skillImportConflict();
        if (changed) {
          const version = await skills.createVersion(source.companyId, skillId!, { label: `GitHub ${scan.commitSha.slice(0, 8)}` }, context.actor, {
            database: tx, skipInventoryRefresh: true, skill: installed, fileInventory: candidate.files,
            packageSnapshotId: prepared.get(candidate.path)?.id,
            packageFileMap: repositorySnapshotId && prepared.has(candidate.path) ? candidate.files.map(file => ({ path: file.path, kind: file.kind,
              sourcePath: file.path === 'SKILL.md' ? candidate.path : path.posix.join(path.posix.dirname(candidate.path), file.path) })) : null,
            ...(repositorySnapshotId ? { repositorySnapshotId, repositorySkillPath: candidate.path } : {}),
          });
          installed.currentVersionId = version.id;
          (current ? updated : imported).push(installed);
        } else unchanged++;
        if (guard?.requested.has(candidate.path)) guard.imported.push(installed);
      } else if (current) {
        await tx.update(companySkills).set({ metadata: { ...current.metadata, skillSourceId: source.id, skillSourcePath: candidate.path,
          skillSourceState: selection !== 'selected' ? 'not_syncing' : 'update_failed' } }).where(and(eq(companySkills.companyId, source.companyId), eq(companySkills.id, current.id)));
      }
      if (candidate.error && selection === 'selected') warnings.push(`${candidate.path}: ${candidate.error}`);
      if (selection === 'selected') {
        warnings.push(...(candidate.inspection?.warnings.filter(warning => warning.includes('not included') || warning.includes('couldn’t be included')) ?? []));
        warnings.push(...(candidate.inspection?.references.map(reference => `${reference.resolvedPath} — Referenced by ${candidate.path}; not included.`) ?? []));
      }
      await tx.insert(entries).values({ companyId: source.companyId, sourceId: source.id, path: candidate.path, name: candidate.name,
        description: candidate.description, inspection: candidate.inspection ?? null, skillId, selection, present: true, error: candidate.error })
        .onConflictDoUpdate({ target: [entries.sourceId, entries.path], set: { name: candidate.name, description: candidate.description, inspection: candidate.inspection ?? null, skillId, selection, present: true, error: candidate.error } });
    }
    for (const old of previous.filter(entry => !scanned.has(entry.path))) {
      await tx.update(entries).set({ present: false, selection: selected.has(old.path) ? 'selected' : 'excluded', error: null }).where(eq(entries.id, old.id));
      if (old.skillId) {
        const current = await skills.getById(source.companyId, old.skillId, tx);
        if (guard) {
          if (!current) throw skillImportConflict();
          await guard.authorize(tx, 'skills.edit', { ...origin, sourceLocator: source.repositoryUrl, skillId: current.id, skillKey: current.key });
        }
        if (current) await tx.update(companySkills).set({ metadata: { ...current.metadata, skillSourceId: source.id, skillSourcePath: old.path, skillSourceState: 'removed' } }).where(and(eq(companySkills.companyId, source.companyId), eq(companySkills.id, old.skillId)));
      }
    }
    const publicationStore = skillPackageStore(tx as unknown as Db);
    for (const { id, restore } of new Map([...prepared.values()].map(saved => [saved.id, saved])).values()) {
      await publicationStore.bindRestore(source.companyId, id, restore);
    }
    // HEAD remains the default-branch alias across refreshes and branch renames.
    await tx.update(sources).set({ repositoryId: scan.repositoryId, repositoryUrl: scan.repositoryUrl, fullName: scan.fullName,
      packageMode: mode, repositoryPackage: scan.repositoryPackage ?? null,
      trackingRef: source.trackingRef === 'HEAD' ? 'HEAD' : scan.trackingRef, excludedFolders, lastSuccessAt: new Date(), lastScanCommit: scan.commitSha, lastScanTreeSha: scan.treeSha ?? null, lastError: null,
      revision: source.revision + 1, leaseToken: null, leaseExpiresAt: null, failureCount: 0, nextSyncAt: new Date(Date.now() + 5 * 60_000) }).where(scope(source.companyId, source.id));
    await context.audit(tx, source.id, 'company.skill_source_refreshed', { commit: scan.commitSha, importedCount: imported.length, updatedCount: updated.length, unchanged, warningCount: warnings.length });
    return { imported, updated, unchanged, warnings: [...new Set(warnings)] };
  }
  async function create(companyId: string, input: SkillSourceCreateRequest, context: SkillSourceContext, staged?: ScannedSkillSource, guard?: UrlImport) {
    await context.authorize('skills.import', { sourceType: 'git', sourceLocator: input.repositoryUrl });
    const reader = context.read(input.connectionId ?? null);
    const scan = staged ?? await scanGitHubSkills(input, reader);
    if (!context.projectBindingId && scan.trackingRef === scan.defaultBranch && (await list(companyId, guard && scan.repositoryUrl.toLowerCase())).some(source => source.repositoryUrl.toLowerCase() === scan.repositoryUrl.toLowerCase() && source.trackingRef === 'HEAD')) {
      throw conflict('This repository is already in Sources. Manage its skills there.');
    }
    const id = randomUUID();
    // New imports are authorized per generated skill identity too, before publishing.
    for (const candidate of scan.skills.filter(candidate => input.selectedPaths.includes(candidate.path) && !candidate.error)) {
      await context.authorize('skills.import', { sourceType: 'git', sourceLocator: scan.repositoryUrl,
        skillKey: newSkillKey(scan, candidate.path, candidate.name, id) });
    }
    // New sources have no lease transaction. Recheck after scanning before
    // package storage writes its own upload record, without locking across I/O.
    if (guard && skillPackageStorageEnabled()) {
      await db.transaction(async tx => {
        const finish = await lockUrlImport(tx, guard, scan.repositoryUrl);
        await finish();
      });
    }
    const prepared = await preparePackages(companyId, scan, input.selectedPaths, id, context.signal, guard);
    if (guard) await checkImportConnection(guard);
    context.signal?.throwIfAborted();
    const published = await db.transaction(async tx => {
      const finish = guard && await lockUrlImport(tx, guard, scan.repositoryUrl);
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
      const [source] = await tx.insert(sources).values({ id, companyId, repositoryId: scan.repositoryId, repositoryUrl: scan.repositoryUrl, fullName: scan.fullName,
        packageMode: scan.packageMode ?? 'skills', trackingRef: context.projectBindingId && input.trackingRef === 'HEAD' ? 'HEAD' : scan.trackingRef, connectionId: scan.connectionId ?? input.connectionId ?? null, lastAttemptAt: new Date(),
        accessScope: context.projectBindingId ? 'projects' : 'company', importNewSkills: Boolean(context.projectBindingId),
        refreshUserId: context.setup?.userId, refreshAgentId: context.setup?.agentId, refreshLocalTrusted: context.setup?.localTrusted ?? false, refreshGrantId: reader.grantId ?? context.setup?.grantId }).onConflictDoNothing().returning();
      if (!source) throw guard ? skillImportConflict() : conflict('This repository and branch are already in Sources. Manage its skills there.');
      if (context.projectBindingId) {
        const [binding] = await tx.select().from(projectSkillSources).where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.id, context.projectBindingId))).for('update');
        if (!binding?.active || (context.projectBindingLeaseToken && binding.leaseToken !== context.projectBindingLeaseToken)) throw conflict('Project repository changed during import.');
        await tx.update(projectSkillSources).set({ sourceId: source.id, status: 'ready', lastError: null }).where(eq(projectSkillSources.id, binding.id));
      }
      const result = await publish(tx, source, scan, input.selectedPaths, input.excludedFolders ?? [], context, true, prepared, guard);
      const published = { ...result, source: await detail(companyId, id, tx) };
      await finish?.();
      return published;
    });
    context.publishCommittedActivity?.();
    return published;
  }
  async function refresh(companyId: string, id: string, context: SkillSourceContext, selection?: SkillSourceSelectionRequest, staged?: ScannedSkillSource, options: { checkCommit?: boolean; automatic?: boolean; now?: Date; signal?: AbortSignal } = {}, guard?: UrlImport) {
    let source = await row(companyId, id);
    if (guard) assertImportSource(source, guard.existing);
    if (!source.enabled && !selection) throw conflict('This source is disconnected. Save its selection to reconnect.');
    await context.authorize(selection ? 'skills.edit' : 'skills.update', { sourceType: 'git', sourceLocator: source.repositoryUrl });
    if (selection) await authorizeSelection(source, selection.selectedPaths, context);
    if (selection && selection.revision !== source.revision) throw conflict('This source changed. Reload before saving your selection.');
    if (guard) await checkImportConnection(guard);
    const token = randomUUID();
    const [leased] = await db.transaction(async tx => {
      // URL imports have already waited on GitHub. The lease and lastAttemptAt
      // are a separate committed write, so pin current access here as well.
      const finish = guard && await lockUrlImport(tx, guard, staged?.repositoryUrl ?? source.repositoryUrl);
      if (guard && staged && selection) {
        const selected = new Set(selection.selectedPaths);
        await authorizeImportTargets(tx, guard, id, staged, staged.skills.filter(skill => selected.has(skill.path) && !skill.error));
      }
      if (!options.automatic) await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
      const rows = await tx.update(sources).set({ leaseToken: token, leaseExpiresAt: new Date(Date.now() + 10 * 60_000), lastAttemptAt: new Date() })
        .where(and(scope(companyId, id), eq(sources.revision, source.revision),
          guard && and(isNull(sources.removedAt), eq(sources.accessScope, source.accessScope), eq(sources.repositoryUrl, source.repositoryUrl)),
          or(isNull(sources.leaseToken), lt(sources.leaseExpiresAt, new Date())))).returning();
      await finish?.();
      return rows;
    });
    if (!leased) throw conflict('This source is refreshing or changed. Try again after it finishes.');
    source = leased;
    try {
      const connectionId = selection?.connectionId !== undefined ? selection.connectionId : source.connectionId;
      const reader = context.read(connectionId);
      if (options.checkCommit && source.repositoryId && source.lastScanCommit) {
        const repo = await reader(`/repos/${source.fullName}`, options.signal) as { id: number; default_branch: string };
        if (String(repo.id) !== source.repositoryId) throw conflict('The repository at this URL has changed identity. Add it as a new source.');
        const ref = source.trackingRef === 'HEAD' ? repo.default_branch : source.trackingRef;
        const head = await reader(`/repos/${source.fullName}/commits/${encodeURIComponent(ref)}`, options.signal) as { sha: string; commit?: { tree?: { sha?: string } } };
        const rawTreeSha = head.commit?.tree?.sha;
        const treeSha = rawTreeSha && /^[a-f0-9]{40}$/i.test(rawTreeSha) ? rawTreeSha.toLowerCase() : null;
        const [legacyDependencyFailure] = await db.select({ id: entries.id }).from(entries).where(and(
          eq(entries.companyId, companyId), eq(entries.sourceId, id),
          sql`${entries.error} like 'This skill depends on files that its imported package cannot provide.%'`,
        )).limit(1);
        if (!legacyDependencyFailure && (head.sha === source.lastScanCommit || (treeSha && treeSha === source.lastScanTreeSha))) {
          await db.transaction(async tx => {
            if (!options.automatic) await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
            const [locked] = await tx.select().from(sources).where(scope(companyId, id)).for('update');
            if (!locked || locked.leaseToken !== token || locked.revision !== source.revision) throw conflict('Source refresh changed. Try again.');
            await context.audit(tx, id, 'company.skill_source_checked', { commit: head.sha, unchangedTree: head.sha !== source.lastScanCommit });
            await tx.update(sources).set({ leaseToken: null, leaseExpiresAt: null, lastError: null, lastSuccessAt: new Date(), failureCount: 0, lastScanCommit: head.sha, lastScanTreeSha: treeSha ?? source.lastScanTreeSha,
              connectionId: reader.connectionId ?? source.connectionId, refreshGrantId: reader.grantId ?? source.refreshGrantId,
              nextSyncAt: new Date(Date.now() + 5 * 60_000) }).where(scope(companyId, id));
          });
          context.publishCommittedActivity?.();
          return { source: await detail(companyId, id), imported: [], updated: [], unchanged: (await detail(companyId, id)).entries.filter(entry => entry.selection === 'selected').length, warnings: [] };
        }
      }
      const packageMode = selection?.packageMode ?? (source.accessScope === 'projects' ? 'repository' : source.packageMode);
      if (options.automatic) await reserveAutomaticSkillWork(db, source, token, options.now ?? new Date());
      const scan = staged ?? await scanGitHubSkills({ repositoryUrl: source.repositoryUrl, trackingRef: source.trackingRef, packageMode }, reader, { signal: options.signal });
      if (options.automatic) await settleAutomaticSkillWork(db, companyId, id, token,
        packageMode === 'repository' && (scan.packageMode === 'skills' || scan.repositorySubset) ? {} : scan);
      if (source.repositoryId && source.repositoryId !== scan.repositoryId) throw conflict('The repository at this URL has changed identity. Add it as a new source.');
      const current = await detail(companyId, id);
      const includedRepositoryPaths = new Set(scan.repositoryFiles?.map(file => file.path));
      const omittedInstalledFiles = current.entries.some(entry => entry.skillId && current.repositoryPackage?.files.some(file => {
        if (scan.repositorySubset) return !includedRepositoryPaths.has(file.path);
        const root = path.posix.dirname(entry.path);
        return root !== '.' && !file.path.startsWith(`${root}/`);
      }));
      if (source.packageMode === 'repository' && (scan.packageMode === 'skills' || scan.repositorySubset)
        && selection?.packageMode !== 'skills' && current.entries.some(entry => entry.skillId)
        && (omittedInstalledFiles || (scan.packageMode === 'skills' && scan.skills.some(skill => skill.inspection?.references.length)))) {
        throw unprocessable('The repository exceeds the supported package size. Installed repository skills and their dependencies were kept. Reduce the repository package size before refreshing.');
      }
      const selectedPaths = selection?.selectedPaths ?? current.entries.filter(entry => entry.selection === 'selected').map(entry => entry.path);
      if (!selection && source.importNewSkills) {
        for (const candidate of scan.skills) {
          if (current.entries.some(entry => entry.path === candidate.path) || source.excludedFolders.some(folder => !folder || candidate.path.startsWith(`${folder}/`))) continue;
          selectedPaths.push(candidate.path);
        }
      }
      if (!guard) await authorizeScan(source, scan, selectedPaths, context);
      const prepared = await preparePackages(companyId, scan, selectedPaths, id, options.signal ?? context.signal, guard);
      if (guard) await checkImportConnection(guard);
      (options.signal ?? context.signal)?.throwIfAborted();
      const published = await db.transaction(async tx => {
        const finish = guard && await lockUrlImport(tx, guard, scan.repositoryUrl);
        if (!options.automatic) await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
        const [locked] = await tx.select().from(sources).where(scope(companyId, id)).for('update');
        if (!locked || locked.leaseToken !== token || locked.revision !== source.revision || locked.leaseExpiresAt! < new Date()) throw conflict('Source refresh expired or changed. Try again.');
        if (guard) assertImportSource(locked, guard.existing);
        const result = await publish(tx, locked, scan, selectedPaths, selection?.excludedFolders ?? source.excludedFolders, context, Boolean(selection), prepared, guard);
        if (selection || scan.connectionId !== undefined) await tx.update(sources).set({ ...(selection ? { enabled: true } : {}), connectionId: scan.connectionId ?? connectionId,
          ...(source.refreshGrantId === null && reader.grantId ? { refreshGrantId: reader.grantId } : {}),
          ...(selection?.connectionId !== undefined || (!source.refreshUserId && !source.refreshLocalTrusted && context.setup) ? { refreshUserId: context.setup?.userId, refreshAgentId: context.setup?.agentId ?? null, refreshLocalTrusted: context.setup?.localTrusted ?? false, refreshGrantId: reader.grantId ?? null } : {}) }).where(scope(companyId, id));
        const published = { ...result, source: await detail(companyId, id, tx) };
        await finish?.();
        return published;
      });
      context.publishCommittedActivity?.();
      return published;
    } catch (error) {
      // Provider errors have already been sanitized. Never persist arbitrary exception text.
      const message = error instanceof Error && 'status' in error ? error.message : 'Refresh failed. The installed skills were kept. Try again.';
      await db.transaction(async tx => {
        if (!options.automatic) await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
        if (guard) {
          await tx.update(sources).set({ leaseToken: null, leaseExpiresAt: null })
            .where(and(scope(companyId, id), eq(sources.leaseToken, token)));
          return;
        }
        await tx.update(sources).set({ leaseToken: null, leaseExpiresAt: null, lastError: options.signal?.aborted ? source.lastError : message, failureCount: options.signal?.aborted ? source.failureCount : source.failureCount + 1, nextSyncAt: options.signal?.aborted ? new Date() : skillSourceRetryAt(error, source.failureCount) }).where(and(scope(companyId, id), eq(sources.leaseToken, token)));
      });
      throw error;
    }
  }
  async function branches(companyId: string, id: string, input: SkillSourceBranchesQuery, context: SkillSourceContext, signal?: AbortSignal) {
    await skillAccessService(db).assertSource(companyId, id);
    const source = await row(companyId, id);
    await context.authorize('skills.edit', { sourceType: 'git', sourceLocator: source.repositoryUrl });
    return listSkillSourceBranches(source, context.read(input.connectionId ?? source.connectionId), signal);
  }
  async function settings(companyId: string, id: string, input: SkillSourceSettingsRequest, context: SkillSourceContext) {
    await skillAccessService(db).assertSource(companyId, id);
    const source = await row(companyId, id);
    await context.authorize('skills.edit', { sourceType: 'git', sourceLocator: source.repositoryUrl });
    // Validate a replacement connection before binding unattended work to it.
    let reader: GitHubRead | undefined;
    if (input.trackingRef !== undefined) {
      const [binding] = await db.select({ id: projectSkillSources.id }).from(projectSkillSources)
        .where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.sourceId, id), eq(projectSkillSources.active, true))).limit(1);
      if (source.accessScope === 'projects' || binding) throw unprocessable('Update the repository branch in its project settings.');
    }
    if (input.connectionId !== undefined || input.trackingRef !== undefined) {
      reader = context.read(input.connectionId !== undefined ? input.connectionId : source.connectionId);
      const repository = await reader(`/repos/${source.fullName}`) as { id: number; default_branch: string };
      if (source.repositoryId && String(repository.id) !== source.repositoryId) throw conflict('The repository at this URL has changed identity. Add it as a new source.');
      const requestedRef = input.trackingRef ?? source.trackingRef;
      const ref = requestedRef === 'HEAD' ? repository.default_branch : requestedRef;
      if (typeof ref !== 'string' || !ref) throw unprocessable('The selected branch or revision is unavailable.', { code: 'skill_source_ref_unavailable' });
      const commit = await reader(`/repos/${source.fullName}/commits/${encodeURIComponent(ref)}`) as { sha?: unknown } | null;
      if (!commit || typeof commit.sha !== 'string' || !/^[a-f0-9]{40}$/i.test(commit.sha)) throw unprocessable('The selected branch or revision is unavailable.', { code: 'skill_source_ref_unavailable' });
    }
    return db.transaction(async tx => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
      if (input.trackingRef !== undefined) {
        // Attachment/removal lock the source before changing its project bindings.
        await tx.select({ id: sources.id }).from(sources).where(scope(companyId, id)).for('update');
        const [binding] = await tx.select({ id: projectSkillSources.id }).from(projectSkillSources)
          .where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.sourceId, id), eq(projectSkillSources.active, true))).limit(1);
        if (binding) throw unprocessable('Update the repository branch in its project settings.');
        const [duplicate] = await tx.select({ id: sources.id }).from(sources).where(and(
          eq(sources.companyId, companyId), eq(sources.repositoryUrl, source.repositoryUrl), eq(sources.trackingRef, input.trackingRef), isNull(sources.removedAt), sql`${sources.id} <> ${id}`));
        if (duplicate) throw conflict('This repository and branch are already in Sources. Use that source; installed skills were kept.');
      }
      const [updated] = await tx.update(sources).set({
        ...(input.automaticUpdates !== undefined ? { automaticUpdates: input.automaticUpdates } : {}),
        ...(input.importNewSkills !== undefined ? { importNewSkills: input.importNewSkills } : {}),
        ...(input.connectionId !== undefined ? { connectionId: reader?.connectionId ?? input.connectionId,
          refreshUserId: context.setup?.userId, refreshAgentId: context.setup?.agentId ?? null,
          refreshLocalTrusted: context.setup?.localTrusted ?? false, refreshGrantId: reader?.grantId ?? null, lastError: null } : {}),
        ...(input.trackingRef !== undefined ? { trackingRef: input.trackingRef, lastError: null, failureCount: 0 } : {}),
        revision: sql`${sources.revision} + 1`, nextSyncAt: new Date(),
      }).where(and(scope(companyId, id), eq(sources.revision, input.revision), or(isNull(sources.leaseToken), lt(sources.leaseExpiresAt, new Date())))).returning();
      if (!updated) throw conflict('This source is refreshing or changed. Reload before saving.', { code: 'skill_source_settings_changed' });
      await context.audit(tx, id, 'company.skill_source_settings_updated', { automaticUpdates: updated.automaticUpdates, importNewSkills: updated.importNewSkills, connectionChanged: input.connectionId !== undefined,
        ...(input.trackingRef !== undefined ? { previousRef: source.trackingRef, trackingRef: updated.trackingRef } : {}) });
      return detail(companyId, id, tx);
    });
  }
  async function disconnect(companyId: string, id: string, context: SkillSourceContext, input: SkillSourceDisconnectRequest): Promise<SkillSourceDisconnectResult> {
    const member = isManualOnly() ? await skillAccessService(db).sourceMemberSession(
      companyId, context.actor.type === 'user' && !context.actor.agentId ? context.actor.userId : null,
    ) : null;
    const run = () => disconnectSource(companyId, id, context, input, member);
    return member ? member.run(run) : run();
  }
  async function disconnectSource(
    companyId: string, id: string, context: SkillSourceContext, input: SkillSourceDisconnectRequest, member: SourceMember | null,
  ) {
    const source = await detail(companyId, id);
    const manualProject = member !== null && source.accessScope === 'projects';
    if (manualProject && !source.projects?.length) throw notFound('Skill source not found');
    if (source.revision !== input.revision) throw conflict('This source changed. Reload before disconnecting.');
    await context.authorize('skills.edit', { sourceType: 'git', sourceLocator: source.repositoryUrl });
    const skillIds = [...new Set(source.entries.flatMap(entry => entry.skillId ? [entry.skillId] : []))];
    for (const skillId of skillIds) {
      const skill = await skills.getById(companyId, skillId);
      // A transient visibility loss must not skip the policy check for a
      // skill that becomes visible again during preparation or deletion.
      if (manualProject && !skill) throw notFound('Skill source not found');
      if (!skill) continue;
      const resource = { sourceType: 'git' as const, sourceLocator: source.repositoryUrl, skillId, skillKey: skill.key };
      await context.authorize(input.skills === 'delete' ? 'skills.remove' : 'skills.edit', resource);
      if (input.skills === 'copy') await context.authorize('skills.create', resource);
    }
    async function lock(tx: Tx) {
      await member?.lock(tx, source);
      const [locked] = await tx.select({ revision: sources.revision, removedAt: sources.removedAt, accessScope: sources.accessScope })
        .from(sources).where(scope(companyId, id)).for('update');
      if (!locked || locked.revision !== input.revision || (member && (locked.removedAt || locked.accessScope !== source.accessScope))) {
        throw conflict('This source changed. Reload before disconnecting.');
      }
      if (manualProject) {
        await tx.select({ id: projectSkillSources.id }).from(projectSkillSources)
          .where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.sourceId, id)))
          .orderBy(projectSkillSources.id).for('update');
      }
      await member?.recheck(tx, source);
    }
    async function remove(tx: Tx, copiedCount: number, deletedCount: number) {
      // Native bulk deletion can omit skills that disappeared between reads.
      if (manualProject && deletedCount + copiedCount !== skillIds.length) throw notFound('Skill source not found');
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillSourceSync);
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
      // Stop both pending attachments and an in-flight refresh before removing tracking.
      await tx.update(projectSkillSources).set({ active: false, leaseToken: null, leaseExpiresAt: null })
        .where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.sourceId, id)));
      if (source.accessScope === 'projects') {
        // Copies and forks keep this source identity as their dynamic access boundary.
        await tx.delete(entries).where(and(eq(entries.companyId, companyId), eq(entries.sourceId, id)));
        await tx.update(sources).set({ removedAt: new Date(), enabled: false, automaticUpdates: false,
          revision: sql`${sources.revision} + 1`, leaseToken: null, leaseExpiresAt: null })
          .where(scope(companyId, id));
      } else {
        await tx.delete(sources).where(scope(companyId, id));
      }
      await context.audit(tx, id, 'company.skill_source_disconnected', { skills: input.skills, skillIds, copiedCount, deletedCount });
      // The deferred copy trigger can itself wait on agent locks. Drain it
      // before the final clock check, still inside the disconnect transaction.
      if (member && input.skills === 'copy') await tx.execute(sql`SET CONSTRAINTS paperclip_skill_runtime_changed IMMEDIATE`);
      await member?.recheck(tx, source);
    }
    if (input.skills === 'delete') {
      const deleted = await skills.deleteSkills(companyId, skillIds, (tx, deleted) => remove(tx, 0, deleted.length), lock);
      return { id, copiedCount: 0, deletedCount: deleted.length };
    }
    let folderId: string | null = null;
    if (!member && skillIds.length && context.actor.type === 'user' && context.actor.userId) {
      const [user] = await db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, context.actor.userId));
      folderId = (await folderService(db).ensureMyFolder(companyId, context.actor.userId, user?.name ?? null)).id;
    }
    const prepared: Array<Awaited<ReturnType<typeof skills.prepareImportedSkillEditable>>> = [];
    for (const skillId of skillIds) prepared.push(await skills.prepareImportedSkillEditable(companyId, skillId));
    return db.transaction(async tx => {
      await tx.execute(sql`SET CONSTRAINTS paperclip_skill_runtime_changed DEFERRED`);
      await lock(tx);
      for (const candidate of prepared) await skills.makeImportedSkillEditable(candidate, context.actor, folderId, tx);
      await remove(tx, skillIds.length, 0);
      return { id, copiedCount: skillIds.length, deletedCount: 0 };
    });
  }

  async function importFromUrl(companyId: string, input: string, context: SkillSourceContext) {
    const parsed = parseSkillImportSourceInput(input);
    const url = new URL(parsed.resolvedSource);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const root = parts.slice(0, 2).map(encodeURIComponent).join('/').toLowerCase();
    const repository = parseGitHubSkillRepositoryUrl(`${url.origin}/${root}`);
    if (!repository || (parts.length > 2 && !['tree', 'blob'].includes(parts[2]!))) {
      throw unprocessable('Use a GitHub repository, folder, or SKILL.md URL.');
    }
    const { repositoryUrl, fullName } = repository;
    // The route may classify a Markdown URL as an external package. Check
    // the actual Git target before selecting a connection or probing refs.
    const authorizeRepository = () => context.authorize('skills.import', { sourceType: 'git', sourceLocator: repositoryUrl });
    await authorizeRepository();
    const previous = (await list(companyId, context.manualImport && repositoryUrl)).filter(source => source.repositoryUrl.toLowerCase() === repositoryUrl);
    let trackingRef: string | undefined;
    let prefix = '';
    let commitSha: string | undefined;
    // Prefer a saved authorization for compatibility imports. Every read still checks this caller.
    const saved = previous.find(source => source.enabled);
    const connectionId = saved?.connectionId ?? null;
    const reader = context.read(connectionId);
    const guard: UrlImport | undefined = context.manualImport ? {
      ...context.manualImport, companyId, saved: connectionId ? saved : undefined, reader, repositoryUrl, requested: new Set(), imported: [],
      existing: parts.length === 2 ? previous.find(source => source.trackingRef === 'HEAD') : undefined,
    } : undefined;
    let resolvedUrl = repositoryUrl;
    let resolvingRef = true;
    const checkRead = () => guard ? checkImportRead(guard, resolvedUrl) : authorizeRepository();
    const matchSource = (ref: string, defaultBranch: string) => previous.find(source =>
      source.trackingRef === ref || (source.trackingRef === 'HEAD' && ref === defaultBranch));
    // The scanner can resolve a moving ref and retry a package fallback on its
    // own. Guard the provider boundary too, preserving its limiter and live IDs.
    const read: GitHubRead = guard ? Object.assign(async (apiPath: string, signal?: AbortSignal) => {
      await checkRead();
      const result = await reader(apiPath, signal, checkRead);
      if (apiPath === `/repos/${fullName}` && result && typeof result === 'object') {
        // The default branch and a possible rename are known before the
        // scanner's next commit lookup or download.
        if (resolvingRef && 'default_branch' in result && typeof result.default_branch === 'string') {
          const ref = trackingRef && trackingRef !== 'HEAD' ? trackingRef : result.default_branch;
          guard.existing = matchSource(ref, result.default_branch);
        }
        if ('full_name' in result && typeof result.full_name === 'string') {
          resolvedUrl = parseGitHubSkillRepositoryUrl(`https://github.com/${result.full_name}`)?.repositoryUrl ?? resolvedUrl;
        }
      }
      return result;
    }, {
      withScan: reader.withScan,
      openSnapshot: async (...args: Parameters<GitHubRead['openSnapshot']>) => {
        resolvedUrl = args[0].repositoryUrl;
        await checkRead();
        return reader.openSnapshot(args[0], args[1], checkRead);
      },
    }) : reader;
    if (guard) Object.defineProperties(read, {
      connectionId: { get: () => reader.connectionId },
      grantId: { get: () => reader.grantId },
    });
    if (parts.length > 2) {
      const suffix = parts.slice(3);
      // GitHub URLs do not delimit slash-containing refs. Resolve the longest valid ref.
      // Scannable paths are at most 64 levels deep, even for refs containing slashes.
      const minimum = guard ? Math.max(1, suffix.length - 64) : 1;
      for (let count = suffix.length; count >= minimum; count--) {
        const candidate = suffix.slice(0, count).join('/');
        if (guard) guard.existing = previous.find(source => source.trackingRef === candidate);
        try {
          const commit = await read(`/repos/${fullName}/commits/${encodeURIComponent(candidate)}`) as { sha: string };
          trackingRef = candidate; commitSha = commit.sha; prefix = suffix.slice(count).join('/'); break;
        } catch (error) {
          if (!(error instanceof Error && 'details' in error && (error.details as { status?: number })?.status === 404)) throw error;
          if (!guard && count > 1) await authorizeRepository();
        }
      }
      if (!trackingRef) throw unprocessable('GitHub branch or commit was not found.');
      if (!guard) await authorizeRepository();
    }
    if (guard) await checkRead();
    let scan = await scanGitHubSkills({ repositoryUrl, trackingRef, commitSha }, read);
    resolvingRef = false;
    const existing = matchSource(scan.trackingRef, scan.defaultBranch);
    if (guard) guard.existing = existing;
    if (existing?.packageMode === 'repository' || existing?.accessScope === 'projects') {
      resolvedUrl = scan.repositoryUrl;
      await checkRead();
      if (!guard && scan.repositoryUrl !== repositoryUrl) await context.authorize('skills.import', { sourceType: 'git', sourceLocator: scan.repositoryUrl });
      scan = await scanGitHubSkills({ repositoryUrl, trackingRef: scan.trackingRef, commitSha: scan.commitSha, packageMode: 'repository' }, read);
    }
    const selectedPaths = scan.candidates.filter(candidate =>
      (!prefix || candidate.path === prefix || candidate.path.startsWith(`${prefix}/`)) &&
      (!parsed.requestedSkillSlug || normalizeAgentUrlKey(candidate.name) === parsed.requestedSkillSlug || candidate.path.split('/').at(-2) === parsed.requestedSkillSlug)
    ).map(candidate => candidate.path);
    if (!selectedPaths.length) throw unprocessable('No matching SKILL.md files were found in this repository.');
    if (guard) guard.requested = new Set(selectedPaths);
    const result = existing
      ? await refresh(companyId, existing.id, context, { revision: existing.revision, selectedPaths: [...new Set([...existing.entries.filter(entry => entry.selection === 'selected').map(entry => entry.path), ...selectedPaths])], excludedFolders: existing.excludedFolders }, scan, {}, guard)
      : await create(companyId, { repositoryUrl: scan.repositoryUrl, trackingRef: scan.trackingRef, commitSha: scan.commitSha, connectionId, selectedPaths }, context, scan, guard);
    if (guard) return { imported: guard.imported, warnings: result.warnings };
    const imported = await Promise.all(result.source.entries.filter(entry => selectedPaths.includes(entry.path) && entry.skillId && !entry.error).map(entry => skills.getById(companyId, entry.skillId!)));
    return { imported: imported.filter((skill): skill is CompanySkill => Boolean(skill)), warnings: result.warnings };
  }
  return { list, detail, sourceForSkill, discover, preview, create, refresh, branches, settings, disconnect, importFromUrl };
}
