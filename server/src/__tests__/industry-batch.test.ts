import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it } from "vitest";
import { industryLines } from "@paperclipai/db";
import {
  industryCommandSchema, industryPreflightSchema, type IndustryQuoteLine, type IndustryRole, type IndustrySelection,
} from "@paperclipai/shared";
import { confirm, preflight, readBatchLines, reconcile, retry } from "../services/industry/batch.js";
import {
  assertPurchaseSource, purchaseKey, resolveUnknown, reviewPurchases,
} from "../services/industry/batch-rules.js";
import type { BatchContext, IndustryContext } from "../services/industry/context.js";

const id = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const now = new Date("2026-03-01T12:00:00Z");
const schedule = {
  weekday: 5, hour: 10, minute: 30, timeZone: "Asia/Shanghai", endsAt: "2026-03-31T12:00:00Z",
  template: "quality" as const, escalateAfterHours: 24,
};
const roles: IndustryRole[] = ["follow", "receive", "inspect", "review"];
const source = (n: number): IndustryQuoteLine => ({
  lineId: id(n), lineNo: n, lineVersion: 3, originalSku: "P-" + n, sku: "SKU" + n,
  unit: "件", quantity: 10, source: { source: "sheet-" + n, version: "v1" },
});
const select = (n: number): IndustrySelection => ({
  lineId: id(n), lineVersion: 3, originalSku: "P-" + n, sku: "SKU" + n, quantity: 6, unit: "件",
  document: { system: "docs", number: "PO-9", position: String(n), evidence: { source: "REF9", version: "v2" } },
  outcome: "verified",
});
const assignments = roles.map((role, i) => ({ role, userId: "member" + i, expiresAt: schedule.endsAt }));
const opening = { quoteId: id(20), quoteVersion: 5, assignments, schedule, lines: [select(1)] };
const batch = {
  id: id(30), companyId: id(10), quoteId: opening.quoteId, issueId: id(40), quoteVersion: 5, version: 1,
  digest: "a".repeat(64), schedule, createdByUserId: "owner", creatorGeneration: id(50), createdAt: now, updatedAt: now,
};
const scope = {
  companyId: batch.companyId, issueId: batch.issueId, quoteId: batch.quoteId, quoteVersion: 5,
  assignments: assignments.map((a, i) => ({ ...a, membershipGeneration: id(i + 60) })),
  viewerRevision: "b".repeat(64), sourceLines: [source(1), source(2), source(3)],
};
type Purchase = typeof industryLines.$inferSelect;
function purchase(status: Purchase["status"]): Purchase {
  return {
    ...select(1), companyId: batch.companyId, quoteId: batch.quoteId, lineNo: 1, source: source(1).source,
    acceptedQuantity: 10, effectKey: purchaseKey(select(1).document), status, digest: batch.digest,
    reason: status === "failed" ? "数量超限" : null, evidence: null, outcome: status === "unknown" ? "unknown" : "verified",
    actorUserId: "owner", actorGeneration: id(50), batchId: batch.id, batchVersion: 1, createdAt: now, updatedAt: now,
  };
}

const emptyLedger = { allocations: new Map(), taken: new Set<string>(), nonExecutions: [] };
function check(lines: IndustrySelection[], context = scope) {
  return reviewPurchases(context, schedule, lines, emptyLedger).preflight;
}

describe("purchase approval scope", () => {
  it("uses the stable signed source and refuses ambiguous locations even when a sibling was omitted", () => {
    const sibling = { ...source(2), source: { source: "ＳＨＥＥＴ- 1", version: "V1" } };
    expect(check([select(1)], { ...scope, sourceLines: [source(1), sibling] }).lines[0].reason).toMatch(/行位/);
    expect(() => check([select(4)])).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => check([select(1), select(1)])).toThrow();
    for (const change of [{ lineVersion: 2 }, { sku: "other" }, { originalSku: "other" }, { unit: "kg" },
      { quantity: 11 }, { quantity: 0 }, { quantity: 1.5 }]) {
      expect(check([{ ...select(1), ...change }]).lines[0].status).toBe("failed");
    }
  });

  it("lets owners supply missing legacy originals but preserves a prior mapping", () => {
    const legacy = { ...scope, sourceLines: [{ ...source(1), originalSku: null }] };
    expect(check([{ ...select(1), originalSku: null }], legacy).lines[0].status).toBe("failed");
    expect(check([select(1)], legacy).lines[0].status).toBe("ready");
    const reserved = new Map([[id(1), { reserved: 2, originalSku: "other", unknown: false }]]);
    const ledger = { ...emptyLedger, allocations: reserved };
    expect(reviewPurchases(legacy, schedule, [select(1)], ledger).preflight.lines[0].status).toBe("failed");
  });

  it("checks mappings against other rows of the same P1 import but separates versions", () => {
    const sheet = [1, 2, 3].map((n) => ({
      ...source(n), originalSku: "P-2", sku: n === 3 ? "other" : "SKU2",
      source: { source: "sheet · 第 " + n + " 行", version: "v1" },
    }));
    expect(check([select(2)], { ...scope, sourceLines: sheet }).lines[0].reason).toMatch(/多个规范/);
    sheet[2].source.version = "v2";
    expect(check([select(2)], { ...scope, sourceLines: sheet }).lines[0].status).toBe("ready");
  });

  it("canonicalizes effects across revisions and rejects both colliding rows while independent lines continue", () => {
    const doc = select(1).document;
    const alias = { ...doc, position: "001", number: " po-9 ", system: "DOCS", evidence: { source: "R", version: "v3" } };
    expect(purchaseKey(alias)).toBe(purchaseKey(doc));
    const { lines } = check([select(1), { ...select(2), document: alias }, select(3)]);
    expect(lines.map((line) => line.status)).toEqual(["failed", "failed", "ready"]);
    const parse = (number: string) => industryCommandSchema.safeParse({
      action: "preflight", ...opening, lines: [{ ...select(1), document: { ...doc, number } }],
    }).success;
    expect(["  ", "PO 9", "PO\u200b9"].map(parse)).toEqual([false, false, false]);
    const missing = { ...doc, evidence: { source: "unknown", version: "1" } };
    expect(check([{ ...select(1), document: missing }]).lines[0].status).toBe("failed");
  });

  it("binds the actor, roster generations, source evidence, accepted quantity, external status and schedule", () => {
    const { digest } = check(opening.lines);
    const changed = [
      { viewerRevision: "c".repeat(64) }, { companyId: id(11) }, { quoteVersion: 6 }, { issueId: id(42) },
      { assignments: scope.assignments.map((a) => ({ ...a, membershipGeneration: id(70) })) },
      { sourceLines: [{ ...source(1), quantity: 11 }] },
      { sourceLines: [{ ...source(1), source: { source: "sheet-1", version: "v2" } }] },
    ];
    for (const change of changed) expect(check(opening.lines, { ...scope, ...change }).digest).not.toBe(digest);
    expect(check([{ ...select(1), outcome: "unknown" }]).digest).not.toBe(digest);
    expect(reviewPurchases(scope, { ...schedule, minute: 31 }, opening.lines, emptyLedger).preflight.digest)
      .not.toBe(digest);
  });

  it("never treats a changed document, origin or quantity as the existing purchase", () => {
    const row = purchase("registered");
    expect(() => assertPurchaseSource(row, source(1))).not.toThrow();
    for (const change of [{ quantity: 11 }, { effectKey: "wrong" }, { lineVersion: 2 }, { acceptedQuantity: 9 },
      { source: source(2).source }, { lineNo: 2 }]) {
      expect(() => assertPurchaseSource({ ...row, ...change }, source(1))).toThrow();
    }
  });
});

// Exercise real Drizzle query construction with a controlled storage boundary.
// The API owns the transaction, authorization, version advance and receipt.
function storage(current?: Purchase) {
  const events: string[] = [];
  const writes: unknown[][] = [];
  const ledger = {
    taken: false as boolean | null, reserved: 0, unknown: false,
    history: current?.evidence ? [current] : [],
  };
  const tx = drizzle(async (query, params) => {
    if (query.includes("pg_advisory_xact_lock")) {
      events.push("lock");
      return { rows: [] };
    }
    if (query.includes("purchase_taken")) {
      events.push("check");
      const keys: string[] = JSON.parse(params.at(-1));
      return { rows: keys.map((effect) => ({ effect, taken: ledger.taken })) };
    }
    if (query.includes("bool_or")) {
      expect(query).not.toContain("for update");
      if (query.includes('"line_id" in (') && !params.includes(id(1))) return { rows: [] };
      return { rows: ledger.reserved ? [[id(1), ledger.reserved, ledger.unknown, "P-1"]] : [] };
    }
    if (query.includes('"line_history"') && query.includes('"status" =')) {
      expect(params).toEqual(expect.arrayContaining([batch.companyId, batch.quoteId, "failed"]));
      expect(query).not.toContain("for update");
      return { rows: ledger.history.filter((row) =>
        (params.includes(row.lineId) || params.includes(row.effectKey)) && row.evidence && row.status === "failed",
      ).map((row) => [row.lineId, row.effectKey, row.document.evidence, row.evidence, row.batchId, row.batchVersion]) };
    }
    if (query.startsWith("insert") || query.startsWith("update")) {
      events.push("write");
      writes.push(params);
      if (query.includes('"batches"')) return { rows: [[batch.id]] };
      return { rows: [1, 2, 3].filter((n) => params.includes(id(n))).map((n) => [id(n)]) };
    }
    if (current && query.startsWith("select")) {
      if (query.startsWith('select "evidence", "document"')) return { rows: [[current.evidence, current.document]] };
      return { rows: [Object.keys(getTableColumns(industryLines)).map((key) => current[key as keyof Purchase])] };
    }
    throw new Error("Unexpected database operation");
  });
  const ctx = {
    ...scope, tx, role: "owner", userId: "owner", generation: id(50), now: async () => now,
  } as unknown as IndustryContext;
  const at = (version: number, roles: IndustryRole[] = []): BatchContext =>
    ({ ...ctx, batch: { ...batch, version }, roles });
  return { ctx, at, ledger, events, writes };
}

describe("purchase registration and recovery", () => {
  it("previews without writes and confirms partial success, retaining unknown and failed rows", async () => {
    const { ctx, ledger, events, writes } = storage();
    ledger.reserved = 5;
    const body = { ...opening, lines: [select(3), select(1), { ...select(2), outcome: "unknown" as const }] };
    const plan = await preflight(ctx, { ...body, action: "preflight" });
    expect(industryPreflightSchema.parse(plan).lines.map((l) => l.status)).toEqual(["ready", "failed", "ready"]);
    expect(plan.lines.map((l) => l.lineId)).toEqual([id(3), id(1), id(2)]);
    expect(events).toEqual(["check"]);
    expect(await confirm(ctx, { ...body, action: "confirm", digest: plan.digest })).toBe(batch.id);
    expect(events).toEqual(["check", "lock", "check", "write", "write"]);
    expect(writes[1]).toEqual(expect.arrayContaining(["failed", "unknown", "registered", plan.digest]));
    expect(writes[1].filter((value) => [id(1), id(2), id(3)].includes(String(value)))).toEqual([id(1), id(2), id(3)]);
    expect(body.lines.map((l) => l.lineId)).toEqual([id(3), id(1), id(2)]);
  });

  it("does not commit stale approvals or all-failed batches and fails closed on an inaccessible collision check", async () => {
    const { ctx, ledger, writes } = storage();
    const before = await preflight(ctx, { ...opening, action: "preflight" });
    ledger.taken = true;
    await expect(confirm(ctx, { ...opening, action: "confirm", digest: before.digest })).rejects.toMatchObject({ status: 412 });
    const after = await preflight(ctx, { ...opening, action: "preflight" });
    expect(after.lines[0]).toMatchObject({ status: "failed" });
    await expect(confirm(ctx, { ...opening, action: "confirm", digest: after.digest })).rejects.toMatchObject({ status: 422 });
    ledger.taken = null;
    await expect(preflight(ctx, { ...opening, action: "preflight" })).rejects.toMatchObject({ status: 404 });
    expect(writes).toEqual([]);
  });

  it("does not advance an old signed revision or grant administrative access", async () => {
    const { ctx, writes } = storage();
    const input = { ...opening, lines: [{ ...select(1), lineVersion: 2 }, select(2)] };
    const { digest } = await preflight(ctx, { ...input, action: "preflight" });
    await expect(confirm(ctx, { ...input, action: "confirm", digest })).rejects.toMatchObject({ status: 412 });
    await expect(preflight({ ...ctx, role: "admin" }, { ...opening, action: "preflight" }))
      .rejects.toMatchObject({ status: 404 });
    await expect(preflight(ctx, { ...opening, quoteId: id(90), action: "preflight" }))
      .rejects.toMatchObject({ status: 404 });
    expect(writes).toEqual([]);
  });

  const ref = { quoteId: batch.quoteId, batchId: batch.id, expectedVersion: 1 };
  const evidence = { source: "CONF-10", version: "2" };

  it("checks previously supplied originals on unselected legacy rows across batches and preserves version text", async () => {
    const { ctx, ledger, writes } = storage();
    ctx.sourceLines = [1, 2].map((n) => ({
      ...source(n), originalSku: null, source: { source: "sheet · 第 " + n + " 行", version: "01" },
    }));
    const line = { ...select(2), originalSku: "P-1" };
    const input = { ...opening, action: "preflight" as const, lines: [line] };
    const ready = await preflight(ctx, input);
    ledger.reserved = 2;
    expect((await preflight(ctx, input)).lines[0].reason).toMatch(/多个规范/);
    await expect(confirm(ctx, { ...input, action: "confirm", digest: ready.digest })).rejects.toMatchObject({ status: 412 });
    const shadow = { ...select(1), originalSku: "other" };
    const result = await preflight(ctx, { ...input, lines: [shadow, line] });
    expect(result.lines.map((row) => row.status)).toEqual(["failed", "failed"]);
    ctx.sourceLines[0].source.version = "1";
    expect((await preflight(ctx, input)).lines[0].status).toBe("ready");
    expect(writes).toEqual([]);
  });

  it("rejects both proofs of every non-execution across retries and new batches, including numeric aliases", async () => {
    const first = {
      ...purchase("failed"), outcome: "unknown" as const, batchVersion: 2, evidence,
      document: { ...select(1).document, evidence: { source: "0018", version: "01" } },
    };
    const latest = {
      ...first, batchVersion: 4, document: select(1).document, evidence: { source: "CONF-11", version: "3" },
    };
    const { ctx, at, ledger, writes } = storage(latest);
    const target = { ...ref, expectedVersion: 4 };
    const attempt = (proof: typeof evidence) => ({
      ...select(1), document: { ...first.document, position: "9", evidence: proof },
    });
    const old = attempt({ source: "18", version: "1" });
    const retryPlan = await preflight(at(4), { ...target, action: "preflightRetry", line: old });
    const openingPlan = await preflight(ctx, { ...opening, action: "preflight", lines: [old] });
    ledger.history.push(first);
    for (const proof of [old.document.evidence, { source: "conf-10", version: "002" },
      latest.document.evidence, { source: "conf-11", version: "03" }]) {
      const line = attempt(proof);
      expect((await preflight(at(4), { ...target, action: "preflightRetry", line })).lines[0].status).toBe("failed");
      expect((await preflight(ctx, { ...opening, action: "preflight", lines: [line] })).lines[0].status).toBe("failed");
    }
    await expect(retry(at(5), { ...target, action: "retry", line: old, digest: retryPlan.digest }))
      .rejects.toMatchObject({ status: 412 });
    await expect(confirm(ctx, { ...opening, action: "confirm", lines: [old], digest: openingPlan.digest }))
      .rejects.toMatchObject({ status: 412 });
    const moved = { ...select(2), document: { ...first.document, position: "01", evidence } };
    const independent = { ...select(3), document: { ...select(3).document, evidence } };
    const plan = await preflight(ctx, { ...opening, action: "preflight", lines: [moved, independent] });
    expect(plan.lines.map((row) => row.status)).toEqual(["failed", "ready"]);
    ledger.history = [];
    await expect(preflight(at(4), { ...target, action: "preflightRetry", line: old })).rejects.toMatchObject({ status: 404 });
    expect(writes).toEqual([]);
  });

  it("holds an unknown source across new documents, and requires explicit follow authority and fresh evidence", async () => {
    const row = purchase("unknown");
    const { ctx, at, ledger, writes } = storage(row);
    ledger.unknown = true;
    ledger.reserved = 1;
    const preview = await preflight(ctx, { ...opening, action: "preflight" });
    expect(preview.lines[0].status).toBe("failed");
    const command = { ...ref, action: "reconcile" as const, lineId: row.lineId, outcome: "verified" as const, evidence };
    await expect(reconcile(at(2), command)).rejects.toMatchObject({ status: 404 });
    await expect(reconcile(at(2, ["follow"]), { ...command, evidence: row.document.evidence })).rejects.toThrow();
    expect(() => resolveUnknown(row, "verified", evidence, [evidence])).toThrow();
    expect(() => resolveUnknown(row, "verified", evidence, [{ source: "conf-10", version: "002" }])).toThrow();
    expect(writes).toEqual([]);
    await reconcile(at(2, ["follow"]), command);
    expect(writes[0]).toContain("registered");
    expect(resolveUnknown(row, "not_executed", evidence, [])).toMatchObject({ status: "failed", evidence });
  });

  it("checks a new batch's verification against accessible non-executions on the same line", async () => {
    const { at, ledger, writes } = storage(purchase("unknown"));
    ledger.history.push({
      ...purchase("failed"), batchId: id(77), outcome: "unknown", evidence: { source: "conf-10", version: "002" },
    });
    const input = { ...ref, action: "reconcile" as const, lineId: id(1), outcome: "verified" as const, evidence };
    await expect(reconcile(at(2, ["follow"]), input)).rejects.toMatchObject({ status: 409 });
    expect(writes).toEqual([]);
  });

  it("only retries the failed target against the immediately preceding batch version", async () => {
    const input = { ...ref, line: select(1), action: "preflightRetry" as const };
    for (const status of ["unknown", "registered"] as const) {
      await expect(preflight(storage(purchase(status)).at(1), input)).rejects.toMatchObject({ status: 409 });
    }
    const { at, writes } = storage(purchase("failed"));
    const { digest } = await preflight(at(1), input);
    const request = { ...input, action: "retry" as const, digest };
    await expect(retry(at(3), request)).rejects.toMatchObject({ status: 412 });
    await retry(at(2), request);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(expect.arrayContaining(["registered", digest, id(1)]));
  });

  it("requires new external evidence after non-execution and never turns it into success implicitly", async () => {
    const row = purchase("unknown");
    const { at } = storage({ ...row, ...resolveUnknown(row, "not_executed", evidence, []) });
    const input = { ...ref, action: "preflightRetry" as const, line: select(1) };
    const old = await preflight(at(1), input);
    expect(old.lines[0].status).toBe("failed");
    const line = { ...select(1), document: { ...row.document, evidence: { source: "REF9", version: "v3" } } };
    const next = await preflight(at(1), { ...input, line });
    expect(next.lines[0].status).toBe("ready");
    await expect(retry(at(2), { ...ref, line, action: "retry", digest: old.digest })).rejects.toMatchObject({ status: 412 });
  });

  it("keeps authenticated history separate from internal keys and blocks summary-only readers", async () => {
    const { at } = storage(purchase("registered"));
    await expect(readBatchLines(storage({ ...purchase("registered"), batchVersion: 2 }).at(1)))
      .rejects.toMatchObject({ status: 409 });
    await expect(readBatchLines({ ...at(1, ["review"]), role: "operator" })).rejects.toMatchObject({ status: 404 });
    const [line] = await readBatchLines(at(1));
    expect(line.history[0]).toMatchObject({ batchVersion: 1, actorUserId: "owner" });
    expect(JSON.stringify(line)).not.toMatch(/actorGeneration|digest|effectKey|companyId/);
  });
});
