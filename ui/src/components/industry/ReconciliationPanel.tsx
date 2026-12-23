import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { IndustryArrival, IndustryDocument, IndustryLine, IndustryLineHistory } from "@paperclipai/shared";
import { industryExpired } from "@/api/industry";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Evidence } from "@/components/quotes/QuoteLineFields";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import type { IndustryProps } from "@/hooks/useIndustry";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { linePageSize } from "@/lib/quote-import";
import { cn, formatDateTime, formatNumber } from "@/lib/utils";
import { PurchaseDocument } from "./BatchLineFields";
import { industryRoleLabels } from "./IndustryAssignments";
import { QuoteLinePager } from "./QuoteImportPreview";
import { ReconciliationForm, type ReconciliationContext } from "./ReconciliationForm";
import { assigned, reconciliationDuties, reconciliationIndex, type ReconciliationRow } from "./reconciliation-model";

function lineNumber(line: IndustryLine) {
  return `R${String(line.lineNo).padStart(2, "0")}`;
}

function DocumentRef({ label, document }: { label: string; document: IndustryDocument }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
      <span className="font-medium">{label}</span>
      <PurchaseDocument value={document} />
    </div>
  );
}

const ActorName = createContext<(actor: string) => string>(() => "姓名不可见");

function Recorded({ at, version, actor }: { at: string; version: number; actor: string }) {
  const actorName = useContext(ActorName);
  return (
    <p className="text-xs text-muted-foreground">
      批次版本 {version} · <time className="font-mono" dateTime={at}>
        {formatDateTime(at, { includeSeconds: true, includeTimeZone: true })}
      </time> · 登记人 <bdi>{actorName(actor)}</bdi>
    </p>
  );
}

const purchaseStatus = { registered: "已登记", failed: "登记失败", unknown: "结果待核实" };

function Purchase({ record }: { record: IndustryLineHistory }) {
  return (
    <>
      <DocumentRef label="采购单" document={record.document} />
      {record.evidence && <p>核实依据 <Evidence value={record.evidence} /></p>}
      <Recorded at={record.updatedAt} version={record.batchVersion} actor={record.actorUserId} />
    </>
  );
}

function PurchaseHistory({ line }: { line: IndustryLine }) {
  const prior = line.history.filter(entry => entry.batchVersion !== line.batchVersion);
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer py-1 font-medium">明细编号{prior.length ? `与此前采购记录（${prior.length}）` : ""}</summary>
      <p className="text-xs text-muted-foreground">询价行 ID <bdi className="font-mono">{line.lineId}</bdi></p>
      <ol className="divide-y divide-border">
        {prior.map(entry => (
          <li key={entry.batchVersion} className="grid min-w-0 gap-1 py-2">
            <p>{purchaseStatus[entry.status]} · {formatNumber(entry.quantity)} {entry.unit} · 询价行版本 {entry.lineVersion}</p>
            <p className="font-mono">原品号 {entry.originalSku ?? "未记录"} → 规范 SKU {entry.sku}</p>
            {entry.reason && <p className="text-destructive">{entry.reason}</p>}
            <Purchase record={entry} />
          </li>
        ))}
      </ol>
    </details>
  );
}

function Arrival({ context, row, arrival }: {
  context: ReconciliationContext; row: ReconciliationRow; arrival: IndustryArrival;
}) {
  const { unit } = row.line;
  return (
    <li className="grid min-w-0 gap-2 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <DocumentRef label="到货单" document={arrival.document} />
        <p className="tabular-nums">实收 {formatNumber(arrival.quantity)} {unit} · 待检 {formatNumber(arrival.pending)} {unit}</p>
      </div>
      <Recorded at={arrival.createdAt} version={arrival.batchVersion} actor={arrival.actorUserId} />
      {arrival.inspections.length > 0 && (
        <ol aria-label="本次到货的检验记录" className="grid min-w-0 gap-3 border-l pl-3">
          {arrival.inspections.map(inspection => (
            <li key={inspection.id} className="grid min-w-0 gap-1">
              <DocumentRef label="检验单" document={inspection.document} />
              <p className="tabular-nums">
                合格 {formatNumber(inspection.qualified)} {unit} ·{" "}
                <span className={cn(inspection.rejected > 0 && "font-medium text-destructive")}>
                  不合格 {formatNumber(inspection.rejected)} {unit}
                </span>
              </p>
              <Recorded at={inspection.createdAt} version={inspection.batchVersion} actor={inspection.actorUserId} />
            </li>
          ))}
        </ol>
      )}
      {context.canInspect && <ReconciliationForm context={context} row={row} arrival={arrival} />}
    </li>
  );
}

function Balance({ line }: { line: IndustryLine }) {
  const values = line.reconciliation;
  if (!values) return null;
  const quantities = [
    ["已订", line.quantity], ["已到", values.received], ["未交", values.outstanding],
    ["待检", values.pending], ["合格", values.qualified], ["不合格", values.rejected],
  ] as const;
  return (
    <dl className="grid min-w-0 grid-cols-3 gap-2 rounded-md bg-muted/50 p-3 @xl:grid-cols-6">
      {quantities.map(([label, amount]) => (
        <div key={label} className="grid min-w-0 content-start gap-1">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className={cn("font-mono font-medium", label === "不合格" && amount > 0 && "text-destructive")}>
            {formatNumber(amount)} {line.unit}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function PurchaseRow({ context, row }: { context: ReconciliationContext; row: ReconciliationRow }) {
  const { line, problem } = row;
  const values = line.reconciliation;
  const [opened, setOpened] = useState(false);
  return (
    <article className="grid min-w-0 gap-2 py-4">
      <h4 className="flex flex-wrap items-baseline gap-2 font-medium">
        <span className="font-mono">{lineNumber(line)}</span>
        <span>原品号 <bdi className="whitespace-pre-wrap font-mono">{line.originalSku ?? "未记录"}</bdi></span>
        <span>→ 规范 SKU <bdi className="whitespace-pre-wrap font-mono">{line.sku}</bdi></span>
        <span className="font-mono text-xs text-muted-foreground">批次 {context.batch.id.slice(0, 8)}</span>
      </h4>
      <p className="text-xs text-muted-foreground">
        询价行版本 {line.lineVersion} · 原单已验收 {formatNumber(line.acceptedQuantity)} {line.unit} · 来源 <Evidence value={line.source} />
      </p>
      <Balance line={line} />
      {problem ? <p role="alert" className="text-destructive">{problem} 已暂停本行登记，请核对后刷新。</p>
        : values && (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {values.outstanding > 0 && <span>未交部分需跟单，到货后按实收登记。</span>}
            {values.pending > 0 && <span>待检部分需按到货凭证分次核对。</span>}
            {values.rejected > 0 && <strong className="text-destructive">不合格部分需跟单人核实处理，不计入未交或待检。</strong>}
            {!values.outstanding && !values.pending && !values.rejected && <span>已到齐，检验记录全部合格。</span>}
          </div>
        )}
      <Purchase record={line} />
      <PurchaseHistory line={line} />
      {context.canReceive && <ReconciliationForm context={context} row={row} />}
      {values && (values.arrivals.length ? (
        <details onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
          <summary className="cursor-pointer py-1 font-medium">
            到货与检验记录 · {values.arrivals.length} 笔到货
            {values.pending > 0 && context.canInspect && " · 可登记质检"}
          </summary>
          {opened && <ol className="divide-y divide-border">
            {values.arrivals.map(arrival => <Arrival key={arrival.id} context={context} row={row} arrival={arrival} />)}
          </ol>}
        </details>
      ) : <p className="text-muted-foreground">暂无到货记录，收货登记后才能核对检验凭证。</p>)}
    </article>
  );
}

const filters = {
  all: "全部已登记行", outstanding: "未交", pending: "待检", rejected: "不合格", problem: "凭证异常", editing: "有草稿",
};

function ReconciliationList({ batch, userId, pending, run, detail }: IndustryProps) {
  const [filter, setFilter] = useState<keyof typeof filters>("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [editing, setEditing] = useState(() => new Map<string, string>());
  const draftRows = new Set(editing.values());
  const { rows, documents } = useMemo(() => reconciliationIndex(batch.lines), [batch.lines]);
  const names = useMemo(() => detail.canManage
    ? new Map(detail.candidates.map(({ userId, name }) => [userId, name] as const))
    : null, [detail.canManage, detail.candidates]);
  const actorName = useCallback((actor: string) =>
    actor === userId ? "本人" : names?.get(actor)?.trim() || "姓名不可见", [userId, names]);
  const duties = reconciliationDuties(batch, userId, names);
  const canReceive = duties.receive?.status === "active" && duties.receive.mine;
  const canInspect = duties.inspect?.status === "active" && duties.inspect.mine;
  const context = { batch, userId, pending, run, documents, setEditing, canReceive, canInspect };
  const search = query.trim().toLowerCase();
  const matches = rows.filter(({ line, problem }) => {
    if (filter === "problem" && !problem) return false;
    if (filter === "editing" && !draftRows.has(line.lineId)) return false;
    if ((filter === "outstanding" || filter === "pending" || filter === "rejected") && !line.reconciliation?.[filter]) return false;
    return !search || [lineNumber(line), line.originalSku, line.sku, line.document.number]
      .some(value => value?.toLowerCase().includes(search));
  });
  const current = Math.min(page, Math.max(0, Math.ceil(matches.length / linePageSize) - 1));
  const start = current * linePageSize;
  const visible = new Set(matches.slice(start, start + linePageSize));
  return (
    <section aria-label="到料三方核对" className={cn(ANALYTICS_NO_CAPTURE_CLASS, "@container grid min-w-0 gap-3 text-sm wrap-anywhere")}>
      <div className="grid min-w-0 gap-1">
        <h3 className="font-semibold">到料三方核对 · {rows.length} 行已登记采购</h3>
        {!canReceive && !canInspect && <p>本人仅可查看本批到料记录。</p>}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {(["follow", "receive", "inspect"] as const).map(role => {
            const duty = duties[role];
            if (!duty) return null;
            if (duty.status === "vacant") return <span key={role}>{industryRoleLabels[role]} · 待指定</span>;
            const active = duty.status === "active";
            return <span key={role} className={cn(!active && "text-destructive")}>
              {industryRoleLabels[role]} · {active ? <bdi>{duty.name}</bdi> :
                duty.status === "expired" ? "分工已到期，当前不可选" : "原分工已失效，当前不可选"}
              {active ? " · 至 " : " · 原截止 "}
              <time dateTime={duty.expiresAt} className="font-mono">{formatDateTime(duty.expiresAt)}</time>
            </span>;
          })}
        </div>
      </div>
      {!rows.length ? <p className="text-muted-foreground">本批暂无已登记采购行。请先核对采购凭证和登记结果。</p> : (
        <>
          <CollectionToolbar ariaLabel="筛选本批采购行"
            search={<ToolbarSearch label="查找本批采购行" placeholder="行号、SKU 或采购单号" query={query}
              clearLabel="清除查找内容" onQueryChange={value => { setQuery(value); setPage(0); }} />}
            controls={<NativeSelect aria-label="按核对结果筛选" className="w-auto text-base md:text-sm" value={filter}
              onChange={event => { setFilter(event.target.value as keyof typeof filters); setPage(0); }}>
              {Object.entries(filters).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </NativeSelect>}
            feedback={<div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground" role="status">符合条件 {matches.length} / {rows.length} 行
                {draftRows.size > 0 && ` · 本批有草稿 ${draftRows.size} 行`}
              </span>
              <QuoteLinePager page={current} count={matches.length} onPage={setPage}
                onJump={index => setPage(Math.floor(index / linePageSize))} />
            </div>}
          />
          <ActorName.Provider value={actorName}>
            <div className="min-w-0 divide-y divide-border">
              {rows.map(row => (visible.has(row) || draftRows.has(row.line.lineId)) &&
                <div key={row.line.lineId} hidden={!visible.has(row)}>
                  <PurchaseRow context={context} row={row} />
                </div>)}
            </div>
          </ActorName.Provider>
          {!matches.length && <div>没有匹配的已登记行。
            <Button type="button" variant="link" onClick={() => { setQuery(""); setFilter("all"); setPage(0); }}>
              清除筛选
            </Button>
          </div>}
        </>
      )}
    </section>
  );
}

export function ReconciliationPanel(props: IndustryProps) {
  const { companyId, userId, board, detail } = props;
  const batch = detail.batches.find(item => item.id === props.batch.id);
  if (!userId || board.companyId !== companyId || detail.companyId !== companyId || board.viewerRevision !== detail.viewerRevision ||
      board.canManage !== detail.canManage || !batch || batch.version !== props.batch.version ||
      batch.quoteId !== detail.quoteId || batch.issueId !== detail.issueId || industryExpired(board) || industryExpired(detail) ||
      (!detail.canManage && !batch.roles.some(role => role !== "review" && assigned(batch, userId, role)))) return null;
  const scope = JSON.stringify([companyId, userId, detail.viewerRevision, detail.quoteId, batch.id]);
  return <ReconciliationList key={scope} {...props} batch={batch} />;
}
