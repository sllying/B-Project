import { ordinaryAgent } from "../../lib/ordinary-agent.js";
import { and, asc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import { agents, issues, quoteLines, quotes } from "@paperclipai/db";
import type { ExecutionBoard } from "@paperclipai/shared";
import type { ProjectionContext } from "../coordination/access.js";
import { invisible } from "../coordination/context.js";
import { readableBoardIssues } from "../quote-access.js";
import type { seatHandoffs } from "./seat-policy.js";

// A read-only handoff check for the owner before using native member or
// Agent controls. Never pause, terminate or transfer anything from here.
export async function readSeatOptions(
  ctx: ProjectionContext, members: ExecutionBoard["members"], authorizedCards: string[],
  work: ReturnType<typeof seatHandoffs>,
): Promise<ExecutionBoard["seatOptions"]> {
  if (ctx.role !== "owner") throw invisible();
  const { tx, companyId } = ctx;
  const residents = await tx.select({ id: agents.id, name: agents.name }).from(agents)
    .where(and(ordinaryAgent(), eq(agents.companyId, companyId), notInArray(agents.status, ["paused", "terminated", "pending_approval"])))
    .orderBy(asc(agents.id));

  // Mirror the P2 issue picker. Only unbound native Issues or fully
  // authorized cards qualify. Return no issue, quote, evidence or line data.
  const open = await tx.selectDistinct({
    id: issues.id, assignee: issues.assigneeUserId, agent: issues.assigneeAgentId,
    responsible: issues.responsibleUserId, quoteOwner: quotes.createdByUserId,
    responder: quoteLines.responderUserId,
  }).from(issues)
    .leftJoin(quotes, and(eq(quotes.companyId, issues.companyId), eq(quotes.issueId, issues.id), eq(quotes.status, "open")))
    .leftJoin(quoteLines, and(eq(quoteLines.companyId, quotes.companyId), eq(quoteLines.quoteId, quotes.id),
      eq(quoteLines.status, "requested")))
    .where(and(
      await readableBoardIssues(tx, companyId, ctx.member),
      inArray(issues.status, ["backlog", "todo", "in_progress", "in_review", "blocked"]),
      or(inArray(issues.id, authorizedCards), sql`coordination.has_card(${issues.companyId}, ${issues.id}) is false`),
    ));
  for (const row of open) {
    ctx.trackVisibleIssue(row.id);
    work.track(row.agent, row.assignee, row.responsible, row.quoteOwner, row.responder);
  }
  return [
    ...work.project("member", members.map(row => ({ id: row.userId, name: row.name }))),
    ...work.project("agent", residents),
  ];
}
