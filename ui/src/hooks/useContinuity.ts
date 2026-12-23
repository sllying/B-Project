import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  CONTINUITY_MAX_ITEMS,
  type BoardBootstrapSession,
  type ContinuityBoard,
  type ContinuityCatalog,
  type ContinuityCatalogInput,
  type ContinuitySelection,
  type ContinuityViewer,
  type CoordinationBoard,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { accessDeadline, continuityApi, ContinuityMismatch } from "@/api/continuity";
import { isTemporaryApiError } from "@/api/response";
import { policyWindow, workspaceMode, type PolicyWindow } from "@/components/continuity/access";
import { downloadVolume, SelectionChanged } from "@/components/continuity/archive";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import type { useCoordinationBoard } from "@/hooks/useCoordination";
import { bindAccount } from "@/lib/account-scope";
import { isSessionRecovering } from "@/lib/live-query-recovery";
import { useConnectivity, useConnectivityStore } from "@/lib/connectivity";
import { getPageVisibility, usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";

type View = {
  board?: ContinuityBoard;
  catalog?: ContinuityCatalog;
  page?: ContinuityCatalogInput;
  selected: ContinuitySelection[];
  busy?: "board" | "catalog" | "download";
  error?: string;
  notice?: string;
};

function failure(error: unknown) {
  if (error instanceof ContinuityMismatch) return "授权、版本或文件校验未通过。请刷新后重新选择。";
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401: return "登录会话已变化，请重新登录。";
      case 403:
      case 404: return "当前授权无法访问或只读期已结束，请核对公司和访问期限。";
      case 409:
      case 412: return "身份、授权或资料版本已变化，请刷新后重新选择。";
      case 413: return "本卷超出限制，未下载任何文件。请减少选择并分卷导出，单项仍超限请联系企业负责人。";
      case 400: return "无法核对选择，请刷新目录后重选。";
      case 422: return "选择或原件未通过核验，请核对来源并刷新目录后重选。";
      case 429: return "请求过于频繁，请稍后重新核对。";
      case 503: return "暂时无法核对授权或读取原件。请确认来源可用，稍后重试或减少选择并分卷导出。";
    }
  }
  return "暂时无法核对授权或读取原件，未生成下载。请检查网络后重试。";
}

type Workspace = Pick<ReturnType<typeof useCoordinationBoard>, "checking" | "fetching" | "refresh" | "recheck">;

function accessFailure(error: unknown, checkingPolicy: boolean) {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "denied";
    if (checkingPolicy && error.status === 412) return "recheck";
    if ((error.status === 404 || error.status === 412) && !isTemporaryApiError(error)) {
      return checkingPolicy ? "denied" : "selection";
    }
  }
  return error instanceof SelectionChanged ? "selection" : "other";
}

export function useContinuity(viewer: CoordinationBoard, {
  checking, fetching, refresh: refreshWorkspace, recheck: recheckWorkspace,
}: Workspace) {
  const refreshing = checking || fetching;
  const { companyId, userId, viewerRevision, accessExpiresAt } = viewer;
  const owner = viewer.roles.includes("owner");
  const connection = useConnectivityStore();
  const online = useConnectivity().status === "online";
  const { focused } = usePageVisibility();
  const scope = useMemo(() => ({ companyId, userId, viewerRevision, accessExpiresAt }),
    [companyId, userId, viewerRevision, accessExpiresAt]);
  const app = useQueryClient();
  const [account] = useState(() => bindAccount(app));
  // Coordination keys the workspace by company, account, session and revision.
  const [sessionId] = useState(() => app.getQueryData<BoardBootstrapSession>(queryKeys.auth.session)?.session?.id);
  const location = window.location.href;
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>({ selected: [] });
  const [policy, setPolicy] = useState<PolicyWindow>();
  const [failureState, setFailureState] = useState<{ message: string; denied: boolean }>();
  const [suspended, setSuspended] = useState(false);
  const active = useRef<AbortController | null>(null);
  const mode = workspaceMode(accessExpiresAt, policy, Date.now());
  const readOnly = mode === "read_only";
  const current = policy?.boardExpiry === accessExpiresAt ? policy : undefined;
  const expiresAt = Math.min(current?.expires ?? accessDeadline(accessExpiresAt),
    accessDeadline(view.catalog?.accessExpiresAt ?? null));
  const deadline = expiresAt - (current?.offset ?? 0);

  const signedIn = useCallback(() => {
    const state = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return !!sessionId && userId !== "local-board" && !isSessionRecovering(app) && account.isCurrentAccount()
      && state?.status === "success" && !state.isInvalidated && state.data?.user.id === userId
      && state.data.session?.id === sessionId && state.data.session.userId === userId;
  }, [app, account, userId, sessionId]);
  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);
  const clear = useCallback((error?: string) => {
    cancel();
    setView({ selected: [], error });
  }, [cancel]);

  function checkSession() {
    if (!navigator.onLine || connection.getSnapshot().status !== "online") throw new Error("offline");
    if (!signedIn() || !getPageVisibility().focused || window.location.href !== location) {
      throw new ApiError("无法核实登录状态", 401, null);
    }
    if (!(Date.now() < deadline)) throw new ApiError("访问期限已到", 403, null);
  }

  async function load(busy: NonNullable<View["busy"]>, requested?: ContinuityCatalogInput, background = false) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const page = busy === "download" ? view.page : requested;
    const showPanel = !background || (open && mode !== "checking");
    if (showPanel) {
      setView(busy === "download" || background
        ? { ...view, busy, error: undefined, notice: undefined }
        : { busy, selected: [] });
    }
    let checkingPolicy = false;

    // Distinguish board failures from item conflicts even at the last
    // policy check before creating a download URL.
    async function readBoard(expected: ContinuityViewer) {
      checkingPolicy = true;
      checkSession();
      const started = Date.now();
      const board = await continuityApi.board(expected, signal);
      signal.throwIfAborted();
      checkSession();
      if ((board.canExport && !owner) || (policy?.state === "read_only" && board.policy.state !== "read_only")) {
        throw new ContinuityMismatch();
      }
      const next = policyWindow(accessExpiresAt, board, started, current?.offset);
      if (!(Date.now() < next.deadline)) throw new ApiError("访问期限已到", 403, null);
      setPolicy(next);
      setFailureState(undefined);
      setSuspended(false);
      checkingPolicy = false;
      return { board, next };
    }

    async function readPage(reselect = false) {
      const { board, next } = await readBoard(scope);
      signal.throwIfAborted();
      if (!showPanel) return;
      const catalog = page && board.canExport ? await continuityApi.catalog(board, page, signal) : undefined;
      signal.throwIfAborted();
      checkSession();
      // A slow local clock or a slow response must not extend an access window.
      if (Date.now() + next.offset >= Math.min(next.expires, accessDeadline(catalog?.accessExpiresAt ?? null))) {
        throw new ApiError("访问期限已到", 403, null);
      }
      setView(previous => {
        const selected = !reselect && background && catalog && previous.catalog?.kind === catalog.kind
          && previous.selected.every(item => catalog.items.some(row => row.id === item.id && row.version === item.version))
          ? previous.selected : [];
        return { board, catalog, page: catalog && page, selected,
          notice: catalog && (reselect || (background && previous.selected.length !== selected.length))
            ? "目录或可导出范围已变化，本卷选择已清空。请核对后重新选择。" : undefined };
      });
    }

    function showFailure(error: unknown, rechecking = false) {
      if (signal.aborted) return;
      const kind = accessFailure(error, checkingPolicy);
      if (kind === "recheck") {
        // The same 412 covers a changed viewer, a moving ledger and lock
        // contention. Keep the workspace hidden through P2's in-place check
        // and require an explicit policy retry even if P2 is unchanged.
        clear();
        setFailureState({ denied: false, message: "授权或账目可能已变化，请重新核对后继续。导出需重新选择。" });
        recheckWorkspace();
        return;
      }
      clear(kind === "selection"
        ? "目录仍在变化或已不可访问。请重新核对授权与账目后再选择。" : failure(error));
      const denied = kind === "denied";
      if (denied || (checkingPolicy && (rechecking || accessExpiresAt !== null || readOnly))) {
        setFailureState({ denied, message: denied ? failure(error) : "暂时无法核对企业服务状态，请稍后重新核对。" });
        if (denied) refreshWorkspace();
      }
    }

    try {
      if (busy !== "download") {
        await readPage();
        return;
      }
      checkSession();
      if (!owner || !view.board || !view.catalog || !page || !view.selected.length) throw new ContinuityMismatch();
      const result = await downloadVolume(view.board, view.catalog, page,
        { kind: view.catalog.kind, items: view.selected }, signal, checkSession, async expected => (await readBoard(expected)).board);
      signal.throwIfAborted();
      setView({ ...view, busy: undefined, board: result.board, catalog: result.catalog, selected: [], error: undefined,
        notice: `本卷 ${view.selected.length} 项、${result.fileCount} 个数据文件、${result.totalBytes.toLocaleString("zh-CN")} 字节已通过校验，已请求浏览器下载。`
          + (result.missingAttachments ? " 有附件未取得或索引不完整，请核对 attachments.json。超限时请减少选择并分卷导出。" : "") });
    } catch (error) {
      if (signal.aborted) return;
      if (busy === "download" && !checkingPolicy && error instanceof ApiError && error.status === 413
        && signedIn() && Date.now() < deadline) {
        setView({ ...view, busy: undefined, notice: undefined, error: failure(error) });
        return;
      }
      // Snapshot and catalog 404/412 are ambiguous. Drop the whole selection
      // before rechecking once, without replaying the snapshot or resetting P2.
      if (page && accessFailure(error, checkingPolicy) === "selection") {
        setView({ busy: "catalog", selected: [] });
        setSuspended(true);
        try {
          await readPage(true);
        } catch (retryError) {
          showFailure(retryError, true);
        }
      } else showFailure(error);
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  // Navigation discards selections and aborts even a late download. It does
  // not restart the session or detach another domain's receipt queue.
  useLayoutEffect(() => {
    setOpen(false);
    clear();
  }, [scope, location, checking, clear]);

  // Only an ambiguous P2 window or an expanded panel needs another GET.
  // Never poll a confirmed closure, retry a failed check in a loop or
  // replay a volume request when the tab returns.
  const checkBoard = useEffectEvent(() => {
    if (active.current || refreshing || failureState || mode === "expired" || !signedIn()
      || !online || !navigator.onLine || !getPageVisibility().focused) return;
    if (!readOnly && (mode === "checking" || accessExpiresAt !== null || (open && view.board))) {
      void load("board", open ? view.page : undefined, true);
    } else setSuspended(false);
  });
  useEffect(() => { checkBoard(); }, [refreshing, scope, online, focused]);
  const resumeCheck = useEffectEvent(() => {
    if (suspended || mode === "checking") checkBoard();
  });
  useEffect(() => { resumeCheck(); }, [location]);
  useLayoutEffect(() => {
    // Drop the DOM projection before a pagehide can freeze it in the BFCache.
    function pause() {
      setSuspended(true);
      clear("已清除本页资料，请重新核对授权。");
    }
    function leave() { flushSync(pause); }
    function visibility() { if (document.visibilityState !== "visible") leave(); }
    const stop = connection.subscribe(() => {
      if (connection.getSnapshot().status !== "online") pause();
    });
    const unsubscribe = app.getQueryCache().subscribe(event => {
      const key = queryKeys.auth.session;
      if ((event.type === "updated" || event.type === "removed") && event.query.queryKey.length === key.length
        && key.every((part, i) => event.query.queryKey[i] === part) && !signedIn()) pause();
    });
    window.addEventListener("offline", leave);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", resumeCheck);
    window.addEventListener("blur", leave);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancel();
      stop();
      unsubscribe();
      window.removeEventListener("offline", leave);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", resumeCheck);
      window.removeEventListener("blur", leave);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [app, signedIn, cancel, clear, scope, connection]);
  useLayoutEffect(() => scheduleExecutionDeadline(deadline, () => {
    clear("授权或只读期限已到，请重新核对访问权限。");
    if (current && Date.now() >= current.deadline) {
      setFailureState({ message: "授权或只读期限已到，请重新核对访问权限。", denied: true });
    }
    // P2 already resets its client when the board's own grant expires.
    if (deadline < accessDeadline(accessExpiresAt)) refreshWorkspace();
  }), [deadline, current, accessExpiresAt, clear, refreshWorkspace]);

  const disabled = refreshing || suspended || !focused || !online || !!failureState
    || mode === "checking" || mode === "expired" || !signedIn();

  function toggle(item: ContinuitySelection) {
    if (disabled || active.current || !view.catalog || !signedIn() || Date.now() >= deadline) return;
    const selected = view.selected.some(row => row.id === item.id)
      ? view.selected.filter(row => row.id !== item.id)
      : [...view.selected, { id: item.id, version: item.version }];
    if (selected.length <= CONTINUITY_MAX_ITEMS) setView({ ...view, selected, notice: undefined, error: undefined });
  }

  return {
    open, view, disabled, deadline: expiresAt, enabled: !!sessionId && userId !== "local-board",
    readOnly, failureState, expired: mode === "expired", checking: mode === "checking",
    suspended: suspended || !focused || !online,
    retry() {
      if (!refreshing && !failureState?.denied && mode !== "expired") void load("board", undefined, true);
    },
    expand() {
      if (!open && disabled) return;
      setOpen(!open);
      clear();
      if (!open) void load("board");
    },
    refresh() { if (!disabled) void load("board"); },
    browse(page: ContinuityCatalogInput) { if (!disabled) void load("catalog", page); },
    toggle,
    download() { if (!disabled) void load("download"); },
  };
}
