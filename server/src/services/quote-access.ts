import { and, eq, exists, gt, inArray, isNull, or, sql } from "drizzle-orm";
import {
  authUsers, companyMemberships, issues, quoteGrants, quotes, type Db,
} from "@paperclipai/db";
import { HUMAN_COMPANY_MEMBERSHIP_ROLES, type QuoteGrant } from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";
import {
  authorizationService, canActorReadIssuePrivacy, issuePrivacyMode, issueReadSqlCondition,
} from "./authorization.js";
import { withFreshAuthorizationReads } from "./authorization-read-scope.js";
import { normalizeHumanRole } from "./company-member-roles.js";
import { invisible, quoteAccess, type Member } from "./quote-workflow.js";

export type QuoteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Header = typeof quotes.$inferSelect;
export type Principal = { companyId: string; userId: string; sessionId: string };
export type Access = ReturnType<typeof quoteAccess>;

const humanRoles = [...HUMAN_COMPANY_MEMBERSHIP_ROLES, "member"];

export function activeHumanMembership() {
  return and(
    eq(companyMemberships.principalType, "user"), eq(companyMemberships.status, "active"),
    inArray(companyMemberships.membershipRole, humanRoles),
  );
}

// A fresh membership read under a shared lock closes the gap between middleware
// and commit, including demotion of an instance administrator or former owner.
export async function activeMember(tx: QuoteTx, actor: Pick<Principal, "companyId" | "userId">): Promise<Member> {
  if (actor.userId === "local-board") throw invisible();
  const [row] = await tx.select({ role: companyMemberships.membershipRole })
    .from(companyMemberships)
    .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .where(and(
      eq(companyMemberships.companyId, actor.companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, actor.userId), eq(companyMemberships.status, "active"),
    )).for("share");
  // Only the legacy human "member" alias may fall back to operator.
  if (!row?.role || !humanRoles.includes(row.role)) throw invisible();
  return { userId: actor.userId, role: normalizeHumanRole(row.role) };
}

function board(member: Member) {
  return { type: "board", userId: member.userId, source: "session", ignoreInstanceAdmin: true } as const;
}

export const issueFields = {
  id: issues.id, companyId: issues.companyId, projectId: issues.projectId,
  parentId: issues.parentId, status: issues.status, visibility: issues.visibility,
  privacyRootIssueId: issues.privacyRootIssueId, responsibleUserId: issues.responsibleUserId,
  createdByUserId: issues.createdByUserId, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
};
export type BoardIssue = Pick<typeof issues.$inferSelect, keyof typeof issueFields>;

export async function readableBoardIssues(tx: QuoteTx, companyId: string, member: Member) {
  return and(
    eq(issues.companyId, companyId), eq(issues.scope, "board"), isNull(issues.hiddenAt),
    isNull(issues.harnessKind), isNull(issues.conversationAgentId),
    await issueReadSqlCondition(tx, board(member)),
  );
}

export async function checkIssue(tx: QuoteTx, issue: BoardIssue, member: Member, write: boolean) {
  const actor = board(member);
  const scope = {
    issueId: issue.id, projectId: issue.projectId, parentIssueId: issue.parentId,
    assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
  };
  const resource = { type: "issue" as const, companyId: issue.companyId, status: issue.status, ...scope };
  const auth = authorizationService(tx);
  await withFreshAuthorizationReads(async () => {
    // A denied candidate in a private projection must not log either identity.
    if (!(await auth.decide({ actor, action: "issue:read", resource, scope }, { suppressIssuePrivacyWarning: true })).allowed ||
      (issuePrivacyMode() !== "enforce" && !await canActorReadIssuePrivacy(tx, actor, issue)) ||
      (write && !(await auth.decide({ actor, action: "issue:mutate", resource, scope })).allowed)) {
      throw invisible();
    }
  });
}

export async function lockIssue(
  tx: QuoteTx, companyId: string, member: Member, issueId: string, write: boolean,
) {
  const [issue] = await tx.select(issueFields).from(issues)
    .where(and(eq(issues.id, issueId), await readableBoardIssues(tx, companyId, member)))
    .for(write ? "update" : "share");
  if (!issue) throw invisible();
  await checkIssue(tx, issue, member, write);
  return issue;
}

export function assertOpenIssue(issue: BoardIssue) {
  if (!["backlog", "todo", "in_progress", "in_review", "blocked"].includes(issue.status)) {
    throw conflict("工单已结束，无法办理询价");
  }
}

export const grantFields = {
  userId: quoteGrants.userId, permissions: quoteGrants.permissions, expiresAt: quoteGrants.expiresAt,
};

export function projectGrant(row: Pick<typeof quoteGrants.$inferSelect, keyof typeof grantFields>): QuoteGrant {
  return { userId: row.userId, permissions: row.permissions, expiresAt: row.expiresAt?.toISOString() ?? null };
}

export function grantForUser(member: Member) {
  return and(
    eq(quoteGrants.companyId, quotes.companyId), eq(quoteGrants.quoteId, quotes.id),
    eq(quoteGrants.userId, member.userId),
  );
}

export function currentGrant() {
  return and(
    eq(quoteGrants.membershipGeneration, companyMemberships.quoteAccessGeneration),
    gt(quoteGrants.expiresAt, sql`clock_timestamp()`),
    sql`'read' = any(${quoteGrants.permissions})`,
  );
}

// Keep grantForUser unfiltered. A revoked, expired or previous-generation
// grant must still suppress the creator's implicit read access.
export function currentAuthority(tx: QuoteTx, member: Member) {
  const m = companyMemberships;
  return exists(tx.select({ id: m.id }).from(m).where(and(
    eq(m.companyId, quotes.companyId), eq(m.principalId, member.userId), activeHumanMembership(),
    or(
      eq(m.membershipRole, "owner"),
      and(isNull(quoteGrants.userId), eq(quotes.createdByUserId, m.principalId),
        eq(quotes.creatorGeneration, m.quoteAccessGeneration)),
      currentGrant(),
    ),
  )));
}

export async function databaseTime(tx: QuoteTx) {
  const [row] = await tx.execute<{ ms: string }>(sql`select extract(epoch from clock_timestamp()) * 1000 as ms`);
  const now = new Date(Number(row?.ms));
  if (row?.ms == null || !Number.isFinite(now.getTime())) throw invisible();
  return now;
}

export async function accessFor(
  tx: QuoteTx, header: Pick<Header, "companyId" | "id" | "createdByUserId">, member: Member,
): Promise<Access> {
  const [row] = await tx.select({ grant: grantFields }).from(quotes)
    .leftJoin(quoteGrants, grantForUser(member))
    .where(and(eq(quotes.companyId, header.companyId), eq(quotes.id, header.id), currentAuthority(tx, member)));
  if (!row) throw invisible();
  // Match currentAuthority's database clock, including after a lock wait.
  // Owner and implicit creator access never depend on an expiry.
  const grant = row.grant ? projectGrant(row.grant) : undefined;
  const now = grant && member.role !== "owner" ? await databaseTime(tx) : new Date(0);
  const access = quoteAccess(member, header.createdByUserId, grant, now);
  if (!access.capabilities.read) throw invisible();
  return access;
}

export function assertAccessCurrent(access: Access) {
  if (access.accessExpiresAt && Date.parse(access.accessExpiresAt) <= Date.now()) throw invisible();
}

export async function checkGrantTarget(tx: QuoteTx, issue: BoardIssue, header: Header, grant: QuoteGrant) {
  // Removal must still work when a grantee has left or lost issue access.
  if (!grant.permissions.length) {
    if (header.createdByUserId === grant.userId) return;
    const [existing] = await tx.select({ userId: quoteGrants.userId }).from(quoteGrants).where(and(
      eq(quoteGrants.companyId, header.companyId), eq(quoteGrants.quoteId, header.id),
      eq(quoteGrants.userId, grant.userId),
    ));
    if (!existing) throw invisible();
    return;
  }
  if (!grant.expiresAt || Date.parse(grant.expiresAt) <= Date.now()) throw unprocessable("授权时间必须晚于当前时间");
  const target = await activeMember(tx, { companyId: issue.companyId, userId: grant.userId });
  if (target.role === "owner") throw unprocessable("所有者按当前成员身份办理");
  const write = grant.permissions.some((p) => p !== "read");
  if (target.role === "viewer" && write) throw unprocessable("只读成员仅可授予查看权限");
  await checkIssue(tx, issue, target, write);
}

export async function checkResponder(tx: QuoteTx, issue: BoardIssue, header: Header, userId: string) {
  const member = await activeMember(tx, { companyId: header.companyId, userId });
  await checkIssue(tx, issue, member, true);
  const access = await accessFor(tx, header, member);
  if (!access.capabilities.supplement) throw invisible();
  return access;
}
