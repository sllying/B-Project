import { useMemo } from "react";
import type { CoordinationFact } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { formatDateTime } from "@/lib/utils";
import { AssistanceAction } from "./AssistanceAction";
import { journeyTarget } from "./WorkJourneyTarget";
import { factScope, reviewFact } from "./people-facts";
import { lineName } from "./PrivateShare";

const status: Record<CoordinationFact["status"], string> = {
  pending: "待核对", verified: "已核实", returned: "已退回",
};

type FactProps = Pick<CoordinationProps, "board" | "detail" | "issueId" | "selectIssue" | "pending" | "run">;

export function PrivateFacts({ board, detail, issueId, selectIssue, pending, run }: FactProps) {
  const { issueName, memberName } = useBoardLabels(board);
  const scope = useMemo(() => detail && factScope(board, detail), [board, detail]);
  const facts = useMemo(() => {
    const visible = detail?.facts.filter(fact => fact.issueId === issueId
      && (fact.authorUserId === board.userId || fact.audienceUserIds.includes(board.userId))) ?? [];
    const actionable = (fact: CoordinationFact) => fact.canReview || fact.canReturn;
    return visible.filter(actionable).concat(visible.filter(fact => !actionable(fact)));
  }, [board.userId, detail, issueId]);

  if (!board.cards.length) return null;
  return (
    <section className="grid min-w-0 gap-3" aria-label="任务变更核对">
      <label className="grid min-w-0 items-center gap-2 @lg:flex">
        <span className="shrink-0 font-semibold">任务变更核对</span>
        <NativeSelect className="min-w-0 text-base md:text-sm @lg:max-w-md" autoComplete="off" disabled={pending}
          value={issueId ?? ""} onChange={event => selectIssue(event.target.value || null)}>
          <option value="">选择任务查看已分享的事实</option>
          {board.cards.map(card => <option key={card.id} value={card.issueId}>{issueName(card.issueId)}</option>)}
        </NativeSelect>
      </label>
      {detail && !facts.length && <p className="text-muted-foreground">此任务暂无你可见的变更提议。</p>}
      {detail && scope && facts.map(fact => {
        const review = reviewFact(detail, fact, scope);
        return (
          <Card key={fact.id} className="min-w-0 gap-2 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-medium">{issueName(fact.issueId)} · 任务版本 {fact.cardVersion}</h3>
              <Badge variant="outline" className="max-w-full whitespace-normal wrap-anywhere">
                {lineName(scope, fact.lineId)} · 行版本 {fact.lineVersion}
              </Badge>
              <Badge variant="secondary">{status[fact.status]}</Badge>
            </div>
            <p>{fact.fact}</p>
            <p className="text-muted-foreground">
              {memberName(fact.authorUserId)} 提请 · <time className="font-mono">{formatDateTime(fact.createdAt)}</time>
            </p>
            <p>分享给 {fact.audienceUserIds.map(memberName).join("、")}</p>
            {fact.reviewedByUserId && (
              <p>{memberName(fact.reviewedByUserId)} 的核对意见 · {fact.reason}</p>
            )}
            {fact.cardVersion !== detail.version && fact.status === "pending" && (
              <p>此提议来自旧版本，当前任务版本为 {detail.version}。请结合当前任务核对。</p>
            )}
            {review && !review.canVerify && <p>原明细或授权已变化，当前只能退回这项提议。</p>}
            {review && (
              <AssistanceAction key={fact.version} label="核对这项变更" confirm="记录核对结论" pending={pending} run={run}
                target={journeyTarget(detail, "fact", fact)}
                version={detail.version} command={data => review.command(data.get("decision"), String(data.get("reason") ?? ""))}>
                <p>核对只记录结论和意见。实际改量或修改计划仍需单独授权。</p>
                <label className="grid min-w-0 gap-1">核对结论
                  <NativeSelect name="decision" required defaultValue="" className="min-w-0 text-base md:text-sm">
                    <option value="">请选择</option>
                    {review.canVerify && <option value="verify">事实已核实</option>}
                    <option value="return">退回补充</option>
                  </NativeSelect>
                </label>
                <label className="grid min-w-0 gap-1">核对意见（原受众可见）
                  <Input name="reason" maxLength={500} required spellCheck={false} autoComplete="off" />
                </label>
              </AssistanceAction>
            )}
          </Card>
        );
      })}
    </section>
  );
}
