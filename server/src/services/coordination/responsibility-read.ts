import { and, desc, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import {
  coordinationCards as cards, coordinationRequests as requests, issues, quoteLines, quotes,
} from "@paperclipai/db";
import type { CoordinationBoard, CoordinationCardDetail, CoordinationRequest } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { checkIssue } from "../quote-access.js";
import { requireBinding } from "./bindings.js";
import { invisible, type BoardIssue, type CoordinationContext } from "./context.js";
import { assertCardAccess, loadCard, visible } from "./plan-access.js";
import { sameGeneration } from "./plan-rules.js";
import { quoteVersions } from "./private.js";
import { classifyWork, requestActions, type Card, type Request, type Work } from "./responsibility-rules.js";

// The facts themselves may be hidden by their audience policy. Check existence
// across revisions without widening that audience or returning any content.
function pendingConflict(ctx: CoordinationContext, issueId: string, requestId: string | typeof requests.id | null) {
  return sql<boolean | null>`coordination.has_pending_conflict(${ctx.companyId}::uuid, ${issueId}::uuid, ${requestId}::uuid)`;
}

function checkedConflict(value: boolean | null | undefined) {
  if (typeof value !== "boolean") throw invisible();
  return value;
}

export async function hasPendingConflict(ctx: CoordinationContext, issueId: string, requestId?: string) {
  const [row] = await ctx.tx.execute<{ pending: boolean | null }>(
    sql`select ${pendingConflict(ctx, issueId, requestId ?? null)} as pending`,
  );
  return checkedConflict(row?.pending);
}

// Writers hold the Issue and card locks, shared with the late-answer insert.
export async function assertNoPendingConflict(ctx: CoordinationContext, issueId: string, requestId?: string) {
  if (await hasPendingConflict(ctx, issueId, requestId)) {
    throw conflict("有迟到的不同答复待核，请先由指定复核人核实或退回");
  }
}

function addressed(ctx: CoordinationContext) {
  return and(
    or(eq(requests.requesterUserId, ctx.userId), eq(requests.responderUserId, ctx.userId)),
    sql`${requests.generations} ->> ${ctx.userId}::text = ${ctx.generation}`,
  );
}

// Check each recipient's own native, P1 and frozen card scope. A read probe
// checks mutation authority without upgrading a shared Issue lock.
export async function participant(
  ctx: CoordinationContext, card: Card, userId: string, backup = false, probe = false,
) {
  const member = await ctx.memberFor(userId);
  if (!sameGeneration(card.generations, member) || member.role === "viewer") throw invisible();
  const issue = await ctx.issue(card.issueId, !probe, member);
  if (probe) await checkIssue(ctx.tx, issue, member, true);
  if (!backup) {
    await assertCardAccess(ctx, card, member);
  } else {
    const { backupBindingId, bindingId, executorUserId, agentId, reviewerUserId } = card.spec;
    if (!backupBindingId || userId === executorUserId || userId === reviewerUserId) throw invisible();
    const target = await requireBinding(ctx, backupBindingId, member, card.issueId, ["backup"], agentId);
    // Compare positions when offering/accepting. Once the handoff is complete,
    // the current executor's own frozen grant stands on its own.
    if (bindingId && card.executorUserId === executorUserId) {
      const primary = await requireBinding(ctx, bindingId, await ctx.memberFor(executorUserId),
        card.issueId, ["primary", "use"], agentId);
      if (target.position !== primary.position) throw invisible();
    }
  }
  return member;
}

export async function checkPair(ctx: CoordinationContext, card: Card, row: Request, probe = false) {
  const from = await participant(ctx, card, row.requesterUserId, false, probe);
  const to = await participant(ctx, card, row.responderUserId, row.kind === "transfer", probe);
  if (!sameGeneration(row.generations, from) || !sameGeneration(row.generations, to)) throw invisible();
}

// Only a demonstrably obsolete request may be cancelled. Failures other than
// a definite loss of permission (404) abort the transaction, never authorize.
export async function staleRequest(
  ctx: CoordinationContext, issue: BoardIssue, card: Card, row: Request, now: Date, probe = false,
) {
  if (issue.statusVersion !== row.issueVersion || Date.parse(card.spec.finalDeadlineAt) <= now.getTime()) return true;
  const inputs = row.kind === "transfer" ? card.spec.inputs :
    card.spec.inputs.filter((line) => line.lineId === row.lineId && line.version === row.lineVersion);
  if (!inputs.length) return true;
  const linked = await quoteVersions(ctx, issue.id, inputs.map((line) => line.lineId));
  if (linked && inputs.some((line) => linked.get(line.lineId) !== line.version)) return true;
  const scope = ctx.fork();
  const valid = await visible(async () => {
    await checkPair(scope, card, row, probe);
    return true;
  });
  // Eligibility of another participant is only a capability preview when
  // reading. Their expiring grant must not revoke the owner's whole page.
  if (valid && !probe) scope.accept();
  return !valid;
}

// plansBoard has already authorized these specific cards and Issues. Query
// only the current participant's routing metadata in one pass, no bodies.
export async function responsibilityBoard(ctx: CoordinationContext, authorized: CoordinationBoard["cards"]): Promise<Work> {
  const work: Work = { todo: [], waiting: [] };
  // Empty actions can mean a native checkout. Responsibilities are still real.
  const byIssue = new Map(authorized.filter((card) => !card.managementOnly).map((card) => [card.issueId, card]));
  if (!byIssue.size) return work;
  const now = await ctx.now();
  const rows = await ctx.tx.select({
    issueId: cards.issueId, version: cards.version,
    dependency: sql<string | null>`${cards.wait} ->> 'responsibleUserId'`,
    reminded: sql<boolean>`exists (
      select 1 from jsonb_array_elements(${cards.followUps}) reminder
      where reminder ->> 'recipientUserId' = ${ctx.userId}
        and reminder ->> 'checkpointVersion' = ${cards.version}::text
    )`,
    request: {
      id: requests.id, kind: requests.kind, cardVersion: requests.cardVersion, status: requests.status,
      requesterUserId: requests.requesterUserId, responderUserId: requests.responderUserId,
    },
    backupId: sql<string | null>`${cards.spec} ->> 'backupBindingId'`,
    agentId: sql<string | null>`${cards.spec} ->> 'agentId'`,
  }).from(cards)
    .innerJoin(issues, and(eq(issues.companyId, cards.companyId), eq(issues.id, cards.issueId)))
    .leftJoin(requests, and(
      eq(requests.companyId, cards.companyId), eq(requests.issueId, cards.issueId),
      eq(requests.issueVersion, issues.statusVersion), eq(requests.cardVersion, cards.version),
      inArray(requests.status, ["pending", "answered", "verified"]), addressed(ctx),
      // Do not surface stale questions after P1 has advanced the linked row.
      sql`(${requests.kind} = 'transfer' or not exists (
        select 1 from ${quotes} where ${quotes.companyId} = ${cards.companyId} and ${quotes.issueId} = ${cards.issueId}
        and not exists (
          select 1 from ${quoteLines} where ${quoteLines.companyId} = ${quotes.companyId}
            and ${quoteLines.quoteId} = ${quotes.id} and ${quoteLines.id}::text = ${requests.lineId}
            and ${quoteLines.version} = ${requests.lineVersion}
        )
      ))`,
    ))
    .where(and(eq(cards.companyId, ctx.companyId), inArray(cards.issueId, [...byIssue.keys()]),
      sql`${cards.generations} ->> ${ctx.userId}::text = ${ctx.generation}`))
    .orderBy(cards.issueId);
  for (const row of rows) {
    const card = byIssue.get(row.issueId);
    if (!card || card.version !== row.version) continue;
    let request = row.request;
    if (request?.kind === "help" && Date.parse(card.finalDeadlineAt) <= now.getTime()) request = null;
    if (request?.kind === "transfer" && request.responderUserId === ctx.userId) {
      // An independent audience grant must not keep an expired backup offer alive.
      const { backupId } = row;
      const scope = ctx.fork();
      if (!backupId || card.reviewerUserId === ctx.userId || !await visible(() =>
        requireBinding(scope, backupId, ctx.member, card.issueId, ["backup"], row.agentId))) request = null;
      else scope.accept();
    }
    classifyWork(work, card, ctx.userId, row.dependency, row.reminded, request ?? undefined);
  }
  return work;
}

export async function responsibilityDetail(
  ctx: CoordinationContext, issueId: string, writable = false,
): Promise<Pick<CoordinationCardDetail, "requests">> {
  const card = await loadCard(ctx, issueId);
  if (!sameGeneration(card.generations, ctx.member)) return { requests: [] };
  const issue = await ctx.issue(issueId);
  const mine = addressed(ctx);
  // A separate owner needs routing metadata to reconcile a stale dependency,
  // never either participant's question, answer or evidence.
  const owner = card.spec.ownerUserId === ctx.userId;
  const current = and(eq(requests.cardVersion, card.version),
    inArray(requests.status, ["pending", "answered", "verified"]));
  const rows = await ctx.tx.select({
    ...getTableColumns(requests), pending: pendingConflict(ctx, issueId, requests.id),
  }).from(requests).where(and(
    eq(requests.companyId, ctx.companyId), eq(requests.issueId, card.issueId),
    or(current, inArray(requests.status, ["accepted", "declined", "resumed", "cancelled"])),
    owner ? or(mine, current, and(eq(requests.cardVersion, card.version), eq(requests.status, "cancelled"))) : mine,
  )).orderBy(desc(requests.createdAt), requests.id);
  const lineIds = rows.flatMap((row) => row.cardVersion === card.version && row.lineId ? [row.lineId] : []);
  const linked = lineIds.length ? await quoteVersions(ctx, issueId, lineIds) : null;
  const now = await ctx.now();
  const expired = Date.parse(card.spec.finalDeadlineAt) <= now.getTime();
  const canWrite = writable && ctx.role !== "viewer" && !issue.checkoutRunId && !issue.executionRunId &&
    !issue.claimTokenHash && issue.status !== "done" && issue.status !== "cancelled";
  const result: CoordinationRequest[] = [];
  for (const row of rows) {
    let direct = sameGeneration(row.generations, ctx.member) &&
      (row.requesterUserId === ctx.userId || row.responderUserId === ctx.userId);
    if (!direct && !owner) continue;
    const currentLine = !linked || !row.lineId || linked.get(row.lineId) === row.lineVersion;
    const hasPendingConflict = checkedConflict(row.pending);
    const canCancel = canWrite && owner && card.status === "paused" && row.cardVersion === card.version &&
      ["pending", "answered", "verified"].includes(row.status) && !hasPendingConflict &&
      await staleRequest(ctx, issue, card, row, now, true);
    if (row.kind === "transfer" && row.responderUserId === ctx.userId && row.status === "pending") {
      const bindingId = card.spec.backupBindingId;
      const scope = ctx.fork();
      if (!bindingId || ctx.userId === card.spec.reviewerUserId || !await visible(() =>
        requireBinding(scope, bindingId, ctx.member, issueId, ["backup"], card.spec.agentId))) {
        if (!owner) continue;
        direct = false;
      } else scope.accept();
    }
    const actionable = canWrite && direct && currentLine && issue.statusVersion === row.issueVersion && !hasPendingConflict;
    const actions = actionable ? requestActions(card, row, ctx.userId)
      .filter((action) => !expired || action === "declineTransfer") : [];
    result.push({
      id: row.id, issueId, version: row.version, cardVersion: row.cardVersion, kind: row.kind,
      status: row.status, requesterUserId: row.requesterUserId, responderUserId: row.responderUserId,
      lineId: row.lineId, lineVersion: row.lineVersion, createdAt: row.createdAt.toISOString(),
      hasPendingConflict, canCancel, question: direct ? row.question : "协作内容仅双方可见",
      answer: direct ? row.answer : null, evidence: direct ? row.evidence : null,
      answeredAt: row.answeredAt?.toISOString() ?? null, verifiedAt: row.verifiedAt?.toISOString() ?? null,
      resumedAt: row.resumedAt?.toISOString() ?? null, actions,
    });
  }
  return { requests: result };
}
