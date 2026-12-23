import { useMemo, type MouseEvent } from "react";
import { coordinationItemSchema, type CoordinationBoard, type CoordinationItem } from "@paperclipai/shared";
import { ArrowUpRight } from "lucide-react";
import { nextStep, openCard, orderQueue } from "@/components/coordination/BoardModel";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";

// Narrow the server's personal queues. Neither a binding picker nor an
// assignment on its own authorizes an entry into the collaboration board.
export function workInbox(board: CoordinationBoard, now: number) {
  if (!board.roles.includes("employee") || (!board.todo.length && !board.waiting.length)
    || (board.accessExpiresAt !== null && !(Date.parse(board.accessExpiresAt) > now))) return null;

  const issues = new Map(board.issues.map(issue => [issue.id, issue]));
  const cards = new Map<string, CoordinationBoard["cards"][number]>();
  for (const card of board.cards) {
    if (card.managementOnly) issues.delete(card.issueId);
    else cards.set(card.issueId, card);
  }
  const proposals = new Map(board.proposals.map(proposal => [proposal.id, proposal]));
  function visible(item: CoordinationItem, mine: boolean) {
    if (!issues.has(item.issueId) || !coordinationItemSchema.shape.issueId.safeParse(item.issueId).success) return false;
    const card = cards.get(item.issueId);
    if (item.kind !== "approval") return !!card && openCard(card);

    // A create proposal precedes its card. Its own deadline governs the
    // decision, whereas an overdue task checkpoint still needs attention.
    const proposal = proposals.get(item.targetId);
    if (!proposal || proposal.issueId !== item.issueId || !(Date.parse(proposal.expiresAt) > now)
      || (!card && proposal.kind !== "create")) return false;
    if (!mine) return proposal.status === "pending" && proposal.proposerUserId === board.userId;
    return proposal.approverUserId === board.userId
      && ((proposal.status === "pending" && (proposal.canDecide || proposal.canReturn))
        || (proposal.status === "superseded" && proposal.canReturn));
  }

  const todo = orderQueue(board.todo.filter(item => visible(item, true)));
  const waiting = board.waiting.filter(item => visible(item, false));
  const first = todo[0] ?? waiting[0];
  if (!first) return null;
  const [action, progress, section] = nextStep[first.kind];
  const proposal = first.kind === "approval" ? proposals.get(first.targetId) : undefined;
  const step = !todo.length ? progress : proposal?.canReturn && !proposal.canDecide ? "范围已变化，请核对并退回" : action;
  const issue = issues.get(first.issueId)!;
  return {
    todo: todo.length, waiting: waiting.length, step, identifier: issue.identifier, title: issue.title,
    until: proposal ? Date.parse(proposal.expiresAt) : Infinity,
    to: `/coordination?${new URLSearchParams({ section, issueId: first.issueId })}`,
  };
}

export function WorkInbox({ board, disabled, canOpen }: {
  board: CoordinationBoard;
  disabled: boolean;
  canOpen: () => boolean;
}) {
  const inbox = useMemo(() => workInbox(board, Date.now()), [board]);
  if (!inbox) return null;
  const { todo, waiting, step, identifier, title, to, until } = inbox;

  function guard(event: MouseEvent<HTMLAnchorElement>) {
    if (disabled || Date.now() >= until || !canOpen()) event.preventDefault();
  }

  return <section aria-label="本人待办" className="flex min-w-0 flex-wrap items-center justify-between gap-3">
    <div className="grid min-w-0 flex-1 gap-1">
      <p className="text-xs text-muted-foreground">需我处理 {todo} · 等他人 {waiting}</p>
      <p className="line-clamp-2">
        <span className="font-medium">{step}</span>
        {identifier && <span className="font-mono"> · {identifier}</span>} {title}
      </p>
    </div>
    {disabled ? <Button size="sm" variant="outline" disabled>协作工作台<ArrowUpRight aria-hidden /></Button>
      : <Button size="sm" variant="outline" asChild>
        <Link to={to} target="_blank" rel="noopener noreferrer" onClick={guard} onAuxClick={guard} onContextMenu={guard}>
          协作工作台<ArrowUpRight aria-hidden /><span className="sr-only">（新标签页）</span>
        </Link>
      </Button>}
  </section>;
}
