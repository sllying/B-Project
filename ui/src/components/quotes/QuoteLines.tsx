import { Fragment, useEffect, useMemo, useState } from "react";
import type { Quote, QuoteCommand, QuoteLine, QuoteLineStatus } from "@paperclipai/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { EmptyState } from "@/components/EmptyState";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { NativeSelect } from "@/components/ui/select";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { cn, formatCents, formatDateTime, formatNumber } from "@/lib/utils";
import { QuoteLineActions, Responder, decisions, requirements, signed, validPrice } from "./QuoteLineActions";
import { Evidence, PricingDetails } from "./QuoteLineFields";

interface QuoteLinesProps {
  quote: Quote;
  userId: string;
  pending: boolean;
  onCommand: (command: QuoteCommand) => Promise<boolean>;
  onDismissError?: () => void;
}

const pageSize = 25;
const statusLabels: Record<QuoteLineStatus, string> = {
  pending: "待核价", priced: "待签收", accepted: "直接采用", corrected: "修正采用",
  returned: "退回重找", requested: "待补件",
};

function lineNo(line: QuoteLine) {
  return `R${String(line.lineNo).padStart(2, "0")}`;
}

function quantityLabel(line: QuoteLine) {
  return line.quantity === null ? "数量待确认" : `${formatNumber(line.quantity)} ${line.unit}`;
}

function currentPricing(line: QuoteLine, canPrice: boolean) {
  if (!canPrice || (!signed(line) && line.status !== "priced") || !line.pricingValidUntil
    || line.pricing?.quantity !== line.quantity || line.pricing.validUntil !== line.pricingValidUntil) return null;
  return line.pricing;
}

function summarize(quote: Quote, userId: string, now: number) {
  const first = { accept: 0, correct: 0, return: 0, request: 0 };
  let complete = 0;
  let exceptions = 0;
  let ready = 0;
  let mine = 0;
  const open = quote.status === "open";
  let nextExpiry = Infinity;
  const rows = quote.lines.map(line => {
    const expiry = line.pricingValidUntil && Date.parse(line.pricingValidUntil);
    if (open && expiry && expiry > now) nextExpiry = Math.min(nextExpiry, expiry);
    const expired = open && (signed(line) || line.status === "priced") && !validPrice(line, now);
    const done = signed(line) && !expired;
    const exception = expired || line.status === "returned" || line.status === "requested" || line.quantity === null;
    const waiting = line.status === "priced" && !expired;
    const assigned = line.status === "requested" && line.responderUserId === userId && quote.capabilities.supplement;
    if (line.firstDecision) first[line.firstDecision]++;
    if (done) complete++;
    if (exception) exceptions++;
    if (waiting) ready++;
    if (assigned) mine++;
    const search = [lineNo(line), line.sku, line.source.source, line.source.originalSku].join(" ").toLowerCase();
    const revision = `${line.id}:${line.version}:${expired}`;
    return { line, revision, done, expired, exception, waiting, assigned, search };
  });
  return { rows, first, complete, exceptions, ready, mine, nextExpiry };
}

type Row = ReturnType<typeof summarize>["rows"][number];

export function QuoteLines(props: QuoteLinesProps) {
  const { quote, userId } = props;
  // Quotes owns login changes. Its suspended visit must not unmount an
  // uncontrolled price or decision form during a temporary login failure.
  if (!userId || !quote.capabilities.read) return null;
  const key = JSON.stringify([userId, quote.companyId, quote.id, quote.capabilities, quote.accessExpiresAt]);
  return <LineCollection key={key} {...props} />;
}

function LineCollection(props: QuoteLinesProps) {
  const { quote, userId } = props;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [tick, setTick] = useState(0);
  const now = useMemo(() => Date.now(), [quote, tick]);
  const { rows, first, complete, exceptions, ready, mine, nextExpiry } = useMemo(
    () => summarize(quote, userId, now), [quote, userId, now],
  );

  // One deadline for the entire sheet. QuoteDetail owns access revocation.
  useEffect(() => {
    if (!Number.isFinite(nextExpiry) || nextExpiry <= now) return;
    const delay = Math.min(2147483647, Math.max(0, nextExpiry - Date.now()));
    const timer = setTimeout(() => setTick(value => value + 1), delay);
    return () => clearTimeout(timer);
  }, [nextExpiry, now]);

  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => rows.filter(row => {
    if (needle && !row.search.includes(needle)) return false;
    switch (filter) {
      case "open": return !row.done;
      case "ready": return row.waiting;
      case "exception": return row.exception;
      case "done": return row.done;
      case "mine": return row.assigned;
      default: return true;
    }
  }), [rows, filter, needle]);
  if (!rows.length) return <EmptyState message="暂无可查看的询价明细。" />;
  return (
    <section aria-label="询价明细" className={cn("@container flex min-w-0 flex-col gap-3", ANALYTICS_NO_CAPTURE_CLASS)}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm tabular-nums">
        <h2 className="font-semibold">询价明细</h2>
        <span>已完成 {complete} / {quote.lineCount} 行</span>
        <span>待签收 {ready}</span>
        <span className={cn(exceptions > 0 && "text-destructive")}>异常 {exceptions}</span>
        {mine > 0 && <span>待我答复 {mine}</span>}
      </div>
      <CollectionToolbar
        ariaLabel="筛选询价明细"
        search={<ToolbarSearch label="搜索询价行" placeholder="行号、原品号、SKU 或来源" clearLabel="清空"
          query={query} onQueryChange={value => { props.onDismissError?.(); setQuery(value); }} />}
        controls={<NativeSelect aria-label="按当前状态筛选" className="h-11 w-auto text-base md:text-sm" value={filter}
          onChange={event => { props.onDismissError?.(); setFilter(event.target.value); }}>
          <option value="">全部 {rows.length}</option>
          <option value="open">未完成 {rows.length - complete}</option>
          <option value="ready">待签收 {ready}</option>
          <option value="exception">异常 {exceptions}</option>
          <option value="done">已完成 {complete}</option>
          {quote.capabilities.supplement && <option value="mine">待我答复 {mine}</option>}
        </NativeSelect>}
        feedback={<div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground tabular-nums">
          <span>全单首判　直接采用 {first.accept} · 修正采用 {first.correct} · 退回 {first.return} · 待补件 {first.request}</span>
          <span role="status">共 {matches.length} 行</span>
        </div>}
      />
      <LineTable key={JSON.stringify([filter, query])} {...props} matches={matches} now={now} />
      {!matches.length && (
        <EmptyState message="没有符合条件的明细。" action="清除筛选" hideActionIcon
          onAction={() => { props.onDismissError?.(); setQuery(""); setFilter(""); }} />
      )}
    </section>
  );
}

function LineTable({ quote, userId, matches, now, pending, onCommand, onDismissError }: QuoteLinesProps & {
  matches: Row[]; now: number;
}) {
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<{ id: string; revision: string; label: string } | null>(null);
  const [selected, setSelected] = useState(() => new Set<string>());
  const [submitting, setSubmitting] = useState(() => new Set<string>());
  const [notice, setNotice] = useState("");
  const { capabilities, companyId } = quote;
  const editable = quote.status === "open";
  const canDecide = editable && capabilities.decide;
  // Keep the open row mounted even when another line leaves the filtered page.
  const pages = Math.ceil(matches.length / pageSize);
  const anchor = useMemo(() => expanded ? matches.findIndex(row => row.line.id === expanded.id) : -1,
    [matches, expanded]);
  const index = anchor >= 0 ? Math.floor(anchor / pageSize) : Math.max(0, Math.min(page, pages - 1));
  const rows = matches.slice(index * pageSize, (index + 1) * pageSize);
  const selectable = canDecide ? rows.filter(({ line }) => !signed(line)) : [];
  const batch = selectable.filter(row => selected.has(row.revision));
  const batchRevisions = batch.map(row => row.revision);
  const all = batch.length > 0 && batch.length === selectable.length;
  const grants = capabilities.grant ? quote.grants : undefined;
  const actionProps = { companyId, capabilities, userId, grants, now, pending, onDismissError: dismiss };
  const columns = 6 + Number(canDecide) + Number(capabilities.price);

  // Reconcile before rendering a form against a newer version. Only identities
  // and revisions are held here; draft values stay in the mounted form.
  if (index !== page) setPage(index);
  // The new projection may arrive before onCommand resolves. Defer warnings
  // for the submitted revisions only, without reusing their forms on new rows.
  const retained = new Set(batchRevisions);
  for (const revision of submitting) {
    if (selected.has(revision)) retained.add(revision);
  }
  const staleDetail = expanded && !submitting.has(expanded.revision) && matches[anchor]?.revision !== expanded.revision;
  const staleSelection = retained.size !== selected.size;
  if (staleDetail || staleSelection) {
    if (staleDetail) setExpanded(null);
    if (staleSelection) setSelected(retained);
    setNotice([
      staleDetail && `${expanded.label} 已更新或已失效，已清除旧输入，请核对最新内容。`,
      staleSelection && "已移除失效的选择并清空批量输入，请重新核对所选行。",
    ].filter(Boolean).join(" "));
  }

  async function save(command: QuoteCommand, revisions: string[]) {
    const submitted = new Set(revisions);
    setSubmitting(submitted);
    try {
      const saved = await onCommand(command);
      if (saved) {
        setExpanded(current => current && submitted.has(current.revision) ? null : current);
        setSelected(current => new Set([...current].filter(revision => !submitted.has(revision))));
      }
      return saved;
    } finally {
      setSubmitting(new Set());
    }
  }

  function dismiss() {
    setNotice("");
    onDismissError?.();
  }

  function changePage(next: number) {
    dismiss();
    setExpanded(null);
    setSelected(new Set());
    setPage(next);
  }

  return (
    <>
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      {canDecide && batch.length > 0 && (
        <div className="sticky top-(--sz-60px) z-10 grid gap-2 rounded-md border bg-background p-3 text-sm has-[form]:static md:top-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-all">本页已选 {batch.length} 行　<span className="font-mono">{batch.map(row => lineNo(row.line)).join("、")}</span></span>
            <Button type="button" size="sm" variant="ghost" disabled={pending}
              onClick={() => { dismiss(); setSelected(new Set()); }}>取消选择</Button>
          </div>
          <QuoteLineActions key={batchRevisions.join()} {...actionProps} batch lines={batch.map(row => row.line)}
            onCommand={command => save(command, batchRevisions)} />
        </div>
      )}
      {rows.length > 0 && <table className="w-full table-fixed text-left text-sm" aria-label="询价行与签收状态">
        <thead className="border-b text-xs text-muted-foreground">
          <tr>
            {canDecide && <th className="w-10 text-center" scope="col">
              <Checkbox aria-label="全选本页可办理明细" checked={all ? true : batch.length ? "indeterminate" : false}
                disabled={pending || !selectable.length}
                onCheckedChange={checked => {
                  dismiss();
                  setSelected(new Set(checked ? selectable.map(row => row.revision) : []));
                }} />
            </th>}
            <th scope="col" className="py-2 font-medium">行号 / SKU</th>
            {/* Keep the table grid intact for the detail row's colSpan. Only hide cell contents. */}
            <th scope="col" className="w-0 font-medium @2xl:w-28"><span className="hidden px-2 @2xl:block">数量</span></th>
            <th scope="col" className="w-0 font-medium @5xl:w-36"><span className="hidden px-2 @5xl:block">需求来源</span></th>
            {capabilities.price && <th scope="col" className="w-0 text-right font-medium @4xl:w-32">
              <span className="hidden px-2 @4xl:block">到仓单价</span>
            </th>}
            <th scope="col" className="w-0 font-medium @2xl:w-24"><span className="hidden px-2 @2xl:block">首判</span></th>
            <th scope="col" className="w-24 px-1 font-medium">当前</th>
            <th scope="col" className="w-11 text-center font-medium">详情</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ line, revision, expired, exception, assigned }) => {
            const open = expanded?.revision === revision;
            const pricing = currentPricing(line, capabilities.price);
            const first = line.firstDecision ? decisions[line.firstDecision] : "未判";
            const status = assigned ? "待我答复" : line.quantity === null && line.status === "pending"
              ? "待确认数量" : statusLabels[line.status];
            const toggle = () => {
              dismiss();
              setExpanded(open ? null : { id: line.id, revision, label: lineNo(line) });
            };
            return (
              <Fragment key={revision}>
                <tr className={cn("border-b hover:bg-muted/50 focus-within:bg-muted/50", (open || selected.has(revision)) && "bg-muted/50")}>
                  {canDecide && <td className="text-center">
                    {!signed(line) && <Checkbox
                      aria-label={`选择 ${lineNo(line)}`} checked={selected.has(revision)} disabled={pending}
                      onCheckedChange={checked => {
                        dismiss();
                        const next = new Set(selected);
                        if (checked) next.add(revision);
                        else next.delete(revision);
                        setSelected(next);
                      }}
                    />}
                  </td>}
                  <th scope="row" className="py-1 pr-1 font-normal">
                    <button type="button" className="flex w-full min-w-0 flex-col items-start gap-1 rounded-md py-1 text-left focus-visible:ring-2 focus-visible:ring-ring @2xl:flex-row @2xl:items-center @2xl:gap-3"
                      aria-expanded={open} onClick={toggle}>
                      <span className="font-mono text-xs text-muted-foreground">{lineNo(line)}</span>
                      <span className="max-w-full truncate font-medium">{line.sku}</span>
                      <span className="max-w-full truncate text-xs text-muted-foreground @2xl:hidden">{quantityLabel(line)}</span>
                    </button>
                  </th>
                  <td><span className="hidden truncate px-2 tabular-nums @2xl:block">{quantityLabel(line)}</span></td>
                  <td><span className="hidden truncate px-2 text-muted-foreground @5xl:block">{line.source.source}</span></td>
                  {capabilities.price && <td>
                    <span className="hidden truncate px-2 text-right font-mono @4xl:block">
                      {pricing && !expired ? formatCents(pricing.landedUnitCents, "CNY") : "—"}
                    </span>
                  </td>}
                  <td><span className="hidden px-2 text-muted-foreground @2xl:block">{first}</span></td>
                  <td className="px-1">
                    <Badge variant={exception ? "outline" : "secondary"} className={cn(exception && "text-destructive")}>
                      {expired ? "核价过期" : status}
                    </Badge>
                    <div className="text-xs text-muted-foreground @2xl:hidden">首判 {first}</div>
                  </td>
                  <td className="text-center">
                    <Button type="button" variant="ghost" size="icon" aria-expanded={open}
                      aria-label={`${open ? "收起" : "展开"} ${lineNo(line)} 详情`} onClick={toggle}>
                      {open ? <ChevronDown /> : <ChevronRight />}
                    </Button>
                  </td>
                </tr>
                {open && <tr className="border-b">
                  <td colSpan={columns} className="p-3">
                    <div className="grid min-w-0 gap-3 break-all">
                      <div className="flex flex-wrap gap-x-4 gap-y-1">
                        <strong className="min-w-0 max-w-full">
                          {lineNo(line)} · {line.source.originalSku && (
                            <>原品号 <bdi className="whitespace-pre-wrap break-all font-mono">{line.source.originalSku}</bdi> → 规范 SKU </>
                          )}
                          <bdi className="whitespace-pre-wrap break-all font-mono">{line.sku}</bdi>
                        </strong>
                        <span>{quantityLabel(line)}</span>
                        <span>首判　{first}</span>
                        <span>当前　{line.decision ? decisions[line.decision] : status}</span>
                        <span className="font-mono text-muted-foreground">行版本 {line.version}</span>
                      </div>
                      <div className="grid gap-1">
                        <p>需求来源　<Evidence value={line.source} /></p>
                        {line.reason && <p>{line.requirement ? "补件问题" : "原因"}　{line.reason}</p>}
                        {line.correction && <p>修正内容　{line.correction}</p>}
                        {line.requirement && line.responderUserId && (
                          <p>待补{requirements[line.requirement]}　指定答复人　<Responder companyId={companyId}
                            userId={userId} responderId={line.responderUserId} /></p>
                        )}
                        {line.supplement && <>
                          <p>已补资料　{line.supplement.value}</p>
                          <p>补件依据　<Evidence value={line.supplement.evidence} /></p>
                        </>}
                        {line.pricingValidUntil && (
                          <p>报价有效至　<time dateTime={line.pricingValidUntil} className="font-mono">
                            {formatDateTime(line.pricingValidUntil, { includeTimeZone: true })}
                          </time></p>
                        )}
                        {expired && <p className="text-destructive">{capabilities.price
                          ? "核价已失效，请重新核价并签收后再验收。"
                          : "核价已失效。你没有本单核价权限，请联系有核价权限的同事重新核价，再由签收人确认。"}</p>}
                      </div>
                      {pricing && !expired && <PricingDetails pricing={pricing} unit={line.unit} />}
                      {editable && <QuoteLineActions {...actionProps} lines={[line]} onCommand={command => save(command, [revision])} />}
                    </div>
                  </td>
                </tr>}
              </Fragment>
            );
          })}
        </tbody>
      </table>}
      {pages > 1 && (
        <div className="flex items-center justify-between gap-2 text-sm">
          <Button type="button" variant="outline" disabled={!index} onClick={() => changePage(index - 1)}>上一页</Button>
          <span role="status">第 {index + 1} / {pages} 页</span>
          <Button type="button" variant="outline" disabled={index + 1 >= pages} onClick={() => changePage(index + 1)}>下一页</Button>
        </div>
      )}
    </>
  );
}
