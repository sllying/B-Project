import { and, eq } from "drizzle-orm";
import { knowledgeDecisions as decisions } from "@paperclipai/db";
import {
  KNOWLEDGE_PREVIEW_MAX_AGE_MS, type KnowledgeCommand, type KnowledgePreview, type KnowledgePreviewInput,
} from "@paperclipai/shared";
import { HttpError, unprocessable } from "../../errors.js";
import { invisible } from "../coordination/context.js";
import { planDigest } from "../coordination/plan-rules.js";
import { requireOwner } from "./access.js";
import type { KnowledgeContext } from "./context.js";
import { evidenceFor, knowledgeTime, projectResolution, readPoint } from "./resolve.js";
import { projectSource, signedSource, type SignedSource } from "./sources.js";
import type { KnowledgeAsOf } from "./timeline.js";

type Confirm = Extract<KnowledgeCommand, { action: "confirm" }>;

function stale(): never {
  throw new HttpError(412, "核对已失效或已留档，请重新预览");
}

async function sourceFor(ctx: KnowledgeContext, input: KnowledgePreviewInput | Confirm) {
  requireOwner(ctx);
  if (input.quoteId !== ctx.quoteId) throw invisible();
  const line = await signedSource(ctx, input.lineId, input.lineVersion);
  if (line.quoteId !== ctx.quoteId || line.lineId !== input.lineId || line.lineVersion !== input.lineVersion) {
    throw invisible();
  }
  return line;
}

async function evaluate(
  ctx: KnowledgeContext, source: SignedSource, at: KnowledgeAsOf, previewedAt: string | null,
) {
  const point = await readPoint(ctx, source, at);
  const resolution = projectResolution(point, await evidenceFor(ctx, [point]));
  // Version IDs denote immutable publications. Also bind non-winning inputs
  // at this exact point so a shadowed change cannot reuse a prior preview.
  const previewDigest = previewedAt !== null && resolution.status === "allow" && resolution.versionIds.length
    ? planDigest([
      "knowledge.purchase_commitment.v1", ctx.companyId, ctx.userId, ctx.generation, ctx.viewerRevision,
      ctx.issueId, ctx.quoteVersion, projectSource(source), source.customer, source.product, source.unit,
      source.quantity, previewedAt, point.inputs, resolution.versionIds,
    ]) : null;
  return { ...resolution, previewDigest };
}

export async function preview(ctx: KnowledgeContext, input: KnowledgePreviewInput): Promise<KnowledgePreview> {
  const source = await sourceFor(ctx, input);
  const now = await knowledgeTime(ctx);
  const current = input.mode === "current";
  const at = current ? { effectiveAt: now, knownAt: now } : {
    effectiveAt: input.effectiveAt, knownAt: input.knownAt,
  };
  if (Date.parse(at.knownAt) > Date.parse(now) || Date.parse(at.effectiveAt) > Date.parse(now)) {
    throw unprocessable("历史核对时点不能晚于当前时间");
  }
  return {
    companyId: ctx.companyId, viewerRevision: ctx.viewerRevision, accessExpiresAt: ctx.accessExpiresAt,
    source: projectSource(source), mode: input.mode, previewedAt: now,
    ...await evaluate(ctx, source, at, current ? now : null),
  };
}

async function recheck(ctx: KnowledgeContext, source: SignedSource, command: Confirm, now: string) {
  const age = Date.parse(now) - Date.parse(command.previewedAt);
  if (!Number.isFinite(age) || age < 0 || age >= KNOWLEDGE_PREVIEW_MAX_AGE_MS) stale();
  const result = await evaluate(ctx, source, { effectiveAt: now, knownAt: now }, command.previewedAt);
  if (!result.previewDigest || result.previewDigest !== command.previewDigest) stale();
  return result.versionIds;
}

// The enclosing service has locked the request, company graph, Issue and
// finalized quote, rechecked finalize and handled same-key receipt replay.
// Insert only the internal check. It cannot authorize purchases or payments.
export async function record(ctx: KnowledgeContext, command: Confirm) {
  const source = await sourceFor(ctx, command);
  const versionIds = await recheck(ctx, source, command, await knowledgeTime(ctx));
  const [used] = await ctx.tx.select({ id: decisions.id }).from(decisions).where(and(
    eq(decisions.companyId, ctx.companyId), eq(decisions.quoteId, ctx.quoteId),
    eq(decisions.previewDigest, command.previewDigest),
  ));
  if (used) stale();
  const [row] = await ctx.tx.insert(decisions).values({
    companyId: ctx.companyId, ...projectSource(source), actorUserId: ctx.userId, actorGeneration: ctx.generation,
    previewedAt: new Date(command.previewedAt), previewDigest: command.previewDigest, versionIds,
  }).returning({ id: decisions.id, effectiveAt: decisions.effectiveAt, knownAt: decisions.knownAt });

  // Even with a serialized graph a business boundary or expiry can pass
  // during the insert. Throwing here rolls back the check and its receipt.
  if (!row || row.effectiveAt.getTime() !== row.knownAt.getTime()) stale();
  await recheck(ctx, source, command, row.knownAt.toISOString());
  return { targetId: row.id, version: 1 as const };
}
