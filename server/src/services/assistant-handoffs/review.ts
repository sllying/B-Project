import { and, inArray, sql } from "drizzle-orm";
import { assistantHandoffs as handoffs } from "@paperclipai/db";
import { assistantSelectionSchema, type AssistantArtifact } from "@paperclipai/shared";
import { conflict, unprocessable } from "../../errors.js";
import type { CoordinationContext } from "../coordination/context.js";
import { ownHandoffs, type Handoff, type HandoffSession } from "./access.js";
import { verifyAssistantArtifact } from "./artifact.js";
import { buildAssistantPackage } from "./package.js";

// Never regenerate an outstanding package from a changed template, even if
// the template key is unchanged. No Issue fields enter the package builder.
export function originalPackage(row: Handoff) {
  const selection = assistantSelectionSchema.safeParse(row.selection);
  if (!selection.success) return null;
  const pack = buildAssistantPackage({
    delegationId: row.delegationId, template: selection.data.template, checks: selection.data.checks,
    expiresAt: row.expiresAt.toISOString(),
  });
  return pack.packageDigest === row.packageDigest ? pack : null;
}

export function importArtifact(row: Handoff, raw: string) {
  if (row.status !== "pending" || row.artifactDigest !== null) throw conflict("该任务包已不能回传");
  const pack = originalPackage(row);
  if (!pack) throw conflict("任务包依据已变化，请先撤回原包");
  const verified = verifyAssistantArtifact(raw, pack);
  if (!verified) throw unprocessable("请核对回传文件的格式、内容与原任务包");
  return verified;
}

// Only for rows locked after the P2 scope checks. Batch the private reads,
// then independently revalidate the untrusted object and its canonical digest
// after JSONB reordering. No evidence is executed or treated as a test pass.
export async function reviewedArtifacts(ctx: CoordinationContext, session: HandoffSession, rows: Handoff[]) {
  const verified = new Map<string, AssistantArtifact>();
  const candidates = new Map(rows.filter((row) => row.status === "imported" || row.status === "confirmed")
    .map((row) => [row.id, row]));
  if (!candidates.size) return verified;
  const results = await ctx.tx.select({
    id: handoffs.id, version: handoffs.version,
    artifact: sql<unknown>`assistant_handoffs.read_artifact(${handoffs.companyId}, ${handoffs.id}, ${handoffs.version})`,
  }).from(handoffs).where(and(ownHandoffs(ctx, session), inArray(handoffs.id, [...candidates.keys()])));
  for (const { id, version, artifact } of results) {
    const row = candidates.get(id);
    if (!row || row.version !== version || !artifact) continue;
    const pack = originalPackage(row);
    const result = pack && verifyAssistantArtifact(JSON.stringify(artifact), pack);
    if (result && result.artifactDigest === row.artifactDigest) verified.set(id, result.artifact);
  }
  return verified;
}

export async function requireCandidate(
  ctx: CoordinationContext, session: HandoffSession, row: Handoff, digest: string,
) {
  if (row.status !== "imported" || row.artifactDigest !== digest ||
      !(await reviewedArtifacts(ctx, session, [row])).has(row.id)) {
    throw conflict("候选内容或核实状态已变化，请刷新后核对");
  }
}
