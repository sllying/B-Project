import { useMemo, useState } from "react";
import type { CoordinationCardDetail, CoordinationKind, CoordinationProposal } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { coordinationStatusLabel, useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { formatCents } from "@/lib/utils";
import { PlanComposer } from "./PlanComposer";
import { Acceptance, PlanScope } from "./PlanFacts";
import { DeliveryActions, PlanReview } from "./PlanReview";
import { journeyAnchor, journeyTarget } from "./WorkJourneyTarget";
import {
  canComplete, canRequest, goalAllows, outdatedInputs, planIndex, proposalBlocks, proposalRights, type PlanNames,
} from "./plan-model";

type PlanProps = CoordinationProps & { names: PlanNames; holds: Map<string, CoordinationProposal> };

function CurrentPlan({ card, props }: {
  card: CoordinationCardDetail;
  props: PlanProps;
}) {
  const { names, pending, userId, run, board } = props;
  const [kind, setKind] = useState<CoordinationKind | null>(null);
  const waiting = props.holds.get(card.issueId);
  const propose = canRequest("delete", card, board);
  if (kind && (!canRequest(kind, card, board) || (kind === "complete" && card.managementOnly))) setKind(null);
  const complete = canRequest("complete", card, board) && canComplete(card, names);
  const modify = canRequest("modify", card, board) && goalAllows(names.goals.get(card.goalId), "modify");
  return <section data-work-plan="" className="grid min-w-0 gap-3" aria-label="当前责任卡">
    <Card className="@container min-w-0 gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="min-w-0 break-all text-base font-medium">{names.issueName(card.issueId)}</h3>
        <Badge variant="secondary">{card.hasPendingConflict && card.status !== "archived"
          ? "冲突待核" : coordinationStatusLabel[card.status]}</Badge>
      </div>
      <p className="break-all">
        目标 {names.goalName(card.goalId)} · 卡版本 {card.version} · 当前执行人 {names.memberName(card.executorUserId)}
      </p>
      <PlanScope issueId={card.issueId} spec={card.spec} names={names} />
      <Acceptance detail={card} names={names} history />
      {!card.managementOnly && !card.hasPendingConflict && card.actions.includes("claim") &&
        <p className="text-muted-foreground">请先到「任务协作」认领，再回来提交交付成果。</p>}
      <DeliveryActions card={card} userId={userId} pending={pending} run={run}
        isOwner={props.board.roles.includes("owner")}
        stale={outdatedInputs(card.spec, card.issueId, names).length > 0} />
      {propose && !kind && (waiting ? <p>{waiting.status === "superseded"
        ? "原申请的依据已变化，请先由指定审批人退回，或等申请到期后重提。"
        : "已有待授权申请，请先处理或等待审批。"}</p>
        : <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" variant={card.hasPendingConflict ? "outline" : "ghost"}
            disabled={pending} onClick={() => setKind("delete")}>
            {card.hasPendingConflict ? "申请作废归档并保留未决冲突" : "申请取消并归档"}
          </Button>
          {modify &&
            <Button type="button" variant="outline" disabled={pending} onClick={() => setKind("modify")}>
              申请修改
            </Button>}
          {!modify && !card.hasPendingConflict && card.status !== "completed" && <span>仅计划中或进行中的目标可修改责任卡。</span>}
          {complete && <Button {...journeyAnchor(journeyTarget(card, "complete"))}
            type="button" disabled={pending} onClick={() => setKind("complete")}>申请完成</Button>}
        </div>)}
    </Card>
    {propose && kind && <PlanComposer {...props} key={`${kind}-${card.hasPendingConflict}`}
      kind={kind} card={card} close={() => setKind(null)} />}
  </section>;
}

function Applications({ props, proposals, title }: {
  props: PlanProps;
  proposals: CoordinationProposal[];
  title: string;
}) {
  if (!proposals.length) return null;
  return <section className="grid min-w-0 gap-3" aria-label={title}>
    <h3 className="text-base font-medium">{title} · {proposals.length}</h3>
    {proposals.map(p => <PlanReview {...props} key={p.id} proposal={p} />)}
  </section>;
}

export function Plans(props: CoordinationProps) {
  const { board, companyId, userId, issueId, refresh } = props;
  const labels = useBoardLabels(board);
  const index = useMemo(() => planIndex(board), [board]);
  const names = { ...labels, ...index };
  const now = Date.now();
  const current = issueId ? names.cards.get(issueId) : undefined;
  // The workspace masks shared deadlines during a recheck. Drop protected
  // detail immediately if the new board narrows this card to management.
  const detail = current?.managementOnly && !props.detail?.managementOnly ? null : props.detail;
  if (board.companyId !== companyId || board.userId !== userId
    || (detail && (issueId !== detail.issueId || current?.id !== detail.id))) {
    return <p role="alert">工作台身份或权限已变化，请重新核对。
      <Button type="button" variant="link" onClick={refresh}>刷新工作台</Button>
    </p>;
  }
  const holds = new Map<string, CoordinationProposal>();
  const planProps = { ...props, detail, names, holds };
  const issue = issueId ? names.issues.get(issueId) : undefined;
  const mine: CoordinationProposal[] = [];
  const waiting: CoordinationProposal[] = [];
  const history: CoordinationProposal[] = [];
  const totals = new Map<string, { count: number; cents: number }>();
  for (const p of board.proposals) {
    const occupied = proposalBlocks(p, now);
    if (occupied) holds.set(p.issueId, p);
    if (issueId && p.issueId !== issueId) continue;
    const { approve, sendBack } = proposalRights(p, userId, now);
    const live = p.status === "pending" && Date.parse(p.expiresAt) > now;
    if (names.cards.get(p.issueId)?.managementOnly && !live && !sendBack && !occupied) continue;
    if (approve || sendBack) mine.push(p);
    else if (live || occupied) waiting.push(p);
    else history.push(p);
    if (live && p.kind === "create" && p.spec) {
      const total = totals.get(p.goalId) ?? { count: 0, cents: 0 };
      total.count++;
      total.cents += p.spec.budgetCents;
      totals.set(p.goalId, total);
    }
  }
  return <div key={JSON.stringify([companyId, userId, board.viewerRevision])}
    className="@container grid min-w-0 gap-4 text-sm wrap-anywhere">
    {totals.size > 0 && <section className="grid gap-1" aria-label="待创建清单">
      <h3 className="font-medium">当前可见的待创建申请</h3>
      {[...totals].map(([id, total]) => <p key={id}>{names.goalName(id)} · {total.count} 张卡 · 合计上限（美元）
        <strong className="font-mono"> {Number.isSafeInteger(total.cents) ? formatCents(total.cents) : "超出精确计算范围，请逐卡核对"}</strong>
      </p>)}
    </section>}
    <Applications props={planProps} proposals={mine} title="需要我处理的申请" />
    {current && (detail
      ? <CurrentPlan key={current.id} card={detail} props={planProps} />
      : <p role="status">正在核对责任卡版本与交付记录…</p>)}
    <Applications props={planProps} proposals={waiting} title="等待处理的申请" />
    {!current && board.canPropose && <PlanComposer {...planProps} kind="create"
      initialIssue={issue && !holds.has(issue.id) ? issue : undefined} />}
    {!current && !board.canPropose && !waiting.length && !mine.length && !history.length &&
      <p role="status">暂无可见的计划。请选择已授权的责任卡，或联系任务负责人。</p>}
    {history.length > 0 && <details>
      <summary className="cursor-pointer py-2 font-medium">授权结果与历史 · {history.length}</summary>
      <div className="grid min-w-0 gap-3">
        {history.map(p => <PlanReview key={p.id} {...planProps} proposal={p} />)}
      </div>
    </details>}
  </div>;
}
