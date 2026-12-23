import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/pg-proxy";
import { CONTINUITY_PAGE_SIZE, continuityCatalogSchema, type ContinuitySelection } from "@paperclipai/shared";
import type { ContinuityContext } from "./context.js";
import { createVolume } from "./files.js";
import { ledgerCatalog, ledgerSnapshot, ledgerSummary } from "./ledger.js";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const companyId = id(1), generation = id(2), effectId = id(3);
const viewer = { companyId, userId: "owner", viewerRevision: "a".repeat(64), accessExpiresAt: null };
const createdAt = "2030-01-03T00:00:00.123456Z", expiresAt = "2030-02-01T00:00:00.000000Z";
const large = "9007199254740993";
const empty = {
  opened: false, entryCount: "0", pendingCount: "0", issuedUnits: "0",
  availableUnits: "0", heldUnits: "0", spentUnits: "0", expiredUnits: "0",
};
const batch = {
  id: id(4), source: "purchase", purpose: "card_risk", cancellationPolicy: "expire_at_end",
  validFrom: "2030-01-01T00:00:00.000000Z", grantedExpiresAt: expiresAt, expiresAt, expired: false,
  issuedUnits: large, availableUnits: "9007199254740987", heldUnits: "6", spentUnits: "0", expiredUnits: "0",
};
const grant = {
  movement: { id: id(5), createdAt, kind: "grant", originalId: null, units: large },
  batch, effectId: null, allocation: null,
};
const hold = {
  movement: { id: id(6), createdAt, kind: "hold", originalId: id(5), units: "6" },
  batch, effectId, allocation: {
    holdId: id(6), settleId: null, releaseId: null, reservedUnits: "6", settledUnits: "0",
    releasedUnits: "0", reversedUnits: "0", expiredOnReturnUnits: "0",
  },
};

type Statement = { sql: string; args: unknown[] };

function expectExpiryAt({ sql, args }: Statement, instant: string) {
  expect(args).toContain(instant);
  expect(sql).toContain("b.expired_units > 0 or");
  expect(sql).toContain(`<= $${args.indexOf(instant) + 1}::timestamptz`);
  expect(sql).not.toMatch(/(?:statement|clock)_timestamp\(\)/);
}

// Use Drizzle's actual SQL and parameter encoding, supplying only result
// rows. No tenant, subscription, DB connection or metering operation.
function view(...responses: (object[] | Error)[]) {
  const statements: Statement[] = [];
  const tx = drizzle(async (sql, args) => {
    statements.push({ sql, args });
    const rows = responses.shift();
    if (!rows || rows instanceof Error) throw rows ?? new Error("unexpected statement");
    return { rows };
  });
  const validUntil = vi.fn();
  const ctx = {
    ...viewer, role: "owner", generation, sessionId: "session", tx, validUntil, signal: new AbortController().signal,
    asOf: "2030-01-03T00:00:00.123998Z",
  } as unknown as ContinuityContext;
  return { ctx, statements, validUntil };
}

async function select(row: object) {
  const { ctx } = view([row]);
  const { items } = await ledgerCatalog(ctx, { kind: "ledger" });
  return items[0];
}

async function snapshot(item: ContinuitySelection, row: object) {
  const volume = createVolume("ledger", true);
  const { ctx } = view([row]);
  await ledgerSnapshot(ctx, item, volume.forItem(item.id));
  const { files, manifestFiles } = volume.finish();
  const path = `ledger/${item.id}/ledger.json`;
  expect(Object.keys(files)).toEqual([path]);
  expect(manifestFiles).toMatchObject([{ path, bytes: Buffer.byteLength(files[path] as string) }]);
  return JSON.parse(files[path] as string);
}

describe("continuity owner ledger", () => {
  it("denies nonowners before touching metering and fails closed on a missing live generation", async () => {
    const { ctx, statements } = view([], []);
    const admin = { ...ctx, role: "admin" as const };
    const item = { id: id(5), version: "b".repeat(64) };
    const volume = createVolume("ledger", true);
    expect(await ledgerSummary(admin)).toBeNull();
    await expect(ledgerCatalog(admin, { kind: "ledger" })).rejects.toMatchObject({ status: 404 });
    await expect(ledgerSnapshot(admin, item, volume.forItem(item.id))).rejects.toMatchObject({ status: 404 });
    expect(statements).toHaveLength(0);
    await expect(ledgerSummary(ctx)).rejects.toMatchObject({ status: 404 });
    await expect(ledgerSnapshot(ctx, item, volume.forItem(item.id))).rejects.toMatchObject({ status: 404 });
    expect(volume.fileCount).toBe(0);
    for (const { sql, args } of statements) {
      expect(args).toEqual(expect.arrayContaining([companyId, viewer.userId, generation, ctx.sessionId]));
      expect(sql).toContain("coordination.generation");
      expect(sql).toContain("array['owner']");
      expect(sql).not.toMatch(/\b(insert|update|delete|lock_wallet|effects|operations|receipts|cost_events|issues)\b/i);
    }
  });

  it("distinguishes unopened, empty and active wallets with all-history and pending counts", async () => {
    const summary = {
      ...empty, opened: true, entryCount: "421", pendingCount: "1", issuedUnits: large,
      availableUnits: "9007199254740981", heldUnits: "12",
    };
    const row = { summary, reconciled: true };
    const { ctx, statements, validUntil } = view(
      [{ summary: empty, reconciled: true }],
      [{ summary: { ...empty, opened: true }, reconciled: true }],
      [row], [{ ...row, reconciled: false }], [{ ...row, summary: { ...summary, issuedUnits: Number(large) } }],
    );
    expect(await ledgerSummary(ctx)).toEqual(empty);
    expect(await ledgerSummary(ctx)).toEqual({ ...empty, opened: true });
    expect(await ledgerSummary(ctx)).toEqual(summary);
    expect(validUntil).not.toHaveBeenCalled();
    expectExpiryAt(statements[2], ctx.asOf);
    expect(statements[2].sql).toContain("group by l.effect_id");
    expect(statements[2].sql).not.toMatch(/\blimit\b|metering\.expire\(/i);
    await expect(ledgerSummary(ctx)).rejects.toMatchObject({ status: 409 });
    await expect(ledgerSummary(ctx)).rejects.toMatchObject({ status: 409 });
  });

  it("keeps a short batch expiry in the selected version without limiting owner access", async () => {
    const cutoff = "2030-01-03T00:00:00.123999Z";
    const live = { ...hold, batch: { ...batch, cancellationPolicy: "forfeit_on_cancel", expiresAt: cutoff } };
    const expired = { ...live, batch: { ...live.batch, expired: true } };
    const { ctx, statements, validUntil } = view([live], [live]);
    const [item] = (await ledgerCatalog(ctx, { kind: "ledger" })).items;
    const before = createVolume("ledger", true);
    await ledgerSnapshot(ctx, item, before.forItem(item.id));
    const path = `ledger/${item.id}/ledger.json`;
    expect(JSON.parse(before.finish().files[path] as string).batch).toMatchObject({
      expiresAt: cutoff, expired: false, availableUnits: batch.availableUnits,
    });

    const after = createVolume("ledger", true);
    const recheck = view([expired], [expired], [expired]);
    const later = { ...recheck.ctx, asOf: cutoff };
    await expect(ledgerSnapshot(later, item, after.forItem(item.id))).rejects.toMatchObject({ status: 412 });
    expect(after.fileCount).toBe(0);
    const [current] = (await ledgerCatalog(later, { kind: "ledger" })).items;
    expect(current.version).not.toBe(item.version);
    await ledgerSnapshot(later, current, after.forItem(current.id));
    expect(JSON.parse(after.finish().files[path] as string).batch).toMatchObject({
      expiresAt: cutoff, expired: true, availableUnits: "0", heldUnits: "6",
    });
    expect(validUntil).not.toHaveBeenCalled();
    expect(recheck.validUntil).not.toHaveBeenCalled();
    for (const query of statements) expectExpiryAt(query, ctx.asOf);
    for (const query of recheck.statements) expectExpiryAt(query, later.asOf);
  });

  it("never revives a posted expiry or double counts it when unused units remain", async () => {
    const posted = {
      ...hold, batch: { ...batch, expired: true, availableUnits: "9007199254740985", expiredUnits: "2" },
    };
    expect(await snapshot(await select(posted), posted)).toMatchObject({
      batch: {
        expiresAt, expired: true, availableUnits: "0", heldUnits: "6",
        expiredUnits: batch.availableUnits, unpostedExpiredUnits: "9007199254740985",
      },
    });
    await expect(select({ ...posted, batch: { ...posted.batch, expired: false } })).rejects.toMatchObject({ status: 409 });
  });

  it("paginates past the P3 window by native timestamp and UUID, without consuming the lookahead", async () => {
    const rows = Array.from({ length: 121 }, (_, i) => ({
      ...grant, movement: { ...grant.movement, id: id(200 - i) }, batch: { ...batch, id: id(500 - i) },
    }));
    const pages = Array.from({ length: Math.ceil(rows.length / CONTINUITY_PAGE_SIZE) }, (_, i) =>
      rows.slice(i * CONTINUITY_PAGE_SIZE, (i + 1) * CONTINUITY_PAGE_SIZE + 1));
    const { ctx, statements } = view(...pages);
    let cursor: string | undefined;
    const result = [];
    for (let i = 0; i < pages.length; i++) {
      const page = await ledgerCatalog(ctx, { kind: "ledger", cursor });
      continuityCatalogSchema.parse({ ...viewer, kind: "ledger", ...page });
      result.push(...page.items.map(item => item.id));
      const { sql, args } = statements.at(-1)!;
      expect(sql).toContain("order by l.created_at desc, l.id desc");
      expect(page.items[0].label).toContain("9007199254.740993 点");
      expect(args).toContain(CONTINUITY_PAGE_SIZE + 1);
      if (cursor) {
        expect(args).toContain(cursor);
        expect(sql).toContain("(l.created_at, l.id) <");
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor) expect(cursor).toBe(result.at(-1));
    }
    expect(result).toEqual(rows.map(row => row.movement.id));
    expect(cursor).toBeUndefined();
    await expect(ledgerCatalog(ctx, { kind: "ledger", cursor: "invalid" })).rejects.toMatchObject({ status: 400 });
    expect(statements).toHaveLength(pages.length);
  });

  it("distinguishes a genuine empty directory from a stale or unrelated cursor", async () => {
    const { ctx } = view([], []);
    expect(await ledgerCatalog(ctx, { kind: "ledger" })).toEqual({ items: [], nextCursor: null });
    await expect(ledgerCatalog(ctx, { kind: "ledger", cursor: id(50) })).rejects.toMatchObject({ status: 400 });
  });

  it("keeps precise movements, links split holds and excludes private identifiers from files", async () => {
    const item = await select(hold);
    expect(item.label).toContain("未决");
    const file = await snapshot(item, { ...hold, operationId: id(7), details: "private" });
    expect(file).toMatchObject({
      movement: hold.movement, unitsPerPoint: "1000000", batch,
      allocation: { ...hold.allocation, pendingUnits: "6", spentUnits: "0" },
    });
    const other = { ...hold, batch: { ...batch, id: id(8) }, movement: { ...hold.movement, id: id(9), originalId: id(10) },
      allocation: { ...hold.allocation, holdId: id(9) } };
    const split = await snapshot(await select(other), other);
    expect(split.allocation.actionRef).toBe(file.allocation.actionRef);
    expect(JSON.stringify(file)).not.toMatch(/effectId|operationId|private|receipt|invocation/);
    expect(JSON.stringify(file)).not.toContain(effectId);
    expect((await snapshot(await select(grant), grant)).allocation).toBeNull();
  });

  it("separates released units and reversals from spend and only ages unused funds", async () => {
    const expired = { ...hold, batch: { ...batch, expired: true } };
    expect(await snapshot(await select(expired), expired)).toMatchObject({
      batch: { availableUnits: "0", heldUnits: "6", expiredUnits: batch.availableUnits, unpostedExpiredUnits: batch.availableUnits },
    });
    const row = {
      ...hold, batch: { ...batch, expired: true, availableUnits: "0", heldUnits: "0", spentUnits: "2", expiredUnits: "9007199254740991" },
      allocation: { ...hold.allocation, settleId: id(20), releaseId: id(21), settledUnits: "3", releasedUnits: "3",
        reversedUnits: "1", expiredOnReturnUnits: "4" },
    };
    for (const [kind, index, original, units] of [
      ["settle", 20, 6, "3"], ["release", 21, 6, "3"], ["reverse", 22, 20, "1"], ["expire", 23, 22, "1"],
    ] as const) {
      const movement = { id: id(index), createdAt, kind, originalId: id(original), units };
      const entry = { ...row, movement };
      expect(await snapshot(await select(entry), entry)).toMatchObject({
        movement, allocation: { spentUnits: "2", pendingUnits: "0", expiredOnReturnUnits: "4" },
      });
    }
    await expect(select({ ...row, allocation: { ...row.allocation, reversedUnits: "4" } })).rejects.toMatchObject({ status: 409 });
    const reverse = { id: id(22), createdAt, kind: "reverse", originalId: id(21), units: "1" };
    await expect(select({ ...row, movement: reverse })).rejects.toMatchObject({ status: 409 });
  });

  it("refuses stale content, expiry and viewer changes before adding a file and sanitizes database failures", async () => {
    const item = await select(hold);
    const volume = createVolume("ledger", true);
    const { ctx } = view(
      [{ ...hold, batch: { ...batch, expired: true } }],
      [{ ...hold, movement: { ...hold.movement, createdAt: "2030-01-03T00:00:00.123457Z" } }],
      [hold], new Error("sensitive query"),
    );
    const write = (current = ctx) => ledgerSnapshot(current, item, volume.forItem(item.id));
    await expect(write()).rejects.toMatchObject({ status: 412 });
    await expect(write()).rejects.toMatchObject({ status: 412 });
    await expect(write({ ...ctx, viewerRevision: "b".repeat(64) })).rejects.toMatchObject({ status: 412 });
    await expect(write()).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining("sensitive") });
    expect(volume.fileCount).toBe(0);
  });
});
