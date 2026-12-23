import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import { onSessionRecovery, recheckActiveSession } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import { coordinationItemSchema, type CoordinationAction, type CoordinationBoard } from "@paperclipai/shared";
import { RefreshCw, X } from "lucide-react";
import { useAccountIdentity, useAccountSessionQuery } from "@/api/companies-query";
import type { BoardScope } from "@/api/coordination";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { EmptyState } from "@/components/EmptyState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { PageTabBar } from "@/components/PageTabBar";
import { AssistantEntry } from "@/components/assistant-handoffs/AssistantEntry";
import { AssistantSession, useAssistantAccess } from "@/components/assistant-handoffs/AssistantSession";
import { ContinuityEntry } from "@/components/continuity/ContinuityEntry";
import { readOnlyBoard, readOnlyDetail } from "@/components/continuity/access";
import { Assistance } from "@/components/coordination/Assistance";
import { Bindings } from "@/components/coordination/Bindings";
import { BoardOverview, type BoardTab } from "@/components/coordination/BoardOverview";
import { People } from "@/components/coordination/People";
import { Plans } from "@/components/coordination/Plans";
import { PrivateFacts } from "@/components/coordination/PrivateFacts";
import { PrivateNotes } from "@/components/coordination/PrivateNotes";
import { WorkJourney, WorkJourneyPanel } from "@/components/coordination/WorkJourney";
import { peopleCards } from "@/components/coordination/people-scope";
import { DeviceEntry } from "@/components/devices/DeviceEntry";
import { boardAccessDenied, DeviceSession, useDeviceAccess } from "@/components/devices/DeviceSession";
import { ExecutionEntry, ExecutionSession, useExecutionAccess } from "@/components/execution/ExecutionEntry";
import { ExecutionHandoff } from "@/components/execution/ExecutionHandoff";
import { showExecutionEntry } from "@/components/execution/ExecutionRequests";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useContinuity } from "@/hooks/useContinuity";
import {
  coordinationError,
  useBoardContent,
  useBoardLabels,
  useCoordinationBoard,
  useCoordinationRequest,
  type CoordinationProps,
} from "@/hooks/useCoordination";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { Link, useParams, useSearchParams } from "@/lib/router";
import { issueUrl } from "@/lib/utils";

const sections = [
  { value: "overview", label: "我的工作" },
  { value: "plans", label: "计划与授权" },
  { value: "assistance", label: "任务协作" },
  { value: "people", label: "岗位与私聊" },
] as const;
const roleName = { owner: "老板", supervisor: "主管", employee: "员工", admin: "管理员" };
const actionName: Record<CoordinationAction, string> = {
  bind: "授权岗位", revokeBinding: "撤销岗位", addNote: "本人笔记", proposeFact: "提请核对", reviewFact: "核对变更",
  propose: "计划申请", decideProposal: "决定授权", claim: "认领任务", transfer: "申请转交",
  acceptTransfer: "接收转交", declineTransfer: "退回转交", ask: "发起求助", answer: "回复求助",
  verify: "核实答复", resumeHelp: "结束求助", wait: "登记等待", resumeWait: "解除等待", followUp: "登记追办",
  takeover: "接管任务", resume: "恢复办理", submit: "提交交付", review: "验收交付",
};

export default function Coordination() {
  const identity = useAccountIdentity();
  const account = useAccountSessionQuery();
  const sessionId = account.data?.session?.id;
  const app = useQueryClient();
  const [generation, forget] = useReducer((value: number) => value + 1, 0);
  const [openPanel, setOpenPanel] = useState<string | null>(null);
  const userId = identity.userId;
  useLayoutEffect(() => onSessionRecovery(app, () => setOpenPanel(null)), [app]);
  // Observe even a switch away and back in the same React batch, including
  // when the panels have already been detached during a failed session read.
  useLayoutEffect(() => {
    if (!sessionId || !userId) return;
    return watchReceiptLogin(app, removed => {
      const state = app.getQueryState<typeof account.data>(queryKeys.auth.session);
      const login = removed ? "lost" : loginState(state, sessionId, userId);
      if (login === "lost") forget();
      if (login === "lost" || state?.error != null || state?.fetchFailureReason != null || state?.fetchStatus === "paused") {
        setOpenPanel(null);
      }
    });
  }, [app, sessionId, userId]);
  const [params] = useSearchParams();
  const usage = params.get("section") === "usage";
  const { selectedCompany, loading, companyListUnavailable, retryCompanies } = useCompany();
  const [denial, setDenial] = useState<string | null>(null);
  useLayoutEffect(() => { setDenial(null); }, [selectedCompany?.id, userId, sessionId]);
  const { companyPrefix } = useParams();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs(usage
      ? [{ label: "协作工作台", href: "/coordination" }, { label: "积分与名额" }]
      : [{ label: "协作工作台" }]);
  }, [setBreadcrumbs, usage]);

  // A routine refresh can keep the same panel open. A new mount needs a
  // current answer: restarting a retry clears failureReason but retains data.
  const state = app.getQueryState<typeof account.data>(queryKeys.auth.session);
  const login = loginState(state, sessionId ?? "", userId ?? "");
  const sessionKey = JSON.stringify([selectedCompany?.id, userId, sessionId, generation]);
  const panel = usage ? sessionKey + ":usage" : sessionKey;
  // On mount the observer can already be fetching while the cache is still idle.
  const refreshing = openPanel === panel && account.fetchStatus === "fetching" && state?.fetchStatus === "fetching";
  const checking = !refreshing && (login === "checking" || account.fetchStatus !== "idle");
  const failed = identity.failed || account.error != null || account.failureReason != null;
  const unavailable = failed || companyListUnavailable
    ? <EmptyState message="暂时无法确认账号和公司，请重试。未确认的操作不会自动重发。" action="重试" hideActionIcon
      onAction={() => failed ? void account.refetch() : void retryCompanies()} />
    : loading || !identity.current || checking ? <PageSkeleton /> : null;
  const missingScope = !sessionId || !userId || account.data?.session.userId !== userId || !selectedCompany
    || selectedCompany.issuePrefix.toUpperCase() !== companyPrefix?.toUpperCase() || login === "lost";
  const visiblePanel = missingScope || denial || unavailable ? null : panel;
  useLayoutEffect(() => {
    if (openPanel !== visiblePanel) setOpenPanel(visiblePanel);
  }, [openPanel, visiblePanel]);
  if (missingScope) {
    return unavailable ?? <EmptyState message="请登录并选择有权访问的公司。" />;
  }
  // An explicit board denial must also dispose of the execution queue,
  // even when a later retry returns the same membership revision.
  if (denial) return unavailable ?? <EmptyState message={denial} action="重新核对" hideActionIcon
    onAction={() => setDenial(null)} />;
  // Even an immediate session response can be batched with the suspension.
  // Commit one hidden render before trusting the private board reads again.
  const suspended = !!unavailable || openPanel === null;
  return (
    <>
      {unavailable}
      <div hidden={suspended} inert={suspended}>
        <ExecutionSession key={sessionKey}
          companyId={selectedCompany.id} userId={userId} sessionId={sessionId}>
          <DeviceSession sessionId={sessionId}>
            <AssistantSession sessionId={sessionId} suspended={suspended}>
              <BoardVisit companyId={selectedCompany.id} userId={userId} suspended={suspended} onDenied={setDenial} />
            </AssistantSession>
          </DeviceSession>
        </ExecutionSession>
      </div>
    </>
  );
}

type VisitProps = BoardScope & { suspended: boolean; onDenied: (message: string) => void };

// Keep only an already loaded workspace, under the existing login key. A
// navigation (including BFCache) must discard the forms and their callbacks.
function BoardVisit(props: VisitProps) {
  const app = useQueryClient();
  const [loaded, setLoaded] = useState(false);
  const [away, setAway] = useState(false);
  useLayoutEffect(() => {
    function leave() { flushSync(() => { setAway(true); setLoaded(false); }); }
    function resume(event: PageTransitionEvent) {
      if (!event.persisted) return;
      recheckActiveSession(app);
      setAway(false);
    }
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", resume);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", resume);
    };
  }, [app]);
  if (away || (props.suspended && !loaded)) return null;
  return <CompanyBoard {...props} onLoaded={setLoaded} />;
}

function CompanyBoard({ onDenied, onLoaded, suspended, ...scope }: VisitProps & { onLoaded: (loaded: boolean) => void }) {
  const session = useCoordinationBoard(scope, { suspended });
  const { board, error, checking } = session;
  const loaded = !!board;
  useLayoutEffect(() => onLoaded(loaded), [loaded, onLoaded]);
  const denied = boardAccessDenied(error);
  useLayoutEffect(() => {
    if (denied) onDenied(coordinationError(error));
  }, [denied, error, onDenied]);
  useExecutionAccess(board);
  if (error && !board) {
    return <EmptyState message={coordinationError(error)} action="重新加载" hideActionIcon onAction={session.reset} />;
  }
  if (!board) return <PageSkeleton />;
  return (
    <div className={`${ANALYTICS_NO_CAPTURE_CLASS} min-w-0`}>
      {error ? <EmptyState message={coordinationError(error)} action="重新核对" hideActionIcon onAction={session.refresh} />
        : checking && <PageSkeleton />}
      <div hidden={checking} inert={checking}>
        <Workspace key={JSON.stringify([board.viewerRevision, board.roles, board.canBind, board.canPropose])}
          session={session} board={board} />
      </div>
    </div>
  );
}

type WorkspaceProps = { board: CoordinationBoard; session: ReturnType<typeof useCoordinationBoard> };

function Workspace({ board, session }: WorkspaceProps) {
  const [params] = useSearchParams();
  const controls = useContinuity(board, session);
  const { readOnly, checking, suspended, expired, failureState } = controls;
  const denied = expired || !!failureState?.denied;
  // Closure blocks both tool receipt endpoints. Personal execution receipts
  // remain available. Keep the tool queues through interrupted policy checks.
  useDeviceAccess(board, readOnly || denied, session.recheck);
  useAssistantAccess(board, readOnly || denied, session.recheck);
  const request = useCoordinationRequest(session, board, {
    readOnly, suspended: checking || suspended || !!failureState, denied,
  });
  if (denied) {
    return <EmptyState message={failureState?.message ?? "授权或只读期限已到，请重新核对访问权限。"}
      action="重新核对" hideActionIcon onAction={session.reset} />;
  }
  const hidden = suspended || !!failureState;
  return <>
    {failureState ? <EmptyState message={failureState.message} action="重新核对" hideActionIcon onAction={controls.retry} />
      : (checking || suspended) && <p role="status" className="text-sm">正在核对企业服务状态与访问期限…</p>}
    {!checking && <div hidden={hidden} inert={hidden}>
      {params.get("section") === "usage" ? <div className="grid min-w-0 gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">积分与名额</h2>
          <Button asChild variant="outline"><Link to="/coordination">返回协作工作台</Link></Button>
        </div>
        <ContinuityEntry viewer={board} controls={controls} />
        <p className="text-sm text-muted-foreground">
          企业积分按获批的平台模型用量结算，与供应商成本和任务申报的美元费用分开记录。
          {!readOnly && "查看、普通签收和人工交接不扣点。"}
        </p>
        {/* Closure requires an expired or suspended last term. Remount to
            drop any previously editable P3 snapshot. P3's disabled flag
            also disables the original /receipt lookup, which stays legal. */}
        <div onSubmitCapture={readOnly ? event => { event.preventDefault(); event.stopPropagation(); } : undefined}>
          {!session.suspended && <ExecutionEntry key={readOnly ? "closed" : "active"} disabled={hidden || session.checking} />}
        </div>
      </div> : <BoardTabs board={board} session={session} request={request} controls={controls} />}
    </div>}
  </>;
}

function BoardTabs({ board, session, request, controls }: WorkspaceProps & {
  request: ReturnType<typeof useCoordinationRequest>;
  controls: ReturnType<typeof useContinuity>;
}) {
  const [params, setParams] = useSearchParams();
  const { readOnly } = controls;
  const { issueName, memberName } = useBoardLabels(board);
  const requested = params.get("issueId")?.toLowerCase() ?? null;
  const valid = requested !== null && params.getAll("issueId").length === 1
    && coordinationItemSchema.shape.issueId.safeParse(requested).success;
  const issue = valid ? board.issues.find(i => i.id === requested) : undefined;
  const card = issue && board.cards.find(c => c.issueId === issue.id);
  const selectedTab = sections.find(s => s.value === params.get("section"));
  const section = selectedTab?.value ?? (card ? "assistance" : issue ? "plans" : "overview");
  const tab = section === "assistance" && card?.managementOnly ? "plans" : section;
  const invalid = requested !== null && !issue;
  const noticeRef = useRef<HTMLDivElement>(null);
  const panels = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (request.notice?.error) noticeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [request.notice]);
  const content = useBoardContent(session, board, tab !== "overview" ? card?.issueId ?? null : null, tab === "people");
  const picker = tab === "plans" || tab === "assistance";
  const options = useMemo(() => picker ? board.cards.filter(c => tab === "plans" || !c.managementOnly).map(c =>
    <option key={c.id} value={c.issueId}>{issueName(c.issueId)}</option>) : [], [board.cards, issueName, picker, tab]);

  function open(section: BoardTab, issueId: string | null = null) {
    if (request.pending) return;
    const search = new URLSearchParams();
    if (section !== "overview") search.set("section", section);
    if (issueId && section !== "overview") search.set("issueId", issueId);
    setParams(search);
  }

  const detail = content.detail && card && content.detail.issueId === card.issueId && content.detail.id === card.id
    && content.detail.managementOnly === card.managementOnly ? content.detail : null;
  const mismatch = !!card && !!content.detail && (!detail || detail.version !== card.version);
  const blocked = mismatch || session.checking || !!content.error || !!controls.failureState;
  const pending = request.pending || content.fetching || session.fetching || controls.suspended || blocked;
  const projected = useMemo(() => readOnly ? readOnlyBoard(board) : board, [board, readOnly]);
  const projectedDetail = useMemo(() => readOnly && detail ? readOnlyDetail(detail) : detail, [detail, readOnly]);
  const retain = !!projectedDetail && !projectedDetail.managementOnly;
  const proposalIssues = useMemo(() => request.waiting.length
    ? new Map(projected.proposals.map(p => [p.id, p.issueId])) : null, [projected.proposals, request.waiting.length]);
  function receiptIssue(input: (typeof request.waiting)[number]["input"]) {
    return "issueId" in input ? input.issueId : input.action === "decideProposal" ? proposalIssues?.get(input.proposalId) : null;
  }
  const props: CoordinationProps = {
    companyId: board.companyId, userId: board.userId, board: projected,
    issueId: tab === "people" && !card ? null : issue?.id ?? null,
    detail: projectedDetail, notes: content.notes ?? [],
    selectIssue: id => open(tab, id),
    run: pending || readOnly ? async () => false : request.run, refresh: session.refresh, pending,
  };
  const changeTab = (name: string) => {
    const next = sections.find(s => s.value === name);
    if (next) open(next.value, next.value === "assistance" && card?.managementOnly ? null : card?.issueId);
  };
  const notice = request.notice;
  return (
    <Tabs className="min-w-0 gap-4" value={tab} onValueChange={changeTab}>
      <CollectionToolbar ariaLabel="协作工作台导航"
        context={<PageTabBar items={sections} value={tab} onValueChange={changeTab} align="start" ariaLabel="工作台栏目" />}
        actions={<>
          <span className="text-sm text-muted-foreground">{board.roles.map(role => roleName[role]).join(" · ") || "只读"}</span>
          <Button asChild variant="outline" size="sm"><Link to="/coordination?section=usage">积分与名额</Link></Button>
          <Button size="icon-sm" variant="ghost" aria-label="刷新工作台" title="刷新工作台"
            disabled={request.pending || session.fetching || content.fetching} onClick={session.refresh}>
            <RefreshCw aria-hidden />
          </Button>
        </>}
      />
      <ContinuityEntry viewer={board} controls={controls} />
      {session.resetMessage && <div role="status" className="flex items-center justify-between gap-2 text-sm">
        {session.resetMessage}
        <Button size="icon-sm" variant="ghost" onClick={session.dismissReset} aria-label="关闭权限提示"><X aria-hidden /></Button>
      </div>}
      {notice && <div ref={noticeRef} role={notice.error ? "alert" : "status"}
        className="flex flex-wrap items-center gap-2 rounded-md bg-muted p-3 text-sm">
        <span className="min-w-0 flex-1">{notice.message}</span>
        <Button size="icon-sm" variant="ghost" onClick={request.dismiss} aria-label="关闭提示"><X aria-hidden /></Button>
      </div>}
      {request.waiting.length > 0 && (
        <section aria-label="待核对的提交" className="grid min-w-0 gap-2 rounded-md border p-3 text-sm">
          <h2 className="font-medium">待核对的提交 · {request.waiting.length}</h2>
          {readOnly ? <p>仅可刷新记录核对原操作，不能重新提交。</p> : <>
            <p>可继续办理其他事项。刷新只读取最新状态，放弃重试不会撤销已提交的动作。请在关闭或重载网页前核对。</p>
            <p className="text-muted-foreground">用原编号重试会先核对回执。若上次未成功，系统会尝试办理。</p>
          </>}
          <ul className="divide-y">
            {request.waiting.map((attempt, index) => {
              const { input, checked } = attempt;
              const issueId = receiptIssue(input);
              const needsNotes = input.action === "addNote" && tab !== "people";
              const time = new Date(attempt.startedAt);
              return (
                <li key={attempt.key} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0 wrap-anywhere">
                    <span className="font-medium">{index + 1}. {actionName[input.action]}</span>
                    {issueId && <> · {issueName(issueId)}</>}
                    <p className="text-muted-foreground">
                      <time dateTime={time.toISOString()}>{time.toLocaleTimeString("zh-CN")}</time>
                      {checked ? " · 已刷新，请核对记录" : " · 结果未确认"}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {needsNotes
                      ? <Button variant="outline" disabled={pending} onClick={() => open("people")}>查看本人记录</Button>
                      : <Button variant="outline" disabled={pending} onClick={() => void request.check(attempt)}>
                        {checked ? "再次刷新核对" : "不重发，刷新核对"}
                      </Button>}
                    {checked && <Button variant="secondary" disabled={pending} onClick={() => request.abandon(attempt)}>
                      已核对，放弃本次重试
                    </Button>}
                    {!readOnly && <Button variant="outline" disabled={pending} onClick={() => void request.retry(attempt)}>
                      用原请求重试
                    </Button>}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {invalid && <p role="alert" className="text-sm">
        任务不可用或当前账号没有协作权限。请从本公司的可见任务中选择。
        <Button variant="link" onClick={() => open(tab)}>清除选择</Button>
      </p>}
      {picker && (options.length > 0 || issue) && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <NativeSelect className="h-11 min-w-0 max-w-full text-base md:w-auto md:max-w-md md:text-sm"
            value={issue?.id ?? ""} aria-label="选择协作任务" disabled={request.pending}
            onChange={event => open(tab, event.target.value || null)}>
            <option value="">{tab === "plans" ? "全部计划与申请" : "选择一张责任卡"}</option>
            {issue && !card && <option value={issue.id}>{issueName(issue.id)}</option>}
            {options}
          </NativeSelect>
          {issue && !readOnly && <Button asChild variant="outline"><Link disableIssueQuicklook to={issueUrl(issue)}>原任务</Link></Button>}
          {card && !card.managementOnly && <Button variant="ghost" onClick={() => open(tab === "plans" ? "assistance" : "plans", card.issueId)}>
            {tab === "plans" ? readOnly ? "查看协作记录" : "办理协作" : "查看计划与交付"}
          </Button>}
        </div>
      )}
      {content.error && <EmptyState message={coordinationError(content.error)} action="重新核对"
        hideActionIcon onAction={session.refresh} />}
      {mismatch && !content.fetching && <p role="alert" className="text-sm">
        任务详情与工作台版本不一致，请刷新后核对。
        <Button variant="link" onClick={session.refresh}>刷新工作台</Button>
      </p>}
      {mismatch && content.fetching && <p role="status" className="text-sm">正在核对任务版本…</p>}
      {!blocked && projectedDetail && (picker || tab === "people") &&
        <WorkJourney key={projectedDetail.id} board={projected} card={projectedDetail} memberName={memberName}
          panels={panels} tab={tab} open={open} readOnly={readOnly} pending={pending || (tab === "people" && !content.notes)}
          unsettled={request.waiting.some(attempt => receiptIssue(attempt.input) === projectedDetail.issueId)} />}
      {/* Card tools share the selection, with independent eligibility and receipts. */}
      {!session.suspended && <div hidden={!picker || blocked} inert={!picker || blocked} className="min-w-0">
        <div className="grid min-w-0 gap-3">
          {picker && issue && projectedDetail && !mismatch && !content.error && showExecutionEntry(board, projectedDetail) && (
            <ExecutionEntry key={JSON.stringify([projectedDetail.id, readOnly])}
              disabled={pending || (readOnly && !["completed", "archived"].includes(projectedDetail.status))}
              target={{ issueId: projectedDetail.issueId, expectedVersion: projectedDetail.version, viewerRevision: board.viewerRevision }}>
              <ExecutionHandoff detail={projectedDetail} lines={issue.quoteLines} />
            </ExecutionEntry>
          )}
          {!readOnly && <DeviceEntry viewer={board} detail={card?.actions.includes("submit") ? detail : null}
            available={picker && !blocked} disabled={pending}
            memberName={memberName(board.userId)} issueName={issueName} selectIssue={props.selectIssue} />}
          {!readOnly && <AssistantEntry viewer={board} detail={detail} available={picker && !blocked} disabled={pending}
            issueName={issueName} selectIssue={props.selectIssue} />}
        </div>
      </div>}
      {/* Keep same-card drafts mounted while the list and detail converge.
          A changed viewer, lost card or failed check removes them entirely. */}
      <div ref={panels} hidden={blocked} inert={blocked} className="min-w-0">
        <TabsContent value="overview"><BoardOverview board={projected} open={open} /></TabsContent>
        <WorkJourneyPanel key={`plans-${card?.id}`} value="plans" active={tab === "plans"} retain={retain}>
          <Plans {...props} pending={pending || tab !== "plans"} />
        </WorkJourneyPanel>
        <WorkJourneyPanel key={`assistance-${card?.id}`} value="assistance" active={tab === "assistance"} retain={retain}>
          {card && !card.managementOnly ? (detail ? <Assistance key={card.id} {...props} pending={pending || tab !== "assistance"} /> : <PageSkeleton />) :
            readOnly ? <EmptyState placement="upper" message={options.length ? "请选择一张责任卡查看协作记录。" : "暂无可查看的责任卡。"} /> :
            <EmptyState placement="upper" title={options.length ? "请选择一张责任卡" : "暂无可办理的责任卡"}
              message="授权建卡后，可在这里认领、求助、转交或跟进任务。"
              action="查看计划与授权" hideActionIcon onAction={() => open("plans", issue?.id)} />}
        </WorkJourneyPanel>
        {tab === "people" && <TabsContent value="people" data-work-panel="people">{!content.notes ? <PageSkeleton /> :
          readOnly ? <ReadOnlyPeople {...props} /> : <People {...props} />}</TabsContent>}
      </div>
    </Tabs>
  );
}

// Keep the P2 records and selectors without mounting Slack's separate
// channel client. A closed membership has no channel or device access.
function ReadOnlyPeople(props: CoordinationProps) {
  const board = useMemo(() => ({ ...props.board, cards: peopleCards(props.board.cards) }), [props.board]);
  const detail = props.detail?.managementOnly ? null : props.detail;
  const now = Date.now();
  return <div className="@container grid min-w-0 gap-4 text-sm">
    <PrivateFacts {...props} board={board} detail={detail} />
    <PrivateNotes {...props} board={board} detail={detail} now={now} />
    <Bindings {...props} board={board} now={now} />
  </div>;
}
