import { and, desc, eq, sql } from "drizzle-orm";
import { executionEffects as effects } from "@paperclipai/db";
import type { CoordinationContext } from "../coordination/context.js";
import type { PlanCard } from "../coordination/plan-rules.js";
import { changed, type Effect } from "./action-policy.js";

// The Issue/card lock comes first. Never return an old audience's snapshot
// when a handover or modified plan has incremented the card version.
export async function currentEffect(ctx: CoordinationContext, card: PlanCard, write: boolean) {
  const query = ctx.tx.select().from(effects).where(and(
    eq(effects.companyId, ctx.companyId), eq(effects.issueId, card.issueId), eq(effects.cardVersion, card.version),
  )).orderBy(
    desc(sql`${effects.status} not in ('expired','cancelled') or ${effects.consumedAt} is not null`),
    desc(effects.createdAt), desc(effects.id),
  ).limit(1);
  const [effect] = await (write ? query.for("update") : query);
  if (!effect) return undefined;
  if (effect.userId !== card.executorUserId || effect.generation !== card.generations[card.executorUserId]) throw changed();
  return effect;
}

type Patch = Partial<Pick<Effect,
  "status" | "settlement" | "invocationId" | "reconcileBy" | "consumedAt" |
  "approvedAt" | "approverUserId" | "approverGeneration" | "approverRevision" |
  "approvalReceiptId" | "consumeReceiptId" | "reviewReceiptId" | "decision" | "reviewerUserId" | "reviewedAt"
>>;

export async function updateEffect(ctx: CoordinationContext, effect: Effect, patch: Patch, now: Date) {
  const [row] = await ctx.tx.update(effects).set({ ...patch, updatedAt: now, version: effect.version + 1 })
    .where(and(
      eq(effects.companyId, ctx.companyId), eq(effects.issueId, effect.issueId), eq(effects.id, effect.id),
      eq(effects.cardVersion, effect.cardVersion), eq(effects.status, effect.status), eq(effects.version, effect.version),
    )).returning({ targetId: effects.id, version: effects.version });
  if (!row) throw changed();
  return row;
}
