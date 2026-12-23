import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { coordinationCards as cards, issues, projectAccessMembers, projects } from "@paperclipai/db";
import {
  CONTINUITY_PAGE_SIZE, ISSUE_PRIORITIES, ISSUE_STATUSES, continuitySelectionSchema,
  type ContinuityCatalog, type ContinuityCatalogInput, type ContinuityCatalogItem, type ContinuitySelection,
} from "@paperclipai/shared";
import { badRequest, HttpError } from "../../errors.js";
import { authorizationService, canActorReadProjectPrivacy, projectReadSqlCondition } from "../authorization.js";
import { withFreshAuthorizationReads } from "../authorization-read-scope.js";
import { requireBinding } from "../coordination/bindings.js";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { assertUnbound, byIssue, visible } from "../coordination/plan-access.js";
import { readableBoardIssues } from "../quote-access.js";
import { issueAttachments, issueAttachmentVersion } from "./attachments.js";
import type { ContinuityContext } from "./context.js";
import { deliveryEvents, eventHeads, industryEvents, issueEvents } from "./events.js";
import { sha256, type ContinuityFiles } from "./files.js";
import { quoteScope, quoteSheet } from "./quotes.js";

function owner(ctx: ContinuityContext) {
  ctx.signal.throwIfAborted();
  const { member } = ctx;
  if (ctx.role !== "owner" || member.role !== "owner" || member.userId !== ctx.userId ||
      member.generation !== ctx.generation) throw invisible();
  return { type: "board", userId: ctx.userId, source: "session", ignoreInstanceAdmin: true } as const;
}

// Only regular company board work. Exclude personal projects, conversations,
// harnesses and low-trust sources in SQL, before loading titles or payloads.
function standardTrust(policy: typeof issues.executionPolicy | typeof projects.executionWorkspacePolicy) {
  return sql`coalesce(${policy}->>'trustPreset', 'standard') = 'standard'
    and ${policy}->'reviewPreset' is null
    and coalesce(${policy}#>>'{authorizationPolicy,trustPreset}', 'standard') = 'standard'
    and ${policy}#>'{authorizationPolicy,reviewPreset}' is null
    and ${policy}#>'{authorizationPolicy,trustBoundary}' is null`;
}

async function candidates(ctx: ContinuityContext, query: { id?: string; after?: string; skip?: number }) {
  const actor = owner(ctx);
  const rows = ctx.tx.select({
    id: issues.id, number: issues.issueNumber, status: issues.status, statusVersion: issues.statusVersion,
    priority: issues.priority, createdAt: issues.createdAt, updatedAt: issues.updatedAt,
    startedAt: issues.startedAt, completedAt: issues.completedAt, cancelledAt: issues.cancelledAt,
  }).from(issues)
    .leftJoin(projects, and(eq(projects.companyId, issues.companyId), eq(projects.id, issues.projectId)))
    .leftJoin(cards, and(eq(cards.companyId, issues.companyId), eq(cards.issueId, issues.id)))
    .where(and(
      await readableBoardIssues(ctx.tx, ctx.companyId, ctx.member),
      sql`current_user = 'bproject_app' and current_setting('bproject.user_id', true) = ${ctx.userId}
        and coordination.generation(${ctx.companyId}::uuid, array['owner']) = ${ctx.generation}::uuid`,
      inArray(issues.originKind, ["manual", "routine_execution"]), inArray(issues.workMode, ["standard", "planning"]),
      isNull(issues.conversationUserId), isNull(issues.conversationState), isNull(issues.channelId),
      isNull(issues.sourceTrust), standardTrust(issues.executionPolicy),
      inArray(issues.status, ISSUE_STATUSES), inArray(issues.priority, ISSUE_PRIORITIES),
      or(isNull(issues.projectId), and(eq(projects.companyId, ctx.companyId), isNull(projects.personalOwnerUserId),
        standardTrust(projects.executionWorkspacePolicy), await projectReadSqlCondition(ctx.tx, actor))),
      // RLS may hide a card even from an owner. A hidden or personal card
      // must not become an ordinary unbound task in either path.
      or(and(isNull(cards.id), sql`coordination.has_card(${issues.companyId}, ${issues.id}) is false`),
        sql`${cards.spec}->>'executorUserId' <> ${cards.spec}->>'reviewerUserId'`),
      query.after ? gt(issues.id, query.after) : undefined, query.id ? eq(issues.id, query.id) : undefined,
    )).orderBy(asc(issues.id)).limit(query.id ? 1 : CONTINUITY_PAGE_SIZE + 1).offset(query.skip ?? 0);
  // OFFSET rows would also be locked by FOR SHARE. In the directory use
  // P2's individual issue lock below and verify its version after acquisition.
  return query.id ? rows.for("share", { of: issues }) : rows;
}

type Task = Awaited<ReturnType<typeof candidates>>[number];

async function checkProject(ctx: CoordinationContext, projectId: string) {
  const [project] = await ctx.tx.select({
    companyId: projects.companyId, id: projects.id, visibility: projects.visibility,
  }).from(projects).where(and(eq(projects.companyId, ctx.companyId), eq(projects.id, projectId),
    isNull(projects.personalOwnerUserId), standardTrust(projects.executionWorkspacePolicy))).for("share");
  const actor = { type: "board", userId: ctx.userId, source: "session", ignoreInstanceAdmin: true } as const;
  // A direct issue grant does not include its private project. Enforce the
  // native predicate even in shadow/off mode, and pin the grant until commit.
  if (!project || !await canActorReadProjectPrivacy(ctx.tx, actor, project)) throw invisible();
  if (project.visibility === "private") {
    const [grant] = await ctx.tx.select({ id: projectAccessMembers.id }).from(projectAccessMembers).where(and(
      eq(projectAccessMembers.companyId, ctx.companyId), eq(projectAccessMembers.projectId, projectId),
      eq(projectAccessMembers.subjectType, "user"), eq(projectAccessMembers.subjectId, ctx.userId),
    )).for("share");
    if (!grant) throw invisible();
  }
  const permission = await withFreshAuthorizationReads(() => authorizationService(ctx.tx).decide({
    actor, action: "project:read", resource: { type: "project", companyId: ctx.companyId, projectId },
  }));
  if (!permission.allowed) throw invisible();
}

// The owner branch of P2 cards_access checks the exact generation, or an
// owner who was never an enrolled participant. Project only the binding
// fields used by assertCardAccess; card.spec.inputs and delivery can be large.
async function cardScope(ctx: CoordinationContext, issueId: string) {
  const [row] = await ctx.tx.select({
    id: cards.id, version: cards.version, status: cards.status, completedAt: cards.completedAt,
    createdAt: cards.createdAt, updatedAt: cards.updatedAt,
    primary: sql<boolean>`${cards.spec}->>'executorUserId' = ${ctx.userId}`,
    current: sql<boolean>`${cards.executorUserId} = ${ctx.userId}`,
    binding: sql<string | null>`${cards.spec}->>'bindingId'`,
    backup: sql<string | null>`${cards.spec}->>'backupBindingId'`,
    agent: sql<string | null>`${cards.spec}->>'agentId'`,
  }).from(cards).where(and(byIssue(ctx, issueId),
    sql`${cards.spec}->>'executorUserId' <> ${cards.spec}->>'reviewerUserId'`,
    sql`(not (${cards.generations} ? ${ctx.userId}::text)
      or ${cards.generations}->>${ctx.userId}::text = ${ctx.generation})`,
  )).for("share");
  if (!row) {
    await assertUnbound(ctx, issueId);
    return null;
  }
  const { primary, current, binding, backup, agent, ...card } = row;
  if (primary) {
    if (agent && !binding) throw invisible();
    if (binding) await requireBinding(ctx, binding, ctx.member, issueId, ["primary", "use"], agent);
  } else if (current) {
    if (!backup) throw invisible();
    await requireBinding(ctx, backup, ctx.member, issueId, ["backup"], agent);
  }
  return card;
}

async function project(ctx: ContinuityContext, task: Task) {
  ctx.signal.throwIfAborted();
  const probe = ctx.fork();
  const issue = await probe.issue(task.id);
  if (issue.id !== task.id || issue.companyId !== ctx.companyId || issue.statusVersion !== task.statusVersion ||
      issue.status !== task.status || issue.updatedAt.getTime() !== task.updatedAt.getTime()) throw invisible();
  if (issue.projectId) await checkProject(probe, issue.projectId);
  const card = await cardScope(probe, issue.id);
  const scope = await quoteScope(probe, issue.id);
  const heads = await eventHeads(probe, issue.id);
  const attachments = await issueAttachmentVersion(ctx, issue.id);
  const version = sha256(JSON.stringify([
    "issue", ctx.companyId, ctx.viewerRevision, task, card, scope?.quote, scope?.revisions, heads, attachments,
  ]));
  probe.accept();
  ctx.trackVisibleIssue(issue.id);
  return { card, scope, version };
}

// If *all* SQL candidates fail a later binding check, carry a skip count
// after the previous visible key. Never send an inaccessible issue UUID.
function page(cursor?: string) {
  if (!cursor) return {};
  const [key, count, ...extra] = cursor.split(".");
  if (extra.length || (key !== "start" && !continuitySelectionSchema.shape.id.safeParse(key).success) ||
      (count !== undefined && !/^[1-9][0-9]{0,7}$/.test(count))) throw badRequest("工单目录游标无效，请刷新。");
  return { after: key === "start" ? undefined : key, skip: Number(count ?? 0) };
}

export async function issueCatalog(
  ctx: ContinuityContext, input: ContinuityCatalogInput,
): Promise<Pick<ContinuityCatalog, "items" | "nextCursor">> {
  if (input.kind !== "issue") throw invisible();
  const cursor = page(input.cursor);
  const rows = await candidates(ctx, cursor);
  const items: ContinuityCatalogItem[] = [];
  for (const task of rows.slice(0, CONTINUITY_PAGE_SIZE)) {
    const result = await visible(() => project(ctx, task));
    if (!result) continue;
    const label = `工单${task.number === null ? "" : " #" + task.number} · ${task.status} · ${task.id}`;
    items.push({ id: task.id, version: result.version, label });
  }
  const nextCursor = rows.length > CONTINUITY_PAGE_SIZE
    ? items.at(-1)?.id ?? `${cursor.after ?? "start"}.${(cursor.skip ?? 0) + CONTINUITY_PAGE_SIZE}` : null;
  return { items, nextCursor };
}

const scopeNotes = [
  "仅限当前获权的常规或计划类手工、例行看板工单。排除个人项目、私聊、渠道会话、个人卡、候选、隔离及越权数据。",
  "事件仅含创建、更新、签出、释放及已生效的状态变更。工单完成、执行和审批均不代表业务签收。",
  "仅列获权的团队交付与签验结果、询价逐行决定及跟办批次现状、到料、质检和管理回执。历史可见范围可能不同。",
  "不含标题、正文、评论、人员、授权、运行或审批详情、证据原文、外链、密钥、价格及受限数据。",
  "询价表只保留标识、版本、数量、常用单位、状态、首次与当前决定和待补类型。客户、品号、来源及自由文本列留空。",
  "附件范围和未取得原因见 attachments.json。",
];

export async function issueSnapshot(ctx: ContinuityContext, selection: ContinuitySelection, files: ContinuityFiles) {
  const [task] = await candidates(ctx, { id: selection.id });
  if (!task || task.id !== selection.id) throw invisible();
  const { card, scope, version } = await project(ctx, task);
  if (version !== selection.version) throw new HttpError(412, "工单或关联资料已变化，请刷新后重新选择。");
  ctx.signal.throwIfAborted();
  const prefix = `issue/${task.id}/`;
  files.json(prefix + "task.json", { task, card, scopeNotes });
  files.json(prefix + "events.json", await issueEvents(ctx, task.id));
  const delivery = card ? await deliveryEvents(ctx, task.id, card.version) : null;
  const sheet = scope ? await quoteSheet(ctx, scope) : null;
  const industry = scope && sheet ? await industryEvents(ctx, scope, sheet) : null;
  files.json(prefix + "acceptance.json", { delivery, quote: sheet?.acceptance ?? null, industry });
  if (sheet) files.add(prefix + "quotes.csv", sheet.csv);
  ctx.signal.throwIfAborted();
  await issueAttachments(ctx, task.id, files);
}
