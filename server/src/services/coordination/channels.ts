import { and, eq, sql } from "drizzle-orm";
import { companies, slackChannelReceipts as receipts, type Db } from "@paperclipai/db";
import {
  coordinationIdempotencyKeySchema, slackChannelBoardSchema, slackChannelCommandSchema,
  slackChannelResultSchema,
} from "@paperclipai/shared";
import { unprocessable } from "../../errors.js";
import type { BprojectSlackInstallationReader } from "../chat-channels/slack/bproject-installation.js";
import type { Principal } from "../quote-access.js";
import { postgresErrorCode } from "../transient-lock-contention.js";
import { withCoordination } from "./access.js";
import { channelBoard, type Installation } from "./channel-board.js";
import { authorizeChannelReplay, channelCommand } from "./channel-commands.js";
import { changedViewer, invisible, type CoordinationContext } from "./context.js";
import { planDigest } from "./plan-rules.js";
import { replayTarget } from "./receipts.js";

async function installation(ctx: CoordinationContext, read: BprojectSlackInstallationReader, revoking = false) {
  const [company] = await ctx.tx.select({ status: companies.status }).from(companies)
    .where(eq(companies.id, ctx.companyId)).for("share");
  if (!company) throw invisible();
  if (company.status !== "active") return null;
  if (!revoking) return read(ctx.tx, ctx.companyId);
  // Revocation only needs this for the returned board. Isolate even a failed
  // key lookup (including a PostgreSQL error) from the revocation transaction.
  return ctx.tx.transaction((tx) => read(tx, ctx.companyId)).catch(() => null);
}

// Keep the original per-actor key unique across sessions. The existing receipt
// table has no session column, so use a name-based UUIDv8 scoped to this key
// and the verified viewer revision. Older unscoped ids remain spent but cannot
// be disclosed to a new login. The id itself never confers access.
function receiptId(viewerRevision: string, key: string) {
  const hash = planDigest(["slack.receipt.v1", viewerRevision, key]);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function operation(ctx: CoordinationContext, body: unknown, key?: string) {
  if (ctx.role === "viewer") throw invisible();
  const input = slackChannelCommandSchema.safeParse(body);
  const token = coordinationIdempotencyKeySchema.safeParse(key);
  if (!token.success) throw unprocessable("请提供有效的操作编号 Idempotency-Key");
  if (!input.success) throw unprocessable("请核对渠道操作、授权范围、版本和期限");
  const command = input.data;
  const idempotencyKey = planDigest(["slack", ctx.companyId, ctx.userId, token.data]);
  const requestHash = planDigest(["slack.v1", command]);
  const revoking = command.action === "revokeMember" || command.action === "revokeGroup";
  return { command, revoking, idempotencyKey, requestHash, id: receiptId(ctx.viewerRevision, idempotencyKey) };
}

type Operation = ReturnType<typeof operation>;

async function projectResult(
  ctx: CoordinationContext, read: BprojectSlackInstallationReader, request: Operation,
  approved: Installation | null, effect?: Awaited<ReturnType<typeof channelCommand>>,
) {
  const board = await channelBoard(ctx, approved);
  // Row locks pin key versions and issuers. Check runtime approval again after
  // any lock waits. Never return a code for a stale or inaccessible binding.
  if (!request.revoking && (!approved || !board.enabled || (await read(ctx.tx, ctx.companyId))?.fingerprint !== approved.fingerprint)) {
    throw changedViewer();
  }
  const nonce = effect?.nonce ?? null;
  if (effect && nonce && !board.bindings.some((binding) => binding.mine && binding.id === effect.targetId &&
    binding.version === effect.version && binding.status === "pending" && binding.nonceExpiresAt === nonce.expiresAt)) {
    throw invisible();
  }
  const result = slackChannelResultSchema.safeParse({ board, receipt: { id: request.id, replayed: !effect }, nonce });
  if (!result.success) throw new Error("Invalid channel command projection");
  return result.data;
}

async function existing(
  ctx: CoordinationContext, read: BprojectSlackInstallationReader, request: Operation, lookup: boolean,
) {
  const { id, idempotencyKey, requestHash, command, revoking } = request;
  const [previous] = await ctx.tx.select().from(receipts).where(and(
    eq(receipts.companyId, ctx.companyId), eq(receipts.actorUserId, ctx.userId), eq(receipts.idempotencyKey, idempotencyKey),
    // Admission must still detect a key spent by an earlier session.
    lookup ? and(eq(receipts.membershipGeneration, ctx.generation), eq(receipts.id, id)) : undefined,
  ));
  if (!previous) return null;
  if (previous.id !== id) throw invisible();
  const replay = replayTarget(previous, ctx.generation, requestHash);
  if (previous.action !== command.action) throw invisible();
  const approved = await installation(ctx, read, revoking);
  await authorizeChannelReplay(ctx, command, approved, replay);
  return projectResult(ctx, read, request, approved);
}

async function executeChannelCommand(ctx: CoordinationContext, read: BprojectSlackInstallationReader, request: Operation) {
  const { tx, companyId, userId: actorUserId, generation: membershipGeneration } = ctx;
  const { command, revoking, idempotencyKey, requestHash, id } = request;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${idempotencyKey}, 0))`);
  const prior = await existing(ctx, read, request, false);
  if (prior) return prior;
  const approved = await installation(ctx, read, revoking);
  const effect = await channelCommand(ctx, command, approved);
  // As in P2, this private, append-only receipt is the activity record.
  // Company-wide activity would disclose a member's interaction to plugins.
  const [inserted] = await tx.insert(receipts).values({
    id, companyId, actorUserId, membershipGeneration, idempotencyKey, requestHash, action: command.action,
    targetId: effect.targetId, version: effect.version, createdAt: sql`clock_timestamp()`,
  }).returning({ id: receipts.id });
  if (inserted?.id !== id) throw invisible();
  return projectResult(ctx, read, request, approved, effect);
}

export function channelService(db: Db, read: BprojectSlackInstallationReader) {
  async function access<T>(
    actor: Principal, revision: string, write: boolean, run: (ctx: CoordinationContext) => Promise<T>,
  ) {
    try {
      return await withCoordination(db, actor, revision, write, run);
    } catch (error) {
      // Row policies and deferred grant checks can reject even at commit.
      if (postgresErrorCode(error) === "42501") throw invisible();
      throw error;
    }
  }

  return {
    board: (actor: Principal, revision: string) => access(actor, revision, false, async (ctx) =>
      slackChannelBoardSchema.parse(await channelBoard(ctx, await installation(ctx, read)))),
    receipt: (actor: Principal, revision: string, body: unknown, key?: string) =>
      access(actor, revision, false, async (ctx) => {
        const result = await existing(ctx, read, operation(ctx, body, key), true);
        if (!result) throw invisible();
        return result;
      }),
    command: (actor: Principal, revision: string, body: unknown, key?: string) =>
      access(actor, revision, true, (ctx) => executeChannelCommand(ctx, read, operation(ctx, body, key))),
  };
}
