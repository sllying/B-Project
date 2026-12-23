import { and, eq } from "drizzle-orm";
import { quotes } from "@paperclipai/db";
import { invisible, type Member } from "../coordination/context.js";
import { accessFor } from "../quote-access.js";
import type { KnowledgeContext } from "./context.js";

// withCoordination pins the actor's current human membership (including its
// generation). Neither an instance administrator nor a role on a P5.2 batch
// can stand in for the company owner.
function actor(ctx: KnowledgeContext) {
  const { member } = ctx;
  if (member.userId !== ctx.userId || member.generation !== ctx.generation || member.role !== ctx.role) throw invisible();
  return member;
}

export function requireOwner(ctx: KnowledgeContext) {
  if (actor(ctx).role !== "owner") throw invisible();
}

export function finalizedQuoteScope(ctx: KnowledgeContext) {
  return and(
    eq(quotes.companyId, ctx.companyId), eq(quotes.id, ctx.quoteId), eq(quotes.issueId, ctx.issueId),
    eq(quotes.status, "finalized"), eq(quotes.version, ctx.quoteVersion),
  );
}

// industry.lockedQuote has already locked this Issue, checked the native
// participant ACL and pinned the finalized quote. P2's linked-quote check
// only requires read. Reuse P1's stricter grant check on this exact binding.
async function checkFinalize(ctx: KnowledgeContext, member: Member) {
  if (member.role === "viewer") throw invisible();
  const [header] = await ctx.tx.select({
    id: quotes.id, companyId: quotes.companyId, createdByUserId: quotes.createdByUserId,
  }).from(quotes).where(finalizedQuoteScope(ctx));
  if (!header) throw invisible();
  const access = await accessFor(ctx.tx, header, member);
  if (!access.capabilities.finalize) throw invisible();
  if (access.accessExpiresAt) ctx.validUntil(new Date(access.accessExpiresAt), member.userId === ctx.userId);
}

export async function requireFinalize(ctx: KnowledgeContext) {
  await checkFinalize(ctx, actor(ctx));
}

// Call inside the approval transaction. memberFor locks the real membership,
// issue tracks its native permissions through commit, and the proposer's
// deadline protects that transaction without disclosing it to the reviewer.
export async function requireProposer(ctx: KnowledgeContext, userId: string, generation: string) {
  requireOwner(ctx);
  if (userId === ctx.userId) throw invisible();
  const proposer = await ctx.memberFor(userId);
  if (proposer.userId !== userId || proposer.generation !== generation || proposer.role === "viewer") throw invisible();
  await ctx.issue(ctx.issueId, true, proposer);
  await checkFinalize(ctx, proposer);
}
