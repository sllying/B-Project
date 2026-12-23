import { describe, expect, it } from "vitest";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { executionLedger, executionOperations, type Db } from "@paperclipai/db";
import {
  EXECUTION_UNITS_PER_POINT as point, type ExecutionLedgerEntry, type ExecutionWallet,
} from "@paperclipai/shared";
import { finishExecutionCredits, holdExecutionCredits, readExecutionWallet } from "../services/execution/wallet.js";
import {
  grantExecutionCredits, openExecutionWallet, reverseExecutionCredits,
} from "../services/execution/wallet-operations.js";

const id = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const companyId = id(1), effectId = id(2), invocationId = id(3), operationId = id(4);
const starts = "2030-01-01T00:00:00.000Z", ends = "2030-02-01T00:00:00.000Z";
const now = "2030-01-10T00:00:00.000Z";
const grant = {
  companyId, operationId, subscriptionId: id(5), entitlementKey: "monthly", periodKey: "2030-01",
  purpose: "card_risk" as const, source: "subscription", cancellationPolicy: "expire_at_end",
  validFrom: new Date(starts), expiresAt: new Date(ends), issuedUnits: 9007199254740993n,
};
const reversal = { companyId, operationId, settleLedgerId: id(6), units: 2n * point };
const authorized = [{ authorized: true }], locked = [{ opened: true }];

// Real Drizzle parameter encoding and SQL construction. Supply statement
// results only. The proxy cannot start transactions or run PG functions.
function transaction(...responses: (object[] | Promise<object[]> | Error)[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const tx = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    const rows = await responses.shift();
    if (!rows || rows instanceof Error) throw rows ?? new Error("Unexpected wallet query");
    return { rows };
  }) as unknown as Db;
  return { tx, calls };
}

function batch(index: number, issued: bigint, held = 0n, spent = 0n, expired = 0n): ExecutionWallet["batches"][number] {
  return {
    id: id(index), validFrom: starts, expiresAt: index === 10 ? ends : "2030-03-01T00:00:00.000Z",
    source: grant.source, purpose: grant.purpose, cancellationPolicy: grant.cancellationPolicy,
    issuedUnits: String(issued), heldUnits: String(held), spentUnits: String(spent),
    expiredUnits: String(expired), availableUnits: String(issued - held - spent - expired),
  };
}
const movement = (
  index: number, kind: ExecutionLedgerEntry["kind"], batchId: number, units: bigint, original: number | null,
): ExecutionLedgerEntry => ({
  id: id(index), batchId: id(batchId), kind, units: String(units), createdAt: now,
  originalId: original === null ? null : id(original),
  ...(kind === "grant" ? { effectId: null, receiptId: null, invocationId: null } : { effectId, receiptId: id(7), invocationId }),
});
const snapshot = (batches: ExecutionWallet["batches"], entries: ExecutionLedgerEntry[] = [], asOf = now) =>
  ({ asOf, owner: true, opened: true, batches, entries });

describe("execution wallet operator boundary", () => {
  it("requires a distinct verified issuer, active owner and company-bound migrator operation before writes", async () => {
    const { tx, calls } = transaction([], [], []);
    await expect(openExecutionWallet(tx, companyId, operationId)).rejects.toMatchObject({ status: 403 });
    await expect(grantExecutionCredits(tx, grant)).rejects.toMatchObject({ status: 403 });
    await expect(reverseExecutionCredits(tx, reversal)).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(3);
    for (const { sql, params } of calls) {
      expect(sql).toContain("session_user = 'bproject_migrator' and current_user = session_user");
      expect(sql).toContain("current_setting('bproject.company_id'");
      expect(sql).toContain("op.issuer_user_id <> op.owner_user_id and not exists");
      expect(sql).toContain("op.details @>");
      expect(params).toContain(companyId);
      expect(params).toContain(operationId);
    }
  });

  it("opens only from an enabled subscription and never issues funds on open", async () => {
    const { tx, calls } = transaction(authorized, [{ enabled: false }], authorized, [{ enabled: true }], []);
    await expect(openExecutionWallet(tx, companyId, operationId)).rejects.toMatchObject({ status: 409 });
    await openExecutionWallet(tx, companyId, operationId);
    expect(calls.at(-1)?.sql).toContain("on conflict (company_id) do nothing");
    expect(calls.some(c => /batches|ledger/.test(c.sql))).toBe(false);
  });

  it("locks before comparing grant terms and returns the original batch on replay, without refreshing it", async () => {
    const { tx, calls } = transaction(authorized, locked, [], [], [{ id: id(10) }],
      authorized, locked, [{ id: id(10), matches: true }], authorized, locked, [{ id: id(10), matches: false }]);
    expect(await grantExecutionCredits(tx, grant)).toEqual({ batchId: id(10) });
    expect(await grantExecutionCredits(tx, grant)).toEqual({ batchId: id(10) });
    await expect(grantExecutionCredits(tx, { ...grant, issuedUnits: 1n })).rejects.toMatchObject({ status: 409 });
    expect(calls[1].sql).toContain("for update");
    expect(calls[2].sql).toMatch(/operation_id .* or \(entitlement_key .* and period_key/);
    expect(calls[3].sql).toContain("metering.expire");
    expect(calls[4].sql).toContain("metering.current_term");
    expect(calls[4].sql).toContain("terms -> 'grants'");
    expect(calls[4].params).toContain("9007199254740993");
    expect(calls.filter(c => /insert into/.test(c.sql))).toHaveLength(1);
  });

  it("cannot race past the wallet lock and read an uncommitted grant as missing", async () => {
    let unlock!: (value: object[]) => void;
    const waiting = new Promise<object[]>(resolve => { unlock = resolve; });
    const first = transaction(authorized, locked, [], [], [{ id: id(10) }]);
    const second = transaction(authorized, waiting, [{ id: id(10), matches: true }]);
    const winner = grantExecutionCredits(first.tx, grant);
    const replay = grantExecutionCredits(second.tx, grant);
    const original = await winner;
    expect(second.calls).toHaveLength(2);
    expect(second.calls[1].sql).toContain("for update");
    unlock(locked);
    expect(await replay).toEqual(original);
    expect(second.calls).toHaveLength(3);
    expect(second.calls.some(c => /metering\.expire|insert into/.test(c.sql))).toBe(false);
  });

  it("does not grant without a wallet, active matching terms, or a positive signed bigint", async () => {
    const { tx, calls } = transaction(authorized, [], authorized, locked, [], [], []);
    await expect(grantExecutionCredits(tx, grant)).rejects.toMatchObject({ status: 409 });
    await expect(grantExecutionCredits(tx, grant)).rejects.toMatchObject({ status: 409 });
    for (const issuedUnits of [0n, -1n, 9223372036854775808n, 1 as unknown as bigint]) {
      await expect(grantExecutionCredits(tx, { ...grant, issuedUnits })).rejects.toMatchObject({ status: 422 });
    }
    expect(calls).toHaveLength(7);
  });

  it("binds one piece of evidence to one operation and one reversal per company", () => {
    const keys = (table: typeof executionLedger | typeof executionOperations) =>
      getTableConfig(table).uniqueConstraints.map(key => key.columns.map(column => column.name));
    expect(keys(executionOperations)).toContainEqual(["company_id", "evidence_hash"]);
    expect(keys(executionLedger)).toContainEqual(["company_id", "operation_id"]);
  });

  it("locks only the original effect before reversal and checks replays against the same debit and amount", async () => {
    const effect = [{ id: effectId }];
    const { tx, calls } = transaction(authorized, effect, [], [], authorized, effect, [{ matches: true }],
      authorized, effect, [{ matches: false }], authorized, effect, [{ matches: false }]);
    await reverseExecutionCredits(tx, reversal);
    await reverseExecutionCredits(tx, reversal);
    await expect(reverseExecutionCredits(tx, { ...reversal, settleLedgerId: id(9) })).rejects.toMatchObject({ status: 409 });
    await expect(reverseExecutionCredits(tx, { ...reversal, units: point })).rejects.toMatchObject({ status: 409 });
    expect(calls[1].sql).toContain("for update of e");
    expect(calls[1].sql).toContain("s.company_id = e.company_id");
    expect(calls[1].sql).toContain("s.kind = 'settle'");
    expect(calls[1].params).toEqual([companyId, reversal.settleLedgerId]);
    expect(calls[2].sql).toContain("operation_id =");
    expect(calls.some(c => c.sql.includes('"wallets"'))).toBe(false);
    expect(calls.filter(c => c.sql.includes("metering.reverse")).map(c => c.params)).toEqual([
      [companyId, operationId, reversal.settleLedgerId, "2000000"],
    ]);
  });

  it("rejects an absent original and propagates the PG net-debit cap without retrying", async () => {
    const overdrawn = Object.assign(new Error("Reversal exceeds debit"), { code: "23514" });
    const { tx, calls } = transaction(authorized, [], authorized, [{ id: effectId }], [], overdrawn);
    await expect(reverseExecutionCredits(tx, reversal)).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(2);
    await expect(reverseExecutionCredits(tx, reversal)).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(6);
    expect(calls[5].sql).toContain("metering.reverse");
  });
});

describe("execution wallet transaction and projection", () => {
  it("uses only the locked effect for admission and the invocation for settlement, including late receipts", async () => {
    const { tx, calls } = transaction([], [{ changed: true }], [{ changed: false }], [{ changed: false }]);
    const candidate = { risk: "medium", nextStep: "follow_up" } as const;
    await holdExecutionCredits(tx, companyId, effectId, invocationId);
    expect(await finishExecutionCredits(tx, companyId, invocationId, null)).toBe(true);
    expect(await finishExecutionCredits(tx, companyId, invocationId, candidate)).toBe(false);
    expect(await finishExecutionCredits(tx, companyId, invocationId, candidate)).toBe(false);
    expect(calls[0].sql).toContain("metering.hold");
    expect(calls[0].params).toEqual([companyId, effectId, invocationId]);
    expect(calls[1].params).toEqual([companyId, invocationId, null]);
    expect(calls.slice(1).every(c => c.sql.includes("metering.finish"))).toBe(true);
    expect(calls[2].params).toEqual([companyId, invocationId, JSON.stringify(candidate)]);
  });

  it("distinguishes an unchanged settlement from a missing response without resubmitting", async () => {
    const { tx, calls } = transaction([{ changed: false }], [], [{ changed: "false" }]);
    expect(await finishExecutionCredits(tx, companyId, invocationId, null)).toBe(false);
    await expect(finishExecutionCredits(tx, companyId, invocationId, null)).rejects.toMatchObject({ status: 503 });
    await expect(finishExecutionCredits(tx, companyId, invocationId, null)).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(3);
  });

  it("never retries unknown outcomes or leaks SQL and candidate parameters, preserving proven rollback codes", async () => {
    const candidate = { risk: "medium", nextStep: "resolve_blockers" } as const;
    const failure = new Error(JSON.stringify(candidate));
    const { tx, calls } = transaction(failure, Object.assign(new Error("private"), { code: "40001" }));
    const invalid = { ...candidate, units: "0" };
    await expect(finishExecutionCredits(tx, companyId, invocationId, invalid)).rejects.toMatchObject({ status: 409 });
    await expect(finishExecutionCredits(tx, companyId, invocationId, candidate)).rejects.toMatchObject({
      status: 503, message: expect.not.stringMatching(/resolve_blockers|select|medium/),
    });
    await expect(holdExecutionCredits(tx, companyId, effectId, invocationId)).rejects.toMatchObject({ code: "40001" });
    expect(calls).toHaveLength(2);
  });

  it("keeps the §9.2 A6/B6 hold, competing balance and A6/B3 settlement on the original batches", async () => {
    const admission = transaction([]);
    const competing = transaction(Object.assign(new Error("wallet"), { code: "23514" }));
    const results = await Promise.allSettled([
      holdExecutionCredits(admission.tx, companyId, effectId, invocationId),
      holdExecutionCredits(competing.tx, companyId, id(8), id(9)),
    ]);
    expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(competing.calls).toHaveLength(1);
    const entries = [
      movement(27, "release", 11, 3n * point, 24), movement(26, "settle", 11, 3n * point, 24),
      movement(25, "settle", 10, 6n * point, 23), movement(24, "hold", 11, 6n * point, 22),
      movement(23, "hold", 10, 6n * point, 21), movement(22, "grant", 11, 10n * point, null),
      movement(21, "grant", 10, 6n * point, null),
    ];
    const { tx, calls } = transaction(
      [snapshot([batch(10, 6n * point, 6n * point), batch(11, 10n * point, 6n * point)], entries.slice(3))],
      [snapshot([batch(10, 6n * point, 0n, 6n * point), batch(11, 10n * point, 0n, 3n * point)], entries)],
    );
    const first = await readExecutionWallet(tx, companyId, "owner");
    expect(first.wallet?.heldUnits).toBe("12000000");
    expect(BigInt(first.wallet!.availableUnits)).toBeLessThan(8n * point);
    const settled = await readExecutionWallet(tx, companyId, "owner");
    expect(settled.wallet).toMatchObject({ availableUnits: "7000000", heldUnits: "0", spentUnits: "9000000" });
    expect(settled.wallet?.batches.map(b => b.availableUnits)).toEqual(["0", "7000000"]);
    expect(settled.ledger).toEqual(entries);
    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toContain("metering.batch_expiry(batch)");
    expect(calls[0].sql).toMatch(/order by b.effective_expiry, b.id/);
    expect(calls[0].sql).not.toMatch(/skip locked|insert|update|delete|cost_events|candidate|operations/);
  });

  it("keeps a single debit for a cross-department action despite multiple budget dimensions", async () => {
    const entries = [
      movement(24, "release", 10, 180n * point, 22), movement(23, "settle", 10, 320n * point, 22),
      movement(22, "hold", 10, 500n * point, 21), movement(21, "grant", 10, 500n * point, null),
    ];
    const { tx, calls } = transaction([snapshot([batch(10, 500n * point, 0n, 320n * point)], entries)]);
    const result = await readExecutionWallet(tx, companyId, "owner");
    expect(result.wallet).toMatchObject({ heldUnits: "0", spentUnits: "320000000", availableUnits: "180000000" });
    expect(result.ledger.filter(row => row.kind === "settle")).toEqual([entries[1]]);
    expect(calls[0].sql).not.toContain("budgets");
  });

  it("ages only free units at the exact boundary and never revives expired returns or spends compensation twice", async () => {
    const original = batch(10, 12n * point, 6n * point, 2n * point);
    const adjusted = batch(10, 12n * point, 0n, point, 11n * point);
    const replacement = { ...batch(11, 9007199254740993n), source: "compensation" };
    const { tx } = transaction([snapshot([original], [], ends)], [snapshot([adjusted, replacement], [], ends)]);
    const held = await readExecutionWallet(tx, companyId, "owner");
    expect(held.wallet).toMatchObject({ availableUnits: "0", heldUnits: "6000000", expiredUnits: "4000000" });
    expect(held.blockers).toEqual(["wallet"]);
    const done = await readExecutionWallet(tx, companyId, "owner");
    expect(done.wallet).toMatchObject({
      issuedUnits: "9007199266740993", availableUnits: "9007199254740993",
      heldUnits: "0", spentUnits: "1000000", expiredUnits: "11000000",
    });
    expect(done.wallet?.batches[0].availableUnits).toBe("0");
    expect(done.wallet?.batches[1].source).toBe("compensation");
  });

  it("keeps a backdated forfeiture readable and separate from another active grant", async () => {
    const forfeited = { ...batch(10, 4n, 2n), expiresAt: starts, cancellationPolicy: "forfeit_on_cancel" };
    const { tx } = transaction([snapshot([forfeited, batch(11, 6n)])]);
    const result = await readExecutionWallet(tx, companyId, "owner");
    expect(result.wallet).toMatchObject({ issuedUnits: "10", heldUnits: "2", availableUnits: "6", expiredUnits: "2" });
    expect(result.blockers).toEqual([]);
  });

  it("expires free units at cancellation and preserves the release and expiry links for an earlier hold", async () => {
    const before = "2030-01-09T23:59:59.999Z";
    const scheduled = { ...batch(10, 6n, 4n), expiresAt: now, cancellationPolicy: "forfeit_on_cancel" };
    const released = { ...scheduled, availableUnits: "0", heldUnits: "0", expiredUnits: "6" };
    const entries = [
      movement(25, "expire", 10, 4n, 24), movement(24, "release", 10, 4n, 22),
      { ...movement(23, "expire", 10, 2n, 21), effectId: null, invocationId: null, receiptId: null },
      { ...movement(22, "hold", 10, 4n, 21), createdAt: before },
      { ...movement(21, "grant", 10, 6n, null), createdAt: starts },
    ];
    const { tx, calls } = transaction(
      [snapshot([scheduled], entries.slice(3), before)], [snapshot([scheduled], entries.slice(3))],
      [snapshot([released], entries)],
    );
    const view = () => readExecutionWallet(tx, companyId, "owner");
    expect((await view()).wallet).toMatchObject({ availableUnits: "2", heldUnits: "4", expiredUnits: "0" });
    expect((await view()).wallet).toMatchObject({ availableUnits: "0", heldUnits: "4", expiredUnits: "2" });
    const final = await view();
    expect(final.wallet).toMatchObject({ availableUnits: "0", heldUnits: "0", expiredUnits: "6", spentUnits: "0" });
    expect(final.ledger).toEqual(entries);
    expect(calls).toHaveLength(3);
    expect(calls[0].sql).toContain("statement_timestamp()");
    expect(calls[0].sql).toContain("metering.batch_expiry(batch)");
  });

  it("rejects a non-string amount before converting it, even when the arithmetic would appear to balance", async () => {
    const broken = { ...batch(10, 1n), availableUnits: 1 as unknown as string };
    const { tx } = transaction([snapshot([broken])]);
    await expect(readExecutionWallet(tx, companyId, "owner")).rejects.toMatchObject({ status: 409 });
  });

  it("rejects a broken batch even if its deficit is hidden by a surplus in another batch", async () => {
    const { tx } = transaction([snapshot([
      { ...batch(10, 5n), availableUnits: "4" }, { ...batch(11, 5n), availableUnits: "6" },
    ])]);
    await expect(readExecutionWallet(tx, companyId, "owner")).rejects.toMatchObject({ status: 409 });
  });

  it("does not expose a wallet outside the active owner scope or infer balances from truncated history", async () => {
    const entries = Array.from({ length: 101 }, (_, i) => movement(120 - i, "grant", 10, 1n, null));
    const row = snapshot([batch(10, point)], entries);
    const { tx, calls } = transaction([{ ...row, owner: false }], [{ ...row, opened: false }], [row]);
    expect(await readExecutionWallet(tx, companyId, "other")).toMatchObject({ wallet: null, ledger: [], blockers: [] });
    expect(await readExecutionWallet(tx, companyId, "owner")).toMatchObject({ wallet: null, ledger: [], blockers: ["wallet"] });
    const page = await readExecutionWallet(tx, companyId, "owner");
    expect(page.wallet?.availableUnits).toBe("1000000");
    expect(page.ledgerTruncated).toBe(true);
    expect(page.ledger).toEqual(entries.slice(0, 100));
    expect(calls[0].sql).toContain("m.membership_role = 'owner'");
    expect(calls[0].sql).toContain("order by created_at desc, id desc");
    expect(calls[0].params).toEqual([101, companyId, "other"]);
  });
});
