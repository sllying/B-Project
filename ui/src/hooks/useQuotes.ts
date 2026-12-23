import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { BoardBootstrapSession, CreateQuote, Issue, QuoteCommand } from "@paperclipai/shared";
import { accessApi, type CurrentBoardAccess } from "@/api/access";
import { ApiError } from "@/api/client";
import { quotesApi } from "@/api/quotes";
import { isTemporaryApiError } from "@/api/response";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { bindAccount } from "@/lib/account-scope";
import { isSessionRecovering } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";

export type QuoteScope = { companyId: string; userId: string };
export type QuoteVisit = QuoteScope & { sessionId: string; suspended: boolean };

export function temporaryQuoteRead(error: unknown) {
  if (error instanceof ApiError && [401, 403, 404, 409, 412].includes(error.status)) return false;
  return isTemporaryApiError(error) || (error instanceof DOMException && error.name === "TimeoutError");
}

// A query notification can still be queued when a click or download completes.
export function currentQuoteRead(client: QueryClient, key: QueryKey, data: unknown) {
  const state = client.getQueryState(key);
  return state?.status === "success" && !state.isInvalidated && state.fetchStatus === "idle"
    && state.fetchFailureReason == null && state.data === data;
}

// Disabling an observer leaves both its previous result and any in-flight
// request intact. Keep the data only to hold a mounted draft. Re-enabling
// must start a new read, even when focus/reconnect already started one.
export function useQuoteReadGuard(client: QueryClient, key: QueryKey, data: unknown, enabled: boolean) {
  const entry = client.getQueryCache().find({ queryKey: key, exact: true });
  useLayoutEffect(() => {
    if (enabled || !entry) return;
    void entry.cancel({ revert: true });
    entry.invalidate();
  }, [enabled, entry]);
  return () => enabled && currentQuoteRead(client, key, data);
}

// The native board-access snapshot gates creation shortcuts only. Reads and
// every subsequent action use the server's scoped projection.
export function quoteCreatorRole(access: CurrentBoardAccess | undefined, scope: QuoteScope) {
  if (access?.userId !== scope.userId) return null;
  const role = access.memberships?.find(m => m.companyId === scope.companyId && m.status === "active")?.membershipRole;
  if (role === "member" && access.user?.id === scope.userId) return "operator";
  return role === "owner" || role === "operator" ? role : null;
}

export function isQuoteTask(issue: Issue) {
  return issue.scope === "board" && issue.hiddenAt == null && issue.conversationAgentId == null
    && (!("harnessKind" in issue) || issue.harnessKind == null);
}

export function canStartQuote(issue: Issue, userId: string, role: ReturnType<typeof quoteCreatorRole>) {
  if (!isQuoteTask(issue) || issue.status === "done" || issue.status === "cancelled") return false;
  const responsible = issue.responsibleUserId ?? issue.assigneeUserId ?? issue.createdByUserId;
  return role === "owner" || (role === "operator" && responsible === userId);
}

export const quoteQueryOptions = {
  gcTime: 0,
  staleTime: 0,
  retry: false,
  refetchOnWindowFocus: "always",
  networkMode: "always",
} as const;

export function useQuoteAccess({ companyId, userId, suspended }: QuoteVisit) {
  const client = useQueryClient();
  const key = [...queryKeys.access.currentBoardAccess, userId, "quotes", companyId];
  const query = useQuery({
    ...quoteQueryOptions,
    enabled: !suspended,
    // The board bootstrap omits memberships. Keep native invalidations, but
    // never serve that projection or a previous company's role to this form.
    queryKey: key,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const access = await accessApi.getCurrentBoardAccess({ signal, fresh: true, cache: "no-store" });
      if (access.userId !== userId) {
        if (!signal.aborted) void client.invalidateQueries({ queryKey: queryKeys.auth.session, exact: true });
        throw new ApiError("登录账号已变更", 401, null);
      }
      return access;
    },
  });
  return { query, current: useQuoteReadGuard(client, key, query.data, !suspended) };
}

export function useQuoteList({ companyId, userId }: QuoteScope, issueId: string | undefined, enabled: boolean, discard: () => void) {
  const client = useQueryClient();
  const key = queryKeys.quotes.list(companyId, userId, issueId);
  useCompanyLiveEvent(event => {
    if (event.companyId !== companyId || event.type !== "activity.logged") return;
    const { entityType, action } = event.payload;
    if (entityType === "company_membership") {
      void client.invalidateQueries({ queryKey: queryKeys.access.currentBoardAccess });
    }
    // access.changed deliberately omits the revoked quote's ID. Discard
    // visible summaries immediately, even when the new read will be denied.
    if (entityType === "company_membership" || entityType === "issue_access_grant" || entityType === "project_member" ||
      (entityType === "quote" && action === "quote.grant")) {
      discard();
      void client.resetQueries({ queryKey: key, exact: true });
    } else if (entityType === "quote" && action !== "quote.export") {
      void client.invalidateQueries({ queryKey: key, exact: true });
    }
  });
  const query = useQuery({
    ...quoteQueryOptions,
    enabled,
    queryKey: key,
    queryFn: ({ signal }) => quotesApi.list(companyId, issueId, signal),
  });
  return { query, current: useQuoteReadGuard(client, key, query.data, enabled) };
}

export function quoteError(error: unknown, fallback: string) {
  if (!(error instanceof ApiError)) return fallback;
  switch (error.status) {
    case 401: return "登录已失效，请重新登录。";
    case 403:
    case 404: return "当前公司下无法访问该任务或询价单，请核对权限。";
    case 409: return "本次操作与已有记录冲突，请核对最新状态后重试。";
    case 412: return "单据或明细已更新，请按最新版本核对后重新提交。";
    case 413: return "单次提交内容过大，请精简明细或来源说明后重试。";
    case 400: return "请求未受理，请核对填写内容。";
    case 422: return "本次提交未通过校验，请核对填写内容、明细状态和有效期后重新提交。";
    case 429: return "操作过于频繁，本次请求未受理，请稍后重试。";
    default: return fallback;
  }
}

function rejected(status?: number) {
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

function quoteWriteError(error: unknown) {
  if (error instanceof ApiError && rejected(error.status)) {
    return quoteError(error, "本次提交未受理，请核对后重试。");
  }
  return "提交结果尚未确认。请保留原内容重试，系统将使用原请求核对回执。";
}

// Keep a single unfinished operation in the mounted view only. In particular,
// don't put pricing inputs in the shared mutation cache or in query keys.
export function useQuoteRequest({ userId, sessionId, suspended }: QuoteVisit, current: () => boolean, version?: number) {
  const client = useQueryClient();
  const [account] = useState(() => bindAccount(client));
  const active = useRef<AbortController | null>(null);
  const retry = useRef<{ input: string; key: string } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Dismissing a banner must not lose the key for an unconfirmed write.
  const clearError = useCallback(() => setError(null), []);

  const login = useCallback(() => {
    const state = client.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return loginState(state, sessionId, userId);
  }, [client, sessionId, userId]);
  function authorized() {
    return !suspended && !isSessionRecovering(client) && account.isCurrentAccount() && login() === "current" && current();
  }

  useLayoutEffect(() => {
    function discard() {
      active.current?.abort();
      active.current = null;
      retry.current = null;
    }
    // A logout and another login can both occur before React commits.
    const stop = watchReceiptLogin(client, removed => {
      if (removed || login() === "lost") discard();
    });
    setPending(false);
    clearError();
    return () => { stop(); discard(); };
  }, [client, login, version, clearError]);

  async function run<T>(
    input: CreateQuote | [number, QuoteCommand] | "export",
    request: (key: string, signal: AbortSignal) => Promise<T>,
    onSuccess: (value: T) => void,
    onFailure?: (status?: number) => void,
  ): Promise<boolean> {
    if (active.current || !authorized()) return false;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    clearError();
    const write = input !== "export";
    try {
      // A CSV read must not consume the retry key of an uncertain write.
      let key = "";
      if (write) {
        const serialized = JSON.stringify(input);
        if (!serialized) throw new Error("请求内容无效");
        if (!retry.current || retry.current.input !== serialized) retry.current = { input: serialized, key: createUuid() };
        key = retry.current.key;
      }
      const result = await request(key, controller.signal);
      if (controller.signal.aborted) return false;
      if (!authorized()) {
        // Do not navigate, rehydrate a revoked view, or start a download
        // using a receipt that arrived during a permissions check.
        setError(write ? quoteWriteError(null) : "当前权限尚未核实，未下载文件。");
        return false;
      }
      if (write) retry.current = null;
      onSuccess(result);
      return true;
    } catch (cause) {
      if (controller.signal.aborted) return false;
      const status = cause instanceof ApiError ? cause.status : undefined;
      // Only a definitive rejection settles the key. An ambiguous timeout or
      // transport failure must replay the exact request, including its version.
      if (write && rejected(status)) retry.current = null;
      setError(write ? quoteWriteError(cause) : quoteError(cause, "未能下载内部底稿，请重试。"));
      onFailure?.(status);
      return false;
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setPending(false);
      }
    }
  }

  return { run, pending, checking: login() !== "current", error, clearError };
}
