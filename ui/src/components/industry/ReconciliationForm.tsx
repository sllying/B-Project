import { useEffect, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import type { IndustryArrival } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { IndustryProps } from "@/hooks/useIndustry";
import { formatNumber } from "@/lib/utils";
import { BatchDocumentFields, emptyDocument } from "./BatchDocumentFields";
import { documentHint } from "./BatchLineFields";
import {
  reconciliationCommand,
  type reconciliationIndex,
  type ReconciliationDraft,
  type ReconciliationRow,
} from "./reconciliation-model";

export type ReconciliationContext = Pick<IndustryProps, "batch" | "pending" | "run" | "userId"> & {
  documents: ReturnType<typeof reconciliationIndex>["documents"];
  setEditing: Dispatch<SetStateAction<Map<string, string>>>;
  canReceive: boolean;
  canInspect: boolean;
};

export function ReconciliationForm({ context, row, arrival }: {
  context: ReconciliationContext;
  row: ReconciliationRow;
  arrival?: IndustryArrival;
}) {
  const { batch, userId, pending, run, documents, setEditing } = context;
  const { line } = row;
  const [draft, setDraft] = useState<ReconciliationDraft | null>(null);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(0);
  const sending = useRef(false);
  const open = draft !== null;
  const targetId = arrival ? `inspect:${arrival.id}` : `receive:${line.lineId}`;
  // Keep the row mounted when a filter, page or background update moves it
  // out of view. The form itself owns the draft, never the query cache.
  useEffect(() => {
    if (!open) return;
    setEditing(current => new Map(current).set(targetId, line.lineId));
    return () => setEditing(current => {
      const next = new Map(current);
      next.delete(targetId);
      return next;
    });
  }, [open, targetId, line.lineId, setEditing]);
  const available = arrival?.pending ?? line.reconciliation?.outstanding;
  if (row.problem || available === undefined) return null;
  if (confirmed > batch.version) return <p role="status">已收到登记回执，请等待批次刷新后核对余量。</p>;

  const label = arrival ? "登记质检" : "登记收货";
  const target = arrival?.document ?? line.document;
  const reference = `${target.system} / ${target.number} · 行位 ${target.position}`;
  if (!draft) return available > 0 && (
    <Button size="sm" type="button" className="justify-self-start" variant="outline" disabled={pending}
      aria-label={`${label} · 第 ${line.lineNo} 行 · ${reference}`}
      onClick={() => {
        setError("");
        setDraft({ version: batch.version, quantity: "", qualified: "", rejected: "", document: emptyDocument() });
      }}>
      {label}
    </Button>
  );

  const stale = draft.version !== batch.version;
  function edit(changes: Partial<ReconciliationDraft>) {
    setError("");
    setDraft(current => current && { ...current, ...changes });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || stale || pending || sending.current) return;
    const input = reconciliationCommand(userId, batch, row, arrival?.id ?? null, documents, draft);
    if (typeof input === "string") {
      setError(input);
      return;
    }
    setError("");
    sending.current = true;
    try {
      // A retry can confirm the original write long after this form was edited.
      await run(input, result => {
        if (result.action === input.action && "receipt" in result && result.receipt.batchId === batch.id) {
          setConfirmed(result.receipt.version);
          setDraft(current => current === draft ? null : current);
        }
      });
    } finally {
      sending.current = false;
    }
  }

  const fields = arrival ? (["qualified", "rejected"] as const) : (["quantity"] as const);
  const names = { quantity: "实收", qualified: "合格", rejected: "不合格" };
  return (
    <form className="min-w-0" autoComplete="off" onSubmit={submit}>
      <fieldset disabled={pending} className="grid min-w-0 gap-3 rounded-md bg-muted/50 p-3">
        <legend className="sr-only">{label} · {reference}</legend>
        <p>
          <strong>{arrival ? "到货单" : "采购单"}</strong> <bdi className="font-mono">{reference}</bdi>
          {" · "}{arrival ? "本次到货待检" : "本行未交"} <strong>{formatNumber(available)} {line.unit}</strong>
        </p>
        <div className="grid min-w-0 gap-2 @lg:grid-cols-2">
          {fields.map(name => <label key={name} className="grid min-w-0 gap-1">
            本次{names[name]}量（{line.unit}）
            <Input required inputMode="numeric" name={name} value={draft[name]} className="font-mono"
              onChange={event => edit({ [name]: event.target.value })} />
          </label>)}
        </div>
        {arrival && <p className="text-muted-foreground">没有的项请填 0。分次检验时，余量保留待检。</p>}
        <BatchDocumentFields label={arrival ? "检验" : "到货"} value={draft.document}
          onChange={document => edit({ document })} disabled={pending} />
        <p className="text-xs text-muted-foreground">{documentHint} 请勿登记返点。</p>
        {available <= 0 ? <p role="status">可登记余量已用完，请核对最新记录并关闭草稿。</p>
          : stale ? <p role="alert">批次从版本 {draft.version} 更新到 {batch.version}，请重新核对凭证、分工和余量。</p>
            : error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <Button size="sm" type="button" variant="ghost" onClick={() => setDraft(null)}>取消</Button>
          {available > 0 && (stale
            ? <Button key="review" size="sm" type="button" variant="outline"
                onClick={() => edit({ version: batch.version })}>已核对新版本</Button>
            : <Button key="record" size="sm" type="submit">确认{label}</Button>)}
        </div>
      </fieldset>
    </form>
  );
}
