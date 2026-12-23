import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { industryLines } from "@paperclipai/db";
import {
  industryCommandSchema, industryReconciliationSchema, type IndustryCommand, type IndustryDocument,
  type IndustryQuoteLine, type IndustryRole,
} from "@paperclipai/shared";
import { purchaseKey } from "../services/industry/batch-rules.js";
import type { BatchContext } from "../services/industry/context.js";
import { readReconciliation, reconciliationCommand } from "../services/industry/reconciliation.js";

const id = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const companyId = id(1), issueId = id(2), quoteId = id(3), batchId = id(4), lineId = id(5);
const generation = id(6), arrivalId = id(7);
const at = new Date("2026-09-11T08:00:00Z");
const doc = (number: string): IndustryDocument => ({
  system: "REF", number, position: "01", evidence: { source: "file-" + number, version: "v2" },
});
const source: IndustryQuoteLine = {
  lineId, lineNo: 7, lineVersion: 4, quantity: 18, originalSku: "A1", sku: "B1", unit: "kg",
  source: { source: "sheet-7", version: "1" },
};
const order: typeof industryLines.$inferSelect = {
  ...source, companyId, quoteId, batchId, quantity: 12, acceptedQuantity: 18, document: doc("P1"),
  actorUserId: "operator", actorGeneration: id(10), batchVersion: 2, effectKey: purchaseKey(doc("P1")),
  createdAt: at, updatedAt: at, status: "registered", reason: null, outcome: "verified", evidence: null,
  digest: "a".repeat(64),
};
const target = { quoteId, lineId, batchId, expectedVersion: 8 };
const receive = { ...target, action: "receive", document: doc("D2"), quantity: 4 } satisfies IndustryCommand;
const inspect = {
  ...target, action: "inspect", document: doc("I2"), arrivalId, qualified: 1, rejected: 2,
} satisfies IndustryCommand;

function purchase(change: Partial<typeof order> = {}) {
  const row = { ...order, ...change };
  return [Object.keys(getTableColumns(industryLines)).map((key) => Reflect.get(row, key))];
}

// Exercise the service with real Drizzle builders. Supply only the rows of an
// already-authorized transaction, including empty RETURNING on a lost race.
function scenario(roles: IndustryRole[], ...results: unknown[][][]) {
  const calls: { sql: string; args: unknown[] }[] = [];
  const db = drizzle(async (sql, args) => {
    calls.push({ sql, args });
    const rows = results.shift();
    assert.ok(rows, "Unexpected query");
    return { rows };
  });
  const ctx = {
    tx: db, companyId, quoteId, issueId, roles, role: "operator", userId: "receiver", generation,
    sourceLines: [source], batch: { companyId, quoteId, issueId, id: batchId, version: 9 },
  } as unknown as BatchContext;
  return { ctx, calls };
}

describe("industry three-way reconciliation", () => {
  it("balances each delivery independently, preserving the document, actor and recording revision", async () => {
    const { ctx, calls } = scenario(["follow"],
      [[lineId, 12, 2], [id(11), 9, 1]],
      [[arrivalId, lineId, doc("D1"), 3, "receiver", at, 5], [id(8), lineId, doc("D2"), 6, "receiver", at, 4]],
      [
        [id(21), lineId, doc("I1"), 4, "inspector", at, arrivalId, 2, 1],
        [id(22), lineId, doc("I2"), 5, "inspector", at, arrivalId, 1, 1],
        [id(23), lineId, doc("I3"), 8, "backup", at, id(8), 1, 0],
      ],
    );
    const lines = await readReconciliation(ctx);
    const { arrivals, ...balance } = industryReconciliationSchema.parse(lines.get(lineId));
    assert.deepEqual(balance, { received: 9, qualified: 4, rejected: 2, pending: 3, outstanding: 3 });
    assert.deepEqual(arrivals.map((row) => [row.id, row.pending, row.inspections.length]), [
      [arrivalId, 0, 2], [id(8), 3, 1],
    ]);
    assert.deepEqual(arrivals[1].inspections[0], {
      id: id(23), document: doc("I3"), actorUserId: "backup", batchVersion: 8,
      createdAt: at.toISOString(), qualified: 1, rejected: 0,
    });
    assert.deepEqual(lines.get(id(11)), {
      received: 0, qualified: 0, rejected: 0, pending: 0, outstanding: 9, arrivals: [],
    });
    assert.equal(calls.length, 3);
    for (const { sql, args } of calls) {
      assert.match(sql, /^select /);
      assert.doesNotMatch(sql, /price|pricing|quote_terms|actor_generation|effect_key/);
      assert.deepEqual(args.slice(0, 3), [companyId, quoteId, batchId]);
    }
  });

  it("does not grant execution to owners or substitute a different role or a stale version", async () => {
    const { ctx, calls } = scenario(["inspect"]);
    await assert.rejects(reconciliationCommand({ ...ctx, role: "owner" }, receive), { status: 404 });
    await assert.rejects(reconciliationCommand({ ...ctx, roles: ["receive"] }, inspect), { status: 404 });
    await assert.rejects(reconciliationCommand({ ...ctx, roles: ["follow", "review"] }, receive), { status: 404 });
    await assert.rejects(reconciliationCommand({ ...ctx, roles: ["follow", "review"] }, inspect), { status: 404 });
    await assert.rejects(reconciliationCommand({ ...ctx, roles: [] }, inspect), { status: 404 });
    await assert.rejects(reconciliationCommand({ ...ctx, role: "viewer" }, inspect), { status: 404 });
    await assert.rejects(reconciliationCommand(ctx, { ...inspect, batchId: id(99) }), { status: 404 });
    await assert.rejects(reconciliationCommand(ctx, { ...inspect, expectedVersion: 7 }), { status: 412 });
    await assert.rejects(readReconciliation({ ...ctx, roles: ["review"] }), { status: 404 });
    await assert.rejects(readReconciliation({ ...ctx, companyId: id(99) }), { status: 404 });
    assert.equal(calls.length, 0);
  });

  it("requires a registered purchase matching the signed source and the actual document", async () => {
    for (const change of [
      { status: "failed" }, { status: "unknown" }, { outcome: "unknown", evidence: null },
      { lineVersion: 3 }, { unit: "box" }, { quantity: 19 }, { document: doc("P9") },
    ] satisfies Partial<typeof order>[]) {
      const { ctx, calls } = scenario(["receive"], purchase(change));
      await assert.rejects(reconciliationCommand(ctx, receive), { status: 409 });
      assert.equal(calls.length, 1);
    }
    const { ctx } = scenario(["inspect"], purchase(), []);
    await assert.rejects(reconciliationCommand(ctx, inspect), { status: 404 });
  });

  it("uses the purchase limit even for a larger quote and records the current actor", async () => {
    const { ctx, calls } = scenario(["receive"], purchase(), [["8"]], [[arrivalId]]);
    await reconciliationCommand(ctx, receive);
    assert.deepEqual(calls[1].args, [companyId, quoteId, batchId, lineId]);
    const write = calls[2];
    assert.match(write.sql, /insert into "industry"\."arrivals".*on conflict do nothing returning/);
    for (const value of [companyId, quoteId, batchId, lineId, 9, ctx.userId, generation, 4, purchaseKey(doc("D2"))]) {
      assert.ok(write.args.includes(value));
    }
    const race = scenario(["receive"], purchase(), [["9"]]);
    await assert.rejects(reconciliationCommand(race.ctx, receive), { status: 422 });
    assert.equal(race.calls.length, 2);
  });

  it("accepts verified recovery and leaves fully rejected goods for manual resolution", async () => {
    const resolved = purchase({ outcome: "unknown", evidence: { source: "proof-7", version: "2" } });
    const recovered = scenario(["receive"], resolved, [["0"]], [[arrivalId]]);
    await reconciliationCommand(recovered.ctx, receive);
    const { ctx } = scenario(["follow"], [[lineId, 12, 2]],
      [[arrivalId, lineId, doc("D1"), 3, "receiver", at, 12]],
      [[id(21), lineId, doc("I1"), 4, "inspector", at, arrivalId, 0, 12]]);
    const line = (await readReconciliation(ctx)).get(lineId);
    assert.ok(line);
    assert.deepEqual([line.rejected, line.qualified, line.outstanding, line.pending, line.arrivals[0].pending],
      [12, 0, 0, 0, 0]);
    const full = scenario(["receive"], resolved, [["12"]]);
    await assert.rejects(reconciliationCommand(full.ctx, receive), { status: 422 });
    const complete = scenario(["inspect"], resolved, [[12, 3, doc("D1"), "12"]]);
    await assert.rejects(reconciliationCommand(complete.ctx, inspect), { status: 422 });
  });

  it("keeps unavailable lines out of the result instead of manufacturing receipts", async () => {
    const { ctx, calls } = scenario(["follow"], []);
    assert.equal((await readReconciliation(ctx)).size, 0);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes("registered"));
  });

  it("counts rejects against the selected arrival even if another receipt still has room", async () => {
    const { ctx, calls } = scenario(["inspect"], purchase(), [[5, 3, doc("D1"), "2"]], [[id(24)]]);
    await reconciliationCommand(ctx, inspect);
    assert.ok(calls[1].args.includes(arrivalId));
    assert.match(calls[1].sql, /sum\(.*"qualified".*"rejected"/);
    assert.match(calls[2].sql, /insert into "industry"\."inspections".*on conflict do nothing returning/);
    assert.ok(calls[2].args.includes(arrivalId));
    const race = scenario(["inspect"], purchase(), [[5, 3, doc("D1"), "3"]]);
    await assert.rejects(reconciliationCommand(race.ctx, inspect), { status: 422 });
    assert.equal(race.calls.length, 2);
  });

  it("keeps effect identity stable across evidence versions and refuses a losing insert", async () => {
    const alternate = {
      ...doc("d2"), position: "1", evidence: { source: "scan-D2", version: "3" },
    };
    const arrival = scenario(["receive"], purchase(), [["0"]], []);
    await assert.rejects(reconciliationCommand(arrival.ctx, { ...receive, document: alternate }), { status: 409 });
    assert.ok(arrival.calls[2].args.includes(purchaseKey(receive.document)));
    const check = scenario(["inspect"], purchase(), [[5, 3, doc("D1"), "0"]], []);
    await assert.rejects(reconciliationCommand(check.ctx, inspect), { status: 409 });
  });

  it("requires positive, bounded facts and separate evidence at each stage", async () => {
    for (const cmd of [
      { ...receive, quantity: 0 }, { ...receive, quantity: 1.1 }, { ...receive, unit: "box" },
      { ...inspect, qualified: 0, rejected: 0 }, { ...inspect, rejected: -1 }, { ...inspect, qualified: 2147483647 },
      { ...inspect, document: { ...doc("I2"), cost: 5 } },
    ]) assert.equal(industryCommandSchema.safeParse(cmd).success, false);
    for (const document of [order.document, { ...doc("D2"), evidence: source.source }, doc("TBD")]) {
      const { ctx } = scenario(["receive"], purchase());
      await assert.rejects(reconciliationCommand(ctx, { ...receive, document }), { status: 422 });
    }
    const { ctx } = scenario(["inspect"], purchase(), [[5, 3, doc("D1"), "0"]]);
    await assert.rejects(reconciliationCommand(ctx, { ...inspect, document: doc("D1") }), { status: 422 });
  });

  it.each([
    ["signed quote", { source: "SHEET-7", version: "01" }],
    ["purchase", { source: "7", version: "1" }],
    ["purchase verification", { source: "proof-7", version: "0" }],
  ] as const)("rejects numeric aliases of the %s on both receipt and inspection", async (_, evidence) => {
    const resolved = purchase({
      document: { ...order.document, evidence: { source: "0007", version: "1" } },
      outcome: "unknown", evidence: { source: "PROOF-7", version: "000" },
    });
    for (const command of [receive, inspect]) {
      const { ctx, calls } = scenario([command.action], resolved,
        command.action === "receive" ? [["0"]] : [[5, 3, doc("D1"), "0"]], [[id(24)]]);
      const document = { ...command.document, evidence };
      await assert.rejects(reconciliationCommand(ctx, { ...command, document }), { status: 422 });
      assert.equal(calls.length, 1);
    }
  });

  it("rejects a disguised version of the selected arrival before writing an inspection", async () => {
    const received = { ...doc("D1"), evidence: { source: "proof-D1", version: "1" } };
    const { ctx, calls } = scenario(["inspect"], purchase(), [[5, 3, received, "0"]], [[id(24)]]);
    const document = { ...inspect.document, evidence: { source: "PROOF-d1", version: "01" } };
    await assert.rejects(reconciliationCommand(ctx, { ...inspect, document }), { status: 422 });
    assert.equal(calls.length, 2);
  });

  it("allows one explicitly assigned person to record distinct proofs and keeps their original text", async () => {
    const received = { ...receive.document, evidence: { source: "0007", version: "001" } };
    const checked = { ...inspect.document, evidence: { source: "07", version: "002" } };
    const originalReceipt = JSON.stringify(received);
    const originalInspection = JSON.stringify(checked);
    const { ctx, calls } = scenario(["receive", "inspect"], purchase(), [["0"]], [[arrivalId]],
      purchase(), [[4, 9, received, "0"]], [[id(24)]]);
    await reconciliationCommand(ctx, { ...receive, document: received });
    await reconciliationCommand({ ...ctx, batch: { ...ctx.batch, version: 10 } },
      { ...inspect, expectedVersion: 9, document: checked });
    assert.ok(calls[2].args.includes(originalReceipt));
    assert.ok(calls[5].args.includes(originalInspection));
    assert.ok(calls[2].args.includes(ctx.userId) && calls[5].args.includes(ctx.userId));
  });

  it("fails closed on broken links, over-inspection or a history from a later revision", async () => {
    for (const [linked, qty, version] of [[id(99), 1, 5], [arrivalId, 6, 5], [arrivalId, 1, 10]]) {
      const { ctx } = scenario(["inspect"], [[lineId, 12, 2]], [[arrivalId, lineId, doc("D1"), 3, "receiver", at, 5]],
        [[id(21), lineId, doc("I1"), version, "inspector", at, linked, qty, 0]]);
      await assert.rejects(readReconciliation(ctx), { status: 409 });
    }
  });
});
