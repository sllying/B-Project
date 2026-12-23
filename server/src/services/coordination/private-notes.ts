import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { coordinationBindings as bindings, coordinationNotes as notes } from "@paperclipai/db";
import type { CoordinationCommand, CoordinationNote } from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { requireBinding } from "./bindings.js";
import { invisible, type CommandResult, type CoordinationContext } from "./context.js";

type Channel = Pick<CoordinationNote, "agentId" | "bindingId">;
const channel = { agentId: notes.agentId, bindingId: notes.bindingId };
const newestFirst = [desc(notes.createdAt), desc(notes.id)];

function personal(ctx: CoordinationContext) {
  return and(
    eq(notes.companyId, ctx.companyId), eq(notes.userId, ctx.userId),
    eq(notes.membershipGeneration, ctx.generation),
  );
}

async function authorizeChannel(ctx: CoordinationContext, source: Channel, targetIssueId?: string) {
  const { agentId, bindingId } = source;
  if (agentId === null && bindingId === null) return;
  if (!agentId || !bindingId) throw invisible();
  const [scope] = await ctx.tx.select({ issueId: bindings.issueId }).from(bindings).where(and(
    eq(bindings.companyId, ctx.companyId), eq(bindings.id, bindingId),
    eq(bindings.userId, ctx.userId), eq(bindings.membershipGeneration, ctx.generation),
  ));
  if (!scope || (scope.issueId && targetIssueId && scope.issueId !== targetIssueId)) throw invisible();
  if (scope.issueId) await ctx.issue(scope.issueId);
  await requireBinding(ctx, bindingId, ctx.member, scope.issueId, ["use", "primary"], agentId);
}

function compact(value: string) {
  return value.normalize("NFKC").replace(/[\p{Cf}\s\p{P}]/gu, "").toLowerCase();
}

// Keep this check inside the private channel. Never return the note text to
// the proposal writer, a reviewer, or the error path. Short values like a
// quantity may legitimately occur inside a longer, independently typed fact.
export function checkExcerpt(content: string, fact: string) {
  const source = compact(content);
  const excerpt = compact(fact);
  if (source && (source === excerpt ||
      (source.length >= 8 && !/^\p{N}+$/u.test(source) && excerpt.includes(source)))) {
    throw unprocessable("请单独概括必要事实，不能转发整条私人笔记");
  }
}

// Notes are append-only. Check the exact company/person/generation/thread
// reference and current delegation before the single private comparison.
export async function authorizeSource(
  ctx: CoordinationContext, source: { noteId: string; conversationId: string; issueId: string }, excerpt?: string,
) {
  const scope = and(
    personal(ctx), eq(notes.id, source.noteId), eq(notes.conversationId, source.conversationId),
  );
  const [note] = await ctx.tx.select(channel).from(notes).where(scope);
  if (!note) throw invisible();
  await authorizeChannel(ctx, note, source.issueId);
  if (excerpt !== undefined) {
    const [original] = await ctx.tx.select({ content: notes.content }).from(notes).where(scope);
    if (!original) throw invisible();
    checkExcerpt(original.content, excerpt);
  }
}

export async function addNote(
  ctx: CoordinationContext, input: Extract<CoordinationCommand, { action: "addNote" }>, replay?: CommandResult,
): Promise<CommandResult> {
  const { companyId, userId, generation, tx } = ctx;
  const { conversationId, agentId, bindingId, content, remindAt, previousNoteId } = input;
  await authorizeChannel(ctx, input);
  const scope = and(personal(ctx), eq(notes.conversationId, conversationId));
  if (replay) {
    // Reauthorize the committed note even if this conversation has since advanced.
    const [existing] = await tx.select(channel).from(notes).where(and(scope, eq(notes.id, replay.targetId)));
    if (!existing || existing.agentId !== agentId || existing.bindingId !== bindingId) throw invisible();
    return replay;
  }
  // Take the conversation lock before reading the latest note across request keys.
  const key = JSON.stringify(["coordination.note", companyId, userId, generation, conversationId]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const [latest] = await tx.select({ ...channel, id: notes.id, createdAt: notes.createdAt })
    .from(notes).where(scope).orderBy(...newestFirst).limit(1);
  const channelChanged = latest && (latest.agentId !== agentId || latest.bindingId !== bindingId);
  if (previousNoteId !== undefined && (channelChanged || (latest?.id ?? null) !== previousNoteId)) {
    throw conflict("会话笔记版本不一致，请刷新核对后再保存");
  }
  if (channelChanged) throw conflict("会话的岗位或智能体已变化，请新建会话");
  // PostgreSQL now() predates any lock wait. Advance at least one visible
  // millisecond so a random UUID never decides which append is newest.
  const now = await ctx.now();
  const createdAt = latest && latest.createdAt >= now ? new Date(latest.createdAt.getTime() + 1) : now;
  const [result] = await tx.insert(notes).values({
    companyId, userId, membershipGeneration: generation, conversationId, agentId, bindingId, content,
    remindAt: remindAt ? new Date(remindAt) : null, createdAt, updatedAt: createdAt,
  }).returning({ targetId: notes.id, version: notes.version });
  if (!result) throw invisible();
  return result;
}

export async function privateNotes(ctx: CoordinationContext): Promise<CoordinationNote[]> {
  const channels = await ctx.tx.selectDistinct(channel).from(notes).where(personal(ctx))
    .orderBy(asc(notes.bindingId), asc(notes.agentId));
  const active = new Map<string, { agentId: string; scope: ReturnType<CoordinationContext["fork"]> }>();
  for (const pair of channels) {
    if (!pair.agentId || !pair.bindingId) continue;
    try {
      const scope = ctx.fork();
      await authorizeChannel(scope, pair);
      active.set(pair.bindingId, { agentId: pair.agentId, scope });
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    }
  }
  const rows = await ctx.tx.select({
    ...channel, id: notes.id, version: notes.version, conversationId: notes.conversationId,
    content: notes.content, remindAt: notes.remindAt, createdAt: notes.createdAt,
  }).from(notes).where(and(personal(ctx), or(
    and(isNull(notes.agentId), isNull(notes.bindingId)),
    active.size ? inArray(notes.bindingId, [...active.keys()]) : undefined,
  ))).orderBy(...newestFirst);
  return rows.filter((row) => {
    if (row.bindingId === null) return row.agentId === null;
    const authorized = active.get(row.bindingId);
    if (!authorized || authorized.agentId !== row.agentId) return false;
    authorized.scope.accept();
    return true;
  })
    .map((row) => ({ ...row, createdAt: row.createdAt.toISOString(), remindAt: row.remindAt?.toISOString() ?? null }));
}
