import type { IndustryDocument, IndustryQuoteLine } from "@paperclipai/shared";
import { Evidence } from "@/components/quotes/QuoteLineFields";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { formatNumber } from "@/lib/utils";
import { BatchDocumentFields } from "./BatchDocumentFields";
import type { LineDraft } from "./batch-lines";

export const documentHint = "各凭证字段仅填内部代号，限 120 位，以英文字母或数字开头，可含 . - _ /。请勿填写供应商、价格或成本信息。";

export function BatchSource({ line, remaining }: { line: IndustryQuoteLine; remaining?: number }) {
  return <div className="grid min-w-0 gap-1 wrap-anywhere">
    <p>
      <strong>询价第 {line.lineNo} 行</strong> · 行版本 {line.lineVersion} · 已签 {formatNumber(line.quantity)} {line.unit}
      {remaining !== undefined && <> · 余 {formatNumber(remaining)} {line.unit}</>}
    </p>
    <p className="font-mono">原品号 {line.originalSku ?? "未记录"} → 规范 SKU {line.sku}</p>
    <p className="text-xs text-muted-foreground">原件 <Evidence value={line.source} /></p>
  </div>;
}

export function PurchaseDocument({ value }: { value: IndustryDocument }) {
  return <p className="wrap-anywhere text-muted-foreground">
    系统 <span className="font-mono">{value.system}</span> · 单号 <span className="font-mono">{value.number}</span>
    {" "}· 行位 <span className="font-mono">{value.position}</span> · 凭证 <Evidence value={value.evidence} />
  </p>;
}

export function BatchLineFields({ draft, line, change, error, warning }: {
  draft: LineDraft; line: IndustryQuoteLine; change: (draft: LineDraft) => void; error?: string; warning?: string;
}) {
  return <div className="grid min-w-0 gap-2">
    <div className="grid min-w-0 gap-2 @lg:grid-cols-2">
      {!line.originalSku && <label className="grid min-w-0 gap-1 @lg:col-span-2">
        据原件补录原品号（仅本批）
        <Input value={draft.originalSku} onChange={event => change({ ...draft, originalSku: event.target.value })} />
      </label>}
      <label className="grid min-w-0 gap-1 wrap-anywhere">登记数量（{line.unit}）
        <Input required inputMode="numeric" value={draft.quantity}
          onChange={event => change({ ...draft, quantity: event.target.value })} />
      </label>
      <label className="grid min-w-0 gap-1">外部结果
        <NativeSelect className="min-w-0 text-base md:text-sm" required value={draft.outcome}
          onChange={event => change({ ...draft, outcome: event.target.value as LineDraft["outcome"] })}>
          <option value="">按已有凭证选择</option>
          <option value="verified">经凭证核实已发生</option>
          <option value="unknown">未知，挂起待核实</option>
        </NativeSelect>
      </label>
    </div>
    <BatchDocumentFields value={draft.document} onChange={document => change({ ...draft, document })} />
    {error && <p className="text-destructive">{error}</p>}
    {warning && <p className="text-destructive">{warning}</p>}
  </div>;
}
