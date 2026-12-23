import { Fragment, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Quote, QuoteCommand } from "@paperclipai/shared";
import { Download, RefreshCw, ShieldCheck } from "lucide-react";
import { quotesApi } from "@/api/quotes";
import { EmptyState } from "@/components/EmptyState";
import { IndustryEntry } from "@/components/industry/IndustryEntry";
import { KnowledgeEntry } from "@/components/knowledge/KnowledgeEntry";
import { KnowledgeWaiting } from "@/components/knowledge/KnowledgeWaiting";
import { guardKnowledgeExit } from "@/components/knowledge/exit";
import { knowledgeRequests } from "@/components/knowledge/recovery";
import { PageSkeleton } from "@/components/PageSkeleton";
import { QuoteLines } from "@/components/quotes/QuoteLines";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import {
  currentQuoteRead, quoteError, quoteQueryOptions, temporaryQuoteRead, useQuoteRequest, type QuoteVisit,
} from "@/hooks/useQuotes";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatDateTime } from "@/lib/utils";
import { QuoteGrants } from "./QuoteGrants";

function accessExpired(quote: Quote) {
  return quote.accessExpiresAt !== null && Date.parse(quote.accessExpiresAt) <= Date.now();
}

// One timer per deadline, even for grants longer than a browser timer can hold.
function useDeadline(deadline: number) {
  const [elapsed, setElapsed] = useState<number | null>(null);
  useEffect(() => {
    if (!deadline) return;
    let timer: ReturnType<typeof setTimeout>;
    function check() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) setElapsed(deadline);
      else timer = setTimeout(check, Math.min(remaining, 2147483647));
    }
    check();
    return () => clearTimeout(timer);
  }, [deadline]);
  return deadline !== 0 && (elapsed === deadline || Date.now() >= deadline);
}

export function QuoteDetail({ quoteId, ...visit }: QuoteVisit & { quoteId: string }) {
  const { companyId, userId, suspended } = visit;
  const client = useQueryClient();
  const key = useMemo(() => queryKeys.quotes.detail(companyId, userId, quoteId), [companyId, userId, quoteId]);
  useLayoutEffect(() => {
    const scope = { companyId, userId, quoteId };
    const requests = knowledgeRequests(client);
    requests.enter(scope);
    return guardKnowledgeExit(() => !!requests.get(scope));
  }, [client, companyId, userId, quoteId]);
  const [notice, setNotice] = useState("");
  const [generation, discard] = useReducer((value: number) => value + 1, 0);
  const [confirmed, setConfirmed] = useState<Quote | null>(null);
  const rechecking = useRef(false);
  const detail = useQuery<Quote | null>({
    ...quoteQueryOptions,
    enabled: !suspended,
    queryKey: key,
    queryFn: async ({ signal }) => {
      try {
        return await quotesApi.get(companyId, quoteId, signal);
      } catch (error) {
        // Other observers (including knowledge) must never be able to
        // authorize work with the old projection after a failed read.
        if (!signal.aborted) {
          if (!temporaryQuoteRead(error)) discard();
          client.setQueryData(key, null);
        }
        throw error;
      }
    },
  });

  useLayoutEffect(() => {
    if (!suspended) return;
    // Reconnect may already have launched a parallel detail read. Require
    // another one after the login succeeds, even if the old one completes.
    void client.cancelQueries({ queryKey: key, exact: true });
    if (client.getQueryData(key)) client.setQueryData(key, null);
  }, [client, key, suspended]);

  function refresh(message: string) {
    discard();
    setNotice(message);
    void client.resetQueries({ queryKey: key, exact: true });
  }
  useCompanyLiveEvent(event => {
    if (event.companyId !== companyId || event.type !== "activity.logged") return;
    const { entityType, entityId, action } = event.payload;
    // Membership revocations need no document ID. Quote changes also
    // cover the same person's other tabs and may have no actor ID.
    if (entityType === "company_membership" || entityType === "issue_access_grant" || entityType === "project_member") {
      refresh("成员或任务权限有变动，已重新核对访问权限。");
    } else if (entityType === "quote" && entityId === quoteId && action !== "quote.export") {
      if (action === "quote.grant") refresh("单据授权有变动，已重新核对访问权限。");
      else void client.invalidateQueries({ queryKey: key, exact: true });
    }
  });

  // Only this mounted visit can hold a form through a failed check. A hard
  // reset (undefined), denial or expiry also drops the held projection.
  const blocked = suspended || detail.isFetching || detail.isError || !detail.data;
  const denied = detail.isError && !temporaryQuoteRead(detail.error);
  const quote = denied || detail.data === undefined ? null : blocked ? confirmed : detail.data;
  const expiry = quote?.accessExpiresAt;
  const expired = useDeadline(expiry ? Date.parse(expiry) : 0);
  useLayoutEffect(() => {
    // The original command includes the document version as well as line
    // versions. Never rebind suspended input to a different If-Match.
    if (suspended || detail.isError) rechecking.current = true;
    if (!blocked) {
      if (rechecking.current && confirmed && quote && confirmed.version !== quote.version) {
        discard();
        setNotice("单据版本已变化，旧输入已清除，请核对最新内容。");
      }
      rechecking.current = false;
    }
    setConfirmed(expired ? null : quote);
  }, [blocked, confirmed, detail.isError, expired, quote, suspended]);
  useEffect(() => {
    if (!expired) return;
    setNotice("原授权已到期，请核对当前权限。");
    void client.resetQueries({ queryKey: key, exact: true });
  }, [expired, client, key]);

  if (!quote || expired) return <>
    <KnowledgeWaiting scope={{ companyId, userId, quoteId }} />
    {detail.isError
      ? <EmptyState message={quoteError(detail.error, "无法获取最新询价单，请检查网络后重试。")}
        action="重新加载" hideActionIcon onAction={() => void detail.refetch()} />
      : <PageSkeleton variant="detail" />}
  </>;
  return <>
    {detail.isError && <>
      <KnowledgeWaiting scope={{ companyId, userId, quoteId }} />
      <EmptyState message="暂时无法核对询价单。输入已保留，未确认的操作不会自动重发。"
        action="重新核对" hideActionIcon onAction={() => void detail.refetch({ cancelRefetch: false })} />
    </>}
    {detail.isFetching && !detail.isError && <PageSkeleton variant="detail" />}
    <div hidden={blocked} inert={blocked} className={blocked ? "hidden" : "contents"}>
      <QuoteWorkspace
        key={JSON.stringify([generation, quote.issueId, quote.capabilities, expiry])}
        quote={quote}
        visit={{ ...visit, suspended: suspended || detail.isError }}
        notice={notice}
        blocked={blocked}
        refresh={refresh}
      />
    </div>
  </>;
}

function QuoteWorkspace({ quote, visit, notice, blocked, refresh }: {
  quote: Quote;
  visit: QuoteVisit;
  notice: string;
  blocked: boolean;
  refresh: (message: string) => void;
}) {
  const { companyId, capabilities, status } = quote;
  const { userId } = visit;
  const client = useQueryClient();
  const key = queryKeys.quotes.detail(companyId, userId, quote.id);
  const request = useQuoteRequest(visit, () =>
    !blocked && !accessExpired(quote) && currentQuoteRead(client, key, quote), quote.version);
  const [receipt, setReceipt] = useState("");
  const [grantOpen, setGrantOpen] = useState(false);
  const pending = blocked || request.checking || request.pending;
  const industryQuotes = useMemo(() => [
    { id: quote.id, issueId: quote.issueId, version: quote.version, updatedAt: quote.updatedAt },
  ], [quote.id, quote.issueId, quote.version, quote.updatedAt]);

  function failed(status?: number) {
    if (status === 412 || status === 409) {
      refresh("单据或明细版本冲突，已清除旧输入，请核对最新状态。");
    } else if (status === 401 || status === 403 || status === 404) {
      refresh("操作未获授权，请核对当前权限与办理人。");
    }
  }

  async function onCommand(command: QuoteCommand) {
    if (pending || !capabilities[command.action] || (status === "finalized" && command.action !== "grant")) return false;
    if (accessExpired(quote)) {
      refresh("原授权已到期，请核对当前权限。");
      return false;
    }
    setReceipt("");
    return request.run([quote.version, command],
      (idempotencyKey, signal) => quotesApi.command(quote, command, idempotencyKey, signal),
      result => {
        // A revocation may already have reset the query before React has
        // unmounted this workspace. Never repopulate it from a late receipt.
        if (!client.getQueryData(key)) return;
        // A read started before the command must not overwrite this receipt.
        void client.cancelQueries({ queryKey: key, exact: true });
        client.setQueryData<Quote>(key, current =>
          current && current.version > result.quote.version ? current : result.quote);
        void client.invalidateQueries({ queryKey: queryKeys.quotes.lists(companyId, userId) });
        setReceipt(`${result.receipt.replayed ? "已核对原回执" : "已保存"} · 版本 ${result.receipt.version}`);
      }, failed);
  }

  function download() {
    if (pending || !capabilities.export || document.hidden) return;
    if (accessExpired(quote)) {
      refresh("授权已到期，未下载文件。");
      return;
    }
    setReceipt("");
    void request.run("export", (_, signal) => quotesApi.export(companyId, quote.id, signal), blob => {
      if (document.hidden || !client.getQueryData<Quote>(key)?.capabilities.export) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `quote-${quote.id}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setReceipt("已请求下载内部底稿，文件不含核价成本。");
    }, failed);
  }

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center gap-2">
            <h1 className="break-all text-xl font-semibold">{quote.customer}</h1>
            <Badge variant="outline">{status === "open" ? "处理中" : "已验收"}</Badge>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <Link className="underline" to="/quotes">询价单列表</Link>
            {!blocked && <Link className="underline" to={`/issues/${quote.issueId}`}>关联任务</Link>}
            <span className="font-mono">版本 {quote.version}</span>
            <span>{formatDateTime(quote.updatedAt)} 更新</span>
            {quote.accessExpiresAt && <span>授权至 {formatDateTime(quote.accessExpiresAt)}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="icon-sm" variant="ghost" aria-label="重新加载询价单" disabled={pending} onClick={() => {
            void client.invalidateQueries({ queryKey: key, exact: true });
          }}><RefreshCw /></Button>
          {capabilities.grant && <Button size="sm" variant="outline" aria-expanded={grantOpen}
            disabled={pending} onClick={() => {
              request.clearError();
              setGrantOpen(!grantOpen);
            }}><ShieldCheck />单据授权</Button>}
          {capabilities.export && <Button size="sm" variant="outline" disabled={pending} onClick={download}>
            <Download />内部底稿 CSV
          </Button>}
        </div>
      </div>
      {request.error ? <p role="alert" className="text-sm text-destructive">{request.error}</p>
        : (receipt || notice) && <p role="status" className="text-sm text-muted-foreground">{receipt || notice}</p>}
      {capabilities.grant && grantOpen &&
        <QuoteGrants key={quote.version} quote={quote} userId={userId} pending={pending} onCommand={onCommand}
          onDismissError={request.clearError} onCancel={() => { request.clearError(); setGrantOpen(false); }} />}
      {status === "finalized"
        ? <p className="text-sm">整单已验收{quote.finalizedAt && `（${formatDateTime(quote.finalizedAt)}）`}，任务状态请在关联任务中查看。</p>
        : <Finalize key={quote.version} quote={quote} pending={pending} onCommand={onCommand} onDismissError={request.clearError} />}
      {status === "finalized" && <Fragment key={`finalized:${quote.version}`}>
        {capabilities.finalize && <KnowledgeEntry quote={quote} userId={userId} suspended={blocked} />}
        <IndustryEntry companyId={companyId} userId={userId} quotes={industryQuotes} suspended={blocked} />
      </Fragment>}
      <QuoteLines quote={quote} userId={userId} pending={pending} onCommand={onCommand} onDismissError={request.clearError} />
    </>
  );
}

function Finalize({ quote, pending, onCommand, onDismissError }: {
  quote: Quote; pending: boolean; onCommand: (command: QuoteCommand) => Promise<boolean>;
  onDismissError: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const validUntil = useMemo(() => {
    if (quote.acceptedCount !== quote.lineCount || quote.lines.length !== quote.lineCount) return 0;
    let firstExpiry = Infinity;
    for (const line of quote.lines) {
      if (!line.pricingValidUntil || (line.status !== "accepted" && line.status !== "corrected")) return 0;
      firstExpiry = Math.min(firstExpiry, Date.parse(line.pricingValidUntil));
    }
    return firstExpiry;
  }, [quote]);
  const expired = useDeadline(validUntil);
  const ready = validUntil > 0 && !expired;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <p className="text-muted-foreground">
        {ready
          ? confirming ? "验收后将锁定本单明细。关联任务仍需单独结束。" : "全部明细已签收，等待整单验收。"
          : "所有明细签收且核价仍有效后，方可验收并结束关联任务。"}
      </p>
      {quote.capabilities.finalize && <div className="flex items-center gap-2">
        {confirming && ready && <Button variant="ghost" disabled={pending} onClick={() => {
          onDismissError();
          setConfirming(false);
        }}>取消</Button>}
        <Button size="sm" disabled={pending || !ready} onClick={() => {
          onDismissError();
          if (!confirming) setConfirming(true);
          else if (Date.now() < validUntil) void onCommand({ action: "finalize" });
        }}>{confirming ? "确认验收" : "整单验收"}</Button>
      </div>}
    </div>
  );
}
