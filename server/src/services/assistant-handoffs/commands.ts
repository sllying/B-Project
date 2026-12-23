import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { assistantHandoffs as handoffs } from "@paperclipai/db";
import type { AssistantHandoffCommand } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import { assertVersion, invisible, type CommandResult, type CoordinationContext } from "../coordination/context.js";
import type { DeviceCard } from "../devices/access.js";
import { activeHandoff, handoffCard, metadata, ownHandoffs, sameCard, type HandoffSession } from "./access.js";
import { buildAssistantPackage } from "./package.js";
import { importArtifact, requireCandidate } from "./review.js";

type Issue = Extract<AssistantHandoffCommand, { action: "issue" }>;

export function packageExpiry(now: Date, ttlMinutes: number, authorizedUntil: Date) {
  const end = Math.min(now.getTime() + Math.min(ttlMinutes, 60) * 60_000, authorizedUntil.getTime());
  if (!Number.isFinite(end) || end <= now.getTime()) throw invisible();
  return new Date(end);
}

async function issuePackage(ctx: CoordinationContext, session: HandoffSession, card: DeviceCard, command: Issue) {
  const { companyId, userId, generation: membershipGeneration, viewerRevision } = ctx;
  const { selection } = command;
  const expiresAt = packageExpiry(await ctx.now(), command.ttlMinutes, card.expiresAt);
  ctx.validUntil(expiresAt);
  const delegationId = randomUUID();
  const pack = buildAssistantPackage({
    delegationId, template: selection.template, checks: selection.checks, expiresAt: expiresAt.toISOString(),
  });
  // The Issue write lock serializes even different keys. The DB guard sees
  // pending/imported duplicates across sessions hidden from the caller by RLS.
  const [created] = await ctx.tx.insert(handoffs).values({
    companyId, userId, membershipGeneration, viewerRevision, sessionId: session.sessionId,
    issueId: card.issueId, cardVersion: card.version, delegationId, selection, expiresAt,
    packageDigest: pack.packageDigest,
  }).returning({ targetId: handoffs.id, version: handoffs.version });
  if (!created || created.version !== 1) throw invisible();
  return created;
}

export async function applyCommand(
  ctx: CoordinationContext, session: HandoffSession, command: AssistantHandoffCommand,
): Promise<CommandResult> {
  if (command.action === "revoke") {
    // The guard only permits the same account or a current company owner.
    // It locks this version independently of the card, switches and old login.
    const { handoffId, handoffVersion } = command;
    const [row] = await ctx.tx.execute<{ version: number | null }>(sql`
      select assistant_handoffs.revoke(${ctx.companyId}::uuid, ${handoffId}::uuid, ${handoffVersion}::int) as version
    `);
    if (row?.version !== handoffVersion + 1) throw invisible();
    return { targetId: handoffId, version: row.version };
  }
  if (!session.enabled) throw conflict("当前无法办理助手交接，可继续人工交付或撤回");
  const { card, accept } = await handoffCard(ctx, session, command.issueId, true);
  assertVersion(card.version, command.expectedVersion);
  accept();
  if (command.action === "issue") return issuePackage(ctx, session, card, command);

  const target = and(ownHandoffs(ctx, session), eq(handoffs.id, command.handoffId),
    eq(handoffs.issueId, card.issueId), eq(handoffs.cardVersion, card.version));
  const [row] = await ctx.tx.select({ ...metadata, active: activeHandoff }).from(handoffs)
    .where(target).for("update");
  if (!row || row.id !== command.handoffId || !sameCard(row, card)) throw invisible();
  assertVersion(row.version, command.handoffVersion);
  if (row.active !== true || !(row.expiresAt > await ctx.now())) throw invisible();
  ctx.validUntil(row.expiresAt);

  // The only effect of a review is a private decision about this exact
  // candidate. The original P2 delivery, progress and acceptance stay intact.
  let change: Pick<typeof handoffs.$inferInsert, "status" | "artifact" | "artifactDigest">;
  if (command.action === "import") {
    change = { status: "imported", ...importArtifact(row, command.raw) };
  } else {
    await requireCandidate(ctx, session, row, command.artifactDigest);
    change = command.action === "confirm" ? { status: "confirmed" } : { status: "rejected", artifact: null };
  }
  const [updated] = await ctx.tx.update(handoffs).set({ ...change, version: row.version + 1 })
    .where(and(target, eq(handoffs.version, row.version), eq(handoffs.status, row.status)))
    .returning({ targetId: handoffs.id, version: handoffs.version });
  if (updated?.targetId !== row.id || updated.version !== row.version + 1) throw invisible();
  return updated;
}
