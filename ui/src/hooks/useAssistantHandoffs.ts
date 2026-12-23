import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  assistantHandoffCommandSchema, type AssistantHandoffBoard, type AssistantHandoffCommand, type AssistantHandoffItem,
  type BoardBootstrapSession,
} from "@paperclipai/shared";
import { assistantHandoffsApi, type HandoffRequest } from "@/api/assistantHandoffs";
import { ApiError } from "@/api/client";
import { isTemporaryApiError } from "@/api/response";
import { useAssistantSession } from "@/components/assistant-handoffs/AssistantSession";
import { originalImport, savePackage } from "@/components/assistant-handoffs/files";
import {
  accessible, actionLabels, afterBoardError, allows, attemptFailure, conflicts, currentAttempts, eligible, isBoardDenial, isWaiting,
  loginState, reviewAttempt, withoutImportText, type Attempt, type Detail, type Viewer,
} from "@/components/assistant-handoffs/policy";
import { watchReceiptLogin } from "@/components/coordination/receiptLogin";
import { expired, scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { bindAccount } from "@/lib/account-scope";
import { useConnectivity, useConnectivityStore } from "@/lib/connectivity";
import { getPageVisibility, usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { useResilientFetch } from "./useResilientFetch";

function failure(status: number) {
  switch (status) {
    case 401: return "登录会话已变化，请重新登录。";
    case 403:
    case 404:
    case 412: return "无法核实当前权限和版本，请刷新工作台并核对所选任务。";
    case 409: return "任务状态已变化或已有相同的未决任务包。请核对记录，可先撤回旧包或等待到期。";
    case 400:
    case 413:
    case 422: return "交接内容未通过校验，请核对文件格式、任务包和版本。";
    default: return "暂时无法核对交接状态，请检查连接后刷新。其他工作仍可继续。";
  }
}

function bounded(signal: AbortSignal) {
  return typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal;
}

function until(value: string | null | undefined) {
  return value ? Date.parse(value) : Infinity;
}

const inspectionFailure = { error: true, message: "无法核实当前任务包。请刷新工作台，重新核对权限、版本和有效期。" };

export function useAssistantHandoffs(viewer: Viewer, detail: Detail | null, open: boolean, disabled: boolean) {
  const { companyId, userId, viewerRevision } = viewer;
  const { attempts, update, sessionId, recheck, checkedRevision } = useAssistantSession()!;
  const app = useQueryClient();
  const [account] = useState(() => bindAccount(app));
  const { visible, focused } = usePageVisibility();
  const [suspended, setSuspended] = useState(false);
  const store = useConnectivityStore();
  const online = useConnectivity().status === "online";
  // Pair the review with a new read. No snapshot from before the receipt
  // lookup or the user's declaration of a lost file can authorize stopping.
  const [{ epoch, reviewKey }, setRead] = useState<{ epoch: number; reviewKey?: string }>({ epoch: 0 });
  const reload = useCallback((key?: string) => setRead(prev => ({ epoch: prev.epoch + 1, reviewKey: key })), []);
  const refresh = useCallback(() => reload(), [reload]);
  const [notice, setNotice] = useState<{ error: boolean; message: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [poll, setPoll] = useState(true);
  const active = useRef<AbortController | null>(null);
  const card = eligible(viewer, detail) ? detail : null;

  const currentSession = useCallback(() => {
    const state = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return account.isCurrentAccount() && loginState(state, sessionId, userId) === "current";
  }, [account, app, sessionId, userId]);

  const recheckAccess = useCallback(async (scope: "login" | "membership") => {
    // The login can survive a membership change. Only the coordination
    // board can supply the new revision when a live event was missed.
    if (scope === "membership") checkedRevision.current = viewerRevision;
    await app.refetchQueries({ queryKey: queryKeys.auth.session, exact: true }, { cancelRefetch: false });
    // On a failed read the page detaches the board. Its next mount will
    // fetch a new projection after the login is verified.
    if (scope === "membership" && currentSession()) recheck.current?.();
  }, [app, checkedRevision, currentSession, recheck, viewerRevision]);

  const boardFailed = useCallback((error: unknown) => {
    if (!(error instanceof ApiError) || !isBoardDenial(error.status)) return;
    const { status } = error;
    update(items => afterBoardError(items, status));
    // Both checks can reload the panel. Bound automatic rechecks until a
    // board succeeds, the revision changes, or the user explicitly retries.
    setPoll(false);
    if (checkedRevision.current !== viewerRevision) void recheckAccess("membership");
  }, [checkedRevision, update, recheckAccess, viewerRevision]);

  const verified = currentSession();
  const enabled = open && visible && !suspended && online && verified && !expired(viewer.accessExpiresAt);

  // A fast session refresh may start and finish in the same React batch.
  // Invalidate outstanding reads and writes even when the login id survives.
  useLayoutEffect(() => {
    return watchReceiptLogin(app, removed => {
      const state = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
      if (removed || !account.isCurrentAccount() || loginState(state, sessionId, userId) === "lost") {
        update(items => items.length ? [] : items);
      }
      active.current?.abort();
      active.current = null;
      setSending(false);
      refresh();
    });
  }, [account, app, refresh, sessionId, update, userId]);

  useLayoutEffect(() => {
    const leave = () => flushSync(() => setSuspended(true));
    const resume = () => { setSuspended(false); refresh(); };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", resume);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", resume);
    };
  }, [refresh]);

  async function load(signal: AbortSignal) {
    if (!currentSession()) throw new Error("正在核对登录身份");
    const fresh = await assistantHandoffsApi.board({ companyId, userId, viewerRevision }, bounded(signal));
    if (!currentSession()) throw new Error("正在核对登录身份");
    if (fresh.canManage !== viewer.roles.includes("owner")) throw new ApiError("授权已变化", 412, null);
    return fresh;
  }

  const query = useResilientFetch<AssistantHandoffBoard>({
    key: [companyId, userId, viewerRevision, enabled, card?.issueId, card?.version, epoch],
    enabled, keepDataOnError: false, retry: () => false,
    refetchInterval: focused && !sending && poll ? 15_000 : false, fetcher: load,
    onSuccess: () => setPoll(true),
  });
  const board = enabled && query.status === "success" && !query.isPaused && query.data
    && !expired(query.data.accessExpiresAt) ? query.data : undefined;
  const hidden = enabled && query.status === "error" && query.error instanceof ApiError && query.error.status === 404;
  const busy = disabled || sending || query.isFetching || query.isPaused;
  const latest = useRef({ board, viewer, card, hidden, busy });
  useLayoutEffect(() => {
    latest.current = { board, viewer, card, hidden, busy };
    return () => { latest.current = { ...latest.current, board: undefined, hidden: false, busy: true }; };
  }, [board, viewer, card, hidden, busy]);
  useLayoutEffect(() => {
    if (!board) return;
    update(items => {
      const current = currentAttempts(items, viewer, board);
      return current.length === items.length && current.every((item, i) => item === items[i]) ? items : current;
    });
  }, [board, viewer, update]);
  useLayoutEffect(() => {
    // Keep only the generic inspection warning across an access recheck.
    const rechecking = checkedRevision.current === viewerRevision;
    setNotice(previous => rechecking && previous === inspectionFailure ? previous : null);
    setSending(false);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [checkedRevision, enabled, viewerRevision, card?.issueId, card?.version]);

  const { refetch } = query;
  useEffect(() => {
    if (!enabled || sending || !poll) return;
    window.addEventListener("focus", refetch);
    return () => window.removeEventListener("focus", refetch);
  }, [enabled, sending, poll, refetch]);
  const deadline = Math.min(until(query.data?.accessExpiresAt), until(card?.accessExpiresAt), until(card?.finalDeadlineAt));
  useEffect(() => {
    if (enabled && query.data) return scheduleExecutionDeadline(deadline, refresh);
  }, [enabled, query.data, deadline, refresh]);
  useLayoutEffect(() => {
    if (board) checkedRevision.current = null;
    boardFailed(query.error);
  }, [board, checkedRevision, query.error, boardFailed]);

  const current: Attempt[] = useMemo(() => verified ? currentAttempts(attempts, viewer, board) : [],
    [attempts, viewer, board, verified]);
  const waiting = current.filter(attempt => !attempt.issued);
  const review = reviewAttempt(waiting, viewer, board, reviewKey);
  const hiddenWithdrawals = hidden ? waiting.filter(item => item.input.action === "revoke" && isWaiting(item)) : [];
  const issued = new Map<string, Attempt>();
  for (const attempt of current) if (attempt.issued) issued.set(attempt.issued.id, attempt);
  const blocked = !board || busy;
  const onlineNow = () => currentSession() && store.getSnapshot().status === "online" && getPageVisibility().visible;

  function lostFile(attempt: Attempt) {
    if (blocked || active.current || latest.current.board !== board || !onlineNow()
      || attempt.input.action !== "import"
      || reviewAttempt(waiting, latest.current.viewer, board, attempt.key)?.attempt !== attempt) return;
    setNotice({ error: true, message: "没有原文件，无法查询该次导入回执。请核对最新版本，原操作仍可能已提交。" });
    reload(attempt.key);
  }

  function stop(attempt: Attempt) {
    const now = latest.current;
    if (busy || now.busy || active.current || now.board !== board || !onlineNow()) return;
    if (board) {
      if (reviewAttempt(waiting, now.viewer, board, reviewKey)?.attempt !== attempt) return;
    } else if (!now.hidden || !hiddenWithdrawals.includes(attempt) || !currentAttempts([attempt], now.viewer).length) return;
    update(items => items.map(item => item === attempt ? { ...item, stopped: true } : item));
    setNotice({ error: false, message: "已停止等待，原操作结果仍未确认。未取消或重发。"
      + (attempt.input.action === "import" ? "找回原件后可在授权有效期内用原件核对回执。" : "权限有效时仍可在本页核对原回执。") });
  }

  // A file chooser may have been open while the task changed. Check online
  // before reading any bytes or revealing a previously imported candidate.
  async function inspect(item: AssistantHandoffItem, signal: AbortSignal) {
    if (!board || latest.current.board !== board || !onlineNow() || !accessible(board, item, card)) {
      if (!signal.aborted) setNotice(inspectionFailure);
      return null;
    }
    let readError: unknown;
    try {
      const fresh = await load(signal);
      const row = fresh.handoffs.find(r => r.id === item.id);
      const now = latest.current;
      if (!signal.aborted && onlineNow() && row && now.board && eligible(now.viewer, now.card) && accessible(fresh, row, now.card)
        && row.version === item.version && row.status === item.status && row.delegationId === item.delegationId
        && row.packageDigest === item.packageDigest && row.artifactDigest === item.artifactDigest) return row;
    } catch (error) {
      readError = error;
    }
    if (!signal.aborted) {
      setNotice(inspectionFailure);
      boardFailed(readError);
      refresh();
    }
    return null;
  }

  async function submit(action: { command: AssistantHandoffCommand; fileDigest?: string }
    | { lookup: Attempt; download: boolean; file?: File }) {
    if (blocked || !board || active.current || latest.current.board !== board || !onlineNow()
      || expired(board.accessExpiresAt) || expired(viewer.accessExpiresAt)) return;
    let attempt: Attempt;
    let request: HandoffRequest;
    const write = "command" in action;
    if (write) {
      const { data: input } = assistantHandoffCommandSchema.safeParse(action.command);
      if (!input || (input.action === "import" && !action.fileDigest)
        || !allows(board, eligible(viewer, card) ? card : null, input) || conflicts(current, input)) {
        setNotice({ error: true, message: "未提交。请先核对原回执、权限、任务版本和候选摘要。" });
        return;
      }
      const end = input.action === "revoke" ? Infinity : input.action === "issue"
        ? Date.now() + input.ttlMinutes * 60_000
        : until(board.handoffs.find(r => r.id === input.handoffId)?.expiresAt);
      request = { companyId, userId, viewerRevision, input, key: createUuid() };
      attempt = withoutImportText({
        ...request, fileDigest: action.fileDigest,
        until: input.action === "revoke" ? until(viewer.accessExpiresAt)
          : Math.min(end, until(viewer.accessExpiresAt), until(card?.accessExpiresAt), until(card?.finalDeadlineAt)),
      });
      update(items => [...items, attempt]);
    } else {
      attempt = action.lookup;
      request = attempt;
      if (!current.includes(attempt) || attempt.until <= Date.now() || action.download !== !!attempt.issued) return;
      const { input, issued: original } = attempt;
      if (input.action !== "revoke" && (!eligible(viewer, card) || card.issueId !== input.issueId
        || card.version !== input.expectedVersion || !board.enabled)) return;
      if (original && current.some(a => "handoffId" in a.input && a.input.handoffId === original.id)) return;
    }

    const controller = new AbortController();
    active.current = controller;
    setSending(true);
    setNotice(null);
    const live = () => {
      const now = latest.current;
      return !controller.signal.aborted && onlineNow() && !!now.board && !expired(now.board.accessExpiresAt)
        && currentAttempts([attempt], now.viewer, now.board).length === 1
        && (attempt.input.action === "revoke" || eligible(now.viewer, now.card));
    };
    const settle = (replacement?: Attempt) => update(items => items.flatMap(a => a === attempt ? replacement ?? [] : a));
    let unresolvedKey: string | undefined;
    let downloaded = false;
    try {
      const signal = bounded(controller.signal);
      const { input, fileDigest } = attempt;
      if (!write && input.action === "import") {
        const row = board.handoffs.find(item => item.id === input.handoffId);
        if (!row || row.version < input.handoffVersion
          || (row.version === input.handoffVersion && row.status !== "pending")) {
          setNotice(inspectionFailure);
          return;
        }
        const fresh = await inspect(row, signal);
        if (!fresh || !live() || signal.aborted) return;
        const raw = action.file && fileDigest && await originalImport(action.file, fresh, fileDigest);
        if (!live() || signal.aborted) return;
        if (!raw) {
          setNotice({ error: true, message: "无法核对原文件。请选用当时导入的 JSON 原件，不能修改格式。" });
          return;
        }
        request = { ...attempt, input: { ...input, raw } };
      }
      const result = await (write ? assistantHandoffsApi.command(request, signal) : assistantHandoffsApi.receipt(request, signal));
      if (!live()) return;
      if (result.board.canManage !== latest.current.viewer.roles.includes("owner")) throw new ApiError("授权已变化", 412, null);
      const { package: pack, receipt } = result;
      const original = attempt.issued;
      const row = pack && result.board.handoffs.find(r => r.delegationId === pack.delegationId);
      if (pack && row && accessible(result.board, row, latest.current.card)) {
        const binding = { id: row.id, delegationId: pack.delegationId, packageDigest: pack.packageDigest, receiptId: receipt.id };
        if (!write && action.download && original) {
          if (original.id !== row.id || original.delegationId !== pack.delegationId
            || original.packageDigest !== pack.packageDigest || original.receiptId !== receipt.id) throw new Error();
          // Only the explicit download action can supply a settled issue.
          savePackage(pack);
          downloaded = true;
        }
        settle({ ...attempt, issued: binding, until: Date.parse(pack.expiresAt) });
      } else settle();
      setNotice({ error: false, message: original ? (downloaded ? "已请求浏览器保存任务包，请核对下载记录。" : "原包已不可下载。")
        : actionLabels[attempt.input.action] + (receipt.replayed ? " · 已核对原回执" : " · 操作已记录")
          + " · 回执 " + receipt.id.slice(0, 8) });
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      if (!live()) {
        // The projection may have expired while the command was in flight.
        if (status === 412 && !controller.signal.aborted && currentSession()) void recheckAccess("membership");
        return;
      }
      const reason = attemptFailure(attempt, write, status, isTemporaryApiError(error));
      if (reason === "access") {
        update(items => afterBoardError(items, status));
        setNotice({ error: true, message: failure(status) });
      } else if (reason === "download") {
        setNotice({ error: true, message: "无法取回原任务包，请检查下载记录、会话和有效期。不会重新签发。" });
      } else if (reason === "unknown" || reason === "review") {
        if (reason === "review") unresolvedKey = attempt.key;
        setNotice({ error: true, message: status === 404 || status === 412
          ? "权限、版本或回执尚未核实，原操作可能已提交。请核对最新记录和原回执，不要重复办理。"
          : "回执尚未核实，原操作可能已提交。请用原编号查询，不要重复办理。" });
      } else {
        settle();
        setNotice({ error: true, message: failure(status) });
      }
      if (status === 401 || status === 412) {
        const check = recheckAccess(status === 412 ? "membership" : "login");
        // The session subscription aborts this request and clears the read
        // key. Only the same verified login may resume a receipt review,
        // still gated by a fresh board and the newer package version.
        if (unresolvedKey) {
          await check;
          if (currentSession()) reload(unresolvedKey);
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setSending(false);
        // An authorized download leaves the same package open for a return.
        // All other outcomes must hide the old projection during revalidation.
        if (downloaded) refetch();
        else reload(unresolvedKey);
      }
    }
  }

  return {
    board, card, notice, waiting, issued, sending, blocked, busy, inspect, review, stop, lostFile, hiddenWithdrawals,
    refresh: () => {
      if (query.error instanceof ApiError && isBoardDenial(query.error.status)) void recheckAccess("membership");
      else refresh();
    },
    run: (command: AssistantHandoffCommand, fileDigest?: string) => submit({ command, fileDigest }),
    lookup: (lookup: Attempt, file?: File) => submit({ lookup, download: false, file }),
    download: (lookup: Attempt) => submit({ lookup, download: true }),
    error: query.error ? failure(query.error instanceof ApiError ? query.error.status : 0)
      : !online || query.isPaused ? "连接中断，恢复后请重新核对交接状态。" : null,
  };
}

export type HandoffControls = ReturnType<typeof useAssistantHandoffs>;
