import { useMemo, useState } from "react";
import type { IndustryLine, IndustryLineHistory, QuoteEvidence } from "@paperclipai/shared";
import { Evidence } from "@/components/quotes/QuoteLineFields";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import type { IndustryProps } from "@/hooks/useIndustry";
import { linePageSize } from "@/lib/quote-import";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { QuoteLinePager } from "./QuoteImportPreview";
import { BatchEvidenceFields } from "./BatchDocumentFields";
import { BatchLineFields, BatchSource, PurchaseDocument, documentHint } from "./BatchLineFields";
import { useBatchReview } from "./BatchReview";
import { reconcileInput, retryInput, type Reconcile } from "./batch-check";
import { inspectSelection, sourceIndex, type LineDraft } from "./batch-lines";
import { reportAssigned } from "./report-model";

type ActionProps = IndustryProps & { line: IndustryLine; cancel: () => void };

function Retry(props: ActionProps) {
  const { line, batch, detail, pending, cancel } = props;
  const [draft, setDraft] = useState<LineDraft>(() => ({
    lineVersion: line.lineVersion, originalSku: line.originalSku ?? "", quantity: String(line.quantity),
    document: line.document, outcome: "",
  }));
  const index = useMemo(() => sourceIndex(detail.lines, detail.batches), [detail.lines, detail.batches]);
  const { check, review, error, clearError } = useBatchReview(props, index);
  const source = index.byId.get(line.lineId);
  const report = inspectSelection(new Map([[line.lineId, draft]]), index);
  const problem = report.errors.get(line.lineId);
  if (review) return review;
  return <fieldset disabled={pending} className="grid min-w-0 gap-3">
    <legend className="font-medium">仅更正询价第 {line.lineNo} 行</legend>
    {!source ? <p role="alert">无法核对已签来源，请刷新。</p> : <>
      <BatchSource line={source} remaining={index.remaining.get(line.lineId)} />
      <p className="text-muted-foreground">{documentHint}</p>
      <BatchLineFields draft={draft} line={source} change={next => { clearError(); setDraft(next); }}
        error={problem} warning={report.warnings.get(line.lineId)} />
    </>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" variant="ghost" onClick={cancel}>取消更正</Button>
      <Button type="button" disabled={!source || !!problem || report.lines.length !== 1}
        onClick={() => check(retryInput(detail, batch, line, report.lines[0]))}>仅预检此行</Button>
    </div>
  </fieldset>;
}

function ReconcileUnknown({ line, batch, userId, pending, run, cancel }: ActionProps) {
  const [evidence, setEvidence] = useState<QuoteEvidence>({ source: "", version: "" });
  const [outcome, setOutcome] = useState<Reconcile["outcome"] | "">("");
  const [version, setVersion] = useState(batch.version);
  const [error, setError] = useState("");
  const [recorded, setRecorded] = useState(false);
  const changed = version !== batch.version;
  function submit() {
    if (pending || changed || recorded) return;
    const command = reconcileInput(batch, userId, line, version, outcome, evidence);
    if (typeof command === "string") return setError(command);
    setError("");
    void run(command, () => setRecorded(true));
  }
  if (recorded) return <p role="status">已收到核实回执，请核对最新批次记录。</p>;
  return <fieldset disabled={pending} className="grid min-w-0 gap-3" onChange={() => setError("")}>
    <legend className="font-medium">核实询价第 {line.lineNo} 行的外部结果</legend>
    <p>请核对独立的新凭证。仍无法确定时请保持挂起，不能重复登记。</p>
    <p className="text-muted-foreground">{documentHint}</p>
    <BatchEvidenceFields label="核实凭证" value={evidence} onChange={setEvidence} />
    <label className="grid min-w-0 gap-1">
      核实结论
      <NativeSelect className="min-w-0 text-base md:text-sm" value={outcome}
        onChange={event => setOutcome(event.target.value as Reconcile["outcome"] | "")}>
        <option value="">选择有凭证支持的结论</option>
        <option value="verified">已发生，转为内部登记</option>
        <option value="not_executed">未执行，转为可更正</option>
      </NativeSelect>
    </label>
    {changed && <div role="alert">
      批次版本已变化，请先核对上方最新记录。
      <Button type="button" variant="link" onClick={() => setVersion(batch.version)}>已核对版本 {batch.version}</Button>
    </div>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" variant="ghost" onClick={cancel}>保持挂起</Button>
      <Button type="button" disabled={!outcome || changed} onClick={submit}>确认核实结论</Button>
    </div>
  </fieldset>;
}

function RecordDetails({ record }: { record: IndustryLineHistory }) {
  return <div className="grid min-w-0 gap-1 wrap-anywhere">
    <p className="font-medium">
      {{ unknown: "未知 · 待核实", failed: "登记失败", registered: "已登记" }[record.status]} · {formatNumber(record.quantity)} {record.unit}
      {" "}· 批次版本 {record.batchVersion}
    </p>
    {record.reason && <p className="text-destructive">{record.reason}</p>}
    <PurchaseDocument value={record.document} />
    {record.evidence && <p>核实凭证 <Evidence value={record.evidence} /></p>}
    <p className="text-xs text-muted-foreground">
      经办 <span className="font-mono">{record.actorUserId.slice(0, 8)}</span> ·{" "}
      <time dateTime={record.updatedAt} className="font-mono">{formatDateTime(record.updatedAt, { includeTimeZone: true })}</time>
    </p>
  </div>;
}

export function BatchRecovery(props: IndustryProps) {
  const { batch, detail, pending } = props;
  const [page, setPage] = useState(0);
  const [edit, setEdit] = useState<Pick<IndustryLine, "lineId" | "status" | "batchVersion"> | null>(null);
  const follow = reportAssigned(batch, props.userId, "follow");
  const exceptions = useMemo(() => batch.lines.filter(line => line.status !== "registered"), [batch.lines]);
  const current = Math.max(0, Math.min(page, Math.ceil(exceptions.length / linePageSize) - 1));
  const active = edit && (edit.status === "unknown" ? follow : detail.canManage) &&
    exceptions.find(line => line.lineId === edit.lineId && line.status === edit.status &&
      line.batchVersion === edit.batchVersion);
  const rows = active ? [active] : exceptions.slice(current * linePageSize, (current + 1) * linePageSize);
  const cancel = () => setEdit(null);
  return <section className="grid min-w-0 gap-3">
    <h3 className="font-medium">已登记 {batch.registered} · 未知 {batch.unknown} · 失败 {batch.failed}</h3>
    <p className="text-muted-foreground">
      已登记明细和凭证见“收货与质检”。未知行由跟单人凭新证据核实，失败行由公司所有者单独预检补跑。
    </p>
    {!active && <QuoteLinePager count={exceptions.length} page={current} onPage={setPage}
      onJump={offset => setPage(Math.floor(offset / linePageSize))} />}
    {rows.map(line => {
      const prior = line.history.filter(item => item.batchVersion !== line.batchVersion);
      const retry = line.status === "failed" && detail.canManage;
      const reconcile = line.status === "unknown" && follow;
      return <article key={line.lineId} className="grid min-w-0 gap-2 border-t pt-3">
        <BatchSource line={{ ...line, quantity: line.acceptedQuantity }} />
        <RecordDetails record={line} />
        {!!prior.length && <details>
          <summary className="cursor-pointer">此前记录（{prior.length}）</summary>
          <div className="grid min-w-0 gap-3 py-2">
            {prior.map(record => <div key={record.batchVersion}>
              <p className="wrap-anywhere font-mono">{record.originalSku ?? "原品号缺失"} → {record.sku} · 行版本 {record.lineVersion}</p>
              <RecordDetails record={record} />
            </div>)}
          </div>
        </details>}
        {active ? <>
          {retry && <Retry {...props} line={line} cancel={cancel} />}
          {reconcile && <ReconcileUnknown {...props} line={line} cancel={cancel} />}
        </> : (retry || reconcile) && <Button className="justify-self-start" variant="outline" type="button"
          disabled={pending} onClick={() => setEdit({ lineId: line.lineId, status: line.status, batchVersion: line.batchVersion })}>
          {retry ? "更正此行" : "核实外部结果"}
        </Button>}
      </article>;
    })}
  </section>;
}
