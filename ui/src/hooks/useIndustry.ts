import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  industryCommandSchema, type BoardBootstrapSession, type IndustryBatch, type IndustryBoard, type IndustryCommand,
  type IndustryDetail, type IndustryResult,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import type { BoardScope } from "@/api/coordination";
import {
  guardIndustryWrite, industryApi, industryCanAct, industryRequestKey, industryRequestState,
  nextIndustryAssignmentExpiry, type IndustryTarget,
} from "@/api/industry";
import { isTemporaryApiError } from "@/api/response";
import { uncertainWrite } from "@/components/coordination/BoardAttempts";
import { loginState } from "@/components/coordination/receiptLogin";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { bindAccount } from "@/lib/account-scope";
import { isSessionRecovering, onSessionRecovery } from "@/lib/live-query-recovery";
import { usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";

type Confirmed = (result: IndustryResult) => void;
export interface IndustryTasksProps {
  board: IndustryBoard;
  userId: string;
  open: (quoteId: string, batchId: string, section?: "batch" | "reconcile" | "report") => void;
}

export interface IndustryProps extends BoardScope {
  board: IndustryBoard;
  detail: IndustryDetail;
  batch: IndustryBatch;
  pending: boolean;
  refresh: () => void;
  run: (command: IndustryCommand, onConfirmed?: Confirmed) => Promise<IndustryResult | null>;
}

export type IndustryBatchProps = Omit<IndustryProps, "batch"> & { batch: IndustryBatch | null };

// Show only fixed service reasons. Proxy errors and field contents stay out
// of the UI, including errors received while checking someone else's grant.
const conflictReasons = new Set([
  "批次分工不完整或已失效，请先改派再补跑", "请补充本期未提交过的依据或勘误类别并附凭据",
  "该证据版本已登记，请提供新的依据",
]);
const reasons = new Set([
  "登记范围、分工或凭证状态已变化，请重新预检", "请先补齐当前有效的批次分工", "分工已失效，请重新指定人员",
  "该分工没有变化，请核对当前人员和期限", "分工期限须晚于当前时间", "没有可登记的明细，请更正后重新预检",
  "外部结果仍待核实，不能补跑", "已登记的采购行不能补跑", "仅可核实结果未知的采购行",
  "请核对回执时区", "回执周期须在开批后结束，最长 366 天", "请在回执周期内至少安排一次截止",
  "本期已提交或已验收，请刷新核对", "本期没有待核验的回执",
  "提交后的跟办记录已有变化，请退回核对后再验收", "请选择已开放的回执周期",
  "请填写本次独立凭据的来源和版本，不能沿用询价或采购依据", "请填写检验凭据的来源和版本，不能沿用到货依据",
  "实收数量超过该采购行未到数量，请核对分批到货凭据", "合格与不合格之和超过这次到货的待检数量，请核对检验凭据",
  "该到货凭据不可用于本次登记，请核对原单及行位", "该检验凭据不可用于本次登记，请核对原单及行位",
]);

export function industryError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status !== 429 && isTemporaryApiError(error)) return "服务暂不可用，请稍后重新核对。";
    if (error.status === 409 && error.code && conflictReasons.has(error.code)) return error.code + "。";
    if ([409, 412, 422].includes(error.status) && error.code && reasons.has(error.code)) return error.code + "。";
    switch (error.status) {
      case 401: return "登录身份已变化，请重新登录。";
      case 403:
      case 404: return "无法访问当前跟办，请核对单据、任务和分工权限。";
      case 409: return "登记与当前记录冲突，请核对凭证、行位和剩余数量。";
      case 412: return "权限或版本有变化，请核对最新分工和版本后再确认。";
      case 413: return "本次内容过长，请分批登记。";
      case 400:
      case 422: return "请核对办理人、期限、凭证和明细数量后再提交。";
      case 429: return "操作过于频繁，请稍后重新核对。";
    }
  }
  return "暂时无法核对跟办信息，请检查网络并刷新。";
}

function requestSignal(signal: AbortSignal) {
  return typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal;
}

type Projection = Awaited<ReturnType<typeof industryApi.load>>;

function temporaryRead(error: unknown) {
  return isTemporaryApiError(error) || (error instanceof ApiError && error.status >= 500) ||
    (error instanceof DOMException && error.name === "TimeoutError");
}

function useDeadline(deadline: number, onDue: () => void) {
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout>;
    function check() {
      const delay = deadline - Date.now();
      if (delay <= 0) onDue();
      else timer = setTimeout(check, Math.min(2147483647, delay));
    }
    check();
    return () => clearTimeout(timer);
  }, [deadline, onDue]);
}

export function useIndustry(scope: BoardScope, target: IndustryTarget | null, suspended?: boolean) {
  const app = useQueryClient();
  const [client] = useState(() => new QueryClient());
  const { visible, focused } = usePageVisibility();
  const [checking, setChecking] = useState(false);
  const [resetMessage, setResetMessage] = useState("");
  const key = useMemo(() => [scope.companyId, scope.userId, target] as const, [scope.companyId, scope.userId, target]);
  // Only the detail route holds this entry through a login check. The list
  // still owns its existing mount/unmount lifecycle.
  const detailVisit = suspended !== undefined;
  const [sessionId] = useState(() => app.getQueryData<BoardBootstrapSession>(queryKeys.auth.session)?.session?.id);
  const resuming = useRef<symbol | null>(null);
  const pause = useCallback(() => {
    resuming.current = Symbol();
    setChecking(true);
    void client.cancelQueries();
  }, [client]);
  useLayoutEffect(() => {
    if (detailVisit) return onSessionRecovery(app, pause);
  }, [app, detailVisit, pause]);
  const loginReady = useCallback(() => {
    if (!detailVisit) return true;
    const login = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return !resuming.current && !isSessionRecovering(app) && loginState(login, sessionId ?? "", scope.userId) === "current";
  }, [app, detailVisit, scope.userId, sessionId]);
  const refresh = useCallback(() => {
    if (!suspended && loginReady()) void client.invalidateQueries();
  }, [client, loginReady, suspended]);
  const reset = useCallback(() => {
    setResetMessage("授权已到期或操作未获授权，已清空原表单。请核对当前分工与权限。");
    void client.resetQueries();
  }, [client]);
  const query = useQuery<Projection | null>({
    queryKey: key, gcTime: 0, retry: false, networkMode: "always", refetchOnWindowFocus: false,
    enabled: !suspended,
    queryFn: async ({ signal }) => {
      try {
        return await industryApi.load(scope, target, requestSignal(signal));
      } catch (error) {
        // A later transient outage must not revive a denied projection.
        if (!signal.aborted && !temporaryRead(error)) client.setQueryData(key, null);
        if (!signal.aborted && error instanceof ApiError && error.status === 401) {
          void app.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
        }
        throw error;
      }
    },
  }, client);
  const data = query.isError && !temporaryRead(query.error) ? undefined : query.data;
  const expiry = Math.min(
    data?.board.accessExpiresAt ? Date.parse(data.board.accessExpiresAt) : Infinity,
    data?.detail?.accessExpiresAt ? Date.parse(data.detail.accessExpiresAt) : Infinity,
  );
  useDeadline(expiry, reset);
  // Allow for small clock differences on this advisory refresh only. The
  // viewer's own deadline above is enforced immediately, without a grace period.
  const rosterExpiry = useMemo(() => nextIndustryAssignmentExpiry(data?.detail, scope.userId, query.dataUpdatedAt),
    [data?.detail, query.dataUpdatedAt, scope.userId]);
  useDeadline(rosterExpiry + 1000, refresh);

  // No public activity is emitted for a private assignment. Recheck on
  // return, and while the page is in use, including a previously empty board.
  useLayoutEffect(() => {
    if (suspended) pause();
    else if (!visible) setChecking(true);
  }, [pause, suspended, visible]);
  // Let useQuery re-enable first. Only a read started after cancellation
  // can release the held form. Never cancel that read with a second refresh.
  useEffect(() => {
    if (suspended || !visible || !checking || (detailVisit && isSessionRecovering(app))) return;
    let current = true;
    const resume = resuming.current;
    void client.invalidateQueries({}, { cancelRefetch: !resume }).then(() => {
      if (!current || resume !== resuming.current) return;
      resuming.current = null;
      setChecking(false);
    });
    return () => { current = false; };
  }, [app, checking, client, detailVisit, suspended, visible]);
  useEffect(() => {
    const timer = focused ? setInterval(() => {
      if (!client.isFetching()) refresh();
    }, 30_000) : undefined;
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [client, focused, refresh]);
  useCompanyLiveEvent(event => {
    if (event.companyId !== scope.companyId || event.type !== "activity.logged") return;
    const { entityType, action } = event.payload;
    if (entityType === "company_membership" || entityType === "issue_access_grant" ||
        entityType === "project_member" || (entityType === "quote" && action === "quote.grant")) {
      setChecking(true);
    } else if (entityType === "issue" || entityType === "project" || entityType === "quote") refresh();
  });

  return {
    app, client, key, scope, refresh, reset, suspended, loginReady,
    checking: !!suspended || checking || !visible, fetching: query.isFetching,
    recheck: () => setChecking(true), resetMessage, dismissReset: () => setResetMessage(""),
    data: expiry <= Date.now() ? undefined : data, error: query.error,
  };
}

type Session = ReturnType<typeof useIndustry>;
type Attempt = { command: IndustryCommand; key: string; confirmed?: Confirmed; checked?: boolean; settle?: () => void };
type Active = { controller: AbortController; action: IndustryCommand["action"]; write?: Attempt; interrupted?: boolean };
type Notice = { error: boolean; message: string; action?: IndustryCommand["action"] };
const lostPermission = "本次操作未获授权，已清除待核请求。请按已有凭据核对原结果。";

// Scope the command and its callback to a mounted viewer, quote and batch.
// No request, evidence or draft enters browser storage or the mutation cache.
export function useIndustryRequest(session: Session, detail: IndustryDetail, batchId: string | null) {
  const { app, client, key, scope, refresh, reset, loginReady } = session;
  const viewer = { ...scope, viewerRevision: detail.viewerRevision };
  const [account] = useState(() => bindAccount(app));
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const [waiting, setWaiting] = useState<Attempt | null>(null);
  const active = useRef<Active | null>(null);
  const checking = useRef(session.checking);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.controller.abort();
      active.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    if (!session.suspended) return;
    const request = active.current;
    if (request?.write) {
      // The server may already have committed. Keep the original key, but
      // never let this response confirm a form after a later resumption.
      request.interrupted = true;
      setWaiting({ ...request.write, checked: false });
    } else {
      // A pending key calculation, preflight or manual GET authorizes nothing.
      request?.controller.abort();
      active.current = null;
      setPending(false);
      setWaiting(current => current?.checked ? { ...current, checked: false } : current);
    }
  }, [session.suspended]);
  useLayoutEffect(() => {
    checking.current = session.checking;
    const request = active.current;
    const action = request?.action ?? waiting?.command.action ?? notice?.action;
    if (!action || (account.isCurrentScope() && industryCanAct(detail, scope.userId, batchId, action))) return;
    // Drop the command, callback and any receipt identifiers for this duty.
    // A grant for another duty must neither keep them alive nor erase its own draft.
    request?.controller.abort();
    active.current = null;
    setPending(false);
    setWaiting(null);
    setNotice(request || waiting ? { error: true, message: lostPermission } : null);
  }, [session.checking, detail, scope.userId, batchId, account, waiting, notice]);
  useEffect(() => {
    if (!pending && !waiting) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending, waiting]);

  function state(command: IndustryCommand, replay: boolean) {
    if (!account.isCurrentScope()) return "denied";
    const ready = loginReady() && account.isCurrentAccount() && !document.hidden && !checking.current &&
      client.getQueryState(key)?.status === "success";
    return industryRequestState(viewer, batchId, command, client.getQueryData<Projection | null>(key), ready, replay);
  }

  function denied(unconfirmed = true) {
    setWaiting(null);
    setNotice({ error: true, message: unconfirmed ? lostPermission : "本次操作未获授权，请核对单据和分工。" });
    session.recheck();
  }

  async function send(attempt: Attempt, replay: boolean): Promise<IndustryResult | null> {
    if (!mounted.current || active.current || checking.current || !loginReady() ||
        (replay ? waiting !== attempt || !attempt.checked || !attempt.key : !!waiting)) return null;
    const { command } = attempt;
    const controller = new AbortController();
    const request: Active = { controller, action: command.action };
    active.current = request;
    setPending(true);
    setNotice(null);
    try {
      if (!replay) {
        try {
          attempt.key = await industryRequestKey(viewer, command);
        } catch {
          if (controller.signal.aborted) return null;
          setNotice({ error: true, message: "无法生成请求编号，未提交。请稍后重试。" });
          return null;
        }
      }
      if (controller.signal.aborted) return null;
      const before = state(command, replay);
      if (before === "denied") {
        denied(replay);
        return null;
      }
      if (before !== "ready") {
        if (replay) setWaiting({ ...attempt, checked: false });
        setNotice({ error: true, message: before === "stale" ? "当前版本已变化，请刷新后核对。" : "暂时无法核对权限，本次未发送。" });
        refresh();
        return null;
      }
      const write = command.action !== "preflight" && command.action !== "preflightRetry";
      if (write && !replay) {
        const guard = guardIndustryWrite(app, viewer, command, attempt.key);
        attempt.key = guard.key;
        attempt.settle = guard.settle;
        if (guard.repeated) {
          setWaiting({ ...attempt, checked: false });
          setNotice({ error: true, message: "相同操作已有待核请求，已保留原编号，本次未发送。" });
          return null;
        }
      }
      let result: IndustryResult;
      try {
        if (write) request.write = attempt;
        result = await industryApi.command(viewer, command, attempt.key, requestSignal(controller.signal));
      } catch (error) {
        if (controller.signal.aborted) return null;
        const status = error instanceof ApiError ? error.status : 0;
        const temporary = isTemporaryApiError(error);
        const uncertain = uncertainWrite(status, temporary);
        // A rejection on a replay does not settle the earlier POST.
        if (!replay && !uncertain) attempt.settle?.();
        if (!temporary && status === 401) {
          setWaiting(null);
          void app.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
          reset();
          return null;
        }
        if ((!temporary && (status === 403 || status === 404)) || state(command, true) === "denied") {
          denied(replay || (write && uncertain));
          return null;
        }
        if (write && uncertain) {
          setWaiting({ ...attempt, checked: false });
          setNotice({ error: true, message: industryError(error) });
        } else {
          setWaiting(null);
          setNotice({ error: true, message: industryError(error) + (replay ? "原结果仍需按凭据核对。" : "") });
        }
        if (!temporary && status === 412) session.recheck();
        else if (!temporary && status === 409) refresh();
        return null;
      }
      if (controller.signal.aborted || request.interrupted) return null;
      const after = state(command, "receipt" in result);
      if (after === "denied") {
        denied(write);
        return null;
      }
      if (after !== "ready") {
        if ("receipt" in result) setWaiting({ ...attempt, checked: false });
        setNotice({ error: true, message: "权限或版本仍待核对，请刷新记录。" });
        refresh();
        return null;
      }
      setWaiting(null);
      if ("receipt" in result) {
        attempt.settle?.();
        const { replayed, version, id, batchId } = result.receipt;
        setNotice({ error: false, action: command.action,
          message: `${replayed ? "已核对原回执" : "已保存内部记录"} · 批次 ${batchId} · 版本 ${version} · 回执 ${id}` });
        refresh();
      }
      attempt.confirmed?.(result);
      return result;
    } finally {
      if (active.current?.controller === controller) {
        active.current = null;
        setPending(false);
      }
    }
  }

  const run: IndustryProps["run"] = async (input, confirmed) => {
    const result = industryCommandSchema.safeParse(input);
    if (!result.success) {
      setNotice({ error: true, message: "请核对必填字段、版本、数量和凭证格式。" });
      return null;
    }
    return send({ command: result.data, key: "", confirmed }, false);
  };
  return {
    run, notice, waiting, pending,
    retry: () => { if (waiting) void send(waiting, true); },
    async check() {
      if (!waiting || active.current || checking.current || !mounted.current || !loginReady()) return;
      const controller = new AbortController();
      active.current = { controller, action: waiting.command.action };
      setPending(true);
      setNotice(null);
      try {
        await client.refetchQueries({ queryKey: key, exact: true });
        if (controller.signal.aborted) return;
        const status = state(waiting.command, true);
        if (status === "denied") return denied();
        setWaiting(current => current === waiting ? { ...current, checked: status === "ready" } : current);
        if (status !== "ready") setNotice({ error: true, message: "刷新未完成，已保留原请求，请稍后核对。" });
      } finally {
        if (active.current?.controller === controller) {
          active.current = null;
          setPending(false);
        }
      }
    },
    abandon() {
      if (!waiting?.checked || active.current || checking.current || !loginReady()) return;
      setWaiting(null);
      setNotice({ error: false, message: "已停止重试，原操作不会被撤销。请按已有记录继续核对。" });
    },
    dismiss: () => setNotice(null),
  };
}
