import { and, asc, desc, eq, exists, inArray, ne, or, sql } from "drizzle-orm";
import {
  authUsers, companyMemberships, industryAssignments as grants, industryBatches as batches,
  industryLines, quoteGrants, quoteLines, quotes,
} from "@paperclipai/db";
import {
  industryQuoteLineSchema, industryRoleSchema,
  type IndustryAssignment, type IndustryCommand, type IndustryRole,
} from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { activeHumanMembership, checkIssue } from "../quote-access.js";
import { invisible, type CoordinationContext, type Member } from "../coordination/context.js";
import type { BatchContext, BoundAssignment, IndustryContext } from "./context.js";

export function isInvisible(error: unknown) {
  return error instanceof HttpError && error.status === 404;
}

// P1 serializes quote grants (including post-finalization changes) on the Issue.
// Re-read the link under that lock. Never require an open Issue or mutate P1.
export async function lockedQuote(ctx: CoordinationContext, quoteId: string, write: boolean): Promise<IndustryContext> {
  if (ctx.role === "viewer") throw invisible();
  const scope = and(eq(quotes.companyId, ctx.companyId), eq(quotes.id, quoteId), eq(quotes.status, "finalized"));
  const [link] = await ctx.tx.select({ issueId: quotes.issueId }).from(quotes).where(scope);
  if (!link) throw invisible();
  const issue = await ctx.issue(link.issueId, write);
  // A read holds only a shared Issue lock, but still requires participant eligibility.
  if (!write) await checkIssue(ctx.tx, issue, ctx.member, true);
  const [quote] = await ctx.tx.select({ quoteVersion: quotes.version }).from(quotes)
    .where(and(scope, eq(quotes.issueId, issue.id))).for("share");
  if (!quote) throw invisible();
  return { ...ctx, issueId: issue.id, quoteId, ...quote, sourceLines: [], assignments: [] };
}

// The P1 public projection also includes decision, correction, supplements and
// other text. Select just the signed source fields, including legacy null SKUs.
export async function sourceLines(ctx: IndustryContext, batchId?: string) {
  if (!batchId && ctx.role !== "owner") throw invisible();
  const rows = await ctx.tx.select({
    lineId: quoteLines.id, lineNo: quoteLines.lineNo, lineVersion: quoteLines.version,
    source: sql<string>`${quoteLines.source}->>'source'`,
    sourceVersion: sql<string>`${quoteLines.source}->>'version'`,
    originalSku: sql<string | null>`${quoteLines.source}->>'originalSku'`,
    sku: quoteLines.sku, quantity: quoteLines.quantity, unit: quoteLines.unit,
  }).from(quoteLines).where(and(
    eq(quoteLines.companyId, ctx.companyId), eq(quoteLines.quoteId, ctx.quoteId),
    inArray(quoteLines.status, ["accepted", "corrected"]),
    batchId ? exists(ctx.tx.select({ lineId: industryLines.lineId }).from(industryLines).where(and(
      eq(industryLines.companyId, quoteLines.companyId), eq(industryLines.quoteId, quoteLines.quoteId),
      eq(industryLines.batchId, batchId), eq(industryLines.lineId, quoteLines.id),
    ))) : undefined,
  )).orderBy(asc(quoteLines.lineNo));
  return rows.map(({ source, sourceVersion, ...line }) =>
    industryQuoteLineSchema.parse({ ...line, source: { source, version: sourceVersion } }));
}

export async function candidates(ctx: IndustryContext) {
  if (ctx.role !== "owner") throw invisible();
  // Only test plausible P1 participants. The join is a shortlist, never a grant.
  const m = companyMemberships;
  const rows = await ctx.tx.select({ userId: authUsers.id, name: authUsers.name })
    .from(m).innerJoin(authUsers, eq(authUsers.id, m.principalId))
    .innerJoin(quotes, and(eq(quotes.companyId, m.companyId), eq(quotes.id, ctx.quoteId)))
    .leftJoin(quoteGrants, and(eq(quoteGrants.companyId, m.companyId), eq(quoteGrants.quoteId, quotes.id),
      eq(quoteGrants.userId, m.principalId)))
    .where(and(eq(m.companyId, ctx.companyId), activeHumanMembership(),
      ne(m.membershipRole, "viewer"), ne(authUsers.id, "local-board"),
      or(eq(m.membershipRole, "owner"), eq(m.principalId, quotes.createdByUserId), eq(m.principalId, quoteGrants.userId)),
    )).orderBy(asc(authUsers.name), asc(authUsers.id));
  const eligible = new Map<string, { name: string; generation: string }>();
  for (const { userId, name } of rows) {
    const probe = ctx.fork();
    try {
      const member = await probe.memberFor(userId);
      if (member.role === "viewer") continue;
      const issue = await probe.issue(ctx.issueId, false, member);
      await checkIssue(ctx.tx, issue, member, true);
      // issue() tracks the live P1 grant. Keep its commit check without
      // turning a candidate's deadline into the viewer's session deadline.
      probe.accept(false);
      eligible.set(userId, { name, generation: member.generation });
    } catch (error) {
      if (!isInvisible(error)) throw error;
    }
  }
  return eligible;
}

export function batchScope(ctx: IndustryContext, batchId?: string) {
  return and(eq(batches.companyId, ctx.companyId), eq(batches.quoteId, ctx.quoteId),
    eq(batches.issueId, ctx.issueId), batchId ? eq(batches.id, batchId) : undefined);
}

async function latest(ctx: IndustryContext, batchId: string) {
  // Select the latest event *before* filtering by holder, expiry or generation.
  // Never fall back to an old grant when an owner revokes or replaces a role.
  return ctx.tx.selectDistinctOn([grants.role], {
    role: grants.role, userId: grants.userId, membershipGeneration: grants.membershipGeneration,
    expiresAt: grants.expiresAt, batchVersion: grants.batchVersion,
  }).from(grants).where(and(eq(grants.companyId, ctx.companyId),
    eq(grants.quoteId, ctx.quoteId), eq(grants.batchId, batchId)))
    .orderBy(asc(grants.role), desc(grants.batchVersion));
}

export async function batchContext(
  ctx: IndustryContext, batch: BatchContext["batch"],
  eligible?: Awaited<ReturnType<typeof candidates>>,
): Promise<BatchContext> {
  if (batch.companyId !== ctx.companyId || batch.quoteId !== ctx.quoteId || batch.issueId !== ctx.issueId ||
      ctx.role === "viewer") throw invisible();
  const rows = await latest(ctx, batch.id);
  const now = await ctx.now();
  const roles: IndustryRole[] = [];
  const assignments: BoundAssignment[] = [];
  const inactiveAssignments: BatchContext["inactiveAssignments"] = ctx.role === "owner" && eligible ? [] : undefined;
  const probe = ctx.fork();
  for (const { role, userId, membershipGeneration, expiresAt, batchVersion } of rows) {
    if (batchVersion > batch.version) throw invisible();
    if (!userId || !membershipGeneration || !expiresAt) continue;
    const mine = userId === ctx.userId;
    if (!mine && ctx.role !== "owner") continue;
    const active = expiresAt > now && (!mine || membershipGeneration === ctx.generation) &&
      (!eligible || eligible.get(userId)?.generation === membershipGeneration);
    if (!active) {
      inactiveAssignments?.push({ role, userId, expiresAt: expiresAt.toISOString(), inactive: true });
      continue;
    }
    if (mine) roles.push(role);
    if (mine || eligible) probe.validUntil(expiresAt, mine);
    assignments.push({ role, userId, membershipGeneration, expiresAt: expiresAt.toISOString() });
  }
  if (ctx.role !== "owner" && !roles.length) throw invisible();
  probe.accept();
  return { ...ctx, batch, roles, assignments, inactiveAssignments };
}

const permission: Record<IndustryCommand["action"], IndustryRole | "owner"> = {
  preflight: "owner", confirm: "owner", preflightRetry: "owner", retry: "owner", assign: "owner",
  reconcile: "follow", receive: "receive", inspect: "inspect", submitReport: "follow", reviewReport: "review",
};

export function requireAction(ctx: IndustryContext | BatchContext, action: IndustryCommand["action"]) {
  const role = permission[action];
  if (role === "owner" ? ctx.role !== "owner" : !("roles" in ctx && ctx.roles.includes(role))) throw invisible();
}

function invalidRoster() {
  return conflict("批次分工不完整或已失效，请先改派再补跑");
}

// Opening and retry digests include all four active membership generations.
// A replacement grant is a new event, never an update to an earlier approval.
async function bind(ctx: IndustryContext, assignment: IndustryAssignment | BoundAssignment): Promise<BoundAssignment> {
  if (ctx.role !== "owner") throw invisible();
  const retry = "membershipGeneration" in assignment;
  let member: Member;
  try {
    member = await ctx.memberFor(assignment.userId);
    await ctx.issue(ctx.issueId, true, member);
  } catch (error) {
    if (!retry || assignment.userId === ctx.userId || !isInvisible(error)) throw error;
    // Only an authorized owner may learn that a stored holder lost access.
    await ctx.issue(ctx.issueId, true);
    throw invalidRoster();
  }
  if (retry && assignment.membershipGeneration !== member.generation) throw invalidRoster();
  const expiresAt = new Date(assignment.expiresAt);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= await ctx.now()) {
    if (retry) throw invalidRoster();
    throw unprocessable("分工期限须晚于当前时间");
  }
  ctx.validUntil(expiresAt);
  return { ...assignment, expiresAt: expiresAt.toISOString(), membershipGeneration: member.generation };
}

export async function validateRoster(ctx: IndustryContext, assignments: IndustryAssignment[]) {
  if (ctx.role !== "owner") throw invisible();
  const bound: BoundAssignment[] = [];
  for (const role of industryRoleSchema.options) {
    const entry = assignments.find((item) => item.role === role);
    if (!entry) throw invalidRoster();
    bound.push(await bind(ctx, entry));
  }
  return bound;
}

export async function recordAssignments(
  ctx: IndustryContext, batchId: string, batchVersion: number,
  changes: (BoundAssignment | { role: IndustryRole; userId: null })[],
) {
  if (ctx.role !== "owner") throw invisible();
  await ctx.tx.insert(grants).values(changes.map((item) => ({
    companyId: ctx.companyId, quoteId: ctx.quoteId, batchId, batchVersion, role: item.role,
    actorUserId: ctx.userId, actorGeneration: ctx.generation, userId: item.userId,
    membershipGeneration: item.userId === null ? null : item.membershipGeneration,
    expiresAt: item.userId === null ? null : new Date(item.expiresAt), createdAt: sql`clock_timestamp()`,
  })));
}

export async function reassign(ctx: BatchContext, command: Extract<IndustryCommand, { action: "assign" }>) {
  const { role, userId, expiresAt } = command;
  const next = userId !== null && expiresAt !== null ? await bind(ctx, { role, userId, expiresAt }) : null;
  const previous = (await latest(ctx, ctx.batch.id)).find((item) => item.role === role);
  const unchanged = next
    ? previous?.userId === next.userId && previous.membershipGeneration === next.membershipGeneration &&
      previous.expiresAt?.toISOString() === next.expiresAt
    : !previous?.userId;
  if (unchanged) {
    throw conflict("该分工没有变化，请核对当前人员和期限");
  }
  await recordAssignments(ctx, ctx.batch.id, ctx.batch.version, [next ?? { role, userId: null }]);
}
