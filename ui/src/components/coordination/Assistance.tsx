import { useState } from "react";
import type { CoordinationItem, CoordinationRequest } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { coordinationStatusLabel, useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { AssistanceCheckpoint } from "./AssistanceCheckpoint";
import { AskForHelp, RequestRow } from "./AssistanceRequests";
import { Handoff, HandoffSummary } from "./Handoff";
import { activeBackup, isOpenRequest, participantsFor, type AssistanceContext } from "./assistance-rules";
import { quoteNumber } from "./plan-model";

const itemLabels: Record<CoordinationItem["kind"], string> = {
  claim: "认领", execute: "执行", transfer: "接收转交", help: "答复求助", verify: "核实答复",
  resume: "恢复", wait: "核对依赖", followUp: "追办", review: "验收", approval: "处理授权",
  fact: "核实事实", takeover: "接管", complete: "授权完成",
};

function tasks(items: CoordinationItem[], issueId: string) {
  const labels = new Set(items.filter(item => item.issueId === issueId).map(item => itemLabels[item.kind]));
  return [...labels].join("、") || "暂无";
}

export function Assistance({ board, companyId, userId, issueId, detail, pending, run, refresh }: CoordinationProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const now = Date.now();
  const { memberName, issueName } = useBoardLabels(board);
  const summary = board.cards.find(card => card.issueId === issueId);
  if (!detail || detail.issueId !== issueId || board.companyId !== companyId || board.userId !== userId ||
    !summary || summary.id !== detail.id ||
    [board.accessExpiresAt, detail.accessExpiresAt].some(value => value && Date.parse(value) <= now)) {
    return (
      <p role="alert">任务或权限已变化，请刷新后重新选择任务。
        <Button type="button" variant="link" disabled={pending} onClick={refresh}>刷新工作台</Button>
      </p>
    );
  }
  if (summary.managementOnly || detail.managementOnly) {
    return <p role="status">当前仅有管理权限。请到「计划与授权」查看可办理事项。</p>;
  }
  const issue = board.issues.find(task => task.id === issueId);
  const quoteRows = new Map(issue?.quoteLines?.map(row => [row.id, row]));
  const mismatch = summary.version !== detail.version;
  const running = !["completed", "archived"].includes(detail.status);
  const checkinDue = running && Date.parse(detail.nextCheckinAt) <= now;
  const overdue = running && Date.parse(detail.finalDeadlineAt) <= now;
  const context: AssistanceContext = {
    card: detail, userId, run, pending: pending || mismatch, memberName, overdue,
    lineName: id => {
      const row = quoteRows.get(id);
      return row ? quoteNumber(row.lineNo) : issue?.quoteLines === null ? id : "原询价行不可见";
    },
    currentLine: (id, version) => issue?.quoteLines === null || quoteRows.get(id)?.version === version,
    participants: participantsFor(board, detail), backup: activeBackup(board, detail, now),
  };
  const open: CoordinationRequest[] = [];
  const closed: CoordinationRequest[] = [];
  for (const request of detail.requests) {
    if (request.issueId !== issueId) continue;
    if (!isOpenRequest(request)) closed.push(request);
    else if (request.cardVersion === detail.version) open.push(request);
  }
  const time = (stamp: string) => (
    <time className="font-mono" dateTime={stamp}>{formatMonitorAbsoluteFull(stamp, { locale: "zh-CN" })}</time>
  );
  return (
    <div key={JSON.stringify([companyId, userId, board.viewerRevision, detail.id])} hidden={mismatch}
      className={`${ANALYTICS_NO_CAPTURE_CLASS} @container grid min-w-0 gap-4 text-sm wrap-anywhere`}>
      <Card className="min-w-0 gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 font-semibold">{issueName(issueId)}</h3>
          <Badge variant="secondary">{coordinationStatusLabel[detail.status]}</Badge>
          <span className="font-mono text-xs text-muted-foreground">任务版本 {detail.version}</span>
        </div>
        <div className="grid min-w-0 gap-2 @2xl:grid-cols-2">
          <p><strong className="font-medium">本人待处理</strong> · {tasks(board.todo, issueId)}</p>
          <p className="text-muted-foreground">等他人 · {tasks(board.waiting, issueId)}</p>
        </div>
        <p>负责人 {memberName(detail.ownerUserId)} · 执行人 {memberName(detail.executorUserId)}
          {" · "}验收人 {memberName(detail.reviewerUserId)}</p>
        <dl className="grid min-w-0 gap-3 @2xl:grid-cols-2">
          <div>
            <dt className="text-muted-foreground">{running ? "下次复查" : "原复查时间"}</dt>
            <dd>{time(detail.nextCheckinAt)}{checkinDue && <strong> · 已到复查时间</strong>}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">最终交期</dt>
            <dd>{time(detail.finalDeadlineAt)}{overdue && <strong className="text-destructive"> · 已逾期</strong>}</dd>
          </div>
        </dl>
        <p className="text-muted-foreground">
          最近有效进展 · {detail.lastProgressAt ? time(detail.lastProgressAt) : "尚无记录"}
        </p>
        {detail.blockers.length > 0 && (
          <p className="text-destructive">阻断任务 · {detail.blockers.map(issueName).join("、")}</p>
        )}
        {issue?.quoteFinalized != null && <p>关联询价 · {issue.quoteFinalized ? "已签收关单" : "尚未签收关单"}</p>}
        {detail.hasPendingConflict && (
          <p role="alert" className="rounded-md bg-muted p-3">
            有迟到答复与原答复不一致。请指定复核人到「岗位与私聊」的「任务变更核对」核实或退回。
            处理前暂不能提交或验收，其他无关事项可继续。
          </p>
        )}
        {detail.status === "submitted" && <p>{detail.reviewerUserId === userId
          ? detail.actions.includes("review") && !detail.hasPendingConflict
            ? "待你验收，请到「查看计划与交付」核对。"
            : "待你验收，当前暂不可办理。"
          : `已提交，等待 ${memberName(detail.reviewerUserId)} 验收。追办对象仅限验收人。`}</p>}
        {detail.status === "paused" && !detail.actions.includes("resume") && (
          <p>任务已暂停，等待负责人 {memberName(detail.ownerUserId)} 核对接管资料后恢复。</p>
        )}
        {detail.status === "waiting" && !detail.wait && !open.length && (
          <p>仍有依赖待核对，解除后由执行人继续办理。</p>
        )}
        {running && !detail.actions.length && !open.some(request => request.actions.length) && (
          <p className="text-muted-foreground">当前仅可查看。请核对工单占用状态与办理权限，稍后刷新。</p>
        )}
        {detail.decision?.decision === "return" && <p>退回原因 · {detail.decision.reason}</p>}
        <Handoff context={context} />
      </Card>

      <Card className="min-w-0 gap-3 p-4">
        <h3 className="font-semibold">交接与求助</h3>
        {open.length === 0 && <p className="text-muted-foreground">暂无你可见的待处理转交或求助。</p>}
        {open.map(request => <RequestRow key={request.id} context={context} request={request} />)}
        {open.length > 0 && detail.actions.includes("takeover") && (
          <p className="text-muted-foreground">
            若工单版本已变化或参与人已失权，请在「人工接管资料」暂停并接管，核对后按授权中止失效请求。
          </p>
        )}
        {!overdue && !open.length && detail.actions.includes("ask") && <AskForHelp context={context} />}
        {closed.length > 0 && (
          <details onToggle={event => setHistoryOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer font-medium">历史记录（{closed.length}）</summary>
            <div className="grid gap-3 pt-3">
              {historyOpen && closed.map(request => <RequestRow key={request.id} context={context} request={request} />)}
            </div>
          </details>
        )}
      </Card>
      <AssistanceCheckpoint context={context} now={now} />
      <HandoffSummary context={context} />
    </div>
  );
}
