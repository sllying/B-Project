import { useMemo, useState } from "react";
import type { CoordinationBoard } from "@paperclipai/shared";
import { ArrowRight, Clock3, ShieldCheck } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { TabFilters } from "@/components/TabBar";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { coordinationStatusLabel, useBoardLabels } from "@/hooks/useCoordination";
import { Link } from "@/lib/router";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { cn, issueUrl } from "@/lib/utils";
import { boardSummary, nextStep, openCard, orderQueue, risk, type BoardTab } from "./BoardModel";

export type { BoardTab } from "./BoardModel";
type Open = (tab: BoardTab, issueId?: string | null) => void;

const kindLabel = { create: "建卡", modify: "修改", complete: "完成", delete: "归档" };
const decisionLabel = { approved: "已批准", returned: "已退回", expired: "已过期", superseded: "已失效", pending: "待决定" };

function Due({ value, label, now }: { value: string; label: string; now: number }) {
  const due = Date.parse(value) <= now;
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-1 text-xs wrap-anywhere", due ? "text-destructive" : "text-muted-foreground")}>
      <Clock3 aria-hidden className="size-3.5" />
      {label}{due ? "已到期" : ""}
      <time dateTime={value} className="font-mono">{formatMonitorAbsoluteFull(value, { locale: "zh-CN" })}</time>
    </span>
  );
}

function BoardQueue({ board, open, now }: { board: CoordinationBoard; open: Open; now: number }) {
  const [filter, setFilter] = useState<"mine" | "waiting">("mine");
  const [limit, setLimit] = useState(6);
  const { issueName, memberName } = useBoardLabels(board);
  const mine = filter === "mine";
  const todo = useMemo(() => orderQueue(board.todo), [board.todo]);
  const proposals = useMemo(() => new Map(board.proposals.map(p => [p.id, p])), [board.proposals]);
  const cards = useMemo(() => new Map(board.cards.map(c => [c.issueId, c])), [board.cards]);
  const items = mine ? todo : board.waiting;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="个人待办">
      <TabFilters<"mine" | "waiting"> label="待办归属" items={[
        { value: "mine", label: `需我处理 ${todo.length}` },
        { value: "waiting", label: `等他人 ${board.waiting.length}` },
      ]} value={filter} onValueChange={next => { setFilter(next); setLimit(6); }} />
      {!items.length && <p className="text-sm text-muted-foreground">
        {mine ? "目前没有需要你处理的事项。" : "目前没有等待他人处理的事项。"}
      </p>}
      {items.slice(0, limit).map(item => {
        const [action, waiting, tab] = nextStep[item.kind];
        const proposal = item.kind === "approval" ? proposals.get(item.targetId) : undefined;
        const card = cards.get(item.issueId);
        const waitingFor = !mine && card && (item.kind === "review" ? card.reviewerUserId :
          item.kind === "claim" || item.kind === "execute" ? card.executorUserId : null);
        const expired = proposal && Date.parse(proposal.expiresAt) <= now;
        const returnOnly = mine && proposal?.canReturn && !proposal.canDecide;
        return (
          <Card className="min-w-0 gap-3 p-5" key={`${item.issueId}-${item.kind}-${item.targetId}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-medium">
                {proposal && `${kindLabel[proposal.kind]} · `}
                {expired ? "授权申请已过期" : returnOnly ? "范围已变化，请核对并退回" : mine ? action : waiting}
              </h3>
              {item.dueAt && <Due value={item.dueAt} label={proposal ? "授权" : "复查"} now={now} />}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <div className="min-w-0 flex-1 wrap-anywhere">
                {issueName(item.issueId)}
                {waitingFor && <p className="text-xs text-muted-foreground">等待 {memberName(waitingFor)}</p>}
                {proposal && <p className="text-xs text-muted-foreground">
                  {mine ? `申请人 ${memberName(proposal.proposerUserId)}` : `授权人 ${memberName(proposal.approverUserId)}`}
                </p>}
              </div>
              <Button variant={mine && !expired ? "default" : "outline"} onClick={() => open(tab, item.issueId)}>
                {mine && !expired ? "去处理" : "看进度"}<ArrowRight aria-hidden />
              </Button>
            </div>
          </Card>
        );
      })}
      {items.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + 10)}>查看更多待办</Button>}
    </section>
  );
}

function BoardManagement({ board, now, open }: { board: CoordinationBoard; now: number; open: Open }) {
  const { memberName, issueName, goalName } = useBoardLabels(board);
  const { active, goals, risks, workload } = useMemo(() => boardSummary(board.cards, now), [board.cards, now]);
  const [expanded, setExpanded] = useState(false);
  const showLoad = board.roles.includes("supervisor") && !board.roles.includes("owner");
  const [total, approved, returned, expired] = useMemo(() => {
    let approved = 0, returned = 0, expired = 0;
    for (const proposal of board.proposals) {
      if (proposal.status === "approved") approved++;
      if (proposal.status === "returned") returned++;
      if (proposal.status === "expired" || (proposal.status === "pending" && Date.parse(proposal.expiresAt) <= now)) expired++;
    }
    return [board.proposals.length, approved, returned, expired];
  }, [board.proposals, now]);
  const load = Array.from(workload);
  const targets = Array.from(goals);
  return (
    <aside className="grid min-w-0 gap-4 text-sm wrap-anywhere" aria-label="可见任务概况">
      <section className="grid gap-2">
        <h2 className="font-semibold">{showLoad ? "执行负荷" : "目标进度"}</h2>
        <p className="text-muted-foreground">{goals.size} 个目标 · {active} 张可见未结卡</p>
        {(showLoad ? load : targets).slice(0, expanded ? undefined : 5).map(([id, count]) => (
          <div className="flex items-start justify-between gap-2" key={id}>
            {showLoad ? memberName(id) : goalName(id)}
            <Badge variant="secondary">{count} 张</Badge>
          </div>
        ))}
      </section>
      <section className="grid gap-2">
        <h2 className="font-semibold">风险与复查 · {risks.length}</h2>
        {risks.slice(0, expanded ? undefined : 5).map(card => (
          <button key={card.id} type="button" className="flex min-h-11 items-center justify-between gap-2 text-left hover:underline"
            onClick={() => open(card.managementOnly ? "plans" : "assistance", card.issueId)}>
            {issueName(card.issueId)}
            <span className="shrink-0 text-xs text-muted-foreground">{risk(card, now)}</span>
          </button>
        ))}
        {(risks.length > 5 || (showLoad ? load : targets).length > 5) &&
          <Button variant="ghost" onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开全部"}</Button>}
      </section>
      <section className="grid gap-2">
        <h2 className="font-semibold">授权记录 · {total}</h2>
        <p className="text-muted-foreground">已批准 {approved} · 已退回 {returned} · 已过期 {expired}</p>
        <Button variant="outline" onClick={() => open("plans")}>核对计划与授权</Button>
      </section>
    </aside>
  );
}

function BoardTasks({ board, open, now }: { board: CoordinationBoard; open: Open; now: number }) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(15);
  const { issueName, goalName, memberName } = useBoardLabels(board);
  const issues = useMemo(() => new Map(board.issues.map(i => [i.id, i])), [board.issues]);
  const results = useMemo(() => {
    const latest = new Map<string, CoordinationBoard["proposals"][number]>();
    for (const p of board.proposals) {
      const current = latest.get(p.issueId);
      if (!current || Date.parse(p.createdAt) > Date.parse(current.createdAt)) latest.set(p.issueId, p);
    }
    return board.cards.map(card => ({
      card, proposal: latest.get(card.issueId),
      text: [issueName(card.issueId), goalName(card.goalId), memberName(card.executorUserId)].join(" ").toLowerCase(),
    }));
  }, [board.cards, board.proposals, memberName, issueName, goalName]);
  const search = query.trim().toLowerCase();
  const matches = search ? results.filter(row => row.text.includes(search)) : results;
  if (!board.cards.length) {
    return <EmptyState placement="upper" title="暂无可见责任卡"
      message={board.canPropose ? "选择已有目标与任务，申请建立本次执行责任。" : "任务获准并向你开放后，会出现在这里。"}
      action={board.canPropose ? "准备计划" : undefined} onAction={() => open("plans")} hideActionIcon />;
  }
  return (
    <section className="grid min-w-0 gap-3" aria-label="目标与任务">
      <CollectionToolbar ariaLabel="筛选责任卡"
        context={<h2 className="font-semibold">目标与任务 · {matches.length}</h2>}
        search={<ToolbarSearch label="查找任务" placeholder="任务、目标或执行人" clearLabel="清空"
          query={query} onQueryChange={value => { setQuery(value); setLimit(15); }} />} />
      {!matches.length && <p className="text-sm text-muted-foreground">没有匹配的任务，请更换关键词。</p>}
      <ul className="divide-y">
        {matches.slice(0, limit).map(({ card, proposal }) => {
          const warning = risk(card, now);
          const issue = issues.get(card.issueId);
          const decision = proposal?.status === "pending" && Date.parse(proposal.expiresAt) <= now ? "expired" : proposal?.status;
          return (
            <li key={card.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <div className="grid min-w-0 gap-1 wrap-anywhere">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary">{coordinationStatusLabel[card.status]}</Badge>
                  {warning && <span className="text-xs text-destructive">{warning}</span>}
                  {issue && <Link disableIssueQuicklook className="font-medium hover:underline" to={issueUrl(issue)}>{issueName(card.issueId)}</Link>}
                </div>
                <span className="text-muted-foreground">{goalName(card.goalId)} · 执行人 {memberName(card.executorUserId)}</span>
                {openCard(card) && <div className="flex flex-wrap gap-2">
                  <Due value={card.nextCheckinAt} label="复查" now={now} />
                  <Due value={card.finalDeadlineAt} label="交期" now={now} />
                </div>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="ghost" onClick={() => open("plans", card.issueId)}>
                  {proposal && decision ? `${kindLabel[proposal.kind]}${decisionLabel[decision]}` : "查看计划"}
                </Button>
                {card.managementOnly
                  ? <Badge variant="secondary">仅管理授权</Badge>
                  : <Button variant="outline" onClick={() => open("assistance", card.issueId)}>任务协作</Button>}
              </div>
            </li>
          );
        })}
      </ul>
      {matches.length > limit && <Button variant="ghost" onClick={() => setLimit(limit + 15)}>查看更多任务</Button>}
    </section>
  );
}

export function BoardOverview({ board, open }: { board: CoordinationBoard; open: Open }) {
  const manages = board.roles.includes("owner") || board.roles.includes("supervisor");
  const [showPersonal, setShowPersonal] = useState(false);
  const now = Date.now();
  if (board.roles.includes("admin") && !showPersonal) {
    return (
      <Card className="gap-3 p-5 text-sm">
        <h2 className="flex items-center gap-2 font-semibold"><ShieldCheck aria-hidden className="size-4" />成员与授权</h2>
        <p>管理员权限仅用于管理配置。业务内容按你在具体任务中的权限开放。</p>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline"><Link to="/company/settings/members">公司成员</Link></Button>
          <Button onClick={() => open("people")}>查看岗位与本人记录</Button>
          <Button variant="ghost" onClick={() => setShowPersonal(true)}>查看我的协作事项</Button>
        </div>
      </Card>
    );
  }
  return (
    <div className="@container grid min-w-0 gap-5">
      <div className={cn("grid min-w-0 items-start gap-5", manages && "@4xl:grid-cols-3")}>
        <div className={cn("min-w-0", manages && "@4xl:col-span-2")}>
          <BoardQueue board={board} open={open} now={now} />
        </div>
        {manages && <BoardManagement board={board} open={open} now={now} />}
      </div>
      <BoardTasks board={board} open={open} now={now} />
    </div>
  );
}
