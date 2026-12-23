import type { Db } from "@paperclipai/db";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import { readCostAccountingWork } from "../services/run-cost-accounting.js";

vi.mock("../services/usage-receipts.js", () => ({ indexPendingUsageReceipts: async () => new Map() }));
vi.mock("../services/native-runtime/generate-image-tool.js", () => ({}));
vi.mock("../services/work-intent-outbox.js", () => ({}));
vi.mock("../services/activity-log.js", () => ({}));
vi.mock("../services/costs.js", () => ({}));
vi.mock("../middleware/logger.js", () => ({ logger: {} }));

// Model the same PG statement result on hosts with different wall clocks.
function read(now: number, cardRemainingMs: number | null, at: Date | null = null) {
  const db = drizzle(async (query, params) => {
    if (!query.includes("decision_invocations")) return { rows: [] };
    expect(params).toContain("execution.card_risk");
    expect(query).toContain("statement_timestamp()");
    return { rows: [{ at, cardRemainingMs }] };
  });
  return readCostAccountingWork(db as unknown as Db, now);
}

describe("controlled decision recovery clock", () => {
  const pgNow = Date.UTC(2026, 0, 1);
  it.each([-3_600_000, 3_600_000])("projects the PG delay onto a host offset by %i ms", async offset => {
    const now = pgNow + offset;
    expect(await read(now, 30_000)).toEqual({ pending: false, nextRunAt: now + 30_001 });
    expect(await read(now, 0.999)).toEqual({ pending: false, nextRunAt: now + 1 });
    expect(await read(now, 0)).toEqual({ pending: false, nextRunAt: now + 1 });
  });

  it("uses the queue retry for overdue cards without a past wake or a lost native deadline", async () => {
    expect(await read(pgNow, -0.001)).toEqual({ pending: true, nextRunAt: null });
    const native = new Date(pgNow + 42_000);
    expect(await read(pgNow, -5_000, native)).toEqual({ pending: true, nextRunAt: native.getTime() });
  });

  it("retains the earliest native or card deadline and disarms when neither is running", async () => {
    const native = new Date(pgNow + 12_000);
    expect(await read(pgNow, null, native)).toEqual({ pending: false, nextRunAt: native.getTime() });
    expect(await read(pgNow, 20_000, native)).toEqual({ pending: false, nextRunAt: native.getTime() });
    expect(await read(pgNow, 5_000, native)).toEqual({ pending: false, nextRunAt: pgNow + 5_001 });
    expect(await read(pgNow + 12_000, null, native)).toEqual({ pending: true, nextRunAt: native.getTime() });
    expect(await read(pgNow, null)).toEqual({ pending: false, nextRunAt: null });
  });
});
