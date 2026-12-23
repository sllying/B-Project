import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { CoordinationBoard, CoordinationCardDetail } from "@paperclipai/shared";
import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TabsContent } from "@/components/ui/tabs";
import type { BoardTab } from "./BoardOverview";
import { BriefLink } from "./BriefLink";
import { isOpenRequest } from "./assistance-rules";
import { planTime } from "./plan-model";
import { destinations, workJourney } from "./WorkJourneyModel";
import { focusJourneyTarget, watchCompletion, type JourneyTarget } from "./WorkJourneyTarget";

// Retain only visited forms for the selected card. The parent keys this by
// card (not version) so the original version checks still protect edits.
export function WorkJourneyPanel({ value, active, retain, children }: {
  value: "plans" | "assistance"; active: boolean; retain: boolean; children: ReactNode;
}) {
  const [visited, setVisited] = useState(active);
  useLayoutEffect(() => { if (active) setVisited(true); }, [active]);
  if (!active && !(retain && visited)) return null;
  return <TabsContent value={value} data-work-panel={value} forceMount
    hidden={!active} inert={!active}>{children}</TabsContent>;
}

function ProgressFacts({ card, requestId }: { card: CoordinationCardDetail; requestId?: string }) {
  const [expanded, setExpanded] = useState(false);
  const stamp = (value: string) => <time className="font-mono" dateTime={value}>{planTime(value)}</time>;
  const request = expanded && card.requests.find(row =>
    row.id === requestId && row.issueId === card.issueId && row.cardVersion === card.version && isOpenRequest(row));
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer py-1 text-muted-foreground">时间与凭据</summary>
    {expanded && <ul className="grid min-w-0 gap-1 text-xs @2xl:grid-cols-2">
      <li>建卡 · {stamp(card.createdAt)}</li>
      {card.claimedAt && <li>承接 · {stamp(card.claimedAt)}</li>}
      {card.lastProgressAt && <li>最近进展 · {stamp(card.lastProgressAt)}</li>}
      {request && <li>{request.kind === "transfer" ? "申请转交" : "发起求助"} · {stamp(request.createdAt)}</li>}
      {request && request.answeredAt && <li>答复 · {stamp(request.answeredAt)}{request.evidence && " · 附凭据"}</li>}
      {request && request.verifiedAt && <li>核实 · {stamp(request.verifiedAt)}</li>}
      {card.decision && <li>{card.decision.decision === "return" ? "退回" : "签收"} · {stamp(card.decision.decidedAt)}</li>}
      {card.status !== "completed" && card.status !== "archived" && <>
        <li>下次复查 · {stamp(card.nextCheckinAt)}</li>
        <li>最终交期 · {stamp(card.finalDeadlineAt)}</li>
      </>}
      <li>{card.delivery ? `${card.decision?.decision === "return" ? "退回的" : ""}交付证据 · ${card.delivery.evidence.length} 项` : "暂无本次交付证据"}</li>
      {card.wait && <li>已登记等待依据</li>}
      {card.takeover && <li>接管凭据 · {card.takeover.evidence.length} 项</li>}
      {!!card.blockers.length && <li>可见上游阻断 · {card.blockers.length} 项</li>}
      {!!card.followUps.length && <li>可见追办 · {card.followUps.length} 次</li>}
    </ul>}
  </details>;
}

type Props = {
  board: CoordinationBoard;
  card: CoordinationCardDetail;
  memberName: (id: string) => string;
  tab: BoardTab;
  open: (tab: BoardTab, issueId: string) => void;
  panels: RefObject<HTMLDivElement | null>;
  readOnly: boolean;
  pending: boolean;
  unsettled: boolean;
};

export function WorkJourney({ board, card, memberName, tab, open, panels, readOnly, pending, unsettled }: Props) {
  // useCoordinationBoard schedules deadline rechecks. Even with structurally
  // shared responses the clock can advance between render, click and mount.
  const journey = workJourney(board, card, memberName, Date.now());
  const scope = JSON.stringify([board.companyId, board.userId, board.viewerRevision, card.issueId, card.id, card.version]);
  const jump = useRef<{
    target: JourneyTarget; scope: string; from: BoardTab; arrived: boolean; cancel: () => void;
  } | null>(null);
  const [unavailable, setUnavailable] = useState<{ scope: string; tab: BoardTab } | null>(null);
  const allowed = !readOnly && !unsettled && !pending && !card.managementOnly;
  const completion = journey?.actions.find(item => item.action === "complete")?.key;
  const [missing, setMissing] = useState<string | null>(null);
  useEffect(() => {
    if (completion) return watchCompletion(panels.current, completion, absent => setMissing(absent ? completion : null));
  }, [panels, completion, scope, tab]);

  useEffect(() => () => jump.current?.cancel(), []);
  // The URL may commit after unrelated renders. After arrival, leaving
  // the destination cancels the request even if a read is still pending.
  useEffect(() => {
    if (unavailable && (scope !== unavailable.scope || tab !== unavailable.tab || readOnly || unsettled)) {
      setUnavailable(null);
    }
    const queued = jump.current;
    if (!queued) return;
    const { target } = queued;
    const arrived = destinations[target.action][0] === tab;
    if (scope !== queued.scope || readOnly || unsettled || (!arrived && (queued.arrived || tab !== queued.from))) {
      return queued.cancel();
    }
    queued.arrived = arrived;
    const current = workJourney(board, card, memberName, Date.now())?.actions.some(item => item.key === target.key);
    if (current && (!arrived || pending)) return;
    queued.cancel();
    if (!current || !focusJourneyTarget(panels.current, tab, target)) setUnavailable({ scope, tab });
  }, [tab, scope, pending, readOnly, unsettled, board, card, memberName, panels, unavailable]);

  if (!journey) return null;
  const feedback = unavailable?.scope === scope && unavailable.tab === tab && allowed &&
    <p role="status" className="text-sm">办理入口已变化。请核对当前表单，或刷新工作台后重新选择。</p>;
  if (tab === "people") return feedback;
  const { title, next, steps, stage, notice, actions } = journey;
  function go(target: JourneyTarget) {
    jump.current?.cancel();
    if (!allowed || !workJourney(board, card, memberName, Date.now())?.actions.some(item => item.key === target.key)) {
      setUnavailable({ scope, tab });
      return;
    }
    const [section] = destinations[target.action];
    if (section === tab) {
      setUnavailable(focusJourneyTarget(panels.current, tab, target) ? null : { scope, tab });
      return;
    }
    setUnavailable(null);
    // Cancel even when a user starts working elsewhere before the destination
    // has loaded. Remove the listeners before applying our own focus.
    const doc = panels.current?.ownerDocument;
    const events = ["focusin", "pointerdown", "keydown", "click"];
    function cancel() {
      for (const event of events) doc?.removeEventListener(event, cancel, true);
      jump.current = null;
    }
    jump.current = { target, scope, from: tab, arrived: false, cancel };
    for (const event of events) doc?.addEventListener(event, cancel, true);
    open(section, card.issueId);
  }
  return <section aria-label="责任卡流程" className="@container grid min-w-0 gap-2 text-sm wrap-anywhere">
    <ol aria-label="办理阶段" className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      {steps.map((step, index) => <li key={index} aria-current={index === stage ? "step" : undefined}
        className={index === stage ? "inline-flex items-center gap-1 font-semibold text-foreground" : "inline-flex items-center gap-1"}>
        {index > 0 && <ChevronRight className="size-3" aria-hidden />}
        {step}
      </li>)}
    </ol>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="grid min-w-0 gap-1">
        <p><strong className="font-medium">{title}</strong> · {allowed && completion && missing === completion
          ? "请先在「计划与授权」核对当前申请草稿。" : next}</p>
        {notice && <p>{notice}</p>}
        {readOnly ? <p className="text-muted-foreground">当前只读</p> :
          unsettled && <p className="text-muted-foreground">本卡有提交结果待核对，请先查看上方回执。</p>}
      </div>
      {allowed && <div className="flex flex-wrap gap-2 empty:hidden">
        {actions.map(target => target.key !== missing && <Button key={target.key} type="button" size="sm" variant="outline" className="min-h-11 @lg:min-h-9"
          onClick={() => go(target)}>前往{destinations[target.action][1]}</Button>)}
        {card.status === "active" && card.executorUserId === board.userId && board.bindings.length > 0 &&
          <BriefLink board={board} card={card} />}
      </div>}
    </div>
    {feedback}
    {!card.managementOnly && <ProgressFacts card={card} requestId={journey.requestId} />}
  </section>;
}
