import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BoardBootstrapSession, CoordinationBoard, CoordinationCommand } from "@paperclipai/shared";
import { Plus, RefreshCw, X } from "lucide-react";
import { useAccountIdentity, useAccountSessionQuery } from "@/api/companies-query";
import type { BoardScope } from "@/api/coordination";
import { healthApi } from "@/api/health";
import { isPuqiWorkspace } from "@/components/CloudAccessGate";
import { EmptyState } from "@/components/EmptyState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import { activeDoubles, personalDoubles, sameGrant, type DoubleBinding } from "@/components/doubles/access";
import { useDraftFacts } from "@/components/doubles/DraftFact";
import { CreateDouble, CompanyDoubles } from "@/components/doubles/ManageDoubles";
import { DraftWorkspace } from "@/components/doubles/DraftWorkspace";
import { TaskBrief } from "@/components/doubles/TaskBrief";
import { taskBriefEntry, type TaskBriefEntry } from "@/components/doubles/TaskBriefEntry";
import { WorkInbox } from "@/components/doubles/WorkInbox";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useContinuity } from "@/hooks/useContinuity";
import { coordinationError, useCoordinationBoard, useCoordinationRequest } from "@/hooks/useCoordination";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { useConnectivity } from "@/lib/connectivity";
import { isSessionRecovering, onSessionRecovery, recheckActiveSession } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useNavigate, useParams } from "@/lib/router";

export function Doubles() {
  const app = useQueryClient();
  const account = useAccountSessionQuery();
  const { current, failed, sessionId, userId } = useAccountIdentity();
  const { selectedCompany, loading, companyListUnavailable, retryCompanies } = useCompany();
  const { companyPrefix } = useParams();
  const health = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get, staleTime: Infinity });
  const { setBreadcrumbs } = useBreadcrumbs();
  const [generation, forget] = useReducer((n: number) => n + 1, 0);
  const [verified, setVerified] = useState<string | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => setBreadcrumbs([{ label: "岗位 AI 替身" }]), [setBreadcrumbs]);

  // A logout and a new login can occur within one React batch. Discard the
  // previous private query client even if the same person signs in again.
  useLayoutEffect(() => {
    if (!sessionId || !userId) return;
    return watchReceiptLogin(app, removed => {
      const state = app.getQueryState<typeof account.data>(queryKeys.auth.session);
      if (removed || loginState(state, sessionId, userId) === "lost") forget();
    });
  }, [app, sessionId, userId]);
  useLayoutEffect(() => {
    // Unmount the private board and draft before pagehide can freeze them in the BFCache.
    function leave() { flushSync(() => setAway(true)); }
    function resume(event: PageTransitionEvent) {
      if (!event.persisted) return;
      recheckActiveSession(app);
      setAway(false);
    }
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", resume);
    const stop = onSessionRecovery(app, () => setVerified(null));
    return () => {
      stop();
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", resume);
    };
  }, [app]);

  // A mounted visit stays hidden during a session recheck. Navigation,
  // including a BFCache restore, starts with a fresh private board.
  const scope = JSON.stringify([selectedCompany?.id, userId, sessionId, generation]);
  const state = app.getQueryState<typeof account.data>(queryKeys.auth.session);
  const login = loginState(state, sessionId ?? "", userId ?? "");
  const background = verified === scope && state?.fetchStatus === "fetching" && account.fetchStatus === "fetching";
  const ready = current && login !== "lost" && !isSessionRecovering(app) && !account.failureReason
    && (background || (login === "current" && account.fetchStatus === "idle"));
  const confirmed = ready ? scope : null;
  useLayoutEffect(() => {
    if (verified !== confirmed) setVerified(confirmed);
  }, [verified, confirmed]);

  if (failed || account.failureReason || companyListUnavailable || health.isError) {
    return <EmptyState message="暂时无法核对账号或企业，请检查网络后重试。" action="重试" hideActionIcon
      onAction={() => {
        if (failed || account.failureReason) void account.refetch();
        if (companyListUnavailable) void retryCompanies();
        if (health.isError) void health.refetch();
      }} />;
  }
  if (away || loading || !current || health.isPending || health.data.status !== "ok") {
    return <PageSkeleton />;
  }
  if (!isPuqiWorkspace(health.data)) return <EmptyState message="当前工作区未开放岗位 AI 替身。" />;
  if (!sessionId || !userId || login === "lost" || !selectedCompany
    || selectedCompany.issuePrefix.toUpperCase() !== companyPrefix?.toUpperCase()) {
    return <EmptyState message="请登录并选择有权访问的企业。" />;
  }
  return <CompanyVisit key={scope} sessionId={sessionId} suspended={!ready || verified !== scope}
    companyId={selectedCompany.id} userId={userId} />;
}

function CompanyVisit({ suspended, sessionId, ...scope }: BoardScope & { suspended: boolean; sessionId: string }) {
  const { key, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const brief = useMemo(() => taskBriefEntry(search), [search]);
  const [initialBrief, setInitialBrief] = useState(brief);
  const replaced = useRef<string | null>(null);
  // Capture only the arrival. A later same-page link can clear its own
  // history entry, but must not inject a new suggestion into a live draft.
  useEffect(() => {
    if (!brief || replaced.current === key) return;
    replaced.current = key;
    navigate({ search: "", hash }, { replace: true, state, preventScrollReset: true });
  }, [brief, navigate, key, hash, state]);

  const session = useCoordinationBoard(scope, { suspended });
  const { board, error } = session;
  // Only the first committed board may hand the hint to its initial editor.
  // A denial or a board without a personal grant consumes it just as well.
  useLayoutEffect(() => {
    if (initialBrief && (board || error)) setInitialBrief(null);
  }, [initialBrief, board, error]);
  if (error && !board) return <EmptyState message={coordinationError(error)} action="重新核对" hideActionIcon onAction={session.reset} />;
  if (!board) return <PageSkeleton />;
  return <Workspace key={JSON.stringify([board.viewerRevision, board.roles, board.canBind])}
    board={board} session={session} sessionId={sessionId} initialBrief={initialBrief} />;
}

function canRetryBinding(board: CoordinationBoard, input: CoordinationCommand) {
  if (!board.canBind) return false;
  if (input.action === "bind") {
    return !!input.double && Date.parse(input.expiresAt) > Date.now()
      && board.members.some(member => member.userId === input.userId);
  }
  return input.action === "revokeBinding" && activeDoubles(board, Date.now()).some(binding =>
    binding.id === input.bindingId && binding.canRevoke && binding.version === input.expectedVersion);
}

function Workspace({ board, session, sessionId, initialBrief }: {
  board: CoordinationBoard; session: ReturnType<typeof useCoordinationBoard>; sessionId: string;
  initialBrief: TaskBriefEntry | null;
}) {
  const app = useQueryClient();
  const { selectedCompany } = useCompany();
  const controls = useContinuity(board, session);
  const online = useConnectivity().status === "online";
  // Continuity hides the UI on window blur. Losing focus alone must not
  // cancel a local download, generation or an already submitted save.
  const interruptDraft = session.checking || controls.checking || !!controls.failureState || !online;
  const suspended = interruptDraft || controls.suspended;
  const denied = controls.expired || controls.failureState?.denied;
  const request = useCoordinationRequest(session, board, { suspended, denied, readOnly: controls.readOnly });
  const doubles = activeDoubles(board, Date.now());
  const mine = personalDoubles(board, doubles);
  const [selectedId, select] = useState(mine[0]?.id ?? "");
  const grant = mine.find(item => item.id === selectedId) ?? mine[0];
  const [creating, setCreating] = useState(false);
  const [draftState, setDraftState] = useState<"clean" | "dirty" | "locked">("clean");
  useLayoutEffect(() => { select(grant?.id ?? ""); }, [grant?.id]);
  const draftKey = grant && JSON.stringify([board.accessExpiresAt, grant.id, grant.version, grant.agentId,
    grant.position, grant.expiresAt, grant.double]);
  const scope = useMemo(() => draftKey ? Symbol() : undefined, [draftKey]);
  const facts = useDraftFacts({ board, grant, scope, session, request, suspended });
  if (denied || controls.failureState) {
    return <EmptyState message={controls.failureState?.message ?? "授权已到期，请重新核对。"}
      action="重新核对" hideActionIcon onAction={denied ? session.reset : controls.retry} />;
  }
  if (controls.readOnly) return <EmptyState message="企业处于只读期，暂时无法使用或管理替身。" />;
  const pending = suspended || request.pending || request.waiting.length > 0;
  const management = { board, run: request.run, pending };
  // A local draft lock only guards leaving this editor. Its own stop and
  // receipt controls must stay independent of the board's pending writes.
  const navigationDisabled = pending || draftState === "locked" || controls.disabled;

  function currentGrant(candidate: DoubleBinding) {
    const login = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    const latest = session.client.getQueryState<CoordinationBoard>(["board"]);
    const now = Date.now();
    // Both caches can change before their React observers have rendered.
    return !navigationDisabled && !isSessionRecovering(app) && loginState(login, sessionId, board.userId) === "current"
      && latest?.status === "success" && !latest.isInvalidated && latest.fetchStatus === "idle"
      && latest.data === board && now < controls.deadline && sameGrant(board, candidate, board, now);
  }

  function switchGrant(id: string) {
    if (navigationDisabled || !grant || id === grant.id) return;
    const next = mine.find(item => item.id === id);
    if (!next || !currentGrant(grant)) return;
    if (draftState === "dirty" && !window.confirm("切换替身将清空本机未保存的任务和草稿，是否继续？")) return;
    if (currentGrant(next)) select(next.id);
  }

  return <div className={`${ANALYTICS_NO_CAPTURE_CLASS} min-w-0`}>
    {session.error && !session.suspended
      ? <EmptyState message={coordinationError(session.error)} action="重新核对" hideActionIcon onAction={session.refresh} />
      : suspended && <PageSkeleton />}
    <div hidden={suspended} inert={suspended}>
      <div className="@container mx-auto grid w-full min-w-0 max-w-3xl gap-5 text-sm wrap-anywhere">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <h1 className="text-lg font-semibold">岗位 AI 替身</h1>
            <Button size="icon-sm" variant="ghost" aria-label="刷新替身" title="刷新替身"
              disabled={session.fetching || request.pending} onClick={session.refresh}>
              <RefreshCw aria-hidden className="text-muted-foreground" />
            </Button>
          </div>
          {board.canBind && !creating && <Button size="sm" variant="outline" disabled={pending}
            onClick={() => setCreating(true)}><Plus aria-hidden />新建替身</Button>}
        </header>
        {grant && !suspended && <WorkInbox board={board} disabled={navigationDisabled} canOpen={() => currentGrant(grant)} />}
        {request.notice && <div role={request.notice.error ? "alert" : "status"}
          className="flex items-center justify-between gap-2 rounded-md bg-muted px-3 py-1">
          {request.notice.message}
          <Button size="icon-sm" variant="ghost" aria-label="关闭提示" onClick={request.dismiss}><X aria-hidden /></Button>
        </div>}
        {request.waiting.filter(attempt => attempt.input.action === "bind" || attempt.input.action === "revokeBinding")
          .map(attempt => <div key={attempt.key} role="alert" className="flex flex-wrap items-center gap-2">
          <span>{attempt.input.action === "bind" ? "创建" : "撤销"}结果未确认</span>
          <Button size="sm" variant="outline" disabled={request.pending} onClick={() => void request.check(attempt)}>
            刷新核对
          </Button>
          {attempt.checked && <>
            <Button size="sm" variant="ghost" disabled={request.pending} onClick={() => request.abandon(attempt)}>放弃重试</Button>
            {canRetryBinding(board, attempt.input) && <Button size="sm" variant="outline"
              disabled={request.pending || session.fetching} onClick={() => {
                const latest = session.client.getQueryData<CoordinationBoard>(["board"]);
                if (latest && canRetryBinding(latest, attempt.input)) void request.retry(attempt);
                else session.refresh();
              }}>用原请求重试</Button>}
          </>}
        </div>)}
        {board.canBind && creating && <CreateDouble {...management} onClose={() => setCreating(false)} />}
        {mine.length > 1 && <label className="grid min-w-0 gap-1.5">我的替身
          <NativeSelect aria-label="我的替身" className="min-w-0 text-base md:text-sm"
            value={grant.id} disabled={navigationDisabled} autoComplete="off"
            onChange={event => switchGrant(event.target.value)}>
            {mine.map(item => <option key={item.id} value={item.id}>{item.double.name} · {item.position}</option>)}
          </NativeSelect>
          <span className="text-xs text-muted-foreground">{draftState === "locked"
            ? "请先结束生成或确认保存结果，再切换替身。" : "切换替身会清空未保存的内容。"}</span>
        </label>}
        {grant ? <DraftWorkspace key={draftKey} board={board} pending={pending} session={session}
          grant={grant} interrupted={interruptDraft} onDraftStateChange={setDraftState}
          renderTaskTools={({ task, setTask, disabled }) => <TaskBrief board={board} session={session} task={task}
            shortcut={selectedCompany?.id === board.companyId && selectedCompany.status === "active"
              ? { initialBrief, canOpen: () => currentGrant(grant) } : undefined}
            disabled={disabled} setTask={text => { if (currentGrant(grant)) setTask(text); }} />}
          renderNoteActions={facts.renderNoteActions} />
          : !creating && (board.canBind && doubles.length ? <p className="text-muted-foreground">你可以在下方管理企业替身，或新建一个分配给自己。</p>
            : <EmptyState title="你还没有可用的替身"
              message={board.canBind ? "点「新建替身」，为自己或企业成员设置岗位和职责。" : "请联系企业管理员为你创建岗位替身，授权后刷新这里。"} />)}
        {facts.receipts}
        {board.canBind && doubles.length > 0 && <CompanyDoubles {...management} doubles={doubles} />}
      </div>
    </div>
  </div>;
}
