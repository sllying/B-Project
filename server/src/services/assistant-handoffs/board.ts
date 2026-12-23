import { and, asc, desc, inArray, sql } from "drizzle-orm";
import { assistantHandoffs as handoffs } from "@paperclipai/db";
import type { AssistantArtifact, AssistantHandoffBoard, AssistantHandoffItem } from "@paperclipai/shared";
import { invisible, type CoordinationContext } from "../coordination/context.js";
import { expectedRejection } from "../execution/action-policy.js";
import { activeHandoff, handoffCard, metadata, ownHandoffs, sameCard, type Handoff, type HandoffSession } from "./access.js";
import { originalPackage, reviewedArtifacts } from "./review.js";

type Summary = Pick<Handoff, "id" | "version" | "status" | "expiresAt">;
type Focus = { id: string; issueId: string; cardVersion: number };

function closed(row: Summary, now: Date) {
  if (row.status === "revoked" || row.status === "rejected") return row.status;
  return row.expiresAt <= now ? "expired" : null;
}

function redacted(row: Summary, mine: boolean, now: Date): AssistantHandoffItem {
  return {
    id: row.id, version: row.version, mine, expiresAt: row.expiresAt.toISOString(),
    status: closed(row, now) ?? (mine ? "invalid" : row.status),
    issueId: null, cardVersion: null, selection: null, delegationId: null, packageDigest: null,
    artifact: null, artifactDigest: null,
  };
}

// A different login or membership generation of the same account has only
// the right to withdraw. The owner never receives other members' materials.
async function otherRows(ctx: CoordinationContext) {
  const rows = await ctx.tx.execute<{
    id: string; version: number; status: Handoff["status"]; expires: string; mine: boolean;
  }>(sql`
    select id, version, status, extract(epoch from expires_at) * 1000 as expires, mine
    from assistant_handoffs.other_handoffs(${ctx.companyId}::uuid) limit 100
  `);
  return rows.map(({ expires, ...row }) => {
    if (!row.mine && ctx.role !== "owner") throw invisible();
    return { ...row, expiresAt: new Date(Number(expires)) };
  });
}

// Never take the focus Issue lock first. Concurrent receipt lookups may each
// cover several Issues. Probe once per Issue in P2 order, then lock handoffs
// by id and re-read their status after any competing import or revocation.
async function currentRows(
  ctx: CoordinationContext, session: HandoffSession, own: Handoff[], focus?: Focus,
) {
  const now = await ctx.now();
  const candidates = new Map<string, number[]>();
  own.forEach((row, index) => {
    if (!session.enabled || (closed(row, now) && row.id !== focus?.id)) return;
    const indexes = candidates.get(row.issueId) ?? [];
    indexes.push(index);
    candidates.set(row.issueId, indexes);
  });
  const authorized = new Map<string, number>();
  for (const issueId of [...candidates.keys()].sort()) {
    try {
      const probe = await handoffCard(ctx, session, issueId, false);
      const matches = candidates.get(issueId)!.filter((index) => sameCard(own[index], probe.card));
      if (!matches.length) continue;
      for (const index of matches) authorized.set(own[index].id, index);
      probe.accept();
    } catch (error) {
      // Only a known business denial becomes a redacted status. An aborted
      // transaction or storage failure cannot establish current authority.
      if (!expectedRejection(error)) throw error;
    }
  }
  if (focus && !authorized.has(focus.id)) throw invisible();
  if (!authorized.size) return new Map<string, Handoff>();
  const locked = await ctx.tx.select({ ...metadata, active: activeHandoff }).from(handoffs)
    .where(and(ownHandoffs(ctx, session), inArray(handoffs.id, [...authorized.keys()])))
    .orderBy(asc(handoffs.id)).for("share");
  const live = new Map<string, Handoff>();
  for (const { active, ...row } of locked) {
    const index = authorized.get(row.id);
    if (index === undefined || own[index].issueId !== row.issueId || own[index].cardVersion !== row.cardVersion) {
      throw invisible();
    }
    own[index] = row;
    if (active === true && !closed(row, now)) live.set(row.id, row);
  }
  return live;
}

function project(row: Handoff, now: Date, live: boolean, artifact?: AssistantArtifact): AssistantHandoffItem {
  const summary = redacted(row, true, now);
  if (!live || closed(row, now)) return summary;
  if (row.status === "pending" ? !originalPackage(row) : !artifact) return summary;
  return {
    ...summary, status: row.status, issueId: row.issueId, cardVersion: row.cardVersion, selection: row.selection,
    delegationId: row.delegationId, packageDigest: row.packageDigest,
    artifact: artifact ?? null, artifactDigest: artifact ? row.artifactDigest : null,
  };
}

export async function handoffBoard(ctx: CoordinationContext, session: HandoffSession, focus?: Focus) {
  const own = await ctx.tx.select(metadata).from(handoffs).where(ownHandoffs(ctx, session)).orderBy(
    desc(sql`${handoffs.id} = ${focus?.id ?? null}::uuid`),
    desc(sql`${handoffs.status} in ('pending','imported','confirmed') and ${handoffs.expiresAt} > statement_timestamp()`),
    desc(handoffs.createdAt), asc(handoffs.id),
  ).limit(100);
  const target = focus && own.find((row) => row.id === focus.id);
  if (focus && (target?.issueId !== focus.issueId || target.cardVersion !== focus.cardVersion)) throw invisible();
  const live = await currentRows(ctx, session, own, focus);
  const artifacts = await reviewedArtifacts(ctx, session, [...live.values()]);
  const others = await otherRows(ctx);
  const now = await ctx.now();
  const items = own.map((row) => {
    const item = project(row, now, live.has(row.id), artifacts.get(row.id));
    if (item.delegationId) ctx.validUntil(row.expiresAt, true);
    if (item.id === focus?.id && item.status === "invalid") throw invisible();
    return item;
  });
  const board: AssistantHandoffBoard = {
    companyId: ctx.companyId, userId: ctx.userId, viewerRevision: ctx.viewerRevision,
    enabled: session.enabled, canManage: ctx.role === "owner", accessExpiresAt: ctx.accessExpiresAt,
    handoffs: [...items, ...others.map((row) => redacted(row, row.mine, now))],
  };
  const current = focus && live.get(focus.id);
  return { board, target: current && !closed(current, now) ? current : undefined };
}
