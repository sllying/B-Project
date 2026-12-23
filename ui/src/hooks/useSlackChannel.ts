import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  slackChannelCommandSchema, type BoardBootstrapSession, type CoordinationBoard, type SlackChannelBoard,
  type SlackChannelCommand,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { isTemporaryApiError } from "@/api/response";
import { slackChannelApi } from "@/api/slackChannel";
import { uncertainWrite } from "@/components/coordination/BoardAttempts";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import {
  canCheckReceipt, canSubmit, channelSession, codeMatches, issuedCode, nonceGrantDeadline, watchChannelPage, type BindingCode,
} from "@/components/coordination/slack-channel";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { bindAccount } from "@/lib/account-scope";
import { useConnectivity, useConnectivityStore } from "@/lib/connectivity";
import { isSessionRecovering, onSessionRecovery } from "@/lib/live-query-recovery";
import { getPageVisibility, usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { useResilientFetch } from "./useResilientFetch";

type Notice = { error: boolean; message: string };
type Attempt = { command: SlackChannelCommand; key: string; grantDeadline: number };

function failure(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401: return "登录身份已变化，请重新登录。";
      case 403:
      case 404: return "当前公司下无法访问渠道，请核对成员权限。";
      case 409: return "操作与已有记录冲突，请核对最新许可和版本。";
      case 412: return "安装、权限或版本已变化，请刷新工作台后核对。";
      case 400:
      case 422: return "请核对 Slack 编号和有效期，授权不能超过安装或群许可期限。";
      case 429: return "操作过于频繁，请稍后刷新核对。";
    }
  }
  return "暂时无法核对 Slack 渠道，请稍后刷新。";
}

function sessionState(app: QueryClient) {
  return app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
}

function bindSession(app: QueryClient) {
  return { id: sessionState(app)?.data?.session?.id, account: bindAccount(app) };
}

function channelLogin(app: QueryClient, session: ReturnType<typeof bindSession>, userId: string) {
  const state = sessionState(app);
  if (!session.account.isCurrentAccount() || loginState(state, session.id ?? "", userId) === "lost") return "lost";
  // TanStack retains the old identity and marks a failed refetch invalidated.
  // It can still own an uncertain request, but cannot authorize a channel read.
  if (state?.error != null || state?.fetchFailureReason != null || state?.fetchStatus === "paused") return "suspended";
  return channelSession(state, session.id, userId);
}

function expired(value?: string | null) {
  return !!value && Date.parse(value) <= Date.now();
}

// People is keyed by company, account and viewer revision. The session query
// can also be invalidated and restored without changing any of those keys.
export function useSlackChannel(viewer: CoordinationBoard, pending: boolean, discardDraft: () => void) {
  const app = useQueryClient();
  const [session, setSession] = useState(() => bindSession(app));
  const [suspended, setSuspended] = useState(false);
  const page = usePageVisibility();
  const visible = page.visible && !suspended;
  const store = useConnectivityStore();
  const online = useConnectivity().status === "online";
  const [revision, setRevision] = useState(0);
  const [emptyRevision, setEmptyRevision] = useState<number>();
  const empty = revision === emptyRevision;
  const [notice, setNotice] = useState<Notice | null>(null);
  const [code, setCode] = useState<BindingCode | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [sending, setSending] = useState(false);
  const active = useRef<AbortController | null>(null);
  const latest = useRef<SlackChannelBoard | undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);

  function login() {
    if (expired(viewer.accessExpiresAt)) return "lost";
    const status = channelLogin(app, session, viewer.userId);
    return status !== "lost" && isSessionRecovering(app) ? "suspended" : status;
  }

  const clearCode = useCallback(() => {
    setCode(null);
    setRevealed(false);
  }, []);

  const stopSending = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setSending(false);
  }, []);

  const interrupt = useCallback((forget: boolean) => {
    latest.current = undefined;
    stopSending();
    clearCode();
    setNotice(null);
    if (forget) {
      setAttempt(null);
      discardDraft();
    }
    setRevision(value => value + 1);
  }, [clearCode, discardDraft, stopSending]);

  // Recovery may join a routine poll without another session cache event.
  useLayoutEffect(() => onSessionRecovery(app, () => interrupt(false)), [app, interrupt]);
  useLayoutEffect(() => {
    let previous = channelLogin(app, session, viewer.userId);
    return watchReceiptLogin(app, removed => {
      const next = removed ? "lost" : channelLogin(app, session, viewer.userId);
      if (next === "lost") {
        // Even a switch away and back within one batch ends this session.
        flushSync(() => interrupt(true));
        const state = sessionState(app);
        if (channelSession(state, state?.data?.session?.id, viewer.userId) === "verified") {
          setSession(bindSession(app));
        }
      } else if (next === "suspended" && previous !== next) {
        interrupt(false);
      } else if (next === "refreshing" && previous !== next) {
        // Require a new read even for an instant refresh. Leave any POST
        // alone and never automatically reveal the code after the check.
        latest.current = undefined;
        setRevealed(false);
        if (!empty) setRevision(value => value + 1);
      } else if (next === "verified" && previous !== next) {
        setSession(bindSession(app));
      }
      previous = next;
    });
  }, [app, session, viewer.userId, interrupt, empty]);

  useLayoutEffect(() => {
    const stop = watchChannelPage({
      conceal: () => flushSync(() => setRevealed(false)),
      pause: leaving => flushSync(() => {
        setSuspended(true);
        interrupt(leaving);
      }),
      resume: () => setSuspended(false),
    });
    return () => {
      stop();
      latest.current = undefined;
      active.current?.abort();
      active.current = null;
    };
  }, [interrupt]);

  useLayoutEffect(() => {
    if (!online) interrupt(false);
  }, [online, interrupt]);

  // On visible blur useContinuity hides just Workspace, sometimes through
  // the next focus check. A board or policy failure adds another boundary
  // even when pending was already true. Never extend the blur exception to it.
  const hidden = useRef<Element | "suspended" | null>(null);
  useLayoutEffect(() => {
    const selector = "[hidden][inert]";
    const boundary = pending && panel.current?.closest(selector);
    if (!boundary) {
      hidden.current = null;
    } else if (hidden.current !== "suspended") {
      const blur = !hidden.current && visible && !page.focused;
      if ((!blur && hidden.current !== boundary) || boundary.parentElement?.closest(selector)) {
        hidden.current = "suspended";
        interrupt(false);
      } else if (blur) {
        hidden.current = boundary;
        latest.current = undefined;
        if (!empty) setRevision(value => value + 1);
      }
    }
    if (pending && revealed) setRevealed(false);
  });

  const identity = login();
  const ready = visible && online && identity === "verified";
  const writable = viewer.roles.includes("employee") || viewer.roles.includes("owner");
  const query = useResilientFetch({
    key: [viewer.companyId, viewer.userId, viewer.viewerRevision, revision, ready || empty],
    enabled: ready && !pending && !sending && !empty,
    keepDataOnError: false,
    retry: () => false,
    fetcher: async signal => {
      if (pending || login() !== "verified") throw new DOMException("Checking session", "AbortError");
      const result = await slackChannelApi.board(viewer, signal);
      if (login() !== "verified") throw new DOMException("Checking session", "AbortError");
      return result;
    },
    onSuccess: board => {
      // An unconfigured workspace has nothing to poll. Disabled installations
      // with revocable rows still need the regular permission check.
      if (!board.enabled && !board.groups.length && !board.bindings.length) setEmptyRevision(revision);
      setCode(previous => {
        if (!previous || !codeMatches(previous, board, Date.now())) return null;
        // A subsequent GET may shorten the window before another blur detaches it.
        const access = board.accessExpiresAt ? Date.parse(board.accessExpiresAt) : Infinity;
        return access < previous.deadline ? { ...previous, deadline: access } : previous;
      });
    },
  });
  const board = ready && query.status === "success" && !query.isPaused && !expired(query.data?.accessExpiresAt)
    ? query.data : undefined;
  const checking = pending || query.isFetching || identity === "refreshing" || identity === "suspended";
  const blocked = !board || !writable || sending || !!attempt || checking;

  useLayoutEffect(() => {
    latest.current = checking ? undefined : board;
    const lost = !writable || identity === "lost"
      || (query.error instanceof ApiError && [401, 403, 404, 412].includes(query.error.status));
    if (query.error || query.isPaused || lost) clearCode();
    if (lost) {
      stopSending();
      discardDraft();
      setAttempt(null);
      setNotice(null);
    } else if (board && attempt && !canCheckReceipt(board, viewer.members, attempt.command, Date.now())) {
      interrupt(true);
      setNotice({ error: true, message: "原许可已变化，无法确认原操作。请核对最新状态，勿重复提交。" });
    }
  }, [board, checking, query.error, query.isPaused, identity, writable, clearCode, attempt, viewer.members, interrupt, discardDraft, stopSending]);

  // The board deadline can belong to a different grant. Re-evaluate the
  // original lookup against a fresh board, but never retain an old code.
  const access = query.data?.accessExpiresAt;
  const grantDeadline = attempt?.grantDeadline ?? Infinity;
  useEffect(() => {
    const due = Math.min(access ? Date.parse(access) : Infinity, code?.deadline ?? Infinity,
      viewer.accessExpiresAt ? Date.parse(viewer.accessExpiresAt) : Infinity, grantDeadline);
    return scheduleExecutionDeadline(due, () => {
      const grantExpired = grantDeadline <= Date.now();
      interrupt(expired(viewer.accessExpiresAt) || grantExpired);
      if (grantExpired) setNotice({ error: true, message: "申请的授权期限已过，原操作结果未确认，请核对最新许可。" });
    });
  }, [access, code?.deadline, viewer.accessExpiresAt, grantDeadline, interrupt]);

  function current() {
    return !!board && latest.current === board && !expired(board.accessExpiresAt) && login() === "verified"
      && store.getSnapshot().status === "online" && getPageVisibility().visible;
  }

  function refresh() {
    if (pending || active.current || isSessionRecovering(app)) return;
    if (getPageVisibility().visible) setSuspended(false);
    interrupt(false);
    if (login() !== "verified" || (query.error instanceof ApiError && query.error.status === 401)) {
      void app.refetchQueries({ queryKey: queryKeys.auth.session, exact: true });
    }
  }

  function reveal() {
    if (!getPageVisibility().focused || !current() || !board || blocked || !code || !codeMatches(code, board, Date.now())) return;
    // Drop the board synchronously. The code only mounts again after this
    // specific read matches the original holder, grant, version and expiry.
    latest.current = undefined;
    setRevealed(true);
    setRevision(value => value + 1);
  }

  function canCopy() {
    return revealed && getPageVisibility().focused && !blocked && !active.current && current()
      && !!board && !!code && codeMatches(code, board, Date.now());
  }

  // The only write path starts with an explicit, validated form action.
  // Never run either POST through a query/mutation cache or a retry loop.
  async function submit(request: Attempt, lookup: boolean) {
    if (active.current || checking || !current() || !writable || request.grantDeadline <= Date.now()) return false;
    const controller = new AbortController();
    active.current = controller;
    setSending(true);
    setAttempt(request);
    setNotice(null);
    clearCode();
    const { command, key } = request;
    // A read of the same session may be pending when the reply arrives.
    // Keep its outcome in memory. Only a verified fresh board can show a code.
    const acceptsReply = () => {
      const state = login();
      return active.current === controller && !controller.signal.aborted
        && (state === "verified" || state === "refreshing") && !expired(board?.accessExpiresAt)
        && request.grantDeadline > Date.now()
        && store.getSnapshot().status === "online" && getPageVisibility().visible;
    };
    try {
      const result = lookup
        ? await slackChannelApi.receipt(viewer, command, key, controller.signal)
        : await slackChannelApi.command(viewer, command, key, controller.signal);
      if (!acceptsReply()) return false;
      setAttempt(null);
      setRevision(value => value + 1);
      if (command.action === "grantGroup" || command.action === "grantMember") discardDraft();
      if (lookup || result.receipt.replayed) {
        setNotice({ error: false, message: command.action === "issueNonce"
          ? "已确认原申请，回执不会再次显示绑定码。仍待绑定时可单独申请新码。"
          : "已核对原操作回执。" });
      } else if (command.action === "issueNonce") {
        const fresh = issuedCode(command, result, Date.now());
        setCode(fresh);
        if (!fresh) setNotice({ error: true, message: "本次回执没有可显示的绑定码。请核对状态，仍待绑定时可重新申请。" });
      } else {
        setNotice({ error: false, message: "许可变更已记录。" });
      }
      return true;
    } catch (error) {
      if (!acceptsReply()) return false;
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 401 || status === 403 || status === 412 || (!lookup && status === 404)) {
        interrupt(true);
        setNotice({ error: true, message: failure(error) });
      } else if (lookup || uncertainWrite(status, isTemporaryApiError(error))) {
        setRevision(value => value + 1);
        if (lookup && status === 404) {
          setNotice({ error: true, message: "暂未查到回执或已失去权限，仍无法确认操作是否生效。" });
        } else if (lookup && (status === 409 || status === 422)) {
          setNotice({ error: true, message: "原操作参数与回执不符，无法确认结果。请核对最新许可。" });
        }
      } else {
        // Keep the verified form mounted for validation and conflict errors.
        setAttempt(null);
        setNotice({ error: true, message: failure(error) });
      }
      return false;
    } finally {
      if (active.current === controller) {
        active.current = null;
        setSending(false);
      }
    }
  }

  async function run(input: SlackChannelCommand) {
    if (!board || blocked || active.current || !current()) return false;
    const parsed = slackChannelCommandSchema.safeParse(input);
    if (!parsed.success || !canSubmit(board, viewer.members, parsed.data, Date.now())) {
      setNotice({ error: true, message: "当前许可无法办理此操作，请核对编号、成员和期限后重试。" });
      return false;
    }
    // Keep the original authority deadline even if a refresh detaches the board.
    const command = parsed.data;
    let grantDeadline = "expiresAt" in command ? Date.parse(command.expiresAt) : Infinity;
    if (command.action === "issueNonce") {
      const binding = board.bindings.find(b => b.id === command.bindingId);
      if (!binding) return false;
      grantDeadline = nonceGrantDeadline(board, binding, Date.now());
    }
    return submit({ command, key: createUuid(), grantDeadline }, false);
  }

  function checkReceipt() {
    if (!board || !attempt || !canCheckReceipt(board, viewer.members, attempt.command, Date.now())) return;
    void submit(attempt, true);
  }

  return {
    panel, board, run, blocked, writable, notice, sending, checking, refresh,
    unconfirmed: !!attempt && !sending, checkReceipt,
    forgetReceipt: () => { if (!active.current) { setAttempt(null); setNotice(null); } },
    code: code && board && codeMatches(code, board, Date.now()) ? code : null,
    clearCode, revealed: revealed && page.focused, reveal, hide: () => setRevealed(false), canCopy,
    error: !visible ? "页面已暂停，返回后请重新核对渠道许可。"
      : !online || query.isPaused ? "连接中断，恢复后再核对渠道许可。"
      : identity === "lost" ? "无法核实登录会话或授权，请刷新工作台。"
      : query.error ? failure(query.error) : null,
  };
}
