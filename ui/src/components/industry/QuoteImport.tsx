import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { mapRecord, type QuoteDraft } from "@/lib/quote-import";
import {
  columnLabels, columns, fallback, inputLine, likelyHeader, mappingError, maxEditorLength, maxImportBytes,
  readQuoteFile, readQuoteTable, sourceWindow, suggestMapping, TableError, unassigned, type Mapping, type Separator,
} from "@/lib/quote-import-table";
import { QuoteImportPreview } from "./QuoteImportPreview";

type Props = {
  issueId: string;
  customer: string;
  existing: QuoteDraft[];
  checking: boolean;
  onCancel: () => void;
  onConfirm: (rows: QuoteDraft[]) => void;
};

export function QuoteImport(props: Props) {
  const [text, setText] = useState("");
  const [separator, setSeparator] = useState<Separator>("auto");
  const [table, setTable] = useState<ReturnType<typeof readQuoteTable>>();
  const [error, setError] = useState("");
  const [file, setFile] = useState<File>();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [windowRange, setWindowRange] = useState<ReturnType<typeof sourceWindow>>();
  const compact = text.length > maxEditorLength;

  useLayoutEffect(() => {
    if (!file) return;
    return readQuoteFile(file, (content, message) => {
      setText(content);
      setError(message);
      setFile(undefined);
    });
  }, [file]);

  function readFile(file: File) {
    if (!/\.(csv|tsv)$/i.test(file.name) || !file.size || file.size > maxImportBytes) {
      setError("请选择非空的 CSV 或 TSV 文件，单次不超过 10 MiB。");
      return;
    }
    setFile(file);
    setError("");
  }

  function edit(offset?: number) {
    setTable(undefined);
    if (offset === undefined) return;
    const range = compact ? sourceWindow(text, offset) : undefined;
    setWindowRange(range);
    const position = offset - (range?.start ?? 0);
    requestAnimationFrame(() => {
      const input = textarea.current;
      if (!input) return;
      const end = input.value.indexOf("\n", position);
      input.focus();
      input.setSelectionRange(position, end < 0 ? input.value.length : end);
    });
  }

  function read() {
    try {
      setTable(readQuoteTable(text, separator));
      setError("");
    } catch (cause) {
      setError(cause instanceof TableError ? cause.message : "无法解析，请核对分隔符和原文。");
      if (cause instanceof TableError) edit(cause.offset);
    }
  }

  return (
    <section className="grid min-w-0 gap-3 border-y py-3" aria-label="批量导入">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium">批量导入</h2>
        <Button type="button" variant="ghost" size="sm" onClick={props.onCancel}>取消导入</Button>
      </div>
      {table ? <ColumnMapping {...props} table={table} edit={edit} /> : <>
        <p className="text-muted-foreground">仅在本页解析 UTF-8 文件。每次最多 10 MiB、5 万行（含表头）、256 列、50 万个单元格。整单提交另按映射后的内容计算，最多 10 MiB。请勿导入成本、底价及供应商资料。</p>
        <div className="grid items-end gap-3 md:grid-cols-2">
          <label className="grid min-w-0 gap-1">
            选择 CSV 或 TSV 文件
            <Input type="file" accept=".csv,.tsv" disabled={!!file || !!text} onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) readFile(file);
            }} />
          </label>
          <label className="grid gap-1">
            分隔符
            <NativeSelect className="text-base md:text-sm" value={separator}
              onChange={event => setSeparator(event.target.value as Separator)}>
              <option value="auto">自动识别</option>
              <option value=",">逗号（CSV）</option>
              <option value={"\t"}>制表符（TSV）</option>
            </NativeSelect>
          </label>
        </div>
        {compact ? <div className="grid gap-2">
          <p>已在本页载入大表，原文不全部展开。识别后可定位格式问题，预检时可逐行修改。</p>
          {windowRange ? <>
            <label className="grid min-w-0 gap-1">
              仅编辑定位处的原文片段，其余内容保留
              <Textarea ref={textarea} spellCheck={false} className="max-h-48 font-mono"
                defaultValue={text.slice(windowRange.start, windowRange.end)} />
            </label>
            <div className="flex items-center justify-between gap-2">
              <Button type="button" variant="ghost" onClick={() => setWindowRange(undefined)}>取消修改</Button>
              <Button type="button" variant="outline" onClick={() => {
                if (!textarea.current) return;
                setText(text.slice(0, windowRange.start) + textarea.current.value + text.slice(windowRange.end));
                setWindowRange(undefined);
                setError("");
              }}>应用修改</Button>
            </div>
          </> : <Button type="button" className="justify-self-start" variant="outline" onClick={() => edit(0)}>检查首行</Button>}
        </div> : <label className="grid min-w-0 gap-1">
          粘贴或编辑原文
          <Textarea ref={textarea} spellCheck={false} className="max-h-48 font-mono" disabled={!!file} value={text}
            onPaste={event => {
              const paste = event.clipboardData.getData("text/plain");
              if (text.length + paste.length <= maxEditorLength) return;
              event.preventDefault();
              const { selectionStart, selectionEnd } = event.currentTarget;
              setText(text.slice(0, selectionStart) + paste.replace(/\r\n?/g, "\n") + text.slice(selectionEnd));
              setError("");
            }}
            onChange={event => { setText(event.target.value); setError(""); }}
            placeholder="无表头五列依次为品号、数量、单位、来源及行号、来源版本" />
        </label>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <Button type="button" variant="ghost" disabled={!!file || !text || !!windowRange}
            onClick={() => { setText(""); setError(""); }}>清空原文</Button>
          <Button type="button" disabled={!!file || !text || !!windowRange} onClick={read}>{file ? "正在读取…" : "识别列"}</Button>
        </div>
      </>}
    </section>
  );
}

const alternatives = {
  original: "", sku: "沿用原品号", quantity: "本批不导入数量", unit: "",
  source: "统一填写来源", row: "来源已含行号", version: "统一填写版本",
};

function ColumnMapping({ table, edit, issueId, customer, existing, checking, onConfirm }: Props & {
  table: ReturnType<typeof readQuoteTable>; edit: (offset?: number) => void;
}) {
  const { records, delimiter } = table;
  const first = records[0];
  const [header, setHeader] = useState(() => likelyHeader(first));
  const [mapping, setMapping] = useState<Mapping>(() => suggestMapping(first, header));
  const [omitQuantity, setOmitQuantity] = useState(false);
  const [common, setCommon] = useState({ source: "", version: "" });
  const [preview, setPreview] = useState<QuoteDraft[]>();
  const width = first.cells.length;
  const rows = useMemo(() => header ? records.slice(1) : records, [header, records]);
  const malformed = useMemo(() => rows.filter(row => row.cells.length !== width), [rows, width]);
  if (preview) return <QuoteImportPreview initial={preview} issueId={issueId} customer={customer} existing={existing} checking={checking}
    onBack={() => setPreview(undefined)} onConfirm={onConfirm} />;

  const used = new Set(Object.values(mapping));
  const sample = first.cells.map(name => name.length > 120 ? name.slice(0, 120) + "…" : name || "（空）");
  const names = sample.map((name, i) => `第 ${i + 1} 列 · ${name}`);
  const unused = names.filter((_, i) => !used.has(i));
  const problem = mappingError(mapping, omitQuantity);
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <span>{delimiter === "," ? "CSV" : "TSV"} · {width} 列 · {rows.length} 行明细</span>
        <label className="flex items-center gap-2">
          <Checkbox checked={header} onCheckedChange={value => {
            setHeader(value === true);
            setOmitQuantity(false);
            setMapping(suggestMapping(first, value === true));
          }} />
          首行是表头，不计入明细
        </label>
      </div>
      <p className="break-all text-muted-foreground">首行预览　{sample.join(" ｜ ")}</p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {columns.map(name => (
          <div key={name} className="grid min-w-0 content-start gap-1">
            <label className="grid min-w-0 gap-1">
              {columnLabels[name]}
              <NativeSelect className="min-w-0 text-base md:text-sm" value={mapping[name]}
                onChange={event => {
                  if (name === "quantity") setOmitQuantity(false);
                  setMapping({ ...mapping, [name]: Number(event.target.value) });
                }}>
                <option value={unassigned}>请选择</option>
                {alternatives[name] && <option value={fallback}>{alternatives[name]}</option>}
                {name === "row" && <option value={inputLine}>使用本次输入行号（含表头）</option>}
                {names.map((label, i) => <option key={i} value={i}>{label}</option>)}
              </NativeSelect>
            </label>
            {(name === "version" || name === "source") && mapping[name] === fallback &&
              <Input aria-label={alternatives[name]} placeholder={alternatives[name]} value={common[name]} maxLength={name === "source" ? 500 : 120}
                onChange={event => setCommon({ ...common, [name]: event.target.value })} />}
          </div>
        ))}
      </div>
      {mapping.quantity === fallback && <label className="flex items-center gap-2">
        <Checkbox checked={omitQuantity} onCheckedChange={value => setOmitQuantity(value === true)} />
        确认本批 {rows.length} 行全部留空数量，后续逐行补充
      </label>}
      {!!unused.length && <p className="break-all text-muted-foreground">以下 {unused.length} 列不会带入明细　{unused.join(" ｜ ")}</p>}
      {!rows.length && <p role="alert" className="text-destructive">表头下没有明细，请核对首行设置。</p>}
      {!!malformed.length && <div className="flex flex-wrap items-center gap-2 text-destructive" role="alert">
        {malformed.length} 行列数不符。输入第 {malformed[0].line} 行有 {malformed[0].cells.length} 列，应为 {width} 列。请检查空行、分隔符和引号。
        <Button type="button" variant="outline" size="sm" onClick={() => edit(malformed[0].offset)}>定位到原文</Button>
      </div>}
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" onClick={() => edit()}>返回原文</Button>
        <Button type="button" disabled={!rows.length || !!malformed.length || !!problem}
          onClick={() => setPreview(rows.map(row => mapRecord(row, mapping, common)))}>预检明细</Button>
      </div>
    </>
  );
}
