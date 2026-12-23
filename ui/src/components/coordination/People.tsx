import { useMemo, useState } from "react";
import { ArrowUpRight, MessagesSquare } from "lucide-react";
import { ExecutionBoundary } from "@/components/execution/ExecutionEntry";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { coordinationStatusLabel, useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { NavLink } from "@/lib/router";
import { formatDateTime, issueUrl } from "@/lib/utils";
import { Bindings } from "./Bindings";
import { peopleCards } from "./people-scope";
import { PrivateFacts } from "./PrivateFacts";
import { PrivateNotes } from "./PrivateNotes";
import { SlackChannel } from "./SlackChannel";

export function People(props: CoordinationProps) {
  const { board, companyId, userId } = props;
  if (board.companyId !== companyId || board.userId !== userId) {
    return <p role="alert">当前账号或公司已变更，请刷新工作台。</p>;
  }
  return <PeopleWorkspace key={JSON.stringify([companyId, userId, board.viewerRevision])} {...props} />;
}

function PeopleWorkspace(props: CoordinationProps) {
  const { board: source, issueId, detail, pending, run, selectIssue } = props;
  const board = useMemo(() => ({ ...source, cards: peopleCards(source.cards) }), [source]);
  // The parent blocks writes while rechecking. A deadline on an unrelated
  // binding must not unmount the user's still-authorized private notebook.
  const now = Date.now();
  const current = detail && !detail.managementOnly && detail.issueId === issueId
    && board.cards.some(card => card.issueId === issueId && card.id === detail.id && card.version === detail.version) ? detail : null;
  const expired = (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= now)
    || (current?.accessExpiresAt && Date.parse(current.accessExpiresAt) <= now);
  return (
    <div className={`${ANALYTICS_NO_CAPTURE_CLASS} @container ${expired ? "hidden" : "grid"} min-w-0 gap-4 text-sm wrap-anywhere`}>
      <PrivateFacts board={board} issueId={issueId} detail={current} pending={pending} run={run} selectIssue={selectIssue} />
      <div className="grid min-w-0 items-start gap-4 @3xl:grid-cols-2">
        <ActivityWindow board={board} />
        <PrivateNotes {...props} board={board} now={now} detail={current} />
      </div>
      {!expired && <ExecutionBoundary label="Slack 群命令">
        <SlackChannel board={board} pending={pending} />
      </ExecutionBoundary>}
      <Bindings board={board} pending={pending} run={run} now={now} />
    </div>
  );
}

function ActivityWindow({ board }: Pick<CoordinationProps, "board">) {
  const { issueName, memberName } = useBoardLabels(board);
  const [expanded, setExpanded] = useState(false);
  const issues = useMemo(() => new Map(board.issues.map(issue => [issue.id, issue])), [board.issues]);
  const cards = expanded ? board.cards : board.cards.slice(0, 5);
  return (
    <Card className="min-w-0 gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <MessagesSquare aria-hidden className="size-4" />
        <h3 className="font-semibold">协作动态</h3>
        <Badge variant="secondary">只读</Badge>
      </div>
      <p className="text-muted-foreground">只显示你能查看的任务进度。需要发言或 @ 成员时，请进入任务详情。</p>
      {!cards.length && <p>暂无可见动态。任务获准建卡后，进度会显示在这里。</p>}
      <ul className="grid min-w-0 gap-3">
        {cards.map(card => (
          <li key={card.id} className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              {/* NavLink keeps the company prefix without warming the task's chat history on hover. */}
              <NavLink className="min-w-0 font-medium hover:underline"
                to={issueUrl(issues.get(card.issueId) ?? { id: card.issueId })}>
                {issueName(card.issueId)} <ArrowUpRight aria-hidden className="inline size-3.5" />
              </NavLink>
              <Badge variant="outline">{coordinationStatusLabel[card.status]}</Badge>
            </div>
            <p className="text-muted-foreground">
              执行人 {memberName(card.executorUserId)} · 任务版本 {card.version}
            </p>
            {card.lastProgressAt && <p>最近进展 <time className="font-mono">{formatDateTime(card.lastProgressAt)}</time></p>}
            {card.status !== "completed" && card.status !== "archived" && (
              <p>下次复查 <time className="font-mono">{formatDateTime(card.nextCheckinAt)}</time></p>
            )}
          </li>
        ))}
      </ul>
      {board.cards.length > 5 && (
        <Button type="button" size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "收起动态" : `查看全部 ${board.cards.length} 条动态`}
        </Button>
      )}
    </Card>
  );
}
