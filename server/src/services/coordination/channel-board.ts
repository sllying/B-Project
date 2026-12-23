import { and, asc, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import {
  authUsers, companyMemberships, slackChannelGroups as groups, slackChannelBindings as bindings,
} from "@paperclipai/db";
import type { SlackChannelBoard, SlackChannelGroup } from "@paperclipai/shared";
import type { BprojectSlackInstallationReader } from "../chat-channels/slack/bproject-installation.js";
import { activeHumanMembership } from "../quote-access.js";
import type { CoordinationContext } from "./context.js";

export type Installation = NonNullable<Awaited<ReturnType<BprojectSlackInstallationReader>>>;

// Use the same company and generation filter as the mutation, in addition to
// RLS. A single snapshot keeps a revoked group and its children together.
async function visibleRows(ctx: CoordinationContext) {
  const owner = ctx.role === "owner";
  return ctx.tx.select({
    group: {
      id: groups.id, version: groups.version, channelHint: groups.channelHint,
      installationRevision: groups.installationRevision, expiresAt: groups.expiresAt,
      hourlyLimit: groups.hourlyLimit, direction: groups.direction, messageType: groups.messageType,
      grantedByUserId: groups.grantedByUserId, grantedByGeneration: groups.grantedByGeneration,
    },
    binding: {
      id: bindings.id, version: bindings.version, userId: bindings.userId, userHint: bindings.userHint,
      membershipGeneration: bindings.membershipGeneration, expiresAt: bindings.expiresAt,
      grantedByUserId: bindings.grantedByUserId, grantedByGeneration: bindings.grantedByGeneration,
      boundAt: bindings.boundAt, nonceExpiresAt: bindings.nonceExpiresAt, lastReceivedAt: bindings.lastReceivedAt,
    },
  }).from(groups).leftJoin(bindings, and(
    eq(bindings.companyId, groups.companyId), eq(bindings.groupId, groups.id), isNull(bindings.revokedAt),
    owner ? undefined : and(eq(bindings.userId, ctx.userId), eq(bindings.membershipGeneration, ctx.generation)),
  )).where(and(
    eq(groups.companyId, ctx.companyId), isNull(groups.revokedAt), owner ? undefined : isNotNull(bindings.id),
  )).orderBy(asc(groups.id), asc(bindings.id));
}

type Rows = Awaited<ReturnType<typeof visibleRows>>;
type Authority = { generation: string; owner: boolean };

// Read only the generations referenced by visible grants. An absent person
// invalidates that grant, without preventing an owner from revoking it.
async function authorities(ctx: CoordinationContext, rows: Rows) {
  const ids = new Set<string>();
  for (const { group, binding } of rows) {
    ids.add(group.grantedByUserId);
    if (binding) {
      ids.add(binding.grantedByUserId);
      ids.add(binding.userId);
    }
  }
  if (!ids.size) return new Map<string, Authority>();
  const members = await ctx.tx.select({
    userId: authUsers.id, role: companyMemberships.membershipRole, generation: companyMemberships.quoteAccessGeneration,
  }).from(companyMemberships).innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .where(and(eq(companyMemberships.companyId, ctx.companyId), activeHumanMembership(),
      ne(companyMemberships.membershipRole, "viewer"), ne(authUsers.id, "local-board"), inArray(authUsers.id, [...ids])));
  return new Map(members.map((row) => [row.userId, { generation: row.generation, owner: row.role === "owner" }]));
}

export function projectChannels(
  ctx: Pick<CoordinationContext, "companyId" | "userId" | "viewerRevision" | "generation" | "role">,
  installation: Installation | null, rows: Rows, current: ReadonlyMap<string, Authority>, now: Date,
): SlackChannelBoard {
  const { companyId, userId, viewerRevision } = ctx;
  const canManage = ctx.role === "owner";
  const active = installation && installation.expiresAt > now ? installation : null;
  // An empty member view must not reveal the installation deadline through
  // accessExpiresAt. Only an owner or a visible live group enables this view.
  let deadline = canManage && active ? active.expiresAt.getTime() : Infinity;
  const visible = new Map<string, SlackChannelGroup>();
  const members: SlackChannelBoard["bindings"] = [];
  function authorized(grant: { grantedByUserId: string; grantedByGeneration: string }) {
    const issuer = current.get(grant.grantedByUserId);
    return issuer?.owner && issuer.generation === grant.grantedByGeneration;
  }
  for (const { group, binding } of rows) {
    const mine = binding?.userId === userId;
    const sameMember = mine && binding?.membershipGeneration === ctx.generation;
    if (!canManage && !sameMember) continue;
    const groupStatus = group.expiresAt <= now ? "expired"
      : !active || active.fingerprint !== group.installationRevision || group.expiresAt > active.expiresAt
        || !authorized(group) ? "invalid" : "active";
    visible.set(group.id, {
      id: group.id, version: group.version, channelHint: group.channelHint, status: groupStatus,
      expiresAt: group.expiresAt.toISOString(), hourlyLimit: group.hourlyLimit,
      direction: group.direction, messageType: group.messageType,
    });
    if (groupStatus === "active") deadline = Math.min(deadline, group.expiresAt.getTime());
    if (!binding) continue;
    const status = binding.expiresAt <= now || groupStatus === "expired" ? "expired"
      : groupStatus !== "active" || !authorized(binding) ||
        current.get(binding.userId)?.generation !== binding.membershipGeneration ? "invalid"
      : binding.boundAt ? "bound" : "pending";
    const nonce = sameMember && status === "pending" && binding.nonceExpiresAt && binding.nonceExpiresAt > now
      ? binding.nonceExpiresAt : null;
    const received = sameMember ? binding.lastReceivedAt : null;
    if (nonce) deadline = Math.min(deadline, nonce.getTime());
    if (status === "pending" || status === "bound") deadline = Math.min(deadline, binding.expiresAt.getTime());
    members.push({
      id: binding.id, version: binding.version, userId: binding.userId, userHint: binding.userHint,
      groupId: group.id, mine, status, expiresAt: binding.expiresAt.toISOString(),
      nonceExpiresAt: nonce?.toISOString() ?? null, lastReceivedAt: received?.toISOString() ?? null,
      receipt: received ? "accepted" : null,
    });
  }
  const enabled = Number.isFinite(deadline);
  return {
    companyId, userId, viewerRevision, canManage, enabled, installationRevision: enabled && active ? active.fingerprint : null,
    installationExpiresAt: canManage && active ? active.expiresAt.toISOString() : null,
    accessExpiresAt: enabled ? new Date(deadline).toISOString() : null,
    groups: [...visible.values()], bindings: members,
  };
}

export async function channelBoard(ctx: CoordinationContext, installation: Installation | null) {
  const rows = await visibleRows(ctx);
  return projectChannels(ctx, installation, rows, await authorities(ctx, rows), await ctx.now());
}
