import { and, eq, inArray, sql } from "drizzle-orm";
import {
  coordinationCards, coordinationFacts as facts, coordinationRequests as requests, quoteLines, quotes,
} from "@paperclipai/db";
import {
  isUuidLike, type CoordinationBoard, type CoordinationCommand, type CoordinationFact,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import { assertVersion, invisible, type CommandResult, type CoordinationContext } from "./context.js";
import { assertCardAccess, loadCard, lockCard, visible } from "./plan-access.js";
import { sameGeneration, type PlanCard } from "./plan-rules.js";
import { addNote, authorizeSource } from "./private-notes.js";
import {
  assertActive, assertTarget, factVisible, inputVersion, isFactReviewer, matchesRevision, projectFact, requireReviewer, type Fact,
} from "./private-policy.js";
import { checkOpenIssue, requireSubstance } from "./responsibility-rules.js";

export { privateNotes } from "./private-notes.js";

type Propose = Extract<CoordinationCommand, { action: "proposeFact" }>;
type Review = Extract<CoordinationCommand, { action: "reviewFact" }>;

function audienceFilter(ctx: CoordinationContext) {
  return and(
    eq(facts.companyId, ctx.companyId),
    sql`(${facts.authorUserId} = ${ctx.userId} or ${ctx.userId} = any(${facts.audienceUserIds}))`,
    sql`${facts.generations} ->> ${ctx.userId}::text = ${ctx.generation}`,
  );
}

// The Issue lock serializes P1 commands. Only read the public stable ID and
// version after ctx.issue has verified P1 access. No prices or evidence here.
export async function quoteVersions(ctx: CoordinationContext, issueId: string, ids: readonly string[]) {
  const [quote] = await ctx.tx.select({ id: quotes.id }).from(quotes)
    .where(and(eq(quotes.companyId, ctx.companyId), eq(quotes.issueId, issueId))).for("share");
  if (!quote) return null;
  const validIds = ids.filter(isUuidLike);
  const versions = new Map<string, number>();
  if (validIds.length) {
    const rows = await ctx.tx.select({ id: quoteLines.id, version: quoteLines.version }).from(quoteLines)
      .where(and(eq(quoteLines.companyId, ctx.companyId), eq(quoteLines.quoteId, quote.id),
        inArray(quoteLines.id, validIds))).for("share");
    for (const row of rows) versions.set(row.id, row.version);
  }
  return versions;
}

async function checkLine(ctx: CoordinationContext, card: PlanCard, target: Pick<Fact, "cardVersion" | "lineId" | "lineVersion">) {
  assertTarget(card, target);
  const linked = await quoteVersions(ctx, card.issueId, [target.lineId]);
  if (!linked) return;
  const version = linked.get(target.lineId);
  if (!version) throw unprocessable("请选择该工单关联询价的稳定行号");
  assertVersion(version, target.lineVersion);
}

async function checkAudience(
  ctx: CoordinationContext, card: PlanCard, author: string, audience: string[], frozen?: Record<string, string>,
) {
  const reviewer = requireReviewer(card.spec, author, audience);
  const generations = new Map<string, string>();
  for (const userId of new Set([author, ...audience])) {
    const member = await ctx.memberFor(userId);
    if (!sameGeneration(card.generations, member) || (frozen && !sameGeneration(frozen, member))) throw invisible();
    if (userId !== ctx.userId) {
      await ctx.issue(card.issueId, userId === reviewer, member);
      await assertCardAccess(ctx, card, member);
    }
    generations.set(userId, member.generation);
  }
  return Object.fromEntries(generations);
}

async function propose(ctx: CoordinationContext, card: PlanCard, input: Propose, replay?: CommandResult) {
  const { companyId, userId, tx } = ctx;
  const { issueId, lineId, lineVersion, noteId, fact, audienceUserIds } = input;
  await authorizeSource(ctx, input, replay ? undefined : fact);
  const prior = and(audienceFilter(ctx), eq(facts.issueId, issueId), eq(facts.authorUserId, userId),
    eq(facts.noteId, noteId), eq(facts.lineId, lineId));
  if (replay) {
    const [existing] = await tx.select().from(facts).where(and(prior, eq(facts.id, replay.targetId))).for("share");
    if (!existing || !factVisible(existing, ctx.member)) throw invisible();
    await checkAudience(ctx, card, userId, existing.audienceUserIds, existing.generations);
    return replay;
  }
  const generations = await checkAudience(ctx, card, userId, audienceUserIds);
  await checkLine(ctx, card, { cardVersion: input.expectedVersion, lineId, lineVersion });
  requireSubstance(fact);
  // A new key for an already pending source must not multiply review work.
  const [pending] = await tx.select({ id: facts.id }).from(facts).where(and(
    prior, eq(facts.cardVersion, card.version), eq(facts.lineVersion, lineVersion), eq(facts.status, "pending"),
  )).limit(1);
  if (pending) throw conflict("这条笔记已提请核对该行，请先查看待核变更");
  const [result] = await tx.insert(facts).values({
    companyId, authorUserId: userId, issueId, cardVersion: card.version, lineId, lineVersion,
    noteId, fact, audienceUserIds, generations,
  }).returning({ targetId: facts.id, version: facts.version });
  if (!result) throw invisible();
  return result;
}

async function review(ctx: CoordinationContext, card: PlanCard, input: Review, replay?: CommandResult) {
  const filter = and(audienceFilter(ctx), eq(facts.issueId, card.issueId), eq(facts.id, input.factId));
  const [row] = await ctx.tx.select().from(facts).where(filter).for("update");
  if (!row || !isFactReviewer(row, card.spec, ctx.member)) throw invisible();
  // An authorized reviewer can explicitly dismiss a blocking late reply
  // after its author leaves. This never renews anyone's access or verifies it.
  const dismiss = row.requestId !== null && input.decision === "return";
  if (!dismiss) await checkAudience(ctx, card, row.authorUserId, row.audienceUserIds, row.generations);
  if (row.requestId) {
    // A changed late answer is a proposal too. It must still point at that
    // participant's original help request, never a request on another card.
    const [request] = await ctx.tx.select({ generations: requests.generations }).from(requests).where(and(
      eq(requests.companyId, ctx.companyId), eq(requests.issueId, card.issueId), eq(requests.id, row.requestId),
      eq(requests.kind, "help"), eq(requests.responderUserId, row.authorUserId),
      eq(requests.lineId, row.lineId), eq(requests.lineVersion, row.lineVersion),
    )).for("share");
    if (!request || !Object.hasOwn(row.generations, row.authorUserId) ||
        request.generations[row.authorUserId] !== row.generations[row.authorUserId]) throw invisible();
  }
  if (replay) {
    if (replay.targetId !== row.id || row.reviewedByUserId !== ctx.userId) throw invisible();
    return replay;
  }
  assertVersion(row.version, input.factVersion);
  if (row.status !== "pending") throw conflict("这项变更已经复核");
  if (!matchesRevision(row, card.version)) assertVersion(card.version, row.cardVersion);
  if (!dismiss) await checkLine(ctx, card, {
    cardVersion: card.version, lineId: row.lineId, lineVersion: row.lineVersion,
  });
  requireSubstance(input.reason);
  const now = await ctx.now();
  // Verification concerns only this shared statement. Even "verified" has
  // no execution, sign-off, quantity, or reopen effect on P1 or on the card.
  const [result] = await ctx.tx.update(facts).set({
    status: input.decision === "verify" ? "verified" : "returned", reason: input.reason,
    reviewedByUserId: ctx.userId, reviewedAt: now, updatedAt: now, version: row.version + 1,
  }).where(and(filter, eq(facts.version, input.factVersion), eq(facts.status, "pending")))
    .returning({ targetId: facts.id, version: facts.version });
  if (!result) throw conflict("变更已更新，请刷新核对");
  return result;
}

export async function privateCommand(
  ctx: CoordinationContext, command: CoordinationCommand, replay?: CommandResult,
): Promise<CommandResult | null> {
  if (command.action === "addNote") return addNote(ctx, command, replay);
  if (command.action !== "proposeFact" && command.action !== "reviewFact") return null;
  const issue = await ctx.issue(command.issueId, true);
  const card = await lockCard(ctx, issue.id);
  if (!card || !sameGeneration(card.generations, ctx.member)) throw invisible();
  await assertCardAccess(ctx, card, ctx.member);
  if (!replay) {
    checkOpenIssue(issue, command.action);
    assertVersion(card.version, command.expectedVersion);
    assertActive(card);
  }
  return command.action === "proposeFact" ? propose(ctx, card, command, replay) : review(ctx, card, command, replay);
}

type Pending = Pick<Fact, "authorUserId" | "audienceUserIds" | "generations" | "lineId" | "lineVersion">;

// For the designated reviewer only. Their own write permission is already
// established by the plan. Checking peers uses shared locks exclusively.
function reviewChecks(ctx: CoordinationContext) {
  const audiences = new Map<string, boolean>();
  return async (card: PlanCard, row: Pending) => {
    if (!isFactReviewer(row, card.spec, ctx.member) || inputVersion(card, row.lineId) !== row.lineVersion) return false;
    const key = JSON.stringify([card.issueId, card.version, row.authorUserId, row.audienceUserIds, row.generations]);
    if (!audiences.has(key)) {
      // This predicts an action, never access to the shared statement. A peer's
      // deadline must not invalidate the reader. A write rechecks all parties.
      const current = await visible(() => checkAudience(
        ctx.fork(), card, row.authorUserId, row.audienceUserIds, row.generations,
      ));
      audiences.set(key, Boolean(current));
    }
    return audiences.get(key) === true;
  };
}

export async function privateFacts(
  ctx: CoordinationContext, issueId: string, reviewAllowed = false,
): Promise<CoordinationFact[]> {
  const card = await loadCard(ctx, issueId);
  if (!sameGeneration(card.generations, ctx.member)) return [];
  const rows = await ctx.tx.select().from(facts).where(and(audienceFilter(ctx), eq(facts.issueId, issueId)))
    .orderBy(facts.createdAt, facts.id).for("share");
  // Only the plan's explicit reviewFact action establishes native write,
  // checkout and run eligibility. Other actions (e.g. takeover) do not.
  const pending = reviewAllowed && card.status !== "completed" && card.status !== "archived"
    ? rows.filter((row) => row.status === "pending" && matchesRevision(row, card.version) &&
      isFactReviewer(row, card.spec, ctx.member))
    : [];
  const linked = pending.length ? await quoteVersions(ctx, issueId, pending.map((row) => row.lineId)) : null;
  const verifiable = new Set<string>();
  const returnable = new Set<string>();
  const canVerify = reviewChecks(ctx);
  for (const row of pending) {
    if (row.requestId) returnable.add(row.id);
    if (linked && linked.get(row.lineId) !== row.lineVersion) continue;
    if (!await canVerify(card, row)) continue;
    verifiable.add(row.id);
    returnable.add(row.id);
  }
  return rows.map((row) => projectFact(row, ctx.member, verifiable.has(row.id), returnable.has(row.id)));
}

export async function privateBoard(
  ctx: CoordinationContext, cards: CoordinationBoard["cards"], issues?: CoordinationBoard["issues"],
): Promise<Pick<CoordinationBoard, "todo" | "waiting">> {
  const board: Pick<CoordinationBoard, "todo" | "waiting"> = { todo: [], waiting: [] };
  if (ctx.role === "viewer") return board;
  const authorized = new Map(cards.filter((card) => !card.managementOnly &&
    card.status !== "completed" && card.status !== "archived" &&
    (card.actions.includes("reviewFact") || card.actions.includes("proposeFact")))
    .map((card) => [card.issueId, card]));
  if (!authorized.size) return board;
  const rows = await ctx.tx.select({
    id: facts.id, issueId: facts.issueId, cardVersion: facts.cardVersion, authorUserId: facts.authorUserId,
    lineId: facts.lineId, lineVersion: facts.lineVersion, audienceUserIds: facts.audienceUserIds,
    generations: facts.generations, requestId: facts.requestId,
  }).from(facts).where(and(audienceFilter(ctx), eq(facts.status, "pending"),
    inArray(facts.issueId, [...authorized.keys()]))).orderBy(facts.createdAt, facts.id);
  // Reuse the board's authorized P1 projection. A stale note is history.
  // A blocking late answer still needs an explicit return by its reviewer.
  const wanted = new Set(rows.map((row) => row.issueId));
  const versions = new Map<string, Map<string, number> | null>();
  for (const issue of issues ?? []) {
    if (wanted.has(issue.id)) {
      versions.set(issue.id, issue.quoteLines && new Map(issue.quoteLines.map((line) => [line.id, line.version])));
    }
  }
  const review = [];
  for (const row of rows) {
    const card = authorized.get(row.issueId);
    if (!card || !matchesRevision(row, card.version) || !factVisible(row, ctx.member)) continue;
    const linked = versions.get(row.issueId);
    if (!row.requestId && issues && linked !== null && linked?.get(row.lineId) !== row.lineVersion) continue;
    if (row.authorUserId === ctx.userId && card.actions.includes("proposeFact")) {
      board.waiting.push({ issueId: row.issueId, targetId: row.id, kind: "fact", dueAt: null });
    } else if (card.actions.includes("reviewFact") && isFactReviewer(row, card, ctx.member)) {
      review.push(row);
    }
  }
  // Only ordinary proposals need a live audience to offer any action.
  // Fetch those already authorized, shared-locked cards in one batch.
  const ids = [...new Set(review.filter((row) => !row.requestId).map((row) => row.issueId))];
  const plans = ids.length ? await ctx.tx.select().from(coordinationCards).where(and(
    eq(coordinationCards.companyId, ctx.companyId), inArray(coordinationCards.issueId, ids),
  )).orderBy(coordinationCards.issueId).for("share") : [];
  const byIssue = new Map(plans.map((plan) => [plan.issueId, plan]));
  const canVerify = reviewChecks(ctx);
  for (const row of review) {
    if (!row.requestId) {
      const plan = byIssue.get(row.issueId);
      if (!plan || plan.version !== row.cardVersion || !await canVerify(plan, row)) continue;
    }
    board.todo.push({ issueId: row.issueId, targetId: row.id, kind: "fact", dueAt: null });
  }
  return board;
}
