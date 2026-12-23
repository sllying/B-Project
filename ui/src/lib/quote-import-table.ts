// The attachment preview parser assumes comma-separated, display-only data.
// Import needs strict quoting, physical positions and lossless TSV as well.
export type Separator = "auto" | "," | "\t";
export type RecordRow = { cells: string[]; line: number; offset: number };
export const maxImportBytes = 10 * 1024 * 1024;
export const maxEditorLength = 32 * 1024;

// For large inputs, expose just the affected physical line. A pathological
// single line is edited in a bounded window without splitting a surrogate pair.
export function sourceWindow(text: string, offset: number) {
  const before = offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
  const after = text.indexOf("\n", offset);
  let start = Math.max(before, offset - maxEditorLength / 2);
  let end = Math.min(after < 0 ? text.length : after, start + maxEditorLength);
  if (start > before && /[\udc00-\udfff]/.test(text[start])) start++;
  if (end < text.length && /[\udc00-\udfff]/.test(text[end])) end--;
  return { start, end };
}

// Owned by the mounted import step. Closing it (including on access/scope
// changes) detaches callbacks before aborting the in-flight local read.
export function readQuoteFile(file: File, done: (text: string, error: string) => void) {
  const reader = new FileReader();
  reader.onerror = () => done("", "读取失败，请重选文件或直接粘贴。");
  reader.onload = () => {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(reader.result as ArrayBuffer);
      if (text.includes("\0")) throw new Error();
    } catch {
      done("", "无法识别文件编码，请另存为 UTF-8 或直接粘贴。");
      return;
    }
    done(text.replace(/\r\n?/g, "\n"), "");
  };
  reader.readAsArrayBuffer(file);
  return () => {
    reader.onload = null;
    reader.onerror = null;
    reader.abort();
  };
}

export class TableError extends Error {
  constructor(message: string, readonly offset: number) {
    super(message);
  }
}

function detectSeparator(text: string) {
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') i++;
      else if (quoted || i === 0 || (i === 1 && text[0] === "\uFEFF") || text[i - 1] === ",") quoted = !quoted;
    }
    if (!quoted && char === "\t") return "\t";
    if (!quoted && (char === "\r" || char === "\n")) break;
  }
  return ",";
}

export function readQuoteTable(text: string, separator: Separator) {
  if (!text.trim()) throw new TableError("请先选择文件或粘贴明细。", 0);
  if (text.length > maxImportBytes || new Blob([text]).size > maxImportBytes) throw new TableError("原文超过 10 MiB，请精简后导入。", 0);
  const delimiter = separator === "auto" ? detectSeparator(text) : separator;
  const records: RecordRow[] = [];
  let line = 1;
  let i = text.startsWith("\uFEFF") ? 1 : 0;
  let count = 0;
  while (i < text.length) {
    const record = { line, offset: i, cells: [] as string[] };
    if (records.length >= 50_000) throw new TableError("每次最多预检 5 万行（含表头），请分批导入。", i);
    while (true) {
      if (record.cells.length >= 256 || ++count > 500_000) {
        throw new TableError("每次最多预检 256 列、50 万个单元格，请精简或分批导入。", i);
      }
      const start = i;
      if (text[i] === '"') {
        i++;
        while (i < text.length) {
          if (text[i] === '"') {
            if (text[i + 1] !== '"') break;
            i++;
          } else if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n")) {
            line++;
          }
          i++;
        }
        if (i === text.length) throw new TableError(`第 ${record.line} 行的引号未闭合。`, start);
        record.cells.push(text.slice(start + 1, i).replaceAll('""', '"'));
        i++;
        if (i < text.length && ![delimiter, "\r", "\n"].includes(text[i])) {
          throw new TableError(`第 ${line} 行结束引号后应为分隔符或换行。`, i);
        }
      } else {
        while (i < text.length && text[i] !== delimiter && text[i] !== "\n" && text[i] !== "\r") {
          // Pasted TSV often includes an inch mark in an unquoted part number.
          if (delimiter === "," && text[i] === '"') throw new TableError(`第 ${line} 行引号位置有误，字段内的引号请写成双引号对。`, i);
          i++;
        }
        record.cells.push(text.slice(start, i));
      }
      if (text[i] !== delimiter) break;
      i++;
    }
    records.push(record);
    if (text[i] === "\r" && text[i + 1] === "\n") i++;
    i++;
    line++;
  }
  return { records, delimiter };
}

export const columnLabels = {
  original: "原品号",
  sku: "规范 SKU",
  quantity: "数量",
  unit: "单位",
  source: "来源",
  row: "原行号",
  version: "来源版本",
} as const;
export type Column = keyof typeof columnLabels;
export const columns = Object.keys(columnLabels) as Column[];
export const unassigned = -1;
export const fallback = -2;
export const inputLine = -3;
export type Mapping = Record<Column, number>;

const aliases: Record<Column, string[]> = {
  original: ["原品号", "品号", "原始品号", "原sku", "原始sku", "客户品号", "物料号", "货号", "品号/sku", "originalsku", "partnumber"],
  sku: ["规范sku", "标准sku", "目标sku", "规范品号", "canonicalsku", "normalizedsku"],
  quantity: ["数量", "数量(可空)", "数量(件)", "数量(pcs)", "采购数量", "询价数量", "订购数量", "需求数量", "订货数量", "件数", "qty", "quantity"],
  unit: ["单位", "计量单位", "unit", "uom"],
  source: ["来源", "来源文件", "来源及行号", "来源和行号", "原表", "文件名", "source", "sheet"],
  row: ["行号", "原行号", "原始行号", "来源行号", "原表行号", "row", "rowno", "line", "lineno", "sourcerow"],
  version: ["版本", "版号", "来源版本", "来源版号", "原表版本", "version", "revision", "sourceversion"],
};

function normalize(name: string) {
  return name.normalize("NFKC").toLowerCase().replace(/[\s_-]/g, "");
}

export function likelyHeader(first: RecordRow) {
  return first.cells.filter(name => {
    const key = normalize(name);
    return key === "sku" || columns.some(column => aliases[column].includes(key));
  }).length >= 2;
}

// A plain SKU is the input code unless an original code is supplied too.
// Multiple possible columns must be resolved by the operator.
export function suggestMapping(first: RecordRow, header: boolean): Mapping {
  if (!header && first.cells.length === 5) {
    return { original: 0, sku: fallback, quantity: 1, unit: 2, source: 3, row: fallback, version: 4 };
  }
  const names = header ? first.cells.map(normalize) : [];
  const plainSku: Column = names.some(name => aliases.original.includes(name)) ? "sku" : "original";
  const result = {} as Mapping;
  for (const column of columns) {
    const matches = names.flatMap((name, i) =>
      aliases[column].includes(name) || (name === "sku" && plainSku === column) ? [i] : []);
    const optional = column === "sku" ||
      (column === "row" && names.some(name => name === "来源及行号" || name === "来源和行号"));
    result[column] = matches.length === 1 ? matches[0] : !matches.length && optional ? fallback : unassigned;
  }
  return result;
}

export function mappingError(mapping: Mapping, omitQuantityConfirmed = false) {
  const seen = new Set<number>();
  const missing = columns.filter(name => mapping[name] === unassigned);
  if (missing.length) return `请确认未识别或有歧义的列（${missing.map(name => columnLabels[name]).join("、")}）。`;
  if (mapping.quantity === fallback && !omitQuantityConfirmed) return "请选择数量列，或明确确认本批不导入数量。";
  for (const name of columns) {
    const index = mapping[name];
    if (index < 0) continue;
    if (seen.has(index)) return `第 ${index + 1} 列重复使用，请重新选择。`;
    seen.add(index);
  }
  return "";
}
