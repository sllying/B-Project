import { and, eq, sql } from "drizzle-orm";
import { companyMemberships, issues, quoteGrants, quotes, type Db } from "@paperclipai/db";
import { normalizeHumanRole } from "../company-member-roles.js";
import { isManualOnly } from "../agent-invokability.js";
import {
  accessFor, activeMember, databaseTime, lockIssue, type Principal, type QuoteTx,
} from "../quote-access.js";
import { withQuoteSession } from "../quote-session.js";
import { changedViewer, invisible, viewerRevision, type CoordinationContext, type Member } from "./context.js";

// activeMember checks the auth user and locks the membership through commit.
// Read the internal generation only after that lock has been acquired.
async function lockedMember(tx: QuoteTx, companyId: string, userId: string): Promise<Member> {
  const member = await activeMember(tx, { companyId, userId });
  const [row] = await tx.select({ generation: companyMemberships.quoteAccessGeneration })
    .from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId), eq(companyMemberships.status, "active"),
    ));
  if (!row?.generation) throw invisible();
  return { userId, generation: row.generation, role: normalizeHumanRole(member.role) };
}

// P1 serializes grant changes and quote creation on the same issue. This
// check needs only a public header and the current grant, never pricing.
async function checkLinkedQuote(tx: QuoteTx, companyId: string, issueId: string, member: Member) {
  const [header] = await tx.select({
    id: quotes.id, companyId: quotes.companyId, createdByUserId: quotes.createdByUserId,
  }).from(quotes).where(and(eq(quotes.companyId, companyId), eq(quotes.issueId, issueId)));
  if (!header) return null;
  const access = await accessFor(tx, header, member);
  return access.accessExpiresAt ? new Date(access.accessExpiresAt) : null;
}

function noPricing(): never {
  throw invisible();
}

// Directory options use the native SQL list predicate, not an exclusive
// lock on every open Issue. Check their grants again after projection.
export type ProjectionContext = CoordinationContext & {
  trackVisibleIssue(issueId: string): void;
};

type IssueCheck = { issueId: string; member: Member; write: boolean; visible: boolean };

// Probing a row may succeed at the Issue layer and fail later at the card,
// delegation or audience layer. Only an accepted branch contributes checks.
class AccessScope {
  readonly issues = new Map<string, IssueCheck>();
  deadline = Infinity;
  viewerDeadline = Infinity;

  validUntil(date: Date | null, visible = false) {
    if (!date) return;
    if (!Number.isFinite(date.getTime())) throw invisible();
    this.deadline = Math.min(this.deadline, date.getTime());
    if (visible) this.viewerDeadline = Math.min(this.viewerDeadline, date.getTime());
  }

  track(check: IssueCheck) {
    const key = JSON.stringify([check.issueId, check.member.userId]);
    const prior = this.issues.get(key);
    this.issues.set(key, {
      ...check, write: check.write || !!prior?.write, visible: check.visible || !!prior?.visible,
    });
  }

  merge(child: AccessScope, visible: boolean) {
    this.deadline = Math.min(this.deadline, child.deadline);
    if (visible) this.viewerDeadline = Math.min(this.viewerDeadline, child.viewerDeadline);
    for (const check of child.issues.values()) this.track({ ...check, visible: visible && check.visible });
  }
}

export async function withCoordination<T>(
  db: Db, actor: Principal, revision: string | null, write: boolean,
  run: (ctx: ProjectionContext) => Promise<T>,
  finalize?: (result: T, accessExpiresAt: string | null) => T,
  deployment?: CoordinationContext["deployment"],
): Promise<T> {
  return withQuoteSession(db, noPricing, actor, async (tx, _pricing, readOnlyUntil) => {
    // Manual mode needs this setting earlier, for the contract check in
    // withQuoteSession. Keep the ordinary P2 session boundary unchanged.
    if (!isManualOnly()) await tx.execute(sql`select set_config('bproject.session_id', ${actor.sessionId}, true)`);
    const { companyId } = actor;
    const member = await lockedMember(tx, companyId, actor.userId);
    const currentRevision = viewerRevision(actor, member.generation);
    if ((write || revision !== null) && revision !== currentRevision) throw changedViewer();
    if (write && member.role === "viewer") throw invisible();

    const members = new Map([[member.userId, member]]);
    const visible = new Set<string>();
    const root = new AccessScope();
    root.validUntil(readOnlyUntil, true);

    async function memberFor(userId: string) {
      const current = members.get(userId) ?? await lockedMember(tx, companyId, userId);
      members.set(userId, current);
      return current;
    }

    function context(scope: AccessScope): CoordinationContext {
      return {
        tx, companyId, ...member, member, viewerRevision: currentRevision, deployment, readOnly: !!readOnlyUntil,
        get accessExpiresAt() {
          return scope.viewerDeadline === Infinity ? null : new Date(scope.viewerDeadline).toISOString();
        },
        memberFor, now: () => databaseTime(tx), validUntil: scope.validUntil.bind(scope),
        fork() {
          const child = new AccessScope();
          return Object.assign(context(child), {
            accept(showExpiry = true) { scope.merge(child, showExpiry); },
          });
        },
        async issue(issueId, mutate = false, participant = member) {
          const current = await memberFor(participant.userId);
          if (current.generation !== participant.generation || (mutate && current.role === "viewer")) throw invisible();
          const locked = await lockIssue(tx, companyId, current, issueId, mutate);
          const expiry = await checkLinkedQuote(tx, companyId, locked.id, current);
          const [issue] = await tx.select({
            goalId: issues.goalId, checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
            claimEpoch: issues.claimEpoch, claimTokenHash: issues.claimTokenHash,
            statusVersion: issues.statusVersion, updatedAt: issues.updatedAt,
          }).from(issues)
            .where(and(eq(issues.companyId, companyId), eq(issues.id, locked.id)));
          if (!issue) throw invisible();
          const mine = current.userId === member.userId;
          scope.validUntil(expiry, mine);
          scope.track({ issueId: locked.id, member: current, write: mutate, visible: mine });
          return { ...locked, ...issue };
        },
      };
    }

    const ctx = Object.assign(context(root), { trackVisibleIssue(id: string) { visible.add(id); } });
    const result = await run(ctx);
    // Re-read privacy ancestors, channels, project grants and post-mutation
    // assignment. A lock on the leaf alone cannot protect those dependencies.
    for (const check of root.issues.values()) {
      await lockIssue(tx, companyId, check.member, check.issueId, check.write);
      root.validUntil(await checkLinkedQuote(tx, companyId, check.issueId, check.member), check.visible);
    }
    if (visible.size) {
      const [current] = await tx.execute<{ allowed: boolean; expiry: string | null }>(sql`
        select bool_and(coordination.visible_issue(${companyId}::uuid, candidate.id::uuid) is true) as allowed,
          extract(epoch from min(g.expires_at)) * 1000 as expiry
        from jsonb_array_elements_text(${JSON.stringify([...visible])}::jsonb) as candidate(id)
        left join ${quotes} q on q.company_id = ${companyId}::uuid and q.issue_id = candidate.id::uuid
        left join ${quoteGrants} g on g.company_id = q.company_id and g.quote_id = q.id and g.user_id = ${member.userId}
      `);
      if (current?.allowed !== true) throw invisible();
      if (member.role !== "owner" && current.expiry != null) {
        root.validUntil(new Date(Number(current.expiry)), true);
      }
    }
    const response = finalize ? finalize(result, ctx.accessExpiresAt) : result;
    if (root.deadline !== Infinity && root.deadline <= (await ctx.now()).getTime()) throw invisible();
    return response;
  }, !write);
}
