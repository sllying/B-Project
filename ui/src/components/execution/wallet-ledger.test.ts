import { describe, expect, it } from "vitest";
import type { ExecutionLedgerEntry } from "@paperclipai/shared";
import { executionPoints } from "./ExecutionFormat";
import {
  batchPhase, batchSourceLabel, cancellationPolicyLabel, canReadWallet, indexLedger, ledgerView, pendingByAction,
  reconcileEffect, type Batch,
} from "./wallet-ledger";

function entry(id: string, kind: ExecutionLedgerEntry["kind"], units: string, originalId: string | null = null,
  batchId = "a"): ExecutionLedgerEntry {
  return {
    id, kind, units, originalId, batchId, createdAt: new Date(0).toISOString(),
    effectId: "e1", receiptId: "c1", invocationId: "d1",
  };
}

describe("enterprise credit ledger", () => {
  it("labels approved batch terms and keeps unfamiliar values neutral", () => {
    expect({
      sources: ["subscription", "purchase", "compensation", "constructor"].map(batchSourceLabel),
      policies: ["expire_at_end", "forfeit_on_cancel", "unknown"].map(cancellationPolicyLabel),
    }).toEqual({
      sources: ["订阅积分", "增购积分", "补偿积分", "来源待核对"],
      policies: ["退订不改变本批次的到期时间", "退订生效时，未使用且未预留的积分失效", "规则待核对"],
    });
  });

  it("rejects a restricted or expired viewer even if a snapshot remains mounted", () => {
    const asOf = new Date(0).toISOString();
    expect(canReadWallet({ canManage: false, accessExpiresAt: null, asOf }, 0)).toBe(false);
    expect(canReadWallet({ canManage: true, accessExpiresAt: null, asOf }, 0)).toBe(true);
    const viewer = { canManage: true, accessExpiresAt: new Date(1).toISOString(), asOf };
    expect(canReadWallet(viewer, 0)).toBe(true);
    expect(canReadWallet(viewer, 1)).toBe(false);
    expect(canReadWallet({ ...viewer, asOf: viewer.accessExpiresAt }, 0)).toBe(false);
  });

  it("uses the snapshot instant for the half-open batch window regardless of the local timezone", () => {
    const batch = { validFrom: "2026-01-01T08:00:00+08:00", expiresAt: "2026-01-02T08:00:00+08:00" };
    expect(batchPhase(batch, "2025-12-31T23:59:59Z")).toBe("待生效");
    expect(batchPhase(batch, "2026-01-01T00:00:00Z")).toBe("有效期内");
    expect(batchPhase(batch, "2026-01-02T00:00:00Z")).toBe("已到期");
  });

  it("matches the task's visible references and keeps gross settlements separate from reversals", () => {
    const rows = [
      entry("03", "reverse", "1", "02"), entry("02", "settle", "9007199254740993"),
      entry("01", "settle", "2", null, "b"),
    ];
    for (const ref of [" E1 ", "c1", "d1"]) {
      const { totals, entries } = ledgerView(rows, ref, "all");
      expect(entries).toEqual(rows);
      expect(totals.get("settle")).toBe(9007199254740995n);
      expect(totals.get("reverse")).toBe(1n);
      expect(totals.has("expire")).toBe(false);
    }
    expect(ledgerView(rows, "02", "reverse").entries).toEqual([rows[0]]);
    expect(ledgerView(rows, "b", "all").entries).toEqual([rows[2]]);
    expect(ledgerView(rows, "unknown", "all").totals.size).toBe(0);
    expect(executionPoints("1")).toBe("0.000001 点");
    expect(executionPoints("9223372036854775807")).toBe("9,223,372,036,854.775807 点");
  });

  it("groups open allocations by action without restoring holds after reversal or expiry", () => {
    const rows = [
      { ...entry("07", "hold", "2", "grant-b", "b"), effectId: "e2" },
      { ...entry("06", "hold", "1", "grant-a"), effectId: "e2" },
      entry("05", "expire", "1", "04"), entry("04", "reverse", "1", "03"),
      entry("03", "settle", "6", "01"), entry("02", "release", "2", "01"),
      entry("01", "hold", "8", "grant-a"),
    ];
    const pending = pendingByAction(rows, false, "3");
    expect(pending).toEqual(new Map([["e2", 3n]]));
    expect(ledgerView(rows, "e2", "all").entries).toEqual(rows.slice(0, 2));
  });

  it("withholds attribution on truncation, missing links, overdrafts or a mismatch with the official balance", () => {
    const hold = entry("01", "hold", "4");
    const debit = entry("02", "settle", "4", "01");
    expect(pendingByAction([hold], true, "4")).toBeNull();
    expect(pendingByAction([hold], false, "3")).toBeNull();
    expect(pendingByAction([hold, { ...debit, units: "2" }], false, "2")).toBeNull();
    for (const patch of [{ originalId: null }, { originalId: "03" }, { batchId: "b" }, { effectId: null }, { units: "5" },
      { invocationId: "d2" }, { receiptId: null }, { id: hold.id }]) {
      expect(pendingByAction([hold, { ...debit, ...patch }], false, "0")).toBeNull();
    }
    expect(pendingByAction([hold, { ...hold, id: "03" }], false, "8")).toBeNull();
    expect(pendingByAction([hold, debit, { ...hold, id: "03", batchId: "b" }], false, "4")).toBeNull();
  });

  it("looks up each original hold without rescanning the ledger", () => {
    const size = 500;
    let reads = 0;
    const rows = Array.from({ length: size }, (_, i) => [
      entry(`s${i}`, "settle", "2", `h${i}`, String(i)),
      { ...entry(`h${i}`, "hold", "2", `g${i}`, String(i)), get id() {
        if (++reads > size * 4) throw new Error("Repeated hold scan");
        return `h${i}`;
      } },
    ]).flat();
    expect(pendingByAction(rows, false, "0")?.size).toBe(0);
  });
});

function batch(id: string, issued: bigint, spent: bigint, held = 0n, expired = 0n): Batch {
  return {
    id, purpose: "card_risk", source: "subscription", cancellationPolicy: "expire_at_end",
    validFrom: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString(),
    issuedUnits: String(issued), spentUnits: String(spent), heldUnits: String(held),
    availableUnits: String(issued - spent - held - expired), expiredUnits: String(expired),
  };
}

function grant(id: string, units: string, batchId = "a"): ExecutionLedgerEntry {
  return { ...entry(id, "grant", units, null, batchId), effectId: null, receiptId: null, invocationId: null };
}

describe("action reconciliation in a wallet snapshot", () => {
  const big = 9007199254740993n;
  const lots = [batch("a", big, big - 3n), batch("b", 9n, 3n, 0n, 6n)];
  const rows = [
    entry("exit", "expire", "3", "unused", "b"),
    entry("undo2", "reverse", "2", "paid"),
    entry("undo1", "reverse", "1", "paid"),
    entry("unused", "release", "3", "second", "b"),
    entry("paid", "settle", String(big), "first"),
    entry("debit", "settle", "3", "second", "b"),
    entry("second", "hold", "6", "gb", "b"), entry("first", "hold", String(big), "ga"),
    grant("ga", String(big)), grant("gb", "9", "b"),
  ];
  const check = (entries = rows, batches = lots, truncated = false, heldUnits = "0") =>
    reconcileEffect(indexLedger(entries, { batches, heldUnits }, truncated), "e1");

  // Both returns initially went back into the free balance. A later
  // cancellation can move the effective deadline ahead of either posting.
  const fixed = batch("a", 10n, 3n, 0n, 7n);
  const forfeited = { ...fixed, cancellationPolicy: "forfeit_on_cancel" };
  const returns = [
    { ...entry("r", "reverse", "2", "s"), createdAt: new Date(1001).toISOString() },
    { ...entry("l", "release", "3", "h"), createdAt: fixed.expiresAt },
    { ...entry("s", "settle", "5", "h"), createdAt: fixed.expiresAt },
    entry("h", "hold", "8", "g"), grant("g", "10"),
  ];
  const free: ExecutionLedgerEntry = {
    ...grant("free", "7"), kind: "expire", originalId: "g", createdAt: new Date(1002).toISOString(),
  };
  const released = { ...entry("expired-l", "expire", "3", "l"), createdAt: fixed.expiresAt };
  const reversed = { ...entry("expired-r", "expire", "2", "r"), createdAt: returns[0].createdAt };

  it("keeps earlier releases and reversals attributable across a backdated cancellation and delayed free expiry", () => {
    for (const ledger of [returns, [free, ...returns]]) {
      expect(check(ledger, [forfeited]).summary).toMatchObject({
        settled: 5n, released: 3n, reversed: 2n, expiredOnReturn: 0n, net: 3n, pending: 0n,
      });
    }
    // A reversal after cancellation expires immediately, even while the
    // release that preceded the cancellation still awaits grant-level expiry.
    for (const posted of [[], [{ ...free, units: "5" }]]) {
      expect(check([...posted, reversed, ...returns], [forfeited]).summary)
        .toMatchObject({ expiredOnReturn: 2n, net: 3n });
    }
  });

  it("requires each return at or after a fixed deadline to have its own expiry, even if the free total matches", () => {
    expect(check([free, ...returns], [fixed]).summary).toBeNull();
    expect(check([released, ...returns], [fixed]).summary).toBeNull();
    expect(check([reversed, ...returns], [fixed]).summary).toBeNull();
    expect(check([released, reversed, ...returns], [fixed]).summary).toMatchObject({ expiredOnReturn: 5n, net: 3n });
    // The wallet serializes PG transaction times through Date.toISOString().
    const justBefore = new Date("1970-01-01T00:00:00.999999Z").toISOString();
    const before = returns.map(row => row.kind === "release" || row.kind === "settle"
      ? { ...row, createdAt: justBefore } : row);
    expect(check([reversed, ...before], [fixed]).summary).toMatchObject({ expiredOnReturn: 2n, net: 3n });
  });

  it("rejects orphaned, duplicated or unbalanced expiry even when the cancellation date can move", () => {
    for (const invalid of [
      [{ ...free, originalId: "missing" }], [{ ...free, units: "8" }], [{ ...free, units: "6" }],
      [{ ...free, units: "3" }, { ...free, id: "duplicate", units: "4" }],
      [{ ...reversed, originalId: "l" }], [{ ...released, batchId: "b" }],
    ]) expect(check([...invalid, ...returns], [forfeited]).summary).toBeNull();
    expect(check(returns, [{ ...forfeited, spentUnits: "2" }]).summary).toBeNull();
    // A snapshot can only project unposted expiry by consuming all free units.
    const gap = { ...forfeited, availableUnits: "1", expiredUnits: "6" };
    expect(check([reversed, ...returns], [gap]).summary).toBeNull();
    expect(check([{ ...free, units: "6" }, ...returns], [gap]).summary).toBeNull();
  });

  it("uses each original grant, hold and settlement once regardless of posting order or shared timestamps", () => {
    const freeExpiry = { ...grant("free", "3", "b"), kind: "expire" as const, originalId: "gb" };
    const snapshot = indexLedger([freeExpiry, ...rows], { batches: lots, heldUnits: "0" }, false);
    const result = reconcileEffect(snapshot, "e1");
    expect(result.summary).toEqual({
      reserved: big + 6n, settled: big + 3n, released: 3n, reversed: 3n,
      expiredOnReturn: 3n, pending: 0n, net: big,
    });
    expect(result.groups.map(group => group.rows.map(row => row.id))).toEqual([
      ["second", "debit", "unused", "exit"], ["first", "paid", "undo2", "undo1"],
    ]);
    expect(snapshot.originals.get(rows[0])).toBe(rows[3]);
    expect(snapshot.originals.get(rows[1])).toBe(rows[4]);
    expect(snapshot.originals.get(rows[6])).toBe(rows[9]);
    expect(snapshot.originals.get(freeExpiry)).toBe(rows[9]);
    expect(check([...rows].reverse()).summary).toEqual(result.summary);
  });

  it("keeps other actions on the same batch separate and never restores a hold after a full reversal", () => {
    const other = { ...entry("other", "hold", "2", "g"), effectId: "e10", invocationId: "d2", receiptId: "c2" };
    const ledger = [
      entry("lapse", "expire", "7", "r"), entry("r", "reverse", "7", "s"),
      entry("s", "settle", "7", "h"), other, entry("h", "hold", "7", "g"), grant("g", "9"),
    ];
    const batches = [batch("a", 9n, 0n, 2n, 7n)];
    const snapshot = indexLedger(ledger, { batches, heldUnits: "2" }, false);
    const reversed = reconcileEffect(snapshot, "e1");
    expect(reversed.summary).toMatchObject({ net: 0n, pending: 0n, reversed: 7n, expiredOnReturn: 7n });
    expect(reversed.groups[0].rows).not.toContain(other);
    expect(reconcileEffect(snapshot, "e10").summary).toMatchObject({ pending: 2n, net: null });
    expect(reconcileEffect(indexLedger(ledger, { batches, heldUnits: "1" }, false), "e10").summary).toBeNull();
    const late = ledger.slice(1).map(row => row.kind === "reverse" ? { ...row, createdAt: batches[0].expiresAt } : row);
    expect(check(late, batches, false, "2").summary).toBeNull();
    expect(check([{ ...ledger[0], createdAt: batches[0].expiresAt }, ...late], batches, false, "2")
      .summary?.expiredOnReturn).toBe(7n);
    expect(reconcileEffect(snapshot, "e").summary).toBeNull();
    expect(check([entry("l", "release", "7", "h"), ledger[4], ledger[5]], [batch("a", 9n, 0n)]).summary)
      .toMatchObject({ net: 0n, pending: 0n, released: 7n });
  });

  it("withholds the result for truncation, missing evidence, mixed references and impossible allocations", () => {
    const patch = (id: string, changes: Partial<ExecutionLedgerEntry>) =>
      rows.map(row => row.id === id ? { ...row, ...changes } : row);
    expect(check(rows, lots, true).summary).toBeNull();
    expect(check(rows, lots.slice(1)).summary).toBeNull();
    expect(check(rows, [...lots, lots[0]]).summary).toBeNull();
    for (const broken of [
      rows.slice(0, -1), rows.filter(row => row.id !== "undo1"), rows.filter(row => row.id !== "paid"),
      [...rows, rows[1]], [...rows, { ...rows[0], id: "another" }], [...rows, grant("ga2", String(big))],
      patch("second", { originalId: "ga" }), patch("second", { receiptId: null }),
      rows.map(row => row.batchId === "b" && row.effectId ? { ...row, receiptId: "other" } : row),
      patch("debit", { invocationId: null }), patch("unused", { receiptId: "other" }),
      patch("paid", { originalId: "second" }), patch("paid", { originalId: null }),
      patch("undo1", { effectId: "e2" }), patch("undo1", { effectId: null }),
      patch("undo1", { originalId: "debit" }), patch("undo2", { originalId: "first" }),
      patch("undo2", { units: String(big) }), patch("undo2", { batchId: "b" }),
      patch("exit", { originalId: "debit" }), patch("exit", { units: "2" }),
      patch("debit", { units: "2" }), patch("unused", { units: "4" }),
      [...patch("debit", { units: "2" }), entry("again", "settle", "1", "second", "b")],
      [...patch("first", { units: String(big - 1n) }), entry("another", "hold", "1", "ga")],
    ]) expect(check(broken).summary).toBeNull();
    const mixed = rows.filter(row => !["exit", "unused", "debit"].includes(row.id));
    expect(check(mixed, [lots[0], batch("b", 9n, 0n, 6n)], false, "6").summary).toBeNull();
    const crossed = indexLedger(patch("undo1", { originalId: "debit" }), { batches: lots, heldUnits: "0" }, false);
    expect(crossed.originals.has(crossed.ledger[2])).toBe(false);
  });

  it("does not rescan all batches or postings per allocation", () => {
    const size = 500;
    let reads = 0;
    const count = (id: string) => {
      if (++reads > size * 50) throw new Error("Repeated ledger scan");
      return id;
    };
    const batches = Array.from({ length: size }, (_, i) => ({
      ...batch(String(i), 5n, 5n), get id() { return count(String(i)); },
    }));
    const entries = batches.flatMap(({ id }) => [
      entry("s" + id, "settle", "5", "h" + id, id), entry("h" + id, "hold", "5", "g" + id, id),
      grant("g" + id, "5", id),
    ]).map(row => ({ ...row, get id() { return count(row.id); }, get batchId() { return count(row.batchId); } }));
    expect(check(entries, batches).summary?.net).toBe(BigInt(size) * 5n);
  });
});
