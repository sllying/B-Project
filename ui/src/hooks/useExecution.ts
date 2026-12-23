import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BoardBootstrapSession, ExecutionBoard, ExecutionCard, ExecutionCommand } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { executionApi } from "@/api/execution";
import { isTemporaryApiError } from "@/api/response";
import { uncertainWrite } from "@/components/coordination/BoardAttempts";
import {
  expired, scheduleExecutionDeadline, type ExecutionAttempt, type ExecutionRequests, type ExecutionTarget, type ExecutionView,
} from "@/components/execution/ExecutionRequests";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { bindAccount } from "@/lib/account-scope";
import { isSessionRecovering } from "@/lib/live-query-recovery";
import { usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";
import { useResilientFetch } from "./useResilientFetch";

interface Controls {
  pending: boolean;
  run: (command: ExecutionCommand) => Promise<boolean>;
  refresh: () => void;
}

export interface ExecutionActionProps extends Controls { card: ExecutionCard }
export interface ExecutionBoardProps extends Controls { board: ExecutionBoard }
export interface ExecutionSessionScope {
  companyId: string;
  userId: string;
  sessionId: string;
  requests: ExecutionRequests;
}

type Notice = { error: boolean; message: string; receiptId?: string };

function failure(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401: return "登录身份已变化，请重新登录。";
      case 403:
      case 404: return "当前记录不可用，请核对公司、成员和任务权限。";
      case 409:
      case 412: return "权限、版本或办理状态已变化，请核对最新记录后再决定。";
      case 400:
      case 422: return "操作未通过校验，请核对授权期限、额度和当前可办事项。";
      case 429: return "请求过于频繁，请稍后核对。";
    }
  }
  return "暂时无法核对当前记录，请稍后刷新。人工交接仍可继续。";
}

function bounded(signal: AbortSignal) {
  return typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal;
}

function useExpiry(view: ExecutionView | undefined, due: () => void) {
  useEffect(() => {
    if (!view) return;
    const now = Date.now();
    let deadline = view.accessExpiresAt ? Date.parse(view.accessExpiresAt) : Infinity;
    function consider(value?: string | null) {
      if (value && Date.parse(value) > now) deadline = Math.min(deadline, Date.parse(value));
    }
    if ("issueId" in view) {
      consider(view.preview?.expiresAt);
      consider(view.effect?.expiresAt);
      consider(view.effect?.preview.expiresAt);
      consider(view.effect?.reconcileBy);
    } else {
      consider(view.subscription?.validFrom);
      consider(view.subscription?.expiresAt);
      for (const batch of view.wallet?.batches ?? []) {
        consider(batch.validFrom);
        consider(batch.expiresAt);
      }
    }
    return scheduleExecutionDeadline(deadline, due);
  }, [view, due]);
}

// Reads live only in this mounted panel. No private projection, preview,
// request body or receipt is published to the application query cache.
export function useExecution(scope: ExecutionSessionScope, target: ExecutionTarget | undefined, disabled: boolean) {
  const { companyId, userId, sessionId, requests } = scope;
  const issueId = target?.issueId ?? null;
  const app = useQueryClient();
  const { visible, focused } = usePageVisibility();
  const [account] = useState(() => bindAccount(app));
  const [checking, setChecking] = useState(true);
  const [denial, setDenial] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const active = useRef<AbortController | null>(null);
  const latest = useRef<ExecutionView | undefined>(undefined);
  const missing = useRef<{ key: string; lookupAt: number } | null>(null);

  function currentSession() {
    const state = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return !isSessionRecovering(app) && account.isCurrentAccount() && state?.status === "success" && !state.isInvalidated
      && state.data?.session?.id === sessionId && state.data?.user.id === userId;
  }

  function checkReadAccess() {
    // The reconnect listener can run before React detaches this panel.
    // Cancellation must not look like a denial and discard pending receipts.
    if (isSessionRecovering(app)) throw new DOMException("Checking session", "AbortError");
    if (!currentSession()) throw new ApiError("登录身份已变化", 401, null);
  }

  const query = useResilientFetch<ExecutionView>({
    key: [companyId, userId, target, !!denial],
    enabled: visible && !denial,
    keepDataOnError: false,
    retry: () => false,
    refetchInterval: focused ? 30_000 : false,
    fetcher: async signal => {
      checkReadAccess();
      const result = target
        ? await executionApi.card({ companyId, userId, viewerRevision: target.viewerRevision }, target.issueId, bounded(signal))
        : await executionApi.board({ companyId, userId }, bounded(signal));
      checkReadAccess();
      return result;
    },
    onSuccess: data => {
      requests.refreshAccess(data);
      const lookup = missing.current;
      missing.current = null;
      if (lookup) {
        const request = requests.list(data).find(item => item.key === lookup.key);
        if (request) requests.checked(request, data, lookup.lookupAt);
      }
      setChecking(false);
    },
  });
  const { refetch } = query;
  const refresh = useCallback(() => {
    setChecking(true);
    if (denial) setDenial(null);
    else if (visible) refetch();
  }, [visible, denial, refetch]);
  const view = query.data && !expired(query.data.accessExpiresAt) ? query.data : undefined;
  useExpiry(query.data, refresh);
  useLayoutEffect(() => {
    if (!visible) setChecking(true);
  }, [visible]);
  useEffect(() => {
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [refresh]);
  useCompanyLiveEvent(event => {
    if (event.companyId !== companyId || event.type !== "activity.logged") return;
    const { entityType, entityId } = event.payload;
    if (entityType === "company_membership" || entityType === "issue_access_grant" || entityType === "project_member"
      || (entityType === "quote" && event.payload.action === "quote.grant")
      || (entityType === "issue" && issueId && issueId === entityId)) {
      refresh();
    }
  });

  const mismatch = view && "issueId" in view && view.expectedVersion !== target?.expectedVersion;
  const hidden = !view || !visible || checking || query.status !== "success" || query.isPaused || !!mismatch;
  const blocked = hidden || disabled || sending || query.isFetching;
  useLayoutEffect(() => {
    const previous = latest.current;
    latest.current = view;
    if (!view || previous?.viewerRevision !== view.viewerRevision
      || ("canManage" in view && previous && "canManage" in previous && view.canManage !== previous.canManage)) {
      setNotice(null);
    }
    if (query.error instanceof ApiError && [401, 403, 404, 412].includes(query.error.status)) {
      requests.revoke(issueId);
      if (query.error.status === 401 || query.error.status === 412) {
        void app.refetchQueries({ queryKey: queryKeys.auth.session, exact: true });
      }
    }
  }, [app, view, query.error, requests, issueId]);
  useLayoutEffect(() => () => {
    latest.current = undefined;
    active.current?.abort();
  }, []);

  function ready() {
    return !!view && !blocked && !active.current && latest.current === view && currentSession()
      && !expired(view.accessExpiresAt);
  }

  // Only a human action can enter the write branch. A pending attempt
  // always uses its original, schema-normalized body and key on /receipt.
  async function submit(action: { command: ExecutionCommand } | { lookup: ExecutionAttempt }): Promise<boolean> {
    if (!view || !ready()) return false;
    const command = "command" in action;
    const request = command ? requests.begin(view, action.command) : action.lookup;
    if (!request || !requests.has(view, request)) {
      const conflict = command && requests.conflict(view, action.command);
      setNotice({ error: true, message: conflict
        ? `本次未提交。请核对原操作（编号 ${conflict.key}），请勿重复提交。`
        : "当前范围、版本或授权已变化，请刷新后核对。" });
      return false;
    }
    const lookupAt = Date.now();
    if (!command && request.state === "checked") request.state = "waiting";
    const controller = new AbortController();
    active.current = controller;
    setSending(true);
    setNotice(null);
    const current = () => !controller.signal.aborted && currentSession() && latest.current
      && requests.has(latest.current, request);
    try {
      const receipt = command
        ? await executionApi.command(request, bounded(controller.signal))
        : await executionApi.receipt(request, bounded(controller.signal));
      if (!current()) return false;
      requests.settle(request);
      setNotice({
        error: false, receiptId: receipt.id,
        message: !command || ("replayed" in receipt && receipt.replayed) ? "已核对原操作回执。" : "操作已记录，请核对最新状态。",
      });
      refresh();
      return true;
    } catch (error) {
      if (!current()) return false;
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 401 || status === 403 || (command && status === 404)) {
        // A different budget scope or card action can lose access on its
        // own. The next authorized snapshot prunes any other revoked keys.
        if (status === 404) requests.settle(request);
        else requests.revoke(issueId);
        setDenial(failure(error));
        if (status === 401) void app.refetchQueries({ queryKey: queryKeys.auth.session, exact: true });
      } else if (!command || uncertainWrite(status, isTemporaryApiError(error))) {
        // refetch supersedes any read started before the receipt response.
        // Neither the missing row nor a failed refresh proves non-execution.
        if (!command && status === 404) missing.current = { key: request.key, lookupAt };
        setNotice({ error: true, message: !command && status === 404
          ? "暂未查到原回执，操作仍可能已提交。请核对最新状态，勿重复发起。"
          : "尚未确认原操作的结果，请稍后核对回执。" });
        if (status === 404 || status === 409 || status === 412) refresh();
      } else {
        requests.settle(request);
        setNotice({ error: true, message: failure(error) });
        if (status === 409 || status === 412 || status === 422) refresh();
      }
      return false;
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted) setSending(false);
      }
    }
  }

  function stop(request: ExecutionAttempt) {
    if (!view || !ready() || !requests.stop(request, view)) return;
    setNotice({ error: false, message: "已停止等待，结果仍未确认。本页保留原编号和参数供核对，未取消或重发操作。" });
  }

  const controls: Controls = { pending: blocked, run: command => submit({ command }), refresh };
  return {
    controls, view, hidden, notice, sending, waiting: view ? requests.list(view) : [], checking: query.isFetching,
    check: (lookup: ExecutionAttempt) => submit({ lookup }), canCheck: !blocked,
    stop, canStop: (request: ExecutionAttempt) => !!view && !blocked && requests.canStop(request, view),
    error: denial ?? (query.error ? failure(query.error)
      : query.isPaused ? "连接中断，恢复后会重新核对权限。"
      : mismatch ? "任务版本已变化，请刷新协作工作台后重新核对。" : null),
  };
}
