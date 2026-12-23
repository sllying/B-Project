import { useEffect, useMemo, useRef } from "react";
import type { CoordinationCard } from "@paperclipai/shared";
import type { BoardAttempt } from "@/components/coordination/BoardAttempts";
import { PrivateFacts } from "@/components/coordination/PrivateFacts";
import { lineName } from "@/components/coordination/PrivateShare";
import { factScope } from "@/components/coordination/people-facts";
import { Button } from "@/components/ui/button";
import { coordinationError, useBoardContent, useBoardLabels } from "@/hooks/useCoordination";
import { currentDetail, currentProposal, type FactOrigin, type FactWorkspace } from "./DraftFactScope";

type Props = {
  workspace: FactWorkspace;
  cards: CoordinationCard[];
  waiting?: BoardAttempt;
  origin?: FactOrigin;
  receipt?: Pick<FactOrigin, "scope" | "cardId" | "issueId">;
  selectIssue: (id: string | null) => void;
};

export function DraftFactReceipts({ workspace, cards, waiting, origin, receipt, selectIssue }: Props) {
  const { board, scope, request, session, suspended } = workspace;
  const { issueName, memberName } = useBoardLabels(board);
  const section = useRef<HTMLElement>(null);
  const target = waiting ? origin : receipt;
  const card = target && target.scope === scope
    ? cards.find(item => item.id === target.cardId && item.issueId === target.issueId) : undefined;
  // A read-only check never resends. Keep recovery independent of the history
  // filter, including when the original version is no longer on screen.
  const inspect = !waiting || waiting.checked ? card : undefined;
  const content = useBoardContent(session, board, inspect?.issueId ?? null, !!inspect && !!waiting);
  const detail = content.error ? null : currentDetail(inspect, content.detail);
  const busy = suspended || session.fetching || content.fetching || request.pending;
  const input = waiting?.input.action === "proposeFact" ? waiting.input : undefined;
  const retry = waiting?.checked && input && origin && detail && currentProposal(workspace, origin, input)
    ? { origin, input, detail } : null;
  // The service deliberately omits private source references. Show the
  // author's task history, never infer a receipt from matching text.
  const tasks = useMemo(() => ({ ...board, cards }), [board, cards]);
  const own = useMemo(() => detail && {
    ...detail, facts: detail.facts.filter(fact => fact.authorUserId === board.userId),
  }, [board.userId, detail]);
  useEffect(() => {
    if (waiting?.key || card?.id) section.current?.scrollIntoView?.({ block: "nearest" });
  }, [waiting?.key, card?.id]);

  return <section ref={section} className="grid min-w-0 gap-3" aria-label="本人提请记录">
    {waiting && <div role="alert" className="grid min-w-0 gap-2 rounded-md bg-muted p-3">
      <h3 className="font-medium">提请核对结果未确认{card && ` · ${issueName(card.issueId)}`}</h3>
      <p>刷新只读取记录。用原请求重试会先核对回执，若上次未成功，会再次提请核对。</p>
      {retry && <div className="grid min-w-0 gap-1">
        <p>任务版本 {retry.input.expectedVersion} · {lineName(factScope(board, retry.detail), retry.input.lineId)}
          {" · "}行版本 {retry.input.lineVersion}</p>
        <p>分享给 {retry.input.audienceUserIds.map(memberName).join("、")}</p>
        <p>{retry.input.fact}</p>
      </div>}
      {waiting.checked && !retry && !busy && <p>无法核实原岗位、草稿、任务版本或接收人，已停用重试。</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void request.check(waiting)}>刷新核对</Button>
        {waiting.checked && <Button size="sm" variant="ghost" disabled={busy} onClick={() => request.abandon(waiting)}>
          放弃重试
        </Button>}
        {retry && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
          if (currentProposal(workspace, retry.origin, retry.input)) void request.retry(waiting);
          else session.refresh();
        }}>用原请求重试</Button>}
      </div>
    </div>}
    {inspect && content.error && <p role="alert">{coordinationError(content.error)}</p>}
    {inspect && !detail && !content.error && <p role="status">
      {content.fetching ? "正在读取提请记录…" : "任务或权限已变化，请刷新替身后核对。"}
    </p>}
    {(!waiting || inspect) && <>
      <h2 className="font-medium">我在任务中提请的事实</h2>
      <PrivateFacts board={tasks} detail={own} issueId={card?.issueId ?? null}
        selectIssue={selectIssue} pending={busy || !!waiting} run={async () => false} />
    </>}
  </section>;
}
