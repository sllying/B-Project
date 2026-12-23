import { createHash, randomBytes } from "node:crypto";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import { slackChannelGroups as groups, slackChannelBindings as bindings } from "@paperclipai/db";
import type { SlackChannelCommand, SlackChannelResult } from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import type { Installation } from "./channel-board.js";
import { assertVersion, invisible, type CommandResult, type CoordinationContext } from "./context.js";

type Effect = CommandResult & { nonce?: SlackChannelResult["nonce"] };
type Grant = { grantedByUserId: string; grantedByGeneration: string; expiresAt: Date; revokedAt: Date | null };

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function grantExpiry(ctx: CoordinationContext, value: string, now: Date, parent: Date) {
  const expiry = new Date(value);
  if (!(expiry > now && expiry <= parent)) throw unprocessable("到期时间须晚于当前时间，且不能超过上级授权期限");
  ctx.validUntil(expiry);
  return expiry;
}

async function liveGrant(ctx: CoordinationContext, row: Grant) {
  if (row.revokedAt || !(row.expiresAt > await ctx.now())) throw invisible();
  const issuer = await ctx.memberFor(row.grantedByUserId);
  if (issuer.role !== "owner" || issuer.generation !== row.grantedByGeneration) throw invisible();
  ctx.validUntil(row.expiresAt);
}

// Only first-time grants contend for capacity. Revocation and code rotation
// never need this lock. The partial unique indexes arbitrate identity clashes.
async function reserveCapacity(ctx: CoordinationContext, group: boolean) {
  const key = JSON.stringify(["slack.grant", ctx.companyId, group]);
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const table = group ? groups : bindings;
  const [row] = await ctx.tx.select({ total: count() }).from(table).where(and(
    eq(table.companyId, ctx.companyId), isNull(table.revokedAt),
  ));
  if (!row || row.total >= (group ? 100 : 1000)) throw conflict("渠道授权已达上限，请先撤销不再使用的授权");
}

async function lockGroup(ctx: CoordinationContext, id: string, revoke = false) {
  const [group] = await ctx.tx.select({
    id: groups.id, version: groups.version, installationRevision: groups.installationRevision,
    expiresAt: groups.expiresAt, revokedAt: groups.revokedAt, grantedByUserId: groups.grantedByUserId,
    grantedByGeneration: groups.grantedByGeneration,
  }).from(groups).where(and(eq(groups.companyId, ctx.companyId), eq(groups.id, id)))
    .for(revoke ? "update" : "share");
  if (!group) throw invisible();
  return group;
}

async function lockBinding(ctx: CoordinationContext, id: string, groupId: string, replay: boolean) {
  const [binding] = await ctx.tx.select({
    id: bindings.id, version: bindings.version, userId: bindings.userId, membershipGeneration: bindings.membershipGeneration,
    expiresAt: bindings.expiresAt, revokedAt: bindings.revokedAt, grantedByUserId: bindings.grantedByUserId,
    grantedByGeneration: bindings.grantedByGeneration, boundAt: bindings.boundAt,
  }).from(bindings).where(and(
    eq(bindings.companyId, ctx.companyId), eq(bindings.id, id), eq(bindings.groupId, groupId),
  )).for(replay ? "share" : "update");
  if (!binding) throw invisible();
  return binding;
}

async function memberTarget(ctx: CoordinationContext, id: string, replay: boolean) {
  // Discover the immutable parent, then lock parent before child, as ingress
  // does. Repeat the company and parent predicates under the binding lock.
  const [parent] = await ctx.tx.select({ groupId: bindings.groupId }).from(bindings)
    .where(and(eq(bindings.companyId, ctx.companyId), eq(bindings.id, id)));
  if (!parent) throw invisible();
  const group = await lockGroup(ctx, parent.groupId);
  const binding = await lockBinding(ctx, id, group.id, replay);
  const mine = binding.userId === ctx.userId && binding.membershipGeneration === ctx.generation;
  return { group, binding, mine };
}

async function revoke(
  ctx: CoordinationContext, table: typeof groups | typeof bindings,
  row: { id: string; version: number; revokedAt: Date | null }, expectedVersion: number,
) {
  assertVersion(row.version, expectedVersion);
  if (row.revokedAt) throw conflict("渠道授权已撤销");
  // The database clears outstanding codes and cascades group revocation.
  const [result] = await ctx.tx.update(table).set({ revokedAt: await ctx.now(), version: row.version + 1 })
    .where(and(eq(table.companyId, ctx.companyId), eq(table.id, row.id), eq(table.version, row.version), isNull(table.revokedAt)))
    .returning({ targetId: table.id, version: table.version });
  if (!result) throw invisible();
  return result;
}

function assertChannelRole(ctx: CoordinationContext, command: SlackChannelCommand) {
  if (ctx.role === "viewer" || (ctx.role !== "owner" && command.action !== "issueNonce" && command.action !== "revokeMember")) {
    throw invisible();
  }
}

async function revocationTarget(
  ctx: CoordinationContext, command: Extract<SlackChannelCommand, { action: "revokeGroup" | "revokeMember" }>, replay: boolean,
) {
  // Old installation, grantor and holder credentials are never prerequisites
  // for an owner to revoke. An ordinary holder still needs the same membership.
  if (command.action === "revokeGroup") return lockGroup(ctx, command.groupId, !replay);
  const { binding, mine } = await memberTarget(ctx, command.bindingId, replay);
  if (ctx.role !== "owner" && !mine) throw invisible();
  return binding;
}

async function liveInstallation(ctx: CoordinationContext, installation: Installation | null, revision: string, replay: boolean) {
  if (!installation || !(installation.expiresAt > await ctx.now())) {
    if (replay) throw invisible();
    throw conflict("渠道尚未开通或安装已失效");
  }
  if (revision !== installation.fingerprint) throw new HttpError(412, "渠道安装已变化，请刷新后重试");
  ctx.validUntil(installation.expiresAt);
  return installation;
}

async function grantTarget(ctx: CoordinationContext, command: Extract<SlackChannelCommand, { action: "grantMember" }>) {
  const group = await lockGroup(ctx, command.groupId);
  if (group.installationRevision !== command.installationRevision) throw invisible();
  await liveGrant(ctx, group);
  assertVersion(group.version, command.expectedVersion);
  const holder = await ctx.memberFor(command.userId);
  if (holder.role === "viewer") throw invisible();
  return { group, holder };
}

async function personalTarget(
  ctx: CoordinationContext, command: Extract<SlackChannelCommand, { action: "issueNonce" }>, replay: boolean,
) {
  const { group, binding, mine } = await memberTarget(ctx, command.bindingId, replay);
  if (!mine || group.installationRevision !== command.installationRevision) throw invisible();
  await liveGrant(ctx, group);
  await liveGrant(ctx, binding);
  return { group, binding };
}

// Both command retries and receipt lookups must reauthorize the live target.
// No branch here may apply a change, reserve capacity or generate a code.
export async function authorizeChannelReplay(
  ctx: CoordinationContext, command: SlackChannelCommand, installation: Installation | null, replay: CommandResult,
) {
  assertChannelRole(ctx, command);
  if (command.action === "revokeGroup" || command.action === "revokeMember") {
    const row = await revocationTarget(ctx, command, true);
    if (!row.revokedAt || replay.targetId !== row.id || replay.version !== row.version) throw invisible();
    return;
  }
  await liveInstallation(ctx, installation, command.installationRevision, true);
  if (command.action === "grantGroup") {
    const row = await lockGroup(ctx, replay.targetId);
    if (row.installationRevision !== command.installationRevision || row.grantedByUserId !== ctx.userId) throw invisible();
    await liveGrant(ctx, row);
  } else if (command.action === "grantMember") {
    const { group, holder } = await grantTarget(ctx, command);
    const row = await lockBinding(ctx, replay.targetId, group.id, true);
    if (row.grantedByUserId !== ctx.userId || row.userId !== holder.userId ||
        row.membershipGeneration !== holder.generation) throw invisible();
    await liveGrant(ctx, row);
  } else {
    const { binding } = await personalTarget(ctx, command, true);
    if (replay.targetId !== binding.id) throw invisible();
  }
}

export async function channelCommand(
  ctx: CoordinationContext, command: SlackChannelCommand, approved: Installation | null,
): Promise<Effect> {
  assertChannelRole(ctx, command);
  const { companyId, tx, userId, generation } = ctx;
  const issuer = { companyId, grantedByUserId: userId, grantedByGeneration: generation };
  if (command.action === "revokeGroup" || command.action === "revokeMember") {
    const row = await revocationTarget(ctx, command, false);
    return revoke(ctx, command.action === "revokeGroup" ? groups : bindings, row, command.expectedVersion);
  }
  const installation = await liveInstallation(ctx, approved, command.installationRevision, false);
  if (command.action === "grantGroup") {
    await reserveCapacity(ctx, true);
    const expiresAt = grantExpiry(ctx, command.expiresAt, await ctx.now(), installation.expiresAt);
    const [result] = await tx.insert(groups).values({
      ...issuer, installationRevision: command.installationRevision, expiresAt,
      channelHash: digest(command.channelId), channelHint: "***" + command.channelId.slice(-4),
      direction: command.direction, messageType: command.messageType, hourlyLimit: command.hourlyLimit,
    }).returning({ targetId: groups.id, version: groups.version });
    if (!result) throw invisible();
    return result;
  }

  if (command.action === "grantMember") {
    await reserveCapacity(ctx, false);
    const { group, holder } = await grantTarget(ctx, command);
    const expiresAt = grantExpiry(ctx, command.expiresAt, await ctx.now(), group.expiresAt);
    const [result] = await tx.insert(bindings).values({
      ...issuer, groupId: group.id, expiresAt, userId: holder.userId, membershipGeneration: holder.generation,
      userHash: digest(command.slackUserId), userHint: "***" + command.slackUserId.slice(-4),
    }).returning({ targetId: bindings.id, version: bindings.version });
    if (!result) throw invisible();
    return result;
  }

  const { group, binding } = await personalTarget(ctx, command, false);
  assertVersion(binding.version, command.expectedVersion);
  if (binding.boundAt) throw conflict("该成员已完成绑定");
  const now = await ctx.now();
  const nonceExpiresAt = new Date(Math.min(now.getTime() + 300_000, binding.expiresAt.getTime(),
    group.expiresAt.getTime(), installation.expiresAt.getTime()));
  ctx.validUntil(nonceExpiresAt);
  const value = randomBytes(32).toString("base64url");
  // All other scopes are immutable on this row and its parent. Ingress matches
  // the digest under the same locks and consumes it on the first successful bind.
  const [result] = await tx.update(bindings).set({
    nonceHash: digest(value), nonceExpiresAt, version: binding.version + 1,
  }).where(and(eq(bindings.companyId, companyId), eq(bindings.id, binding.id),
    eq(bindings.version, binding.version), isNull(bindings.revokedAt), isNull(bindings.boundAt)))
    .returning({ targetId: bindings.id, version: bindings.version });
  if (!result) throw invisible();
  return { ...result, nonce: { value, expiresAt: nonceExpiresAt.toISOString() } };
}
