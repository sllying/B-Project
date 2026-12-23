// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { createQuoteSchema } from "@paperclipai/shared";
import {
  appendImport, applyQuoteEdits, blankLine, canApplySku, checkConflicts, draftPrefixBytes, linePageSize, mapRecord,
  parseQuoteLine, previewEntry, previewLinesBytes, previewQuoteBytes, quoteJsonBytes, quoteSizeError, skuGroup,
  sourceLabel, visibleQuotePage, type QuoteDraft,
} from "./quote-import";
import {
  fallback, inputLine, likelyHeader, mappingError, maxEditorLength, readQuoteFile, readQuoteTable, sourceWindow,
  suggestMapping, unassigned,
} from "./quote-import-table";

const common = { source: "", version: "" };
const header = "原品号,SKU,来源,原行号,版号,单位,数量";
const issueId = "ab000000-0000-4000-8000-000000000001";

function read(text: string) {
  const { records } = readQuoteTable(text, "auto");
  const hasHeader = likelyHeader(records[0]);
  const mapping = suggestMapping(records[0], hasHeader);
  expect(mappingError(mapping)).toBe("");
  return records.slice(hasHeader ? 1 : 0).map(record => mapRecord(record, mapping, common));
}

describe("quote import", () => {
  it("cancels the old local file read on teardown and rejects undecodable files", async () => {
    const received: string[] = [];
    const cancel = readQuoteFile(new File(["x"], "first.csv"), text => received.push(text));
    cancel();
    const file = (data: BlobPart) => new Promise<string[]>((resolve) => {
      readQuoteFile(new File([data], "next.csv"), (text, error) => resolve([text, error]));
    });
    expect(await file("品号,版本\r\n")).toEqual(["品号,版本\n", ""]);
    const [text, error] = await file(new Uint8Array([0xff, 0xfd]));
    expect(text).toBe("");
    expect(error).toContain("UTF-8");
    expect(received).toEqual([]);
  });

  it("replaces only the untouched blank line and preserves partial manual input across appends", () => {
    const [first, second] = read(`${header}\nx,A,s,001,v,u,2\nx,A,s,002,v,u,2`);
    const manual = { ...blankLine, unit: "件" };
    expect(appendImport([blankLine], [first])).toHaveLength(1);
    const appended = appendImport(appendImport([manual], [first]), [second]);
    expect(appended[0]).toBe(manual);
    expect(appended.slice(1).map(sourceLabel)).toEqual(["s · 第 001 行", "s · 第 002 行"]);
    expect(appended.slice(1).map(row => parseQuoteLine(row).line)).toEqual([first, second].map(row => parseQuoteLine(row).line));
  });

  it("edits a bounded window without losing the rest of a large file or splitting UTF-16 pairs", () => {
    const text = "a".repeat(maxEditorLength - 1) + "🚢末尾\n需修正\n原有后续行";
    const first = sourceWindow(text, 0);
    expect(text.slice(first.end)).toMatch(/^🚢/);
    const { start, end } = sourceWindow(text, text.indexOf("修正"));
    expect(text.slice(start, end)).toBe("需修正");
    expect(text.slice(0, start) + "已修正" + text.slice(end)).toBe(text.replace("需修正", "已修正"));
  });

  it("buffers only visible edits, retains them across pages and imposes no combined 50,000-line cap", () => {
    const rows = appendImport(Array<QuoteDraft>(50_000).fill(blankLine), [{ ...blankLine, sku: "last" }]);
    const edited = { ...blankLine, sku: "changed" };
    const pending = new Map([[linePageSize + 1, edited]]);
    let reads = 0;
    const tracked = new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key) && ++reads > linePageSize) throw new Error("Scanned off-page rows");
        return Reflect.get(target, key, receiver);
      },
    });
    expect(visibleQuotePage(tracked, linePageSize, pending)[1]).toBe(edited);
    expect(applyQuoteEdits(rows, new Map<number, QuoteDraft>())).toBe(rows);
    const merged = applyQuoteEdits(rows, pending);
    expect(merged).toHaveLength(50_001);
    expect(merged.at(-1)?.sku).toBe("last");
    expect(merged[linePageSize + 1]).toBe(edited);
    expect(rows[linePageSize + 1]).toBe(blankLine);
  });

  it("preserves order, Chinese headers, quoted commas, escaped quotes, leading zeros and empty quantities through P1", () => {
    const rows = read(`\uFEFF${header},备注\r\n"00,1","A""B","表,一",R09,02,件,,"一\r\n二"\r\n002,C,表,R01,01,件,12,\r\n`);
    expect(rows.map(row => row.imported)).toEqual([{ line: 2, original: "00,1" }, { line: 4, original: "002" }]);
    const lines = rows.map(row => parseQuoteLine(row).line);
    expect(lines).toEqual([
      { sku: 'A"B', quantity: null, unit: "件", source: { source: "表,一 · 第 R09 行", version: "02", originalSku: "00,1" } },
      { sku: "C", quantity: 12, unit: "件", source: { source: "表 · 第 R01 行", version: "01", originalSku: "002" } },
    ]);
    expect(createQuoteSchema.parse({ issueId, customer: "C", lines }).lines).toEqual(lines);
  });

  it("preserves a 200-character original across SKU edits and omits the field from manual lines", () => {
    const original = "品".repeat(200);
    const [row] = read(`${header}\n${original},A,s,1,v,u,2`);
    const [edited] = appendImport([blankLine], [{ ...row, sku: "B" }]);
    expect(parseQuoteLine(edited).line).toMatchObject({ sku: "B", source: { originalSku: original } });
    expect(parseQuoteLine({ ...edited, imported: undefined }).line?.source).toStrictEqual({ source: "s · 第 1 行", version: "v" });
    const [over] = read(`${header}\n${original}x,A,s,1,v,u,2`);
    expect(parseQuoteLine(over).line).toBeNull();
    expect(parseQuoteLine(over).error).toContain("原品号");
  });

  it("retains the five-column paste format and handles a tab-delimited header", () => {
    const [row] = read('A,1\t\t件\t表!001\t01\n');
    expect(row.sku).toBe("A,1");
    expect(parseQuoteLine(row).line?.source).toEqual({ source: "表!001", version: "01", originalSku: "A,1" });
    const [mapped] = read('来源版本\t品号 / SKU\t数量（可空）\t单位\t来源及行号\n01\tA,1\t\t件\t表!001');
    expect(parseQuoteLine(mapped).line).toEqual(parseQuoteLine(row).line);
  });

  it("counts the exact UTF-8 JSON bytes across manual and imported rows with escaped text and a trimmed customer", () => {
    const customer = ' 客户 "甲" 🚢 ';
    const incoming = read(`${header}\n"原""1",A,表,001,v,件,\n002,B,表,002,v,件,2`);
    const manual = { ...blankLine, sku: " 手写 ", unit: "套", source: "文档\\页", version: " 01 " };
    const entries = incoming.map(previewEntry);
    for (const existing of [[blankLine], appendImport([manual], read("先前\t3\t件\t图纸!1\tv"))]) {
      const estimate = previewQuoteBytes(issueId, customer, previewLinesBytes(draftPrefixBytes(existing), entries));
      const lines = appendImport(existing, incoming).map(row => parseQuoteLine(row).line);
      const body = createQuoteSchema.parse({ issueId, customer, lines });
      const actual = new Blob([JSON.stringify(body)]).size;
      expect(estimate).toBe(actual);
      expect(quoteJsonBytes(body)).toBe(actual);
    }
    expect(quoteSizeError(10 * 1024 * 1024)).toBe("");
    expect(quoteSizeError(10 * 1024 * 1024 + 1)).toContain("10 MiB");
  });

  it("requires a choice for ambiguous headers and for the location of source line numbers", () => {
    const { records } = readQuoteTable("SKU,数量,数量,单位,来源,版本\na,1,2,u,s,v", ",");
    const mapping = suggestMapping(records[0], true);
    expect(mapping.quantity).toBe(unassigned);
    expect(mapping.row).toBe(unassigned);
    expect(mappingError(mapping)).toContain("歧义");
    const selected = { ...mapping, quantity: 2, row: inputLine };
    expect(mappingError({ ...selected, source: 2 })).toContain("重复");
    const row = mapRecord(records[1], { ...selected, source: fallback }, { source: "表格", version: "" });
    expect(parseQuoteLine(row).line).toMatchObject({ quantity: 2, source: { source: "表格 · 第 2 行" } });
  });

  it("recognizes demand quantities and requires explicit confirmation to leave an unmapped quantity out", () => {
    for (const name of ["需求数量", "订购数量", "数量(件)", "数量（件）"]) {
      const [row] = read(`SKU,${name},单位,来源及行号,版本\nx,17,u,s!1,v`);
      expect(row.quantity).toBe("17");
    }
    const first = readQuoteTable("SKU,未识别,单位,来源及行号,版本", ",").records[0];
    const mapping = suggestMapping(first, true);
    expect(mapping.quantity).toBe(unassigned);
    expect(() => mapRecord(first, mapping, common)).toThrow("数量");
    expect(suggestMapping({ ...first, cells: ["x", "17", "u", "s", "1", "v"] }, false).quantity).toBe(unassigned);
    const omitted = { ...mapping, quantity: fallback };
    expect(mappingError(omitted)).toContain("数量");
    expect(mappingError(omitted, true)).toBe("");
  });

  it("keeps literal inch marks in TSV alongside multiline quoted cells without accepting malformed CSV", () => {
    const text = '3/4"\t2\t件\t"表\r\n一"\tv\r\n"1/2"""\t1\t件\ts\tv';
    const { records, delimiter } = readQuoteTable(text, "auto");
    expect(delimiter).toBe("\t");
    expect(records[0].cells).toEqual(['3/4"', "2", "件", "表\r\n一", "v"]);
    expect(records[1]).toMatchObject({ line: 3, cells: ['1/2"', "1", "件", "s", "v"] });
    expect(() => readQuoteTable('3/4",2,件,s,v', "auto")).toThrow("引号位置");
    expect(readQuoteTable('"a\tb",c', "auto").delimiter).toBe(",");
  });

  it("keeps all empty and ragged records and identifies the actual position of quoting errors", () => {
    const text = 'a,b\n\n"c\nd",e,\r\nf\n\n';
    const { records } = readQuoteTable(text, ",");
    expect(records.map(row => [row.line, row.cells.length])).toEqual([[1, 2], [2, 1], [3, 3], [5, 1], [6, 1]]);
    expect(text.slice(records[3].offset)).toBe("f\n\n");
    expect(() => readQuoteTable('a,b\n"last', ",")).toThrow("第 2 行");
    expect(() => readQuoteTable('a,"b"c', ",")).toThrow("结束引号");
    expect(() => readQuoteTable('a,b"c', ",")).toThrow("引号位置");
    expect(() => readQuoteTable("a,".repeat(256), ",")).toThrow("256 列");
  });

  it("flags every repeat of a source reference and conflicting mappings, including earlier batches", () => {
    const [a, b, c] = read(`${header}\nx,A,s,001,v,u,2\nx,A,s,002,v,u,2\ny,A,s,001,v2,u,2`);
    expect(checkConflicts([a, b, c]).errors).toEqual(["", "", ""]);
    const bad = { ...b, sku: "B", sourceRow: "001" };
    const conflicts = checkConflicts([a, bad]);
    expect(conflicts).toMatchObject({ duplicateRows: 2, ambiguousRows: 2 });
    for (const error of conflicts.errors) {
      expect(error).toContain("重复");
      expect(error).toContain("歧义");
    }
    const [confirmed] = appendImport([blankLine], [a]);
    expect(skuGroup(confirmed)).toBe(skuGroup(b));
    expect(checkConflicts([bad], [confirmed]).errors[0]).toContain("已有明细第 1 行");
    expect(checkConflicts([a], [{ ...confirmed, imported: undefined }]).errors[0]).toContain("重复");
    expect(checkConflicts([confirmed, { ...b, sku: "B" }]).errors[0]).toContain("歧义");
    expect(checkConflicts([confirmed, b]).errors).toEqual(["", ""]);
    for (const other of [{ ...b, sku: "B", source: "另一表" }, { ...b, sku: "B", version: "v2" }]) {
      const result = checkConflicts([other], [confirmed]);
      expect(skuGroup(other)).not.toBe(skuGroup(confirmed));
      expect(checkConflicts([confirmed, b, other]).batchCounts.get(skuGroup(confirmed))).toBe(2);
      expect(result.errors).toEqual([""]);
      expect(result.warnings[0]).toContain("已有明细第 1 行");
    }
  });

  it("blocks malformed inputs without converting formulas, nulls or missing evidence into defaults", () => {
    expect(canApplySku("A".repeat(200))).toBe(true);
    expect(canApplySku("A".repeat(201))).toBe(false);
    expect(canApplySku("=1+2")).toBe(false);
    const [row] = read(`${header}\nx,A,s,001,v,u,`);
    for (const quantity of ["0", "01", "0002", "-1", "2.5", "1e2", "+2", "2147483648", "=1+2"]) {
      expect(parseQuoteLine({ ...row, quantity }).error).toContain("数量");
    }
    for (const change of [{ sourceRow: "" }, { source: "" }, { version: "" }, { unit: "a\tb" }, { sku: "" },
      { sku: "a".repeat(201) }, { sku: "\u200b＝1+1" }, { source: "=HYPERLINK()" }, { source: "a".repeat(500) }]) {
      expect(parseQuoteLine({ ...row, ...change }).line).toBeNull();
    }
    const [missing] = read(`${header}\n,A,s,1,v,u,5`);
    expect(parseQuoteLine(missing).error).toContain("原品号");
    const corrected = { ...missing, imported: { line: 2, original: "01" } };
    expect(parseQuoteLine(corrected).line?.source.originalSku).toBe("01");
    expect(previewEntry(missing).error).toContain("原品号");
    for (const original of ["=1+2", " +SUM(A1)", "@SUM", "-SUM(1)", "\u200b＋ＳＵＭ（Ａ１）", "＠SUM(A1)", "－SUM(1)", "＝1"]) {
      expect(canApplySku(original)).toBe(false);
      expect(parseQuoteLine({ ...row, imported: { line: 2, original } }).error).toContain("原品号");
    }
    for (const sku of ["+A-10", "-M8", "@A1", '3/4"', "SUM-7"]) expect(canApplySku(sku)).toBe(true);
  });

  it("indexes large repeated-SKU imports without scanning the draft for each line", () => {
    const count = 5000;
    const rows = read(Array.from({ length: count }, (_, i) => `x\t1\tu\ts!${i}\tv`).join("\n"));
    let reads = 0;
    const tracked: QuoteDraft[] = rows.map(row => ({
      ...row,
      get source() {
        if (++reads > count * 5) throw new Error("Repeated source scan");
        return row.source;
      },
    }));
    const { errors } = checkConflicts(tracked.slice(count / 2), tracked.slice(0, count / 2));
    expect(rows).toHaveLength(count);
    expect(errors.filter(Boolean)).toHaveLength(0);
    expect(reads).toBeGreaterThanOrEqual(count);

    // Applying common values can expand a small table past the POST limit.
    const sku = "汉".repeat(200);
    const source = "表".repeat(480);
    const expanded = rows.map((row, i) => ({ ...row, sku, source, sourceRow: String(i + 1) }));
    const prefix = draftPrefixBytes(expanded.slice(0, count / 2));
    const entries = expanded.slice(count / 2).map(previewEntry);
    expect(quoteSizeError(previewQuoteBytes(issueId, "C", previewLinesBytes(0, entries)))).toBe("");
    expect(quoteSizeError(previewQuoteBytes(issueId, "C", previewLinesBytes(prefix, entries)))).toContain("10 MiB");
    expect(entries).toHaveLength(count / 2);
  });
});
