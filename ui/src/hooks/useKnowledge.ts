import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  knowledgeCommandSchema, type BoardBootstrapSession, type KnowledgeCommand, type KnowledgePreview,
  type KnowledgePreviewInput,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { currentAccess, knowledgeApi, type KnowledgeTarget } from "@/api/knowledge";
import { uncertainWrite } from "@/components/coordination/BoardAttempts";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { actions, canAct, indexBoard, type Index } from "@/components/knowledge/model";
import {
  canLookup, currentQuote, knowledgeRequests, receiptState, reconcileKnowledgeBoard, ruleLimit, type Waiting,
} from "@/components/knowledge/recovery";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { bindAccount } from "@/lib/account-scope";
import { useConnectivity, useConnectivityStore } from "@/lib/connectivity";
import { isSessionRecovering } from "@/lib/live-query-recovery";
import { getPageVisibility, usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";
import { useResilientFetch } from "./useResilientFetch";

function status(error: unknown) {
  return error instanceof ApiError ? error.status : 0;
}

function failure(error: unknown) {
  if (ruleLimit(error)) {
    return "规则数量或计算量超限，无法完整核对，已停用留档。请联系公司所有者人工核实。";
  }
  switch (status(error)) {
    case 401: return "登录会话已变化，请重新登录。";
    case 403:
    case 404: return "核对权限或来源不可用，请核实成员身份、任务和询价授权。";
    case 412: return "权限、来源或预览已变化，请刷新询价后重新核对。";
    case 409: return "版本、规则或请求键已变化，请核对最新记录后再办理。";
    case 400:
    case 422: return "请检查数量、有效期和替代范围。历史时点不能晚于当前时间。";
    case 429: return "请求过于频繁，请稍后重新核对。";
    default: return "暂时无法完成核对，请检查连接后刷新。请勿据此判断没有适用规则。";
  }
}

function bounded(signal: AbortSignal) {
  return typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal;
}

type Notice = { revision: string; message: string; error: boolean };

export function useKnowledge(target: KnowledgeTarget, suspended = false, discardDraft?: () => void) {
  const app = useQueryClient();
  const [{ account, sessionId }] = useState(() => ({
    account: bindAccount(app),
    sessionId: app.getQueryData<BoardBootstrapSession>(queryKeys.auth.session)?.session.id,
  }));
  const { visible, focused } = usePageVisibility();
  const online = useConnectivity().status === "online";
  const store = useConnectivityStore();
  const [epoch, bump] = useState(0);
  const [away, setAway] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const requests = knowledgeRequests(app);
  const waiting = useSyncExternalStore(requests.subscribe, () => requests.get(target));
  const active = useRef<AbortController | null>(null);
  const latest = useRef<Index | null>(null);
  const previewed = useRef<KnowledgePreview | null>(null);

  const login = useCallback(() => {
    const state = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return account.isCurrentAccount() ? loginState(state, sessionId ?? "", target.userId) : "lost";
  }, [account, app, sessionId, target.userId]);
  const recheck = useCallback(() => {
    latest.current = null;
    previewed.current = null;
    active.current?.abort();
    active.current = null;
    setPending(false);
    bump(id => id + 1);
  }, []);
  const reset = useCallback(() => {
    discardDraft?.();
    recheck();
  }, [discardDraft, recheck]);

  useLayoutEffect(() => watchReceiptLogin(app, removed => {
    // A login check invalidates the board and any dispatched operation,
    // but only a definitive loss of this login destroys the draft.
    if (!removed && login() !== "lost") recheck();
    else flushSync(() => {
      setNotice(null);
      reset();
    });
  }), [app, login, recheck, reset]);

  useLayoutEffect(() => {
    const hide = () => flushSync(() => { setAway(true); reset(); });
    const resume = () => { setAway(false); reset(); };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", resume);
    return () => {
      latest.current = null;
      previewed.current = null;
      active.current?.abort();
      active.current = null;
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", resume);
    };
  }, [reset]);
  useCompanyLiveEvent(event => {
    if (event.companyId !== target.companyId || event.type !== "activity.logged") return;
    const { entityType, action, entityId } = event.payload;
    if (entityType === "company_membership" || entityType === "project_member" || entityType === "issue_access_grant"
      || entityType === "project" || (entityType === "issue" && entityId === target.issueId)
      || (entityType === "quote" && action === "quote.grant")) flushSync(reset);
  });

  // Scoped memory only. Neither viewer-specific results nor commands enter
  // the app cache. Each hard recheck immediately drops the previous view.
  const allowed = login() !== "lost";
  const permissionsReady = () => !suspended && !away && !isSessionRecovering(app)
    && login() === "current" && currentQuote(app, target);
  const enabled = visible && online && permissionsReady();
  const query = useResilientFetch({
    key: [target.companyId, target.userId, target.quoteId, target.issueId, target.quoteVersion, target.owner, enabled, epoch],
    enabled, keepDataOnError: false, retry: () => false,
    refetchInterval: focused && !pending ? 30_000 : false,
    fetcher: signal => {
      // Focus and timer callbacks can race a synchronous session-cache update.
      if (!permissionsReady()) throw new DOMException("Checking access", "AbortError");
      return knowledgeApi.board(target, bounded(signal));
    },
  });
  const board = enabled && query.status === "success" && !query.isPaused && query.data
    && query.data.canManage === target.owner && currentAccess(query.data) ? query.data : undefined;
  useEffect(() => {
    if (status(query.error) === 401) void app.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
    if (enabled) reconcileKnowledgeBoard(app, target, board, query.error);
  }, [app, enabled, board, query.error]);
  const index = useMemo(() => board ? indexBoard(board, target) : null, [board, target.lines]);
  useLayoutEffect(() => {
    if (latest.current?.board !== index?.board) previewed.current = null;
    latest.current = index;
    if (!index) {
      active.current?.abort();
      active.current = null;
      setPending(false);
    }
    const revision = index?.board.viewerRevision;
    if ([401, 403, 404, 409, 412].includes(status(query.error))) discardDraft?.();
    if (revision || [401, 403, 404, 412].includes(status(query.error))) {
      setNotice(item => item?.revision === revision ? item : null);
    }
  }, [index, query.error, discardDraft]);
  useLayoutEffect(() => {
    if (!waiting) return;
    if ([401, 403, 404, 412].includes(status(query.error)) || (board && !canLookup(waiting, sessionId, board))) {
      requests.clear(waiting);
    } else if (board) requests.limit(waiting, board.accessExpiresAt);
  }, [requests, waiting, sessionId, board, query.error]);
  const expiry = query.data?.accessExpiresAt;
  useEffect(() => {
    if (!expiry) return;
    return scheduleExecutionDeadline(Date.parse(expiry), () => {
      setNotice(null);
      reset();
    });
  }, [expiry, reset]);
  const { refetch } = query;
  useEffect(() => {
    if (!enabled) return;
    // Returning from a picker may emit focus without hiding the page.
    // Recheck, but do not interrupt a write or discard a valid draft.
    const focus = () => { if (!active.current) refetch(); };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [enabled, refetch]);
  const { attempt, unresolved } = receiptState(waiting, sessionId, board);
  const busy = pending || query.isFetching || !board;
  type Operation = { path: "preview"; input: KnowledgePreviewInput; show: (preview: KnowledgePreview) => void }
    | { path: "commands"; input: KnowledgeCommand } | { path: "receipt"; original: Waiting };

  async function perform(op: Operation) {
    if (busy || !board || !index || active.current || latest.current !== index || !currentAccess(board)) return;
    const onlineNow = () => permissionsReady()
      && getPageVisibility().visible && store.getSnapshot().status === "online";
    if (!sessionId || !onlineNow()) return;
    const revision = board.viewerRevision;
    const tell = (message: string, error = true) => setNotice({ message, error, revision });
    let request: Waiting | null = null;
    if (op.path === "commands") {
      const { data } = knowledgeCommandSchema.safeParse(op.input);
      if (waiting || !data || !canAct(index, data, previewed.current)) {
        tell("当前操作或依据已失效，请重新核对该行。");
        return;
      }
      // Record before dispatch. Interrupted writes can only be looked up,
      // never replayed by a reconnect, form resubmission or receipt check.
      request = requests.begin(target, sessionId, board, data, account.isCurrentScope);
      if (!request) return;
      previewed.current = null;
    } else if (op.path === "receipt") {
      if (attempt !== op.original || requests.get(target) !== op.original || !canLookup(op.original, sessionId, board)) return;
      request = op.original;
    }
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setNotice(null);
    const live = () => active.current === controller && !controller.signal.aborted && onlineNow()
      && latest.current === index && currentAccess(index.board)
      && (!request || (requests.get(target) === request && canLookup(request, sessionId, index.board)));
    try {
      const signal = bounded(controller.signal);
      if (op.path === "preview") {
        const row = index.lines.get(op.input.lineId);
        if (!row || !board.canManage) return;
        if (op.input.mode === "current") previewed.current = null;
        const preview = await knowledgeApi.preview(target, board, row, op.input, signal);
        if (live()) {
          if (preview.mode === "current") previewed.current = preview;
          op.show(preview);
        }
        return;
      }
      if (!request) return;
      const receipt = await knowledgeApi.submit(target, request, op.path, signal);
      if (!live()) return;
      requests.clear(request);
      tell(actions[request.input.action] + (receipt.replayed ? " · 已核对原回执 " : " · 已记录 ")
        + receipt.id + " · 版本 " + receipt.version, false);
      reset();
    } catch (error) {
      if (!live()) return;
      const code = status(error);
      if (op.path === "receipt" && code === 404) {
        requests.checked(op.original);
        tell("暂未查到可见回执。原操作仍可能已完成，请先检查记录，稍后可再查。");
      } else {
        if (request && ((op.path === "commands" && !uncertainWrite(code, false)) || [401, 403, 412].includes(code))) {
          requests.clear(request);
        }
        tell(failure(error));
      }
      if (code === 401) void app.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
      // Even a historical limit invalidates a previously confirmable preview.
      if (op.path !== "preview" || ruleLimit(error) || [401, 403, 404, 412].includes(code)) reset();
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
      }
    }
  }

  return {
    index, busy, pending, attempt, refresh: recheck, unresolved,
    notice: notice?.revision === board?.viewerRevision ? notice : null,
    error: !online ? "网络中断，已隐藏核对信息。" : !allowed ? "无法核实登录身份，请重新打开本单。"
      : status(query.error) === 409 && !ruleLimit(query.error) ? "暂时无法核对最新版本，请重新加载询价单后再查。"
      : query.error ? failure(query.error) : null,
    run: (input: KnowledgeCommand) => void perform({ path: "commands", input }),
    preview: (input: KnowledgePreviewInput, show: (preview: KnowledgePreview) => void) =>
      void perform({ path: "preview", input, show }),
    lookup: () => { if (attempt) void perform({ path: "receipt", original: attempt }); },
    discard: () => {
      if (attempt?.checked && !busy && latest.current === index && permissionsReady()
        && board && canLookup(attempt, sessionId, board)) {
        requests.clear(attempt);
        setNotice(null);
        reset();
      }
    },
  };
}
