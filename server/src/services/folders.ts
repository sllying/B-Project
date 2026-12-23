import { and, asc, eq, max, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySkills, companySkillSources, folders, routines } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import type {
  CreateFolder,
  Folder,
  FolderKind,
  FolderListResult,
  MoveFolder,
  MoveFolderItem,
  UpdateFolder,
} from "@paperclipai/shared";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import { isManualOnly } from "./agent-invokability.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { currentSkillActor, skillAccessService } from "./skill-access.js";

const MAX_FOLDER_DEPTH = 4;
const RESERVED_SKILL_ROOTS = new Set(["bundled", "my", "projects"]);
const RESERVED_CHILD_ROOT_SYSTEM_KEYS = new Set(["my", "projects"]);

type FolderRow = typeof folders.$inferSelect;
type SkillFolderOptions = {
  allowBundled?: boolean;
  sharingScope?: string;
  accessSourceId?: string | null;
};

// Only system keys establish an audience. Slugs and names are user editable.
// Walk from roots so cycles, orphans and malformed mixed-domain branches stay
// out of the result without making unrelated folders unavailable.
function skillFolderDomains(rows: FolderRow[]) {
  const children = new Map<string | null, FolderRow[]>();
  for (const row of rows) {
    const siblings = children.get(row.parentId) ?? [];
    siblings.push(row);
    children.set(row.parentId, siblings);
  }
  const domains = new Map<string, string>();
  const queue = [...(children.get(null) ?? [])];
  for (const row of queue) {
    const parent = row.parentId ? domains.get(row.parentId) : null;
    const key = row.systemKey;
    let domain: string;
    if (key === null && !RESERVED_CHILD_ROOT_SYSTEM_KEYS.has(parent ?? "")) domain = parent ?? "company";
    else if (!parent && key && RESERVED_SKILL_ROOTS.has(key)) domain = key;
    else if ((!parent || parent === "my") && key?.startsWith("my:") && key.length > 3) domain = key;
    else if ((!parent || parent === "projects") && key?.startsWith("project:") && isUuidLike(key.slice(8))) domain = key;
    else if (parent === "bundled" && key?.startsWith("bundled:")) domain = "bundled";
    else continue;
    domains.set(row.id, domain);
    for (const child of children.get(row.id) ?? []) queue.push(child);
  }
  return domains;
}

function isPostgresError(error: unknown, code: string) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function normalizeName(name: string) {
  return name.trim();
}

function normalizeColor(color: string | null | undefined) {
  if (color === undefined) return undefined;
  const trimmed = color?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeFolderSlug(value: string) {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
  return slug || "folder";
}

function buildFolderViews(rows: FolderRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const views = new Map<string, Folder>();
  const visiting = new Set<string>();

  function resolve(row: FolderRow): Folder {
    const existing = views.get(row.id);
    if (existing) return existing;
    if (visiting.has(row.id)) throw unprocessable("Folder hierarchy contains a cycle");
    visiting.add(row.id);
    const parent = row.parentId ? byId.get(row.parentId) : null;
    if (row.parentId && !parent) throw unprocessable("Folder hierarchy contains an invalid parent");
    const parentView = parent ? resolve(parent) : null;
    const view: Folder = {
      ...row,
      parentId: row.parentId ?? null,
      systemKey: row.systemKey ?? null,
      color: row.color ?? null,
      path: parentView ? `${parentView.path}/${row.slug}` : row.slug,
      depth: (parentView?.depth ?? 0) + 1,
    };
    visiting.delete(row.id);
    views.set(row.id, view);
    return view;
  }

  for (const row of rows) resolve(row);
  return views;
}

export function folderService(db: Db, actor?: AuthorizationActor, mutationLockHeld = false) {
  // Shared skill services can outlive a request. Resolve their caller at use time.
  const viewer = () => actor ?? currentSkillActor();
  const access = () => skillAccessService(db, viewer());

  async function withCompanyFolderLock<T>(companyId: string, operation: (lockedDb: Db) => Promise<T>) {
    if (mutationLockHeld) return operation(db);
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:folders:${companyId}`}, 0))`);
      return operation(tx as unknown as Db);
    });
  }

  async function getRows(companyId: string, kind: FolderKind) {
    return db
      .select()
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.kind, kind)))
      .orderBy(asc(folders.position), asc(folders.name), asc(folders.id));
  }

  async function getFolderRow(companyId: string, folderId: string) {
    return db
      .select()
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)))
      .then((rows) => rows[0] ?? null);
  }

  async function readableRows(companyId: string, kind: FolderKind) {
    const rows = await getRows(companyId, kind);
    if (kind !== "skill" || !isManualOnly()) return rows;
    return readableSkillRows(companyId, rows, skillFolderDomains(rows));
  }

  async function readableSkillRows(companyId: string, rows: FolderRow[], domains: Map<string, string>) {
    const caller = viewer();
    const permissions = access();
    if (!permissions.canReadCompany(companyId)) return [];

    // The system key and path themselves identify a person or a project, even
    // for an empty folder. Descendants inherit the same restriction.
    const allowed = new Set(["company", "bundled", "my", "projects"]);
    if (caller?.userId && rows.some(row => row.systemKey === `my:${caller.userId}`)) {
      try {
        await permissions.assertPrivateCreator(companyId, caller.userId);
        allowed.add(`my:${caller.userId}`);
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 403)) throw error;
      }
    }
    const projects = rows.flatMap(row => row.systemKey?.startsWith("project:") ? [row.systemKey.slice(8)] : [])
      .filter(isUuidLike);
    if (caller && projects.length) {
      const decisions = await authorizationService(db).decideReads(caller,
        projects.map(projectId => ({ type: "project", companyId, projectId })));
      projects.forEach((id, index) => { if (decisions[index]?.allowed) allowed.add(`project:${id}`); });
    }
    // Omit gaps in system positions that would count other members or projects.
    let projectPosition = 0;
    return rows.filter(row => allowed.has(domains.get(row.id) ?? "")).map(row => {
      if (row.systemKey?.startsWith("my:")) return { ...row, position: 0 };
      if (row.systemKey?.startsWith("project:")) return { ...row, position: projectPosition++ };
      return row;
    });
  }

  async function readableSkillFolderIds(companyId: string): Promise<string[]> {
    return (await readableRows(companyId, "skill")).map(row => row.id);
  }

  async function getFolder(companyId: string, folderId: string) {
    const row = await getFolderRow(companyId, folderId);
    if (!row) return null;
    const views = buildFolderViews(await readableRows(companyId, row.kind));
    return views.get(row.id) ?? null;
  }

  // A grant can lapse while waiting on a write. Throw inside the transaction
  // so we roll back instead of committing and returning an unusable result.
  async function requireFolder(companyId: string, folderId: string) {
    const folder = await getFolder(companyId, folderId);
    if (!folder) throw notFound("Folder not found");
    return folder;
  }

  async function assertNoSlugConflict(
    companyId: string,
    kind: FolderKind,
    parentId: string | null,
    slug: string,
    excludeFolderId?: string,
  ) {
    const existing = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, kind),
        parentId === null ? sql`${folders.parentId} is null` : eq(folders.parentId, parentId),
        eq(folders.slug, slug),
      ))
      .then((rows) => rows[0] ?? null);
    if (existing && existing.id !== excludeFolderId) {
      throw conflict("Folder slug already exists under this parent");
    }
  }

  async function nextPosition(companyId: string, kind: FolderKind, parentId: string | null) {
    const row = await db
      .select({ value: max(folders.position) })
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, kind),
        parentId === null ? sql`${folders.parentId} is null` : eq(folders.parentId, parentId),
      ))
      .then((rows) => rows[0] ?? null);
    return Number(row?.value ?? -1) + 1;
  }

  async function routineCounts(companyId: string) {
    return db
      .select({ folderId: routines.folderId, count: sql<number>`count(*)::int` })
      .from(routines)
      .where(eq(routines.companyId, companyId))
      .groupBy(routines.folderId);
  }

  async function skillCounts(companyId: string) {
    return db
      .select({ folderId: companySkills.folderId, count: sql<number>`count(*)::int` })
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), await access().condition(companyId)))
      .groupBy(companySkills.folderId);
  }

  async function list(companyId: string, kind: FolderKind): Promise<FolderListResult> {
    const [folderRows, countRows] = await Promise.all([
      readableRows(companyId, kind),
      kind === "routine" ? routineCounts(companyId) : skillCounts(companyId),
    ]);
    const views = buildFolderViews(folderRows);
    const countsByFolderId = new Map<string | null, number>();
    for (const row of countRows) {
      // A shared skill can sit in another member's personal folder.
      const id = row.folderId && !views.has(row.folderId) && kind === "skill" && isManualOnly() ? null : row.folderId;
      countsByFolderId.set(id, (countsByFolderId.get(id) ?? 0) + Number(row.count ?? 0));
    }
    return {
      kind,
      folders: folderRows.map((row) => ({
        ...views.get(row.id)!,
        itemCount: countsByFolderId.get(row.id) ?? 0,
      })),
      allCount: Array.from(countsByFolderId.values()).reduce((sum, count) => sum + count, 0),
      unfiledCount: countsByFolderId.get(null) ?? 0,
    };
  }

  function isReservedRootSlug(kind: FolderKind, parentId: string | null, slug: string) {
    return kind === "skill" && parentId === null && RESERVED_SKILL_ROOTS.has(slug);
  }

  async function isBundledFolder(companyId: string, folderId: string) {
    const rows = await getRows(companyId, "skill");
    if (isManualOnly()) return skillFolderDomains(rows).get(folderId) === "bundled";
    const views = buildFolderViews(rows);
    let current = views.get(folderId);
    while (current?.parentId && current.systemKey !== "bundled") current = views.get(current.parentId);
    return current?.systemKey === "bundled";
  }

  async function assertMutableFolder(companyId: string, folder: Folder) {
    if (folder.systemKey || (folder.kind === "skill" && await isBundledFolder(companyId, folder.id))) {
      throw forbidden("System-managed folders cannot be changed");
    }
  }

  async function assertCanDetachSkills(companyId: string, folderId: string) {
    // Same-domain path edits do not change skill assignments or access.
    // Only DELETE triggers ON DELETE SET NULL. Fence new FK assignments,
    // then lock the affected skills in order without exposing their IDs.
    await db.select({ id: folders.id }).from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.kind, "skill"), eq(folders.id, folderId)))
      .for("update");
    const affected = and(eq(companySkills.companyId, companyId), eq(companySkills.folderId, folderId));
    await db.select({ locked: sql`1` }).from(companySkills).where(affected).orderBy(asc(companySkills.id)).for("update");
    // Resolve source grants and the active session after any lock wait.
    await requireFolder(companyId, folderId);
    const condition = await access().condition(companyId);
    const [blocked] = await db.select({ blocked: sql`1` }).from(companySkills)
      .where(and(affected, sql`(${condition}) is not true`)).limit(1);
    if (blocked) throw notFound("Folder not found");
  }

  async function validateParent(companyId: string, kind: FolderKind, parentId: string | null) {
    if (!parentId) return null;
    const parent = await getFolder(companyId, parentId);
    if (!parent || parent.kind !== kind) throw notFound("Parent folder not found");
    if (kind === "skill" && await isBundledFolder(companyId, parent.id)) throw forbidden("Bundled folders are read-only");
    if (
      parent.kind === "skill"
      && parent.parentId === null
      && (RESERVED_CHILD_ROOT_SYSTEM_KEYS.has(parent.systemKey ?? "") || RESERVED_CHILD_ROOT_SYSTEM_KEYS.has(parent.slug))
    ) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    return parent;
  }

  async function create(companyId: string, input: CreateFolder): Promise<Folder> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).create(companyId, input));
    }
    const parentId = input.parentId ?? null;
    const parent = await validateParent(companyId, input.kind, parentId);
    if ((parent?.depth ?? 0) + 1 > MAX_FOLDER_DEPTH) {
      throw unprocessable(`Folder depth cannot exceed ${MAX_FOLDER_DEPTH}`);
    }
    const name = normalizeName(input.name);
    const slug = input.slug ?? normalizeFolderSlug(name);
    if (isReservedRootSlug(input.kind, parentId, slug)) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    await assertNoSlugConflict(companyId, input.kind, parentId, slug);
    const position = input.position ?? await nextPosition(companyId, input.kind, parentId);
    let row: FolderRow;
    try {
      row = await db
        .insert(folders)
        .values({ companyId, kind: input.kind, parentId, name, slug, color: normalizeColor(input.color) ?? null, position })
        .returning()
        .then((rows) => rows[0]!);
    } catch (error) {
      if (isPostgresError(error, "23505")) throw conflict("Folder slug already exists under this parent");
      throw error;
    }
    return requireFolder(companyId, row.id);
  }

  async function update(companyId: string, folderId: string, patch: UpdateFolder): Promise<Folder | null> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).update(companyId, folderId, patch));
    }
    const existing = await getFolder(companyId, folderId);
    if (!existing) return null;
    await assertMutableFolder(companyId, existing);
    const name = patch.name === undefined ? existing.name : normalizeName(patch.name);
    const slug = patch.slug ?? (patch.name === undefined ? existing.slug : normalizeFolderSlug(name));
    if (isReservedRootSlug(existing.kind, existing.parentId, slug)) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    await assertNoSlugConflict(companyId, existing.kind, existing.parentId, slug, existing.id);
    try {
      await db
        .update(folders)
        .set({
          name,
          slug,
          color: patch.color === undefined ? existing.color : normalizeColor(patch.color),
          position: patch.position ?? existing.position,
          updatedAt: new Date(),
        })
        .where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)));
    } catch (error) {
      if (isPostgresError(error, "23505")) throw conflict("Folder slug already exists under this parent");
      throw error;
    }
    return requireFolder(companyId, folderId);
  }

  function descendantIdsFromRows(rows: FolderRow[], folderId: string) {
    if (!rows.some((row) => row.id === folderId)) throw notFound("Folder not found");
    const children = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.parentId) continue;
      children.set(row.parentId, [...(children.get(row.parentId) ?? []), row.id]);
    }
    const result = new Set([folderId]);
    const queue = [folderId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const childId of children.get(current) ?? []) {
        if (result.has(childId)) throw unprocessable("Folder hierarchy contains a cycle");
        result.add(childId);
        queue.push(childId);
      }
    }
    return result;
  }

  async function descendantIds(companyId: string, kind: FolderKind, folderId: string) {
    return descendantIdsFromRows(await readableRows(companyId, kind), folderId);
  }

  async function moveFolder(companyId: string, folderId: string, input: MoveFolder): Promise<Folder | null> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).moveFolder(companyId, folderId, input));
    }
    const existing = await getFolder(companyId, folderId);
    if (!existing) return null;
    await assertMutableFolder(companyId, existing);
    const parentId = input.parentId === undefined ? existing.parentId : input.parentId;
    if (parentId === existing.id) throw unprocessable("A folder cannot be its own parent");
    const rows = await getRows(companyId, existing.kind);
    const descendants = descendantIdsFromRows(rows, existing.id);
    if (parentId && descendants.has(parentId)) throw unprocessable("A folder cannot be moved into its own subtree");
    const parent = await validateParent(companyId, existing.kind, parentId);
    const domains = existing.kind === "skill" && isManualOnly() ? skillFolderDomains(rows) : null;
    if (domains) {
      const current = domains.get(existing.id);
      if (!current || current !== (parent ? domains.get(parent.id) : "company")
        || [...descendants].some(id => domains.get(id) !== current)) {
        throw forbidden("Skill folders cannot move between access scopes");
      }
    }
    const views = buildFolderViews(domains ? rows.filter(row => domains.has(row.id)) : rows);
    const relativeDepth = Math.max(...Array.from(descendants).map((id) => views.get(id)!.depth - existing.depth + 1));
    if ((parent?.depth ?? 0) + relativeDepth > MAX_FOLDER_DEPTH) {
      throw unprocessable(`Folder depth cannot exceed ${MAX_FOLDER_DEPTH}`);
    }
    if (isReservedRootSlug(existing.kind, parentId, existing.slug)) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    await assertNoSlugConflict(companyId, existing.kind, parentId, existing.slug, existing.id);
    try {
      await db
        .update(folders)
        .set({ parentId, position: input.position, updatedAt: new Date() })
        .where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)));
    } catch (error) {
      if (isPostgresError(error, "23505")) throw conflict("Folder slug already exists under this parent");
      if (isPostgresError(error, "23503")) throw conflict("Parent folder changed during move");
      throw error;
    }
    return requireFolder(companyId, folderId);
  }

  async function deleteFolder(companyId: string, folderId: string): Promise<Folder | null> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).deleteFolder(companyId, folderId));
    }
    const existing = await getFolder(companyId, folderId);
    if (!existing) return null;
    await assertMutableFolder(companyId, existing);
    const child = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.parentId, folderId)))
      .then((rows) => rows[0] ?? null);
    if (child) throw conflict("Move or delete nested folders first");
    if (existing.kind === "skill" && isManualOnly()) {
      await assertCanDetachSkills(companyId, existing.id);
    }
    try {
      await db.delete(folders).where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)));
    } catch (error) {
      if (isPostgresError(error, "23503")) throw conflict("Move or delete nested folders first");
      throw error;
    }
    return existing;
  }

  async function assertPlacement(companyId: string, domain: string, options: SkillFolderOptions) {
    const { sharingScope, accessSourceId } = options;
    if (sharingScope === "private" && domain === `my:${viewer()?.userId}`) {
      // readableSkillRows already verified the live personal session. A
      // retained project restriction still applies to private forks.
      if (accessSourceId) await access().assertSource(companyId, accessSourceId);
      return;
    }
    if (sharingScope === "company") {
      if (!accessSourceId && domain === "company") return;
      if (accessSourceId) {
        const [source] = await db.select({ id: companySkillSources.id, scope: companySkillSources.accessScope })
          .from(companySkillSources)
          .where(and(eq(companySkillSources.companyId, companyId), eq(companySkillSources.id, accessSourceId)));
        if (source?.scope === "company" && domain === "company") return;
        if (source?.scope === "projects" && domain.startsWith("project:")) {
          const bindings = await access().projectIds(companyId, accessSourceId);
          if (bindings.some(binding => domain === `project:${binding.projectId}`)) return;
        }
      }
    }
    throw forbidden("Skill and folder access scopes must match");
  }

  // Writers call this inside the company folder lock, after locking any
  // existing skill. A read-only folder filter need not supply a skill scope.
  async function validateSkillFolder(companyId: string, folderId: string, options?: SkillFolderOptions, fromId?: string | null) {
    if (isManualOnly()) {
      const rows = await getRows(companyId, "skill");
      const domains = skillFolderDomains(rows);
      const views = buildFolderViews(await readableSkillRows(companyId, rows, domains));
      const folder = views.get(folderId.toLowerCase());
      const domain = folder && domains.get(folder.id);
      if (!folder || !domain) throw notFound("Skill folder not found");
      if (domain === "bundled" && !options?.allowBundled) throw forbidden("Bundled folders are read-only");
      if (options?.sharingScope !== undefined) {
        if (fromId && !views.has(fromId)) throw notFound("Skill not found");
        if (fromId && domains.get(fromId) !== domain) throw forbidden("Skills cannot move between folder access scopes");
        await assertPlacement(companyId, domain, options);
      }
      return folder;
    }
    const folder = await getFolder(companyId, folderId);
    if (!folder || folder.kind !== "skill") throw notFound("Skill folder not found");
    if (!options?.allowBundled && await isBundledFolder(companyId, folder.id)) {
      throw forbidden("Bundled folders are read-only");
    }
    return folder;
  }

  async function moveItem(companyId: string, input: MoveFolderItem): Promise<{
    kind: FolderKind; itemId: string; folderId: string | null;
  }> {
    if (input.kind === "skill" && isManualOnly() && !mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).moveItem(companyId, input));
    }
    if (input.folderId) {
      const target = await getFolder(companyId, input.folderId);
      if (!target) throw notFound("Folder not found");
      if (target.kind !== input.kind) throw unprocessable("Folder kind must match item kind");
      if (target.kind === "skill" && !isManualOnly() && await isBundledFolder(companyId, target.id)) {
        throw forbidden("Bundled folders are read-only");
      }
    }
    if (input.kind === "routine") {
      const row = await db
        .update(routines)
        .set({ folderId: input.folderId ?? null, updatedAt: new Date() })
        .where(and(eq(routines.companyId, companyId), eq(routines.id, input.itemId)))
        .returning({ id: routines.id, folderId: routines.folderId })
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Routine not found");
      return { kind: input.kind, itemId: row.id, folderId: row.folderId ?? null };
    }
    const skillScope = async () => and(eq(companySkills.companyId, companyId), eq(companySkills.id, input.itemId),
      await access().condition(companyId));
    const existing = await db
      .select({
        id: companySkills.id,
        folderId: companySkills.folderId,
        sharingScope: companySkills.sharingScope,
        accessSourceId: companySkills.accessSourceId,
      })
      .from(companySkills)
      .where(await skillScope())
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!existing) throw notFound("Skill not found");
    if (isManualOnly() && input.folderId) {
      await validateSkillFolder(companyId, input.folderId, existing, existing.folderId);
    } else if (existing.folderId && await isBundledFolder(companyId, existing.folderId)) {
      // A caller who can manage the skill may unfile a legacy mismatch
      // without seeing its previous path. Bundled skills remain immutable.
      throw forbidden("Bundled skills cannot be moved");
    }
    const row = await db
      .update(companySkills)
      .set({ folderId: input.folderId ?? null, updatedAt: new Date() })
      .where(await skillScope())
      .returning({ id: companySkills.id, folderId: companySkills.folderId })
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Skill not found");
    return { kind: input.kind, itemId: row.id, folderId: row.folderId ?? null };
  }

  async function uniqueSiblingSlug(companyId: string, parentId: string | null, baseSlug: string, stableSuffix: string) {
    const siblingSlugs = new Set(await db
      .select({ slug: folders.slug })
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, "skill"),
        parentId === null ? sql`${folders.parentId} is null` : eq(folders.parentId, parentId),
      ))
      .then((rows) => rows.map((row) => row.slug)));
    if (!siblingSlugs.has(baseSlug)) return baseSlug;
    const suffix = normalizeFolderSlug(stableSuffix).slice(0, 24);
    let candidate = `${baseSlug}-${suffix}`;
    let duplicateNumber = 2;
    while (siblingSlugs.has(candidate)) {
      candidate = `${baseSlug}-${suffix}-${duplicateNumber}`;
      duplicateNumber += 1;
    }
    return candidate;
  }

  async function findSystemFolder(companyId: string, systemKey: string) {
    return db
      .select()
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, "skill"),
        eq(folders.systemKey, systemKey),
      ))
      .then((rows) => rows[0] ?? null);
  }

  async function insertSystemFolder(input: {
    companyId: string;
    parentId: string | null;
    name: string;
    slug: string;
    systemKey: string;
  }) {
    const inserted = await db
      .insert(folders)
      .values({
        companyId: input.companyId,
        kind: "skill",
        parentId: input.parentId,
        name: input.name,
        slug: input.slug,
        systemKey: input.systemKey,
        position: await nextPosition(input.companyId, "skill", input.parentId),
      })
      .onConflictDoNothing()
      .returning({ id: folders.id })
      .then((rows) => rows[0] ?? null);
    if (inserted) return requireFolder(input.companyId, inserted.id);
    const existing = await findSystemFolder(input.companyId, input.systemKey);
    return existing ? requireFolder(input.companyId, existing.id) : null;
  }

  async function ensureContainer(companyId: string, slug: "bundled" | "my" | "projects", name: string) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existingSystem = await findSystemFolder(companyId, slug);
      if (existingSystem) return requireFolder(companyId, existingSystem.id);
      const squatted = await db
        .select({ id: folders.id, systemKey: folders.systemKey })
        .from(folders)
        .where(and(
          eq(folders.companyId, companyId),
          eq(folders.kind, "skill"),
          sql`${folders.parentId} is null`,
          eq(folders.slug, slug),
        ))
        .then((rows) => rows[0] ?? null);
      if (squatted) {
        if (isManualOnly() && squatted.systemKey) throw conflict("Reserved folder slug is already in use");
        await db
          .update(folders)
          .set({ slug: await uniqueSiblingSlug(companyId, null, slug, squatted.id.slice(0, 8)), updatedAt: new Date() })
          .where(and(eq(folders.companyId, companyId), eq(folders.id, squatted.id)));
      }
      const created = await insertSystemFolder({ companyId, parentId: null, name, slug, systemKey: slug });
      if (created) return created;
    }
    throw conflict(`Could not create ${name} folder`);
  }

  async function uniqueSystemSlug(
    companyId: string,
    parentId: string,
    baseSlug: string,
    systemKey: string,
    stableSuffix = systemKey.split(":").at(-1) ?? systemKey,
  ) {
    const existingSystem = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.kind, "skill"), eq(folders.systemKey, systemKey)))
      .then((rows) => rows[0] ?? null);
    if (existingSystem) return { id: existingSystem.id, slug: null };
    return {
      id: null,
      slug: await uniqueSiblingSlug(companyId, parentId, baseSlug, stableSuffix),
    };
  }

  async function ensureMyFolder(companyId: string, userId: string, userName: string | null, requestedSlug?: string | null): Promise<Folder> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).ensureMyFolder(companyId, userId, userName, requestedSlug));
    }
    if (isManualOnly()) await access().assertPrivateCreator(companyId, userId);
    const parent = await ensureContainer(companyId, "my", "My Skills");
    const systemKey = `my:${userId}`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await uniqueSystemSlug(companyId, parent.id, requestedSlug ?? normalizeFolderSlug(userName ?? userId), systemKey);
      if (resolved.id) return requireFolder(companyId, resolved.id);
      const created = await insertSystemFolder({
        companyId,
        parentId: parent.id,
        name: userName?.trim() || "My Skills",
        slug: resolved.slug!,
        systemKey,
      });
      if (created) return created;
    }
    throw conflict("Could not create personal skill folder");
  }

  async function ensureProjectFolder(companyId: string, projectId: string, projectName: string): Promise<Folder> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).ensureProjectFolder(companyId, projectId, projectName));
    }
    if (isManualOnly()) {
      const caller = viewer();
      if (!caller || !isUuidLike(projectId) || !access().canReadCompany(companyId)) throw notFound("Project not found");
      const [decision] = await authorizationService(db).decideReads(caller, [{ type: "project", companyId, projectId }]);
      if (!decision?.allowed) throw notFound("Project not found");
    }
    const parent = await ensureContainer(companyId, "projects", "Projects");
    const systemKey = `project:${projectId}`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await uniqueSystemSlug(companyId, parent.id, normalizeFolderSlug(projectName), systemKey);
      if (resolved.id) return requireFolder(companyId, resolved.id);
      const created = await insertSystemFolder({
        companyId,
        parentId: parent.id,
        name: projectName,
        slug: resolved.slug!,
        systemKey,
      });
      if (created) return created;
    }
    throw conflict("Could not create project skill folder");
  }

  async function findCurrentBundledCategory(companyId: string, systemKey: string, name: string) {
    const rows = await readableRows(companyId, "skill");
    const existing = rows.find((row) => row.systemKey === systemKey);
    if (!existing || existing.name !== name || !rows.some((row) => row.systemKey === "bundled")) return null;
    return buildFolderViews(rows).get(existing.id) ?? null;
  }

  async function ensureBundledCategory(companyId: string, category: string): Promise<Folder> {
    const name = normalizeName(category);
    const slug = normalizeFolderSlug(category);
    const systemKey = `bundled:${slug}`;
    if (!mutationLockHeld) {
      const current = await findCurrentBundledCategory(companyId, systemKey, name);
      if (current) return current;
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).ensureBundledCategory(companyId, category));
    }
    const root = await ensureContainer(companyId, "bundled", "Bundled");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await uniqueSystemSlug(companyId, root.id, slug, systemKey, "bundled");
      if (resolved.id) {
        const existing = await requireFolder(companyId, resolved.id);
        if (existing.name === name || isManualOnly()) return existing;
        await db
          .update(folders)
          .set({ name, updatedAt: new Date() })
          .where(and(eq(folders.companyId, companyId), eq(folders.id, existing.id)));
        return requireFolder(companyId, existing.id);
      }
      const created = await insertSystemFolder({
        companyId,
        parentId: root.id,
        name,
        slug: resolved.slug!,
        systemKey,
      });
      if (created) return created;
    }
    throw conflict("Could not create bundled skill folder");
  }

  async function emptyBundledCategoryIds(companyId: string, retainedCategories: string[], rows: FolderRow[]) {
    const root = rows.find((row) => row.kind === "skill" && row.systemKey === "bundled");
    if (!root) return [];
    const retainedSystemKeys = new Set(
      retainedCategories.map((category) => `bundled:${normalizeFolderSlug(category)}`),
    );
    const candidates = rows.filter((row) => row.parentId === root.id && row.systemKey?.startsWith("bundled:")
      && !retainedSystemKeys.has(row.systemKey));
    if (candidates.length === 0) return [];
    const usedFolderIds = new Set(
      await db
        .select({ folderId: companySkills.folderId })
        .from(companySkills)
        .where(eq(companySkills.companyId, companyId))
        .then((skills) => skills.flatMap((skill) => skill.folderId ? [skill.folderId] : [])),
    );
    const parentIds = new Set(rows.flatMap((row) => row.parentId ? [row.parentId] : []));
    return candidates.filter((row) => !usedFolderIds.has(row.id) && !parentIds.has(row.id)).map((row) => row.id);
  }

  async function pruneEmptyBundledCategories(companyId: string, retainedCategories: string[]): Promise<void> {
    // Reconciliation is triggered by library reads. Pruning based on an actor's
    // partial inventory could detach hidden skills or reveal their presence.
    if (isManualOnly()) return;
    if (!mutationLockHeld) {
      if ((await emptyBundledCategoryIds(companyId, retainedCategories, await getRows(companyId, "skill"))).length === 0) return;
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, actor, true).pruneEmptyBundledCategories(companyId, retainedCategories));
    }
    for (const id of await emptyBundledCategoryIds(companyId, retainedCategories, await getRows(companyId, "skill"))) {
      await db.delete(folders).where(and(eq(folders.companyId, companyId), eq(folders.id, id)));
    }
  }

  return {
    list,
    create,
    update,
    moveFolder,
    deleteFolder,
    moveItem,
    getFolder,
    readableSkillFolderIds,
    descendantIds,
    validateSkillFolder,
    ensureMyFolder,
    ensureProjectFolder,
    ensureBundledCategory,
    pruneEmptyBundledCategories,
  };
}
