import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { onlineManager, QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type BoardBootstrapSession,
  type CoordinationBoard,
  type CoordinationCardDetail,
  type CoordinationCommand,
  type CoordinationNote,
  type CoordinationStatus,
  type CoordinationWriteResult,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { coordinationApi, type BoardScope } from "@/api/coordination";
import { isTemporaryApiError } from "@/api/response";
import { attemptVisible, BoardAttempts, uncertainWrite, type BoardAttempt } from "@/components/coordination/BoardAttempts";
import { memberLabels, nextBoardChange } from "@/components/coordination/BoardModel";
import { boardReason } from "@/components/coordination/BoardReason";
import { loginState } from "@/components/coordination/receiptLogin";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { bindAccount } from "@/lib/account-scope";
import { isSessionRecovering, onSessionRecovery } from "@/lib/live-query-recovery";
import { usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";

export interface CoordinationProps {
  companyId: string;
  userId: string;
  board: CoordinationBoard;
  issueId: string | null;
  detail: CoordinationCardDetail | null;
  notes: CoordinationNote[];
  selectIssue: (issueId: string | null) => void;
  pending: boolean;
  run: (command: CoordinationCommand, onConfirmed?: () => void) => Promise<boolean>;
  refresh: () => void;
}

export const coordinationStatusLabel: Record<CoordinationStatus, string> = {
  assigned: "待认领", active: "处理中", waiting: "等待依赖", paused: "已接管",
  submitted: "待验收", accepted: "待完成授权", completed: "已完成", archived: "已归档",
};

export function useBoardLabels({ members, issues, goals }: CoordinationBoard) {
  return useMemo(() => {
    const people = memberLabels(members);
    const tasks = new Map(issues.map(i => [i.id, [i.identifier, i.title].filter(Boolean).join(" · ")]));
    const targets = new Map(goals.map(g => [g.id, g.title]));
    return {
      memberName: (id: string) => people.get(id) || "成员信息不可见",
      issueName: (id: string) => tasks.get(id) || "任务信息不可见",
      goalName: (id: string) => targets.get(id) || "目标信息不可见",
    };
  }, [members, issues, goals]);
}

export function coordinationError(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401: return "登录身份已变化，请重新登录。";
      case 403:
      case 404: return "当前公司下无法访问此协作事项，请核对成员和任务权限。";
      case 409:
      case 422: return boardReason(error.status, error.code);
      case 412: return "身份或版本已变化，请核对最新授权和任务版本后重新提交。";
      case 413: return "内容过长，请精简后重试。";
      case 400: return "内容未通过校验，请核对办理人、期限、版本和依据。";
      case 429: return "操作过于频繁，请稍后重试。";
    }
  }
  return "暂时无法核对协作数据，请检查网络后重试。";
}

// Bound a stalled fetch independently of account/unmount cancellation. A
// timed-out POST may have committed and must follow the uncertain-write path.
function requestSignal(signal: AbortSignal) {
  return typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal;
}

function temporaryRead(error: unknown) {
  return isTemporaryApiError(error) || (error instanceof ApiError && error.status >= 500)
    || (error instanceof DOMException && error.name === "TimeoutError");
}

const boardKey = ["board"] as const;

function expired(value: string | null | undefined) {
  return !!value && Date.parse(value) <= Date.now();
}

// Schedule the next change, including dates beyond the browser timeout limit.
function useDeadline(deadline: number, onDue: () => void) {
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout>;
    function check() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) onDue();
      else timer = setTimeout(check, Math.min(remaining, 2147483647));
    }
    check();
    return () => clearTimeout(timer);
  }, [deadline, onDue]);
}

function assertCurrentAccess<T extends { accessExpiresAt: string | null }>(data: T) {
  if (expired(data.accessExpiresAt)) throw new ApiError("授权已到期", 403, null);
  return data;
}

// One non-persisted query client per mounted account/company. Never expose
// private notes, proposals or late results to the application query cache.
export function useCoordinationBoard(scope: BoardScope, visit: { suspended?: boolean } = {}) {
  const app = useQueryClient();
  const { suspended } = visit;
  const [client] = useState(() => new QueryClient({
    defaultOptions: { queries: {
      gcTime: 0, retry: false, networkMode: "always", refetchOnWindowFocus: false,
    } },
  }));
  const { visible, focused } = usePageVisibility();
  const [checking, setChecking] = useState(false);
  const refresh = useCallback(() => {
    if (!suspended && visible && !checking && !isSessionRecovering(app)) void client.invalidateQueries();
  }, [app, checking, client, suspended, visible]);
  const recheck = useCallback(() => setChecking(true), []);
  const [resetMessage, setResetMessage] = useState("");
  const reset = useCallback(() => {
    setResetMessage("访问范围可能已变化，已清空原表单并重新核对权限。");
    void client.resetQueries();
  }, [client]);
  const query = useQuery({
    queryKey: boardKey,
    enabled: !suspended,
    queryFn: async ({ signal }) => {
      if (isSessionRecovering(app)) throw new DOMException("Checking session", "AbortError");
      try {
        return assertCurrentAccess(await coordinationApi.board(scope, requestSignal(signal)));
      } catch (error) {
        if (!signal.aborted && error instanceof ApiError && (error.status === 401 || error.status === 412)) {
          void app.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
        }
        throw error;
      }
    },
  }, client);
  const board = query.isError && !temporaryRead(query.error) ? undefined : query.data;
  const deadline = useMemo(() => board ? nextBoardChange(board, Date.now()) : Infinity, [board, query.dataUpdatedAt]);
  // Proposal/checkpoint and other members' binding deadlines require a
  // fresh projection, not a reset of this viewer's independent drafts.
  useDeadline(deadline, recheck);
  useDeadline(board?.accessExpiresAt ? Date.parse(board.accessExpiresAt) : Infinity, reset);

  // The domain deliberately emits no public activity for private commands.
  // Recheck on return before revealing the mounted form. Also pick up
  // revocation by a different member while this is the foreground page.
  const resuming = useRef(false);
  useLayoutEffect(() => {
    if (suspended || !visible) {
      resuming.current = true;
      setChecking(true);
      void client.cancelQueries();
    }
  }, [client, suspended, visible]);
  // Wait for the observers to re-enable. Join only reads that started after
  // cancellation, including the automatic refetch when a query is enabled.
  useEffect(() => {
    if (suspended || !visible || !checking) return;
    let current = true;
    void client.invalidateQueries({}, { cancelRefetch: !resuming.current }).then(() => {
      if (current) setChecking(false);
    });
    resuming.current = false;
    return () => { current = false; };
  }, [checking, client, suspended, visible]);
  useEffect(() => {
    const timer = focused && board ? setInterval(() => {
      if (!client.isFetching()) refresh();
    }, 30000) : undefined;
    window.addEventListener("focus", refresh);
    // Browser connectivity can return before the server probe and login check.
    const online = () => { if (onlineManager.isOnline()) refresh(); };
    window.addEventListener("online", online);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", online);
    };
  }, [board, client, focused, refresh]);

  useCompanyLiveEvent(event => {
    if (event.companyId !== scope.companyId || event.type !== "activity.logged") return;
    const { entityType, action } = event.payload;
    if (entityType === "company_membership" || entityType === "issue_access_grant"
        || entityType === "project_member" || (entityType === "quote" && action === "quote.grant")) {
      setChecking(true);
    } else if (entityType === "issue" || entityType === "goal" || entityType === "project" || entityType === "quote") {
      refresh();
    }
  });

  return {
    ...visit, client, refresh, reset, resetMessage, dismissReset: () => setResetMessage(""),
    recheck, checking: !!suspended || checking || !visible || query.isError,
    board: expired(board?.accessExpiresAt) ? undefined : board,
    fetching: query.isFetching, error: query.error,
  };
}

type Session = ReturnType<typeof useCoordinationBoard>;

export function useBoardContent(session: Session, board: CoordinationBoard, cardId: string | null, withNotes: boolean) {
  const app = useQueryClient();
  const { client, recheck } = session;
  const card = useQuery({
    queryKey: ["card", board.viewerRevision, cardId],
    enabled: !!cardId && !session.suspended,
    queryFn: async ({ signal }) => {
      if (isSessionRecovering(app)) throw new DOMException("Checking session", "AbortError");
      return assertCurrentAccess(await coordinationApi.card(board, cardId!, requestSignal(signal)));
    },
  }, client);
  const notes = useQuery({
    queryKey: ["notes", board.viewerRevision, withNotes],
    enabled: withNotes && !session.suspended,
    queryFn: ({ signal }) => {
      if (isSessionRecovering(app)) throw new DOMException("Checking session", "AbortError");
      return coordinationApi.notes(board, requestSignal(signal));
    },
  }, client);

  const expires = card.data?.accessExpiresAt;
  useDeadline(expires ? Date.parse(expires) : Infinity, recheck);
  const error = card.error ?? notes.error;
  const cardDenied = !!card.error && !temporaryRead(card.error);
  const notesDenied = !!notes.error && !temporaryRead(notes.error);
  useEffect(() => {
    if (error instanceof ApiError && [401, 403, 404, 412].includes(error.status)) {
      void client.invalidateQueries({ queryKey: boardKey });
    }
  }, [error, client]);

  return {
    detail: !cardDenied && !expired(expires) ? card.data ?? null : null,
    notes: !notesDenied && withNotes ? notes.data : undefined,
    fetching: card.isFetching || notes.isFetching,
    error,
  };
}

type Notice = { error: boolean; message: string };

export function useCoordinationRequest(
  session: Session, board: CoordinationBoard,
  access: { suspended?: boolean; readOnly?: boolean; denied?: boolean } = {},
) {
  const app = useQueryClient();
  const { client, refresh, recheck, reset } = session;
  const [account] = useState(() => bindAccount(app));
  const [sessionId] = useState(() => app.getQueryData<BoardBootstrapSession>(queryKeys.auth.session)?.session.id);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const active = useRef<AbortController | null>(null);
  const [attempts] = useState(() => new BoardAttempts(app));
  const [waiting, setWaiting] = useState<BoardAttempt[]>([]);
  const mode = useRef<"blocked" | "read" | "write">("blocked");
  const blocked = session.checking || access.suspended || access.denied;

  const interrupt = useCallback(() => {
    mode.current = "blocked";
    if (active.current) {
      active.current.abort();
      active.current = null;
      setPending(false);
      setWaiting(attempts.list());
    }
  }, [attempts]);
  useLayoutEffect(() => {
    const stop = onSessionRecovery(app, interrupt);
    return () => {
      stop();
      mode.current = "blocked";
      active.current?.abort();
      active.current = null;
      attempts.clear();
    };
  }, [app, attempts, interrupt]);
  useLayoutEffect(() => {
    if (access.denied) {
      attempts.clear();
      setWaiting([]);
      setNotice(null);
    }
    if (blocked || access.readOnly) interrupt();
    if (!blocked) mode.current = access.readOnly ? "read" : "write";
  }, [access.denied, access.readOnly, attempts, blocked, interrupt]);

  function authorized() {
    const state = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return mode.current !== "blocked" && !isSessionRecovering(app) && account.isCurrentAccount()
      && loginState(state, sessionId ?? "", board.userId) !== "lost"
      && !state?.error && !state?.fetchFailureReason && state?.fetchStatus !== "paused";
  }

  useLayoutEffect(() => {
    // Drop private input when its target disappears, without losing the
    // opaque duplicate guard or drafts for unrelated work.
    attempts.prune(board);
    const remaining = attempts.list();
    if (remaining.length !== waiting.length) setWaiting(remaining);
  }, [attempts, blocked, board, waiting]);

  useEffect(() => {
    if (!pending && !waiting.length) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending, waiting.length]);

  // A refresh is read-only. It can help the user inspect the outcome, but
  // only POST with the original key can establish whether a receipt exists.
  async function check(attempt: BoardAttempt) {
    if (active.current || !authorized()) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    try {
      await client.refetchQueries({ type: "active" }, { throwOnError: true });
      const latest = client.getQueryData<CoordinationBoard>(boardKey);
      if (controller.signal.aborted || !authorized() || latest?.viewerRevision !== board.viewerRevision
        || !attemptVisible(latest, attempt.input) || client.getQueryState(boardKey)?.status !== "success") return;
      attempts.checked(attempt);
      setWaiting(attempts.list());
      setNotice({ error: false, message: "已刷新，未重发。请对照最新记录核对本次操作。" });
    } catch {
      if (!controller.signal.aborted && account.isCurrentAccount()) {
        setNotice({ error: true, message: "刷新未完成，原请求仍保留，请稍后重新核对。" });
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
      }
    }
  }

  async function send(input: CoordinationCommand, onConfirmed?: () => void, retry?: BoardAttempt): Promise<boolean> {
    if (mode.current !== "write" || active.current || !authorized()) return false;
    const latest = client.getQueryData<CoordinationBoard>(boardKey);
    if (!latest || latest.viewerRevision !== board.viewerRevision
      || expired(latest.accessExpiresAt) || client.getQueryState(boardKey)?.status !== "success") return false;

    const controller = new AbortController();
    const current = () => {
      const projection = client.getQueryData<CoordinationBoard>(boardKey);
      return !controller.signal.aborted && authorized()
        && projection?.viewerRevision === board.viewerRevision && !expired(projection.accessExpiresAt);
    };
    active.current = controller;
    setPending(true);
    setNotice(null);
    try {
      const prepared = retry
        ? { attempt: retry, needsConfirmation: false }
        : await attempts.prepare(latest, input, onConfirmed, controller.signal).catch(() => null);
      if (!current()) return false;
      if (!prepared) {
        setNotice({ error: true, message: "请核对必填内容、有效期限和任务版本后重试。" });
        return false;
      }
      const { attempt, needsConfirmation } = prepared;
      if (needsConfirmation) {
        setNotice({ error: true, message: "相同操作曾经提交，已保留原编号。请核对或用原请求重试。" });
        return false;
      }
      const projection = client.getQueryData<CoordinationBoard>(boardKey);
      if (!projection || client.getQueryState(boardKey)?.status !== "success"
        || !attemptVisible(projection, attempt.input) || !attempts.start(attempt, !!retry)) {
        setNotice({ error: true, message: "当前操作范围已变化，请刷新后核对。" });
        recheck();
        return false;
      }
      let result: CoordinationWriteResult;
      try {
        result = await coordinationApi.command(latest, attempt.input, attempt.key, requestSignal(controller.signal));
      } catch (error) {
        if (!current()) return false;
        const status = error instanceof ApiError ? error.status : 0;
        if (uncertainWrite(status, isTemporaryApiError(error))) {
          attempts.uncertain(attempt);
          setNotice({ error: true, message: "结果尚未确认。系统不会自动重发，可继续处理其他事项。" });
          return false;
        }
        attempts.settle(attempt, retry ? "replayRejected" : "rejected");
        setNotice({ error: true, message: coordinationError(error) });
        if (status === 401) reset();
        else if (status === 403 || status === 404 || status === 412) recheck();
        else if (status === 409) refresh();
        return false;
      }
      if (!current()) return false;
      if (expired(result.board.accessExpiresAt)) {
        reset();
        return false;
      }
      // A receipt confirms exactly one command, even when an unrelated GET
      // landed during the write. Never overwrite newer authorization data.
      attempts.settle(attempt, "confirmed");
      if (client.getQueryData(boardKey) === latest) {
        await client.cancelQueries({ queryKey: boardKey });
        if (!current()) return false;
        client.setQueryData(boardKey, result.board);
      } else {
        await client.invalidateQueries({ queryKey: boardKey });
        if (!current() || client.getQueryState(boardKey)?.status !== "success") return false;
      }
      setNotice({
        error: false,
        message: result.receipt.replayed ? "已核对原回执，本次没有重复办理。" : "操作已记录，工作台已更新。",
      });
      void client.invalidateQueries({ queryKey: ["card"] });
      void client.invalidateQueries({ queryKey: ["notes"] });
      return true;
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
        setWaiting(attempts.list());
      }
    }
  }

  return {
    notice, pending, waiting, check,
    run: (input: CoordinationCommand, onConfirmed?: () => void) => send(input, onConfirmed),
    retry: (attempt: BoardAttempt) => send(attempt.input, attempt.onConfirmed, attempt),
    abandon(attempt: BoardAttempt) {
      if (active.current || !authorized() || !attempts.abandon(attempt)) return;
      setWaiting(attempts.list());
      setNotice({ error: false, message: "已放弃本次重试。已提交的动作不会被撤销。关闭或重载网页前，相同请求仍沿用原编号。" });
    },
    dismiss: () => setNotice(null),
  };
}
