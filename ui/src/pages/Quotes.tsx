import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, quoteSchema, type QuoteSummary } from "@paperclipai/shared";
import { Plus, RefreshCw } from "lucide-react";
import { useAccountIdentity, useAccountSessionQuery } from "@/api/companies-query";
import { issuesApi } from "@/api/issues";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import { EmptyState } from "@/components/EmptyState";
import { IndustryEntry } from "@/components/industry/IndustryEntry";
import { PageSkeleton } from "@/components/PageSkeleton";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import {
  quoteCreatorRole, quoteError, quoteQueryOptions, temporaryQuoteRead, useQuoteAccess, useQuoteList,
  type QuoteScope, type QuoteVisit,
} from "@/hooks/useQuotes";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { isSessionRecovering, onSessionRecovery, recheckActiveSession } from "@/lib/live-query-recovery";
import { usePageVisibility } from "@/lib/page-visibility";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useNavigate, useParams, useSearchParams } from "@/lib/router";
import { formatDateTime } from "@/lib/utils";
import { QuoteCreate } from "./QuoteCreate";
import { QuoteDetail } from "./QuoteDetail";

export default function Quotes({ create = false }: { create?: boolean }) {
  const { selectedCompany, loading, companyListUnavailable, retryCompanies } = useCompany();
  const identity = useAccountIdentity();
  const session = useAccountSessionQuery();
  const { companyPrefix, quoteId: rawId } = useParams();
  const quoteId = rawId?.toLowerCase();
  const hasForm = create || !!quoteId;
  const [params] = useSearchParams();
  const issueId = create ? params.get("issueId")?.toLowerCase() : undefined;
  const { setBreadcrumbs } = useBreadcrumbs();
  const label = create ? "新建询价单" : quoteId ? "询价详情" : null;
  useEffect(() => {
    setBreadcrumbs(label ? [{ label: "询价单", href: "/quotes" }, { label }] : [{ label: "询价单" }]);
  }, [label, setBreadcrumbs]);

  const client = useQueryClient();
  const { visible } = usePageVisibility();
  const { userId, sessionId } = identity;
  const [generation, discard] = useReducer((value: number) => value + 1, 0);
  const [verified, setVerified] = useState<string | null>(null);
  const [away, setAway] = useState(false);
  const visit = JSON.stringify([selectedCompany?.id, userId, sessionId, create, issueId, quoteId, generation]);
  // A browser history snapshot can otherwise retain the entire mounted form.
  const refetchSession = session.refetch;
  useLayoutEffect(() => {
    const leave = () => flushSync(() => { setAway(true); setVerified(null); });
    const resume = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      void refetchSession({ cancelRefetch: false });
      setAway(false);
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", resume);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", resume);
    };
  }, [refetchSession]);
  // Observe hard invalidations even when a new login and a switch back
  // happen within one React batch. Reconnect can join an existing fetch.
  const recovering = useRef(false);
  useLayoutEffect(() => onSessionRecovery(client, () => {
    // The session may finish before React commits the suspension.
    recovering.current = true;
    setVerified(null);
  }), [client]);
  useLayoutEffect(() => {
    if (!hasForm) return;
    // Returning from another window need not change document visibility.
    function focus() {
      if (!isSessionRecovering(client)) recheckActiveSession(client);
    }
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [client, hasForm]);
  useLayoutEffect(() => {
    if (!sessionId || !userId) return;
    return watchReceiptLogin(client, removed => {
      const state = client.getQueryState<typeof session.data>(queryKeys.auth.session);
      if (removed || loginState(state, sessionId, userId) === "lost") discard();
      if (state?.error || state?.fetchFailureReason || state?.fetchStatus === "paused") setVerified(null);
    });
  }, [client, sessionId, userId]);
  const state = client.getQueryState<typeof session.data>(queryKeys.auth.session);
  const login = loginState(state, sessionId ?? "", userId ?? "");
  const sessionFailed = identity.failed || session.failureReason != null;
  const refreshing = !create && verified === visit && session.fetchStatus === "fetching" && !isSessionRecovering(client);
  const suspended = away || (create && !visible) || sessionFailed || loading || !identity.current
    || (!refreshing && (login === "checking" || session.fetchStatus !== "idle"));
  useLayoutEffect(() => {
    if (!suspended && login === "current") {
      recovering.current = false;
      setVerified(visit);
    }
  }, [login, suspended, visit, verified]);
  if (away) return null;
  const unavailable = companyListUnavailable || sessionFailed
    ? <EmptyState message="暂时无法确认账号和公司，请重试。未确认的操作不会自动重发。" action="重试" hideActionIcon
      onAction={() => sessionFailed ? void session.refetch() : void retryCompanies()} />
    : suspended ? <PageSkeleton /> : null;
  if (companyListUnavailable || login === "lost" || !userId || !sessionId || !selectedCompany
    || selectedCompany.issuePrefix.toUpperCase() !== companyPrefix?.toUpperCase()) {
    return unavailable ?? <EmptyState message="请登录并选择有权访问的公司。" />;
  }
  if ((quoteId && !quoteSchema.shape.id.safeParse(quoteId).success)
    || (issueId !== undefined && !quoteSchema.shape.issueId.safeParse(issueId).success)) {
    return <EmptyState message="链接无效，请从询价单列表或关联任务进入。" />;
  }

  // A fast recovery can start and finish in one batch. Still commit a
  // suspension so the previous reads cannot authorize the resumed form.
  const scope = { companyId: selectedCompany.id, userId, sessionId, suspended: suspended || (hasForm && verified !== visit) };
  // Tear down drafts, abort pending calls and discard the old projection as
  // one unit, including when switching directly between two detail URLs.
  return (
    <>
      {unavailable}
      <div key={visit} hidden={scope.suspended} inert={scope.suspended}
        className={`${ANALYTICS_NO_CAPTURE_CLASS} ${scope.suspended ? "hidden" : "flex"} min-w-0 flex-col gap-4`}>
        {quoteId
          ? <QuoteDetail {...scope} quoteId={quoteId} />
          : <QuoteIndex {...scope} create={create} issueId={issueId} loginCurrent={() => !recovering.current} />}
      </div>
    </>
  );
}

function QuoteIndex({ create, issueId, loginCurrent, ...scope }: QuoteVisit & {
  create: boolean; issueId?: string; loginCurrent: () => boolean;
}) {
  const [generation, discard] = useReducer((value: number) => value + 1, 0);
  const { query: access, current: accessCurrent } = useQuoteAccess(scope);
  // Verify this visit once. A same-account background refresh must not
  // replace a mounted form with a loading screen and lose its input.
  const verified = access.isFetchedAfterMount && access.data?.userId === scope.userId;
  const accessReady = verified && !scope.suspended && !access.isError && (!create || (!access.isFetching && accessCurrent()));
  const { query: list, current: listCurrent } = useQuoteList(scope, issueId, accessReady, discard);
  const checking = !accessReady || !list.isFetchedAfterMount || list.isFetching || !listCurrent();
  const role = quoteCreatorRole(access.data, scope);
  const keepDraft = create && issueId && verified && list.data?.length === 0 && role &&
    (!access.isError || temporaryQuoteRead(access.error)) && (!list.isError || temporaryQuoteRead(list.error));
  function refresh() {
    if (scope.suspended || !loginCurrent()) return;
    void access.refetch();
    if (accessReady) void list.refetch();
  }
  if ((access.isError || list.isError) && !keepDraft) {
    return <EmptyState message={quoteError(access.error ?? list.error, "无法加载询价单，请检查网络后重试。")}
      action="重新加载" hideActionIcon onAction={refresh} />;
  }
  if (!verified || !list.data || ((scope.suspended || (create && checking)) && !keepDraft)) return <PageSkeleton />;
  if (create) {
    if (issueId && list.data[0]) {
      return <Link className="underline" to={`/quotes/${list.data[0].id}`}>此任务已有询价单，查看详情</Link>;
    }
    if (!role) return <EmptyState message="当前账号无权新建询价单，请联系公司负责人。" />;
    return <>
      {(access.isError || list.isError) && <p role="alert" className="text-sm text-destructive">
        暂时无法确认最新权限或任务状态，草稿已保留。
        <Button size="sm" variant="link" onClick={refresh}>重新核对</Button>
      </p>}
      {checking && !access.isError && !list.isError && <PageSkeleton />}
      <QuoteCreate key={generation} {...scope} issueId={issueId} role={role} existing={list.data}
        current={() => !checking && loginCurrent() && accessCurrent() && listCurrent()} checking={checking} />
    </>;
  }
  return <QuoteList {...scope} rows={list.data} canCreate={!!role} fetching={access.isFetching || list.isFetching} refresh={refresh} />;
}

function QuoteList({ rows, canCreate, fetching, refresh, companyId, userId }: QuoteScope & {
  rows: QuoteSummary[]; canCreate: boolean; fetching: boolean; refresh: () => void;
}) {
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(0);
  const finalized = useMemo(() => rows.filter(row => row.status === "finalized")
    .map(({ id, issueId, version, updatedAt }) => ({ id, issueId, version, updatedAt })), [rows]);
  const matches = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter(row => (!status || row.status === status) && row.customer.toLowerCase().includes(term));
  }, [rows, status, search]);
  const pages = Math.ceil(matches.length / ISSUE_SUMMARIES_MAX_IDS);
  const index = Math.min(page, Math.max(0, pages - 1));
  const visible = matches.slice(index * ISSUE_SUMMARIES_MAX_IDS, (index + 1) * ISSUE_SUMMARIES_MAX_IDS);
  const ids = visible.map(row => row.issueId);
  const tasks = useQuery({
    ...quoteQueryOptions,
    queryKey: ["quotes", companyId, userId, "tasks", ids],
    queryFn: ({ signal }) => issuesApi.summaries(companyId, ids, { signal, fresh: true }),
    enabled: ids.length > 0,
  });
  const byId = new Map(tasks.isError ? [] : tasks.data?.map(task => [task.id, task] as const));
  if (!rows.length) {
    return <EmptyState placement="upper" title="暂无可见询价单"
      message={canCreate ? "选择未结任务，录入客户和询价明细。" : "获得单据授权后，可在这里查看询价进度。"}
      action={canCreate ? "新建询价单" : "刷新"} hideActionIcon={!canCreate}
      onAction={canCreate ? () => navigate("/quotes/new") : refresh} />;
  }
  return (
    <>
      <CollectionToolbar
        ariaLabel="询价单列表"
        search={<ToolbarSearch label="搜索询价单" placeholder="按客户搜索" clearLabel="清空"
          query={search} onQueryChange={value => { setSearch(value); setPage(0); }} />}
        controls={<NativeSelect aria-label="验收状态" className="h-11 w-auto text-base md:text-sm" value={status}
          onChange={event => { setStatus(event.target.value); setPage(0); }}>
          <option value="">全部状态</option><option value="open">处理中</option><option value="finalized">已验收</option>
        </NativeSelect>}
        actions={<>
          <Button size="icon" className="size-11" variant="ghost" aria-label="刷新" disabled={fetching} onClick={refresh}><RefreshCw /></Button>
          {canCreate && <Button asChild className="h-11"><Link to="/quotes/new"><Plus />新建询价单</Link></Button>}
        </>}
        feedback={<p className="text-sm text-muted-foreground" role="status">共 {matches.length} 单</p>}
      />
      {finalized.length > 0 && <IndustryEntry companyId={companyId} userId={userId} quotes={finalized} />}
      {tasks.isError && <p role="alert" className="text-sm text-destructive">关联任务名称加载失败。
        <Button size="sm" variant="link" onClick={() => void tasks.refetch()}>重试</Button></p>}
      {!matches.length && <EmptyState message="没有符合条件的询价单。" action="清空筛选" hideActionIcon
        onAction={() => { setSearch(""); setStatus(""); setPage(0); }} />}
      <ul className="divide-y divide-border">
        {visible.map(row => {
          const task = byId.get(row.issueId);
          return (
            <li key={row.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Link to={`/quotes/${row.id}`} className="truncate font-medium hover:underline">{row.customer}</Link>
                <Link to={`/issues/${row.issueId}`} className="truncate text-xs text-muted-foreground hover:underline">
                  {task ? [task.identifier, task.title].filter(Boolean).join(" · ") : "关联任务"}
                </Link>
              </div>
              <div className="flex flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-4">
                {row.status === "finalized" && <span className="font-mono text-xs text-muted-foreground">
                  询价 {row.id.slice(0, 8)}
                </span>}
                <Badge variant={row.status === "finalized" ? "secondary" : "outline"}>
                  {row.status === "finalized" ? "已验收" : row.acceptedCount === row.lineCount ? "已全部签收" : "处理中"}
                </Badge>
                <span className="text-xs tabular-nums text-muted-foreground">已签 {row.acceptedCount} / {row.lineCount} 行</span>
              </div>
              <time className="hidden font-mono text-xs text-muted-foreground lg:block" dateTime={row.updatedAt}>
                {formatDateTime(row.updatedAt)}
              </time>
              <Button asChild size="sm" variant="ghost"><Link to={`/quotes/${row.id}`}>查看</Link></Button>
            </li>
          );
        })}
      </ul>
      {pages > 1 && <div className="flex items-center justify-between gap-2 text-sm">
        <Button variant="outline" disabled={!index} onClick={() => setPage(index - 1)}>上一页</Button>
        {index + 1} / {pages}
        <Button variant="outline" disabled={index + 1 >= pages} onClick={() => setPage(index + 1)}>下一页</Button>
      </div>}
    </>
  );
}
