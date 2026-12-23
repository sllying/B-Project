import { useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createQuoteSchema, type Issue, type QuoteSummary } from "@paperclipai/shared";
import { Plus, Trash2 } from "lucide-react";
import { issuesApi } from "@/api/issues";
import { quotesApi } from "@/api/quotes";
import { EmptyState } from "@/components/EmptyState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { QuoteImport } from "@/components/industry/QuoteImport";
import { QuoteLineInputs, QuoteLinePager, useQuotePage } from "@/components/industry/QuoteImportPreview";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDialogActions } from "@/context/DialogContext";
import {
  canStartQuote, quoteError, quoteQueryOptions, temporaryQuoteRead, useQuoteReadGuard, useQuoteRequest,
  type quoteCreatorRole, type QuoteVisit,
} from "@/hooks/useQuotes";
import { queryKeys } from "@/lib/queryKeys";
import {
  appendImport, blankLine, checkConflicts, linePageSize, parseQuoteLine, quoteJsonBytes, quoteSizeError, type QuoteDraft,
} from "@/lib/quote-import";
import { Link, useNavigate } from "@/lib/router";

type CreationProps = QuoteVisit & {
  issueId?: string;
  role: NonNullable<ReturnType<typeof quoteCreatorRole>>;
  existing: QuoteSummary[];
  checking: boolean;
  current: () => boolean;
};

const pageSize = 50;

export function QuoteCreate({ issueId, role, existing, checking, current, ...visit }: CreationProps) {
  const { companyId, userId } = visit;
  const client = useQueryClient();
  const { openNewIssue } = useDialogActions();
  const [page, setPage] = useState(0);
  const [denied, setDenied] = useState("");
  const taskKey = ["quotes", companyId, userId, "eligible-tasks", issueId, page];
  const tasks = useQuery({
    ...quoteQueryOptions,
    enabled: !checking,
    queryKey: taskKey,
    queryFn: async ({ signal }) => {
      const options = { signal, fresh: true, cache: "no-store" } as const;
      if (issueId) {
        const [summary] = await issuesApi.summaries(companyId, [issueId], options);
        if (summary?.companyId !== companyId || summary.id !== issueId) return [];
        const task = await issuesApi.getCore(issueId, options);
        return task.companyId === companyId && task.id === issueId ? [task] : [];
      }
      return issuesApi.list(companyId, {
        status: "backlog,todo,in_progress,in_review,blocked", limit: pageSize, offset: page * pageSize,
      }, options);
    },
  });
  const taskCurrent = useQuoteReadGuard(client, taskKey, tasks.data, !checking);
  const blocked = checking || !tasks.isFetchedAfterMount || tasks.isFetching || !taskCurrent();
  function retryTask() {
    if (!checking && current()) void tasks.refetch();
  }
  const linked = useMemo(() => new Set(existing.map(row => row.issueId)), [existing]);
  const available = tasks.data?.filter(issue => issue.companyId === companyId && !linked.has(issue.id)
    && canStartQuote(issue, userId, role));
  if (tasks.isError && !(issueId && available?.[0] && temporaryQuoteRead(tasks.error))) {
    return <EmptyState message={quoteError(tasks.error, "无法获取任务，请重新加载。")} action="重试"
      hideActionIcon onAction={retryTask} />;
  }
  if (!available || (blocked && !issueId)) return <PageSkeleton />;
  if (issueId) {
    if (denied) return <Link className="underline" to="/quotes">{denied}，草稿已清除。返回询价单列表</Link>;
    if (!available[0]) return <Link className="underline" to="/quotes/new">无法为此任务新建询价单，请选择其他未结任务。</Link>;
    return <>
      {!checking && tasks.isError && <p role="alert" className="text-sm text-destructive">
        暂时无法核对关联任务，草稿已保留。
        <Button size="sm" variant="link" onClick={retryTask}>重新核对</Button>
      </p>}
      {!checking && blocked && !tasks.isError && <PageSkeleton />}
      <div hidden={blocked} inert={blocked}>
        <CreateForm key={JSON.stringify([companyId, userId, issueId, role])} {...visit}
          issue={available[0]} onDenied={setDenied} checking={blocked}
          current={() => !blocked && current() && taskCurrent()} />
      </div>
    </>;
  }

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-medium">选择关联任务</h2>
        <Button onClick={() => openNewIssue({ assigneeUserId: userId, navigateOnCreate: true })}>
          <Plus />新建任务
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {role === "operator" ? "请选择自己负责的未结任务。" : "每个未结任务可关联一张询价单。"}
        新建任务后，从任务详情进入询价。请勿在任务中填写受限报价。
      </p>
      {!available.length && <p className="text-sm" role="status">本页暂无可关联的任务。</p>}
      <ul className="divide-y divide-border">
        {available.map(issue => (
          <li key={issue.id}>
            <Link className="flex min-w-0 items-center gap-3 rounded-md px-2 py-3 text-sm hover:bg-accent"
              to={`/quotes/new?issueId=${issue.id}`}>
              <span className="font-mono text-xs text-muted-foreground">{issue.identifier}</span>
              <span className="min-w-0 flex-1 truncate">{issue.title}</span>
              <span>录入明细</span>
            </Link>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-between gap-2">
        <Button asChild variant="ghost"><Link to="/quotes">取消</Link></Button>
        <div className="flex gap-2">
          {page > 0 && <Button variant="outline" onClick={() => setPage(page - 1)}>上一页</Button>}
          {tasks.data?.length === pageSize && <Button variant="outline" onClick={() => setPage(page + 1)}>下一页</Button>}
        </div>
      </div>
    </div>
  );
}

function CreateForm({ issue, checking, onDenied, current, ...visit }: QuoteVisit & {
  issue: Issue; checking: boolean; onDenied: (reason: string) => void; current: () => boolean;
}) {
  const { companyId, userId } = visit;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const request = useQuoteRequest(visit, current);
  const [customer, setCustomer] = useState("");
  const draft = useQuotePage(() => [blankLine]);
  const { rows, page, start } = draft;
  const [importing, setImporting] = useState(false);
  const details = useRef<HTMLDivElement>(null);
  const [validation, setValidation] = useState("");

  function showLine(index: number, next = draft.current()) {
    draft.replace(next, Math.floor(index / linePageSize));
    requestAnimationFrame(() => details.current?.querySelector<HTMLInputElement>(
      `[data-line="${index}"] input`,
    )?.focus());
  }

  function appendRows(additions: QuoteDraft[]) {
    if (checking || request.pending || !importing || draft.dirty) return;
    const updated = appendImport(rows, additions);
    showLine(updated.length - additions.length, updated);
    setImporting(false);
    setValidation("");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking || request.checking || request.pending || importing) return;
    const current = draft.current();
    const { errors: conflicts } = checkConflicts(current);
    const lines = [];
    for (const [i, row] of current.entries()) {
      const { line, error } = parseQuoteLine(row);
      if (!line || conflicts[i]) {
        setValidation(`请核对明细第 ${i + 1} 行，${error || conflicts[i]}。`);
        showLine(i, current);
        return;
      }
      lines.push(line);
    }
    const parsed = createQuoteSchema.safeParse({ issueId: issue.id, customer, lines });
    if (!parsed.success) {
      setValidation("请填写有效的客户名称。");
      return;
    }
    // Measure exactly what api.post serializes, after all edits and schema transforms.
    const sizeError = quoteSizeError(quoteJsonBytes(parsed.data));
    if (sizeError) {
      setValidation(sizeError);
      return;
    }
    setValidation("");
    void request.run(parsed.data, (key, signal) => quotesApi.create(companyId, parsed.data, key, signal), result => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.quotes.lists(companyId, userId) });
      navigate(`/quotes/${result.quote.id}`, { replace: true });
    }, status => {
      if (status === 401 || status === 403 || status === 404) onDenied("账号或任务权限已变化");
      if (status === 409 || status === 412) {
        onDenied("建单请求与当前记录冲突");
        void queryClient.invalidateQueries({ queryKey: queryKeys.quotes.lists(companyId, userId) });
      }
    });
  }

  return (
    <form className="flex min-w-0 flex-col gap-4 text-sm" autoComplete="off" onSubmit={submit}>
      {!checking && <div className="flex flex-wrap items-center justify-between gap-2">
        <Link className="min-w-0 truncate font-medium hover:underline" to={`/issues/${issue.id}`}>
          {issue.identifier} {issue.title}
        </Link>
        <Link className="text-muted-foreground hover:underline" to="/quotes/new">换一个任务</Link>
      </div>}
      <fieldset disabled={checking || request.pending} className="flex min-w-0 flex-col gap-4">
        <label className="grid max-w-md gap-1">
          客户
          <Input name="customer" required maxLength={200} value={customer} onChange={event => setCustomer(event.target.value)} />
        </label>
        <p className="text-muted-foreground">以下内容对本单读者可见。数量不确定可留空，成本与供应商信息仅在核价时填写。</p>
        {importing ? (
          <QuoteImport issueId={issue.id} customer={customer} existing={rows} checking={checking || draft.dirty}
            onCancel={() => setImporting(false)} onConfirm={appendRows} />
        ) : (
          <Button type="button" variant="outline" className="self-start" disabled={checking}
            onClick={() => { draft.visit(page); setValidation(""); setImporting(true); }}>从表格批量粘贴或导入 CSV / TSV</Button>
        )}
        <div ref={details} className="flex flex-col gap-2" onBlur={() => {
          if (importing && draft.dirty) draft.visit(page);
        }}>
          <h2 className="font-medium">询价明细 · {rows.length} 行</h2>
          <QuoteLinePager count={rows.length} page={page} onPage={draft.visit} onJump={showLine} />
          {draft.visible.map((row, offset) => {
            const index = start + offset;
            return (
              <div key={index} data-line={index} className="border-b pb-3">
                <QuoteLineInputs row={row} index={index} change={next => draft.edit(index, next)}>
                  <Button type="button" size="icon-sm" variant="ghost" disabled={rows.length === 1}
                    aria-label={`删除第 ${index + 1} 行`} onClick={() => {
                      const remaining = draft.current().filter((_, i) => i !== index);
                      draft.replace(remaining, start === remaining.length ? page - 1 : page);
                    }}><Trash2 /></Button>
                </QuoteLineInputs>
              </div>
            );
          })}
          <Button className="self-start" type="button" variant="outline" onClick={() => {
            showLine(rows.length, [...draft.current(), blankLine]);
          }}>
            <Plus />添加一行
          </Button>
        </div>
      </fieldset>
      {(validation || !!request.error) && <p className="text-destructive" role="alert">
        {validation || request.error}
      </p>}
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" type="button" disabled={request.pending} onClick={() => navigate("/quotes")}>取消</Button>
        <Button type="submit" disabled={importing || checking || request.checking || request.pending}>{request.pending ? "正在保存…" : "创建询价单"}</Button>
      </div>
    </form>
  );
}
