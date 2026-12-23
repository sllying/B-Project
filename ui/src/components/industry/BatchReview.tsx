import { useEffect, useRef, useState } from "react";
import { industryCommandSchema, type IndustryReceipt } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import type { IndustryBatchProps } from "@/hooks/useIndustry";
import { linePageSize } from "@/lib/quote-import";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { QuoteLinePager } from "./QuoteImportPreview";
import { industryRoleLabels } from "./IndustryAssignments";
import { ReportScheduleSummary } from "./ReportScheduleFields";
import { BatchSource, PurchaseDocument } from "./BatchLineFields";
import { checkScope, reviewSelection, type Precheck } from "./batch-check";
import type { SourceIndex } from "./batch-lines";

type Review = NonNullable<ReturnType<typeof reviewSelection>>;

export function useBatchReview(props: IndustryBatchProps, index: SourceIndex) {
  const { pending, detail, batch, run } = props;
  const [checked, setChecked] = useState<Review | null>(null);
  const [error, setError] = useState("");

  async function check(input: Precheck | string) {
    if (pending) return;
    if (typeof input === "string") return setError(input);
    const problem = checkScope(detail, batch, input, Date.now());
    if (problem) return setError(problem);
    if (!industryCommandSchema.safeParse(input).success) return setError("请核对分工、回执周期、数量和凭证。");
    setError("");
    const result = await run(input);
    if (!result) return;
    const preview = "preflight" in result && result.action === input.action && reviewSelection(input, result.preflight);
    if (!preview) return setError("无法核对预检与选中明细，请刷新重新预检。");
    setChecked(preview);
  }

  return {
    check, error, clearError: () => setError(""),
    review: checked && <BatchReview {...props} checked={checked} index={index} back={() => setChecked(null)} />,
  };
}

function BatchReview({ pending, run, batch, detail, checked, index, back }: IndustryBatchProps & {
  checked: Review; index: SourceIndex; back: () => void;
}) {
  const { input, command, rows, failed, registered, unknown } = checked;
  const [page, setPage] = useState(0);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [receipt, setReceipt] = useState<IndustryReceipt | null>(null);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const summary = <>共 {rows.length} 行 · {registered} 行内部登记 · {unknown} 行挂起 · {failed} 行失败</>;
  if (receipt) return <div role="status" className="grid gap-1">
    <strong>{receipt.replayed ? "已查回原登记结果" : "已收到内部登记回执"}</strong>
    <p>{summary}</p>
    <p className="break-all font-mono">批次 {receipt.batchId} · 版本 {receipt.version}</p>
    {!batch && <p>返回本人任务可查看本批跟办情况。</p>}
  </div>;

  const stale = checkScope(detail, batch, input, Date.now()) ||
    (rows.some(({ line }) => index.byId.get(line.lineId)?.lineVersion !== line.lineVersion)
      ? "已签行有变化，请重新预检。" : "");
  const names = new Map(detail.candidates.map(item => [item.userId, item.name]));
  const opening = input.action === "preflight";
  const assignments = opening ? input.assignments : batch?.assignments;
  const schedule = opening ? input.schedule : batch?.schedule;
  const displayed = failuresOnly ? rows.filter(row => row.verdict.status === "failed") : rows;

  async function confirm() {
    if (pending || stale || !command || error) return;
    const problem = checkScope(detail, batch, input, Date.now());
    if (problem) return setError(problem);
    const result = await run(command, response => {
      if ("receipt" in response) setReceipt(response.receipt);
    });
    if (!result) setError("未取得登记回执。请先核对上方提示和最新记录。");
  }

  return <section className="grid min-w-0 gap-3">
    <h3 ref={heading} tabIndex={-1} className="font-medium">核对服务端预检结果 · {summary}</h3>
    <p className="break-all text-xs text-muted-foreground">确认摘要 <span className="font-mono">{checked.digest}</span></p>
    {stale ? <p role="alert" className="text-destructive">{stale}</p> : <>
      <ul className="grid gap-1 wrap-anywhere">
        {assignments?.map(item => <li key={item.role}>
          {industryRoleLabels[item.role]} · {names.get(item.userId)} <span className="font-mono">{item.userId.slice(0, 8)}</span>
          {" "}至 <span className="font-mono">{formatDateTime(item.expiresAt, { includeTimeZone: true })}</span>
        </li>)}
      </ul>
      {schedule && <ReportScheduleSummary schedule={schedule} />}
      {!!failed && command && <Button type="button" className="justify-self-start" variant="outline" size="sm"
        onClick={() => { setFailuresOnly(!failuresOnly); setPage(0); }}>
        {failuresOnly ? "返回全部预检行" : `只看失败（${failed}）`}
      </Button>}
      <QuoteLinePager count={displayed.length} page={page} onPage={setPage}
        onJump={offset => setPage(Math.floor(offset / linePageSize))} />
      <div className="divide-y divide-border">
        {displayed.slice(page * linePageSize, (page + 1) * linePageSize).map(({ line, verdict }) => {
          const source = index.byId.get(line.lineId)!;
          return <div key={line.lineId} className="grid gap-1 py-2 wrap-anywhere">
            <BatchSource line={source} />
            {!source.originalSku && <p>本批补录原品号 <span className="font-mono">{line.originalSku ?? "缺失"}</span></p>}
            <PurchaseDocument value={line.document} />
            <p>{formatNumber(line.quantity)} {line.unit} · 外部{line.outcome === "verified" ? "已核实发生" : "结果未知"} ·{" "}
              {verdict.status === "failed"
                ? <strong className="text-destructive">预检失败 · {verdict.reason ?? "请核对原件和凭证"}</strong>
                : line.outcome === "unknown" ? "将挂起，等待跟单人核实" : "可内部登记"}</p>
          </div>;
        })}
      </div>
      <p>{!command ? "没有可登记的明细，请返回更正。"
        : "只记录已有凭证及核实状态，不会发起外部交易。"}
        {!!failed && command && " 失败行会保留在本批，可单独更正补跑。"}
        {!!unknown && " 未知行占用余量，核实前无法补跑。"}</p>
    </>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" disabled={pending} variant="ghost" onClick={back}>返回修改</Button>
      <Button type="button" disabled={pending || !command || !!stale || !!error || failuresOnly} onClick={confirm}>
        {opening ? `确认开批 · ${rows.length} 行` : "确认仅补跑此行"}
      </Button>
    </div>
  </section>;
}
