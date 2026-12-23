import type { QueryClient } from "@tanstack/react-query";
import type { BoardBootstrapSession, KnowledgeBoard, KnowledgeCommand, Quote } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import type { CompanyListResult } from "@/api/companies-query";
import { errorStatus } from "@/api/errors";
import { currentAccess, type KnowledgeAttempt, type KnowledgeTarget } from "@/api/knowledge";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { extractCompanyPrefixFromPath, normalizeCompanyPrefix, toCompanyRelativePath } from "@/lib/company-routes";
import { isReadOnlyUserPrefixPath, resolveArchivedCompanyBounce } from "@/lib/company-selection";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { guardKnowledgeReload } from "./exit";

export type KnowledgeScope = Pick<KnowledgeTarget, "companyId" | "quoteId" | "userId">;
export type Waiting = KnowledgeAttempt & KnowledgeScope & {
  sessionId: string;
  issueId: string;
  owner: boolean;
  deadline: number;
  checked?: boolean;
};

function matchesQuote(target: KnowledgeScope & { issueId: string; owner: boolean }, quote: Quote) {
  return quote.companyId === target.companyId && quote.id === target.quoteId && quote.issueId === target.issueId
    && quote.status === "finalized" && quote.capabilities.read && quote.capabilities.finalize
    && quote.capabilities.grant === target.owner && currentAccess(quote);
}

// Event handlers can run before React observes a quote reset or demotion.
function latestQuote(app: QueryClient, target: KnowledgeTarget) {
  const state = app.getQueryState<Quote | null>(queryKeys.quotes.detail(target.companyId, target.userId, target.quoteId));
  return state?.status === "success" && !state.isInvalidated && state.fetchStatus === "idle"
    && state.data?.version === target.quoteVersion && matchesQuote(target, state.data) ? state.data : null;
}

export function currentQuote(app: QueryClient, target: KnowledgeTarget) {
  return !!latestQuote(app, target);
}

export function canLookup(item: Waiting, sessionId: string | undefined, board: KnowledgeBoard) {
  return item.sessionId === sessionId && item.companyId === board.companyId && item.quoteId === board.quoteId
    && item.issueId === board.issueId && item.viewerRevision === board.viewerRevision && item.owner === board.canManage
    && item.deadline > Date.now() && currentAccess(board);
}

// Pending is independent of permission to disclose the command or check it.
export function receiptState(waiting: Waiting | null, sessionId: string | undefined, board?: KnowledgeBoard) {
  return {
    unresolved: !!waiting,
    attempt: waiting && board && canLookup(waiting, sessionId, board) ? waiting : null,
  };
}

export function ruleLimit(error: unknown) {
  return error instanceof ApiError && error.status === 409 && error.code === "knowledge_rule_limit";
}

// A hard detail reset unmounts the panel. Fence the automatic refresh on
// the observed detail query until a board joins successfully, even if the
// next read returns another conflict or the exact same quote version.
const rechecked = new WeakSet<object>();

export function reconcileKnowledgeBoard(
  app: QueryClient, target: KnowledgeTarget, board: KnowledgeBoard | undefined, error: unknown,
) {
  if (!board && (!(error instanceof ApiError) || error.status !== 409 || ruleLimit(error))) return;
  const filter = { queryKey: queryKeys.quotes.detail(target.companyId, target.userId, target.quoteId), exact: true };
  const detail = app.getQueryCache().find(filter);
  if (!detail || !currentQuote(app, target)) return;
  if (board) rechecked.delete(detail);
  else if (!rechecked.has(detail)) {
    rechecked.add(detail);
    // Drop the stale projection during recovery. With no pending request,
    // retain the mounted workspace and its normal explicit open state.
    if (knowledgeRequests(app).get(target)) void app.resetQueries(filter);
    else void app.invalidateQueries(filter);
  }
}

function denied(error: unknown) {
  // Session reads throw AuthApiError, quote reads throw ApiError.
  return [401, 403, 404].includes(errorStatus(error) ?? 0);
}

function deadline(expiry: string | null) {
  return expiry ? Date.parse(expiry) : Infinity;
}

// These are resolved hrefs and history entries. ORG and U are the two
// generated prefixes that overlap board roots. App routes both through
// :companyPrefix (including plugin paths), except the earlier u/:userSlug.
function knowledgeRoutePrefix(pathname: string) {
  if (/^\/u\/[^/]+\/*$/i.test(pathname)) return null;
  const prefix = extractCompanyPrefixFromPath(pathname);
  if (prefix) return prefix;
  const root = normalizeCompanyPrefix(pathname.split("/", 2)[1] ?? "");
  return root === "ORG" || root === "U" || toCompanyRelativePath(pathname) !== pathname ? root : null;
}

// Only the original command and its binding outlive a panel. Never save a
// board, preview, response or closure over a form in the query cache/storage.
class KnowledgeRequests {
  private readonly items = new Map<string, {
    request: Waiting; cancel: () => void; unsubscribe: () => void; isCurrentScope: () => boolean;
  }>();
  private readonly listeners = new Set<() => void>();
  private releaseReload?: () => void;

  constructor(private readonly app: QueryClient) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(scope: KnowledgeScope) {
    const item = this.items.get(scope.quoteId)?.request;
    return item?.companyId === scope.companyId && item.userId === scope.userId ? item : null;
  }

  private notify() {
    if (!this.items.size) {
      this.releaseReload?.();
      this.releaseReload = undefined;
    } else if (!this.releaseReload && typeof window !== "undefined") {
      const { companyId, userId } = this.items.values().next().value!.request;
      this.releaseReload = guardKnowledgeReload(this.app, next => {
        // Sign-out invalidates the account before a top-level redirect.
        for (const { request, isCurrentScope } of this.items.values()) {
          if (request.companyId !== next && request.deadline > Date.now() && isCurrentScope()) return true;
        }
        return false;
      }, next => {
        for (const { request } of this.items.values()) {
          if (request.companyId !== next) this.clear(request);
        }
      }, pathname => {
        const companies = this.app.getQueryState<CompanyListResult>(queryKeys.companies.list(userId))?.data?.companies;
        if (!companies) return null;
        const prefix = isReadOnlyUserPrefixPath(pathname, companies) ? "U" : knowledgeRoutePrefix(pathname);
        if (!prefix) return null;
        const matchedCompany = companies.find(company => company.issuePrefix.toUpperCase() === prefix);
        if (!matchedCompany) return null;
        // A history entry for an archived company can bounce straight back.
        return (resolveArchivedCompanyBounce({ matchedCompany, selectedCompanyId: companyId, companies }) ?? matchedCompany).id;
      });
    }
    for (const listener of this.listeners) listener();
  }

  clear(item: Waiting) {
    const slot = this.items.get(item.quoteId);
    if (slot?.request !== item) return;
    this.items.delete(item.quoteId);
    slot.cancel();
    slot.unsubscribe();
    this.notify();
  }

  canStop(item: Waiting) {
    const slot = this.items.get(item.quoteId);
    const state = this.app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    return slot?.request === item && slot.isCurrentScope()
      && state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated
      && state.data?.session.id === item.sessionId && state.data.session.userId === item.userId && state.data.user.id === item.userId;
  }

  stop(item: Waiting) {
    if (this.canStop(item) && window.confirm("原操作可能已生效。停止等待只会清除本页的回执查询信息，无法撤销原操作。请先人工核实，避免重复办理。确认停止等待？")) {
      this.clear(item);
    }
  }

  checked(item: Waiting) {
    const slot = this.items.get(item.quoteId);
    if (slot?.request !== item) return;
    slot.request = { ...item, checked: true };
    this.notify();
  }

  enter(scope: KnowledgeScope) {
    for (const { request: item } of this.items.values()) {
      if (item.companyId !== scope.companyId || item.userId !== scope.userId) this.clear(item);
    }
  }

  begin(target: KnowledgeTarget, sessionId: string, board: KnowledgeBoard, input: KnowledgeCommand,
    isCurrentScope: () => boolean) {
    const { companyId, quoteId, userId, issueId, owner } = target;
    const quote = latestQuote(this.app, target);
    if (this.items.has(quoteId) || !isCurrentScope() || !quote
      || input.quoteId !== quoteId || board.quoteVersion !== quote.version) return null;
    const item: Waiting = {
      companyId, userId, quoteId, issueId, owner, sessionId, input, key: createUuid(), viewerRevision: board.viewerRevision,
      deadline: Math.min(deadline(quote.accessExpiresAt), deadline(board.accessExpiresAt)),
    };
    if (!canLookup(item, sessionId, board)) return null;
    this.items.set(quoteId, { request: item, isCurrentScope, cancel: () => {}, unsubscribe: this.watch(item) });
    this.schedule(item);
    this.notify();
    return item;
  }

  // A new grant must not extend an outstanding request, even if a shorter
  // deadline arrives just before the panel unmounts or the network drops.
  limit(item: Waiting, expiry: string | null) {
    const slot = this.items.get(item.quoteId);
    if (slot?.request !== item || deadline(expiry) >= item.deadline) return;
    slot.request = { ...item, deadline: deadline(expiry) };
    this.schedule(slot.request);
    this.notify();
  }

  private schedule(item: Waiting) {
    const slot = this.items.get(item.quoteId)!;
    slot.cancel();
    slot.cancel = scheduleExecutionDeadline(item.deadline, () => this.clear(slot.request));
  }

  private watch({ companyId, userId, quoteId, sessionId, key }: Waiting) {
    const quoteKey = queryKeys.quotes.detail(companyId, userId, quoteId);
    const companyKey = queryKeys.companies.list(userId);
    return this.app.getQueryCache().subscribe(event => {
      const slot = this.items.get(quoteId);
      if (slot?.request.key !== key) return;
      const item = slot.request;
      if (!slot.isCurrentScope()) return this.clear(item);
      if (event.type !== "updated" && event.type !== "removed") return;
      const matches = (parts: readonly string[]) => event.query.queryKey.length === parts.length
        && parts.every((part, i) => part === event.query.queryKey[i]);
      if (matches(queryKeys.auth.session)) {
        const state = this.app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
        if (event.type === "removed" || denied(state?.error) || (state?.status === "success"
          && (state.data?.session.id !== sessionId || state.data.session.userId !== userId || state.data.user.id !== userId))) {
          this.clear(item);
        }
      } else if (matches(companyKey)) {
        const state = this.app.getQueryState<CompanyListResult>(companyKey);
        if (denied(state?.error) || (state?.status === "success" && (state.data?.unauthorized
          || !state.data?.companies.some(company => company.id === companyId)))) this.clear(item);
      } else if (matches(quoteKey)) {
        const state = this.app.getQueryState<Quote | null>(quoteKey);
        if (denied(state?.error) || (state?.data && !matchesQuote(item, state.data))) this.clear(item);
        else if (state?.data) this.limit(item, state.data.accessExpiresAt);
      }
    });
  }
}

const requests = new WeakMap<QueryClient, KnowledgeRequests>();

export function knowledgeRequests(app: QueryClient) {
  let store = requests.get(app);
  if (!store) {
    store = new KnowledgeRequests(app);
    requests.set(app, store);
  }
  return store;
}
