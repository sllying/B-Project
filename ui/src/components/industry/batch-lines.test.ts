import { describe, expect, it } from "vitest";
import {
  industryBatchSchema, industryCommandSchema, industryDetailSchema, industryRoleSchema, type IndustryQuoteLine,
} from "@paperclipai/shared";
import { checkScope, reconcileInput, retryInput, reviewSelection, type Precheck } from "./batch-check";
import { industryEvidenceKey } from "./batch-evidence";
import { batchLimit, inspectSelection, pasteSelections, sourceIndex } from "./batch-lines";

function source(lineNo: number): IndustryQuoteLine {
  return {
    lineNo, lineId: crypto.randomUUID(), lineVersion: 3, source: { source: "row-" + lineNo, version: "2" },
    originalSku: "A" + lineNo, sku: "B" + lineNo, quantity: 7, unit: "pc",
  };
}
const paste = (no: number, position: string, outcome = "已发生") => `${no}\t3\tref\t0004\t${position}\tpurchase\tv1\t${outcome}`;

function context() {
  const lines = [source(2), source(9), source(12)];
  const schedule = {
    timeZone: "Asia/Shanghai", weekday: 5, hour: 17, minute: 30, escalateAfterHours: 24,
    template: "quality" as const, endsAt: "2099-01-30T00:00:00Z",
  };
  const assignments = industryRoleSchema.options.map(role => ({ role, userId: `u-${role}`, expiresAt: schedule.endsAt }));
  const index = sourceIndex(lines, []);
  const drafts = pasteSelections([paste(9, "8", "未知"), paste(2, "2"), paste(12, "1")].join("\n"), new Map(), index);
  const selected = inspectSelection(drafts, index).lines;
  const quoteId = crypto.randomUUID();
  const precheck: Precheck = { action: "preflight", quoteId, quoteVersion: 4, schedule, assignments, lines: selected };
  const batch = industryBatchSchema.parse({
    quoteId, quoteVersion: 4, schedule, assignments, id: crypto.randomUUID(), issueId: crypto.randomUUID(), version: 5, roles: ["follow"],
    registered: 1, failed: 1, unknown: 1, totals: [], createdAt: "2099-01-01T00:00:00Z",
    timeZone: schedule.timeZone, report: null,
    lines: selected.map((line, i) => ({
      ...index.byId.get(line.lineId), ...line, acceptedQuantity: 7, status: ["unknown", "registered", "failed"][i],
      reason: null, evidence: null, batchVersion: 1, actorUserId: "u", updatedAt: "2099-01-01T00:00:00Z",
      history: [], reconciliation: null,
    })),
  });
  const detail = industryDetailSchema.parse({
    companyId: crypto.randomUUID(), issueId: batch.issueId, quoteId, quoteVersion: 4,
    canManage: true, viewerRevision: "a".repeat(64), accessExpiresAt: null, lines, batches: [batch],
    candidates: assignments.map(({ userId }) => ({ userId, name: userId })),
  });
  return { batch, detail, drafts, selected, precheck };
}

describe("purchase batch selections", () => {
  it("normalizes each evidence part independently and leaves mixed codes and large integers distinct", () => {
    const key = (source: string, version: string) => industryEvidenceKey({ source, version });
    expect(key(" ００\u200b３", "０００ ")).toBe(key("3", "0"));
    expect(key("A-1", "002")).toBe(key("a-1", "2"));
    expect(key("A-1", "v002")).not.toBe(key("A-1", "v2"));
    expect(key("003C", "2")).not.toBe(key("3C", "2"));
    expect(key("A", "9007199254740993")).not.toBe(key("A", "9007199254740992"));
  });

  it("maps out-of-order rows to immutable signed fields and explicitly supplements only legacy originals", () => {
    const previous = source(91);
    const legacy = { ...source(7), originalSku: null };
    const index = sourceIndex([legacy, previous], []);
    const drafts = pasteSelections(paste(91, "4") + "\n" + paste(7, "9", "未知") + "\tLEGACY", new Map(), index);
    drafts.get(previous.lineId)!.originalSku = "changed";
    const report = inspectSelection(drafts, index);
    expect(report.lines).toMatchObject([
      { lineId: previous.lineId, originalSku: previous.originalSku, sku: previous.sku, lineVersion: 3, quantity: 3 },
      { lineId: legacy.lineId, originalSku: "LEGACY", outcome: "unknown", unit: "pc" },
    ]);
    expect(report.unknown).toBe(1);
    expect(() => pasteSelections(paste(91, "1") + "\twrong", new Map(), index)).toThrow();
    const stale = sourceIndex([{ ...previous, lineVersion: 4 }], []);
    expect(inspectSelection(drafts, stale).errors.size).toBe(2);
  });

  it("rejects malformed, missing, duplicate and overwriting pasted rows without a partial append", () => {
    const index = sourceIndex([source(2), source(9), source(4)], []);
    const existing = pasteSelections(paste(9, "1"), new Map(), index);
    for (const bad of [paste(2, "2"), paste(3, "5"), paste(9, "7"), paste(4, "9", ""), "4\t9",
      paste(4, "v") + "\t\textra", paste(4, "https://invalid"), paste(4, "v", "ok")]) {
      expect(() => pasteSelections(paste(2, "1") + "\n" + bad, existing, index)).toThrow();
      expect(existing.size).toBe(1);
    }
  });

  it("preserves integer quantities and keeps business failures in server preflight without submitting invalid input", () => {
    const line = { ...source(1), originalSku: null };
    const index = sourceIndex([line], []);
    const drafts = pasteSelections(paste(1, "3"), new Map(), index);
    const draft = drafts.get(line.lineId)!;
    expect(inspectSelection(drafts, index).warnings.size).toBe(1);
    draft.originalSku = "AA01";
    for (const input of ["1.0", "1e2", "0", "2147483648", "-1", ""]) {
      draft.quantity = input;
      expect(inspectSelection(drafts, index).lines).toHaveLength(0);
    }
    draft.quantity = "8";
    expect(inspectSelection(drafts, index).warnings.size).toBe(1);
    expect(inspectSelection(drafts, index).lines[0].quantity).toBe(8);
    draft.outcome = "";
    expect(inspectSelection(drafts, index).errors.size).toBe(1);
  });

  it("marks both normalized duplicates, reserves unknown quantities, and excludes failed rows from occupancy", () => {
    const { batch, detail, drafts } = context();
    const index = sourceIndex(detail.lines, [batch]);
    const [unknown, registered, failed] = batch.lines;
    expect(index.held.has(unknown.lineId)).toBe(true);
    expect(index.remaining.get(unknown.lineId)).toBe(4);
    expect(index.remaining.get(registered.lineId)).toBe(4);
    expect(index.remaining.get(failed.lineId)).toBe(7);
    expect(inspectSelection(drafts, index).warnings.size).toBe(2);
    const next = pasteSelections([paste(2, "002"), paste(9, "2").replace("ref", "REF").replace("0004", "4")].join("\n"),
      new Map(), sourceIndex(detail.lines, []));
    const report = inspectSelection(next, sourceIndex(detail.lines, []));
    expect(report.duplicates).toBe(2);
    expect(report.lines).toHaveLength(2);
  });

  it("keeps all 500 selected IDs without scanning the signed sheet again per row", () => {
    let reads = 0;
    const lines = Array.from({ length: 2500 }, (_, i) => {
      const line = source(i + 1);
      return { ...line, get lineId() {
        if (++reads > 3 * 2500) throw new Error("Repeated scan");
        return line.lineId;
      } };
    });
    const index = sourceIndex(lines, []);
    const text = lines.slice(0, batchLimit).map(line => paste(line.lineNo, String(line.lineNo))).join("\n");
    const drafts = pasteSelections(text, new Map(), index);
    const report = inspectSelection(drafts, index);
    expect(new Set(report.lines.map(line => line.lineId)).size).toBe(batchLimit);
    expect(() => pasteSelections(paste(501, "501"), drafts, index)).toThrow();
  });

  it("warns about non-execution across batches by signed ID or normalized document without dropping unrelated rows", () => {
    const { batch, detail, drafts } = context();
    const failed = batch.lines[2];
    const earlier = { ...failed, evidence: { source: "CONF", version: "2" }, batchVersion: 1,
      document: { ...failed.document, position: "008", evidence: { source: "003", version: "0" } } };
    failed.batchVersion = 2;
    failed.history = [earlier, { ...failed }];
    const index = sourceIndex(detail.lines, [{ ...batch, lines: [failed] }]);
    const sameLine = drafts.get(failed.lineId)!;
    const sameDocument = drafts.get(batch.lines[0].lineId)!;
    const independent = drafts.get(batch.lines[1].lineId)!;
    sameLine.document.evidence = { source: "3", version: "000" };
    sameDocument.document.evidence = { source: "conf", version: "002" };
    independent.document.evidence = sameLine.document.evidence;
    const report = inspectSelection(drafts, index);
    expect([...report.warnings.keys()].sort()).toEqual([failed.lineId, batch.lines[0].lineId].sort());
    expect(report.warnings.get(failed.lineId)).toContain(`${batch.id.slice(0, 8)} 版本 1`);
    expect(report.errors.size).toBe(0);
    expect(report.lines).toHaveLength(3);
    expect(report.lines[0].document.evidence).toEqual({ source: "conf", version: "002" });
    sameLine.document.evidence = failed.document.evidence;
    sameDocument.document.evidence = { source: "conf", version: "003" };
    expect(inspectSelection(drafts, index).warnings.size).toBe(0);
  });
});

describe("industry preflight and recovery", () => {
  const now = Date.parse("2099-01-02T00:00:00Z");
  const digest = "f".repeat(64);
  it("binds the complete checked selection to the digest, rejects mismatches and separates failures from holds", () => {
    const { selected, precheck, detail } = context();
    expect(industryCommandSchema.safeParse(precheck).success).toBe(true);
    const lines = selected.map(({ lineId }, i) => ({
      lineId, status: i === 2 ? "failed" as const : "ready" as const, reason: null,
    })).reverse();
    const review = reviewSelection(precheck, { digest, lines });
    expect(review).toMatchObject({ registered: 1, failed: 1, unknown: 1 });
    expect(review?.command).toEqual({ ...precheck, action: "confirm", digest });
    expect(reviewSelection(precheck, { digest, lines: [lines[0], lines[1], lines[0]] })).toBeNull();
    expect(reviewSelection(precheck, { digest, lines: lines.slice(1) })).toBeNull();
    expect(reviewSelection(precheck, { digest, lines: lines.map(row => ({ ...row, status: "failed" })) })?.command).toBeNull();
    expect(checkScope(detail, null, precheck, now)).toBeNull();
    expect(checkScope({ ...detail, canManage: false }, null, precheck, now)).toBeTruthy();
    expect(checkScope({ ...detail, candidates: [] }, null, precheck, now)).toBeTruthy();
    expect(checkScope({ ...detail, quoteVersion: 5 }, null, precheck, now)).toBeTruthy();
    expect(checkScope(detail, null, precheck, Date.parse("2099-02-01"))).toBeTruthy();
  });

  it("only prechecks and retries the failed line against the current batch version", () => {
    const { detail, batch, selected, precheck } = context();
    for (const line of batch.lines.slice(0, 2)) expect(retryInput(detail, batch, line, line)).toBeTypeOf("string");
    const failed = batch.lines[2];
    expect(retryInput(detail, batch, failed, selected[1])).toBeTypeOf("string");
    const input = retryInput(detail, batch, failed, selected[2]);
    if (typeof input === "string") throw new Error(input);
    expect(checkScope(detail, batch, input, now)).toBeNull();
    expect(checkScope(detail, { ...batch, version: 6 }, input, now)).toBeTruthy();
    expect(checkScope(detail, { ...batch, assignments: [] }, input, now)).toBeTruthy();
    const shared = batch.assignments.map(item => item.role === "inspect" ? { ...item, userId: "u-receive" } : item);
    expect(checkScope(detail, { ...batch, assignments: shared }, input, now)).toBeNull();
    expect(checkScope(detail, { ...batch, assignments: shared.filter(item => item.role !== "inspect") }, input, now)).toBeTruthy();
    const inactive = batch.assignments.map(item => item.role === "receive" ? { ...item, inactive: true as const } : item);
    expect(checkScope(detail, { ...batch, assignments: inactive }, input, now)).toBeTruthy();
    const reason = "已核实未执行，请提供新的采购凭证依据";
    const blocked = reviewSelection(input, { digest, lines: [{ lineId: failed.lineId, status: "failed", reason }] });
    expect(blocked?.command).toBeNull();
    expect(blocked?.rows[0].verdict.reason).toBe(reason);
    const opening = reviewSelection({ ...precheck, lines: [selected[2]] },
      { digest, lines: [{ lineId: failed.lineId, status: "failed", reason }] });
    expect(opening?.rows[0].verdict.reason).toBe(reason);
    const review = reviewSelection(input, { digest, lines: [{ lineId: failed.lineId, status: "ready", reason: null }] });
    expect(review?.command).toEqual({ action: "retry", batchId: batch.id, quoteId: detail.quoteId,
      expectedVersion: 5, line: selected[2], digest });
    expect(industryCommandSchema.safeParse(review?.command).success).toBe(true);
  });

  it("requires a live follow assignment and fresh evidence before resolving an unknown result", () => {
    const { batch } = context();
    const line = batch.lines[0];
    const proof = { source: "verification", version: "2" };
    const resolve = (current = batch, evidence = proof, user = "u-follow") =>
      reconcileInput(current, user, line, 5, "not_executed", evidence);
    expect(resolve()).toMatchObject({ action: "reconcile", lineId: line.lineId, evidence: proof, outcome: "not_executed" });
    expect(resolve(batch, proof, "owner")).toBeTypeOf("string");
    expect(resolve({ ...batch, roles: [] })).toBeTypeOf("string");
    const inactive = batch.assignments.map(item => item.role === "follow" ? { ...item, inactive: true as const } : item);
    expect(resolve({ ...batch, assignments: inactive })).toBeTypeOf("string");
    expect(resolve({ ...batch, version: 6 })).toBeTypeOf("string");
    expect(resolve({ ...batch, assignments: batch.assignments.map(row => ({ ...row, expiresAt: "2000-01-01T00:00:00Z" })) })).toBeTypeOf("string");
    expect(resolve(batch, line.document.evidence)).toBeTypeOf("string");
    expect(resolve(batch, line.source)).toBeTypeOf("string");
    expect(reconcileInput(batch, "u-follow", batch.lines[1], 5, "verified", proof)).toBeTypeOf("string");
    expect(reconcileInput(batch, "u-follow", line, 5, "", proof)).toBeTypeOf("string");
  });

  it("compares numeric evidence aliases across the signed source, purchase and every verification round", () => {
    const { batch } = context();
    const line = batch.lines[0];
    line.document.evidence = { source: "00041", version: "000" };
    line.history = [
      { ...line, status: "failed", document: { ...line.document, evidence: { source: "past", version: "002" } },
        evidence: { source: "CONF-10", version: "002" } },
      { ...line, batchVersion: 2, status: "failed", evidence: { source: "proof", version: "002" } },
    ];
    for (const outcome of ["verified", "not_executed"] as const) {
      for (const evidence of [
        { source: "ROW-9", version: "002" },
        { source: "41", version: "0" },
        { source: "PAST", version: "2" },
        { source: "conf-10", version: "2" },
        { source: "proof", version: "02" },
      ]) {
        expect(reconcileInput(batch, "u-follow", line, batch.version, outcome, evidence)).toBeTypeOf("string");
      }
    }
    for (const evidence of [{ source: "conf-10", version: "V002" }, { source: "00041", version: "003" }]) {
      expect(reconcileInput(batch, "u-follow", line, batch.version, "verified", evidence)).toMatchObject({ evidence });
    }
    expect(line.document.evidence).toEqual({ source: "00041", version: "000" });
  });
});
