import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { deviceCommandSchema, type BoardBootstrapSession, type CoordinationBoard, type DeviceBoard, type DeviceCommand } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { devicesApi } from "@/api/devices";
import { isTemporaryApiError } from "@/api/response";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import {
  authorizedAttempts, canStopWaiting, canSubmit, deviceActionNames, deviceFailure, eligibleCard,
  lookupEvidence, pendingActions, trackAttempt, type DeviceCard, type TrackedAttempt,
} from "@/components/devices/actions";
import { boardAccessDenied, useDeviceSession } from "@/components/devices/DeviceSession";
import type { PairingReview } from "@/components/devices/pairing";
import { expired, scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { bindAccount } from "@/lib/account-scope";
import { useConnectivity, useConnectivityStore } from "@/lib/connectivity";
import { getPageVisibility, usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { useResilientFetch } from "./useResilientFetch";

type Notice = { error: boolean; message: string };

function failure(status: number) {
  switch (status) {
    case 401: return "登录会话已变化，请重新登录。";
    case 403: return "当前无权访问设备操作，请核对公司成员和任务权限。";
    case 404: return "当前设备记录不可见，请刷新工作台并核对公司和任务。";
    case 412: return "身份、授权或作业版本已变化。请先核对原回执和最新状态。";
    case 409: return "设备、登记包或任务状态已变化。请先核对原回执及当前绑定。";
    case 400:
    case 422: return "操作未通过校验，请核对登记包、授权及任务版本。";
    case 429: return "操作过于频繁，请稍后核对。";
    default: return "暂时无法核对设备，请检查连接后刷新。其他工作仍可继续。";
  }
}

function bounded(signal: AbortSignal) {
  return typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal;
}

type Review = PairingReview & { issueId: string; cardVersion: number };

function currentPairing(review: Review, board: DeviceBoard) {
  const { packet } = review;
  return board.enabled && packet.expiresAt > Date.now() && board.bindings.some(b =>
    b.mine && b.id === packet.bindingId && b.generation === packet.generation && b.status === "pending"
    && b.issueId === review.issueId && b.cardVersion === review.cardVersion
    && b.deviceFingerprint === packet.deviceFingerprint && Date.parse(b.expiresAt) === packet.expiresAt);
}

export function useDevices(viewer: CoordinationBoard, detail: DeviceCard | null, open: boolean, disabled: boolean) {
  const { companyId, userId, viewerRevision } = viewer;
  const session = useDeviceSession()!;
  const { sessionId, attempts, update, recheck } = session;
  const app = useQueryClient();
  const [account] = useState(() => bindAccount(app));
  const { visible, focused } = usePageVisibility();
  const online = useConnectivity().status === "online";
  const store = useConnectivityStore();
  const [epoch, setEpoch] = useState(0);
  const refresh = useCallback(() => setEpoch(value => value + 1), []);
  const [denial, setDenial] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [sending, setSending] = useState(false);
  const [poll, setPoll] = useState(false);
  const active = useRef<AbortController | null>(null);
  const latest = useRef<DeviceBoard | undefined>(undefined);
  const access = useRef(viewer);
  const card = eligibleCard(viewer, detail) ? detail : null;

  const sessionStatus = useCallback(() => {
    const state = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return account.isCurrentAccount() ? loginState(state, sessionId, userId) : "lost";
  }, [account, app, sessionId, userId]);

  useLayoutEffect(() => watchReceiptLogin(app, removed => {
    const lost = removed || sessionStatus() === "lost";
    if (lost) update(items => items.length ? [] : items);
    const state = app.getQueryState(queryKeys.auth.session);
    if (lost || state?.error || state?.fetchFailureReason) setReview(null);
    latest.current = undefined;
    active.current?.abort();
    active.current = null;
    setSending(false);
    refresh();
  }), [app, refresh, sessionStatus, update]);

  const identity = sessionStatus();
  const enabled = open && visible && online && identity === "current" && !denial && !!sessionId && !expired(viewer.accessExpiresAt);
  const recheckAccess = useCallback(async (status: number) => {
    setReview(null);
    if (status === 401 || status === 412) await app.refetchQueries({ queryKey: queryKeys.auth.session, exact: true });
    if (sessionStatus() === "current") recheck.current?.();
  }, [app, recheck, sessionStatus]);
  const deny = useCallback((status: number) => {
    latest.current = undefined;
    setNotice(null);
    setDenial(failure(status));
    void recheckAccess(status);
  }, [recheckAccess]);

  // A fresh epoch drops a previous snapshot before a foreground/permission
  // check. Background reads never share the application or HTTP caches.
  const query = useResilientFetch<DeviceBoard>({
    key: [companyId, userId, viewerRevision, epoch, enabled],
    enabled: enabled && !sending, keepDataOnError: false, retry: () => false,
    refetchInterval: focused && !disabled && poll ? 15_000 : false,
    fetcher: async signal => {
      if (sessionStatus() !== "current") throw new Error("正在核对登录身份");
      const data = await devicesApi.board({ companyId, userId, viewerRevision }, bounded(signal));
      if (sessionStatus() !== "current") throw new Error("正在核对登录身份");
      return data;
    },
    onSuccess: board => {
      setPoll(board.enabled);
      setReview(previous => previous && currentPairing(previous, board) ? previous : null);
    },
  });
  const board = enabled && query.status === "success" && !query.isPaused && query.data
    && !expired(query.data.accessExpiresAt) ? query.data : undefined;
  useLayoutEffect(() => {
    latest.current = board;
  }, [board]);
  useLayoutEffect(() => {
    access.current = viewer;
    if (review && !viewer.cards.some(c => c.issueId === review.issueId && c.version === review.cardVersion
      && !c.managementOnly && c.executorUserId === viewer.userId && c.actions.includes("submit"))) setReview(null);
  }, [viewer, review]);
  useLayoutEffect(() => () => {
    latest.current = undefined;
    active.current?.abort();
  }, []);
  const { refetch } = query;
  useEffect(() => {
    if (!enabled || disabled || sending || !poll) return;
    window.addEventListener("focus", refetch);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.removeEventListener("focus", refetch);
      window.removeEventListener("pageshow", refresh);
    };
  }, [enabled, disabled, sending, poll, refresh, refetch]);
  useEffect(() => {
    const expires = query.data?.accessExpiresAt;
    if (enabled && expires && query.status === "success") {
      return scheduleExecutionDeadline(Date.parse(expires), refresh);
    }
  }, [enabled, query.data, query.status, refresh]);
  useEffect(() => {
    if (review) return scheduleExecutionDeadline(review.packet.expiresAt, () => setReview(null));
  }, [review]);
  useLayoutEffect(() => {
    if (boardAccessDenied(query.error)) deny(query.error.status);
  }, [deny, query.error]);

  const blocked = !board || disabled || sending || query.isFetching;
  const waiting = useMemo(() => identity === "current" ? authorizedAttempts(attempts, viewer) : [],
    [attempts, viewer, identity]);
  const conflicts = useMemo(() => pendingActions(waiting, board?.jobs ?? []), [waiting, board?.jobs]);
  function onlineNow() {
    return store.getSnapshot().status === "online" && getPageVisibility().visible;
  }

  async function submit(action: { command: DeviceCommand } | { lookup: TrackedAttempt } | { stop: TrackedAttempt }) {
    if (blocked || !board || latest.current !== board || active.current || sessionStatus() !== "current"
      || !onlineNow() || expired(board.accessExpiresAt) || expired(viewer.accessExpiresAt)) return;
    let attempt: TrackedAttempt;
    const write = "command" in action;
    const stop = "stop" in action;
    if (write) {
      const { data } = deviceCommandSchema.safeParse(action.command);
      if (!data || !canSubmit(board, eligibleCard(viewer, card) ? card : null, data) || conflicts(data)) {
        setNotice({ error: true, message: "未提交。请先核对待确认回执、任务版本和授权时限。" });
        return;
      }
      attempt = trackAttempt({ companyId, userId, viewerRevision, input: data, key: createUuid() }, board);
      // The device projection may expire just because a lease ends. Only
      // the viewer and task deadlines limit retention of the lookup itself.
      attempt.until = viewer.accessExpiresAt ? Date.parse(viewer.accessExpiresAt) : Infinity;
      if (data.action !== "revoke" && card) {
        attempt.until = Math.min(attempt.until, Date.parse(card.finalDeadlineAt),
          card.accessExpiresAt ? Date.parse(card.accessExpiresAt) : Infinity);
      }
      update(items => [...items, attempt]);
    } else {
      attempt = stop ? action.stop : action.lookup;
      if (!waiting.includes(attempt) || (attempt.until ?? Infinity) <= Date.now()
        || (stop && !canStopWaiting(attempt, board))) return;
    }
    // A lookup begun before retirement cannot become proof just because
    // a later poll or the browser clock crosses the deadline.
    const evidence = !write && !stop && !attempt.stopped ? lookupEvidence(attempt, board) : undefined;
    const controller = new AbortController();
    active.current = controller;
    setSending(true);
    setNotice(null);
    const current = () => !controller.signal.aborted && latest.current === board && onlineNow() && sessionStatus() === "current"
      && !expired(board.accessExpiresAt) && !expired(access.current.accessExpiresAt)
      && authorizedAttempts([attempt], access.current).length === 1;
    const settle = () => update(items => items.filter(item => item !== attempt));
    const replace = (next: TrackedAttempt) => update(items => items.map(item => item === attempt ? next : item));
    try {
      const signal = bounded(controller.signal);
      if (stop) {
        // Verify the exact newer job version or retired grant again after
        // the human checks the original device.
        const fresh = await devicesApi.board(attempt, signal);
        if (!current()) return;
        if (!canStopWaiting(attempt, fresh)) {
          replace({ ...attempt, missing: undefined });
          setNotice({ error: true, message: "原授权或作业状态无法核实。请核对原机和最新状态，再查原回执。" });
          return;
        }
        replace({ ...attempt, stopped: true });
        setNotice({ error: false, message: "已停止等待，原操作结果仍未确认。本页保留原编号和参数，未取消或重发操作。" });
        return;
      }
      const result = await (write ? devicesApi.command(attempt, signal) : devicesApi.receipt(attempt, signal));
      if (!current()) return;
      settle();
      if (result.review && attempt.input.action === "pair") {
        setReview({ ...result.review, issueId: attempt.input.issueId, cardVersion: attempt.input.expectedVersion });
      }
      setNotice({ error: false, message: `${deviceActionNames[attempt.input.action]} · ${!write || result.receipt.replayed
        ? "已核对原回执" : "操作已记录"} · 回执 ${result.receipt.id.slice(0, 8)}` });
    } catch (error) {
      if (controller.signal.aborted) return;
      const status = error instanceof ApiError ? error.status : 0;
      const reason = deviceFailure(write ? "write" : stop ? "board" : "lookup", status, isTemporaryApiError(error));
      // Admission commits before the server projects its response. Even an
      // access failure can leave a command waiting for its original receipt.
      if (reason === "access") {
        if (!attempt.stopped) replace({ ...attempt, missing: undefined });
        deny(status);
        return;
      }
      // Both a 412 and a 503 can follow a committed job change. Neither
      // proves the outcome. Permit checking the jobVersion precondition
      // against a newer projection, even if the lease expired in flight.
      if (write && "jobId" in attempt.input && (reason === "precondition" || status === 503)) {
        replace({ ...attempt, jobPrecondition: true });
      }
      if (reason === "precondition") {
        if (current()) setNotice({ error: true, message: failure(status) });
        void recheckAccess(status);
        return;
      }
      // A 404 may hide a lost task grant even when the device list is readable.
      if (status === 404) void recheckAccess(status);
      if (!current()) return;
      if (stop || reason === "rejected") {
        if (stop) replace({ ...attempt, missing: undefined });
        else settle();
        setNotice({ error: true, message: failure(status) });
      } else {
        if (!write && !attempt.stopped) replace({ ...attempt, missing: reason === "missing" ? evidence : undefined });
        setNotice({ error: true, message: status === 404
          ? "原操作不可见或回执尚未到达。可能已提交，请稍后核对，勿重复发起。"
          : [400, 409, 422, 429].includes(status) ? failure(status)
          : "尚未确认操作结果。请用原编号核对回执，系统不会自动重发。" });
      }
    } finally {
      if (!controller.signal.aborted) {
        latest.current = undefined;
        active.current = null;
        setSending(false);
        refresh();
      }
    }
  }

  return {
    board, card, notice, waiting, sending, blocked, conflicts,
    refresh: () => {
      if (active.current) return;
      if (sessionStatus() !== "current") void app.refetchQueries({ queryKey: queryKeys.auth.session, exact: true });
      setDenial(null);
      refresh();
    },
    review: review && board && currentPairing(review, board) ? review : null,
    dismissReview: () => setReview(null),
    run: (command: DeviceCommand) => submit({ command }),
    lookup: (lookup: TrackedAttempt) => submit({ lookup }),
    canStop: (item: TrackedAttempt) => !!board && canStopWaiting(item, board),
    stop: (stop: TrackedAttempt) => submit({ stop }),
    error: denial ?? (!online || query.isPaused ? "连接中断，恢复后会重新核对设备状态。"
      : identity === "lost" ? failure(401)
      : query.error ? failure(query.error instanceof ApiError ? query.error.status : 0) : null),
  };
}
