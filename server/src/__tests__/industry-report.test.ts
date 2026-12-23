import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it } from "vitest";
import {
  industryCommandSchema, industryReportSchema, type IndustryReportEvent, type IndustryReportSnapshot,
  type IndustrySchedule,
} from "@paperclipai/shared";
import type { BatchContext } from "../services/industry/context.js";
import { assertReportSchedule, readReport, reportCommand } from "../services/industry/report.js";
import { reportDeadlines } from "../services/industry/report-calendar.js";
import { projectReport, reportDecision } from "../services/industry/report-rules.js";

const start = new Date("2026-12-24T00:00:00Z");
const schedule: IndustrySchedule = {
  weekday: 5, hour: 17, minute: 30, timeZone: "Asia/Shanghai", endsAt: "2027-01-15T09:30:00Z",
  template: "outstanding", escalateAfterHours: 2,
};
const dueAt = "2026-12-25T09:30:00.000Z";
const first = Date.parse(dueAt);
const follow = { userId: "employee", roles: ["follow"] } as const;
const review = { userId: "supervisor", roles: ["review"] } as const;
const snapshot: IndustryReportSnapshot = {
  registered: 1, failed: 1, unknown: 1,
  totals: [{ unit: "pcs", ordered: 10, received: 7, qualified: 3, rejected: 2, pending: 2, outstanding: 3 }],
};
const quoteId = "10000000-0000-4000-8000-000000000001";
const batchId = "20000000-0000-4000-8000-000000000001";
const base = { quoteId, batchId, expectedVersion: 4, dueAt };
const submit = { ...base, action: "submitReport", minutes: 0, evidence: null, correction: null } as const;
const accept = { ...base, action: "reviewReport", decision: "accept", reason: null } as const;
const sendBack = { ...base, action: "reviewReport", decision: "return", reason: "document" } as const;
const initial: IndustryReportEvent = {
  id: "30000000-0000-4000-8000-000000000001", batchVersion: 2, createdAt: dueAt, actorUserId: follow.userId,
  status: "submitted", snapshot, minutes: 0, correction: null, reason: null, evidence: null,
};
const returned: IndustryReportEvent = {
  ...initial, status: "returned", batchVersion: 3, createdAt: "2026-12-25T12:00:00Z",
  actorUserId: review.userId, reason: "document", minutes: null,
};
const revised: IndustryReportEvent = {
  ...initial, batchVersion: 4, createdAt: "2026-12-25T12:30:00Z", evidence: { source: "D-1", version: "2" },
  correction: "document", minutes: 3,
};
const returnedAgain = { ...returned, batchVersion: 5, createdAt: "2026-12-25T13:00:00Z" };

describe("approved weekly calendar", () => {
  function dates(patch: Partial<IndustrySchedule>, from = start, now = new Date("2027-12-01T00:00:00Z")) {
    return reportDeadlines({ ...schedule, ...patch }, from, now).map((date) => date.toISOString());
  }

  it("recovers every missed Friday across years, including the final deadline but excluding creation", () => {
    expect(dates({})).toEqual([
      dueAt, "2027-01-01T09:30:00.000Z", "2027-01-08T09:30:00.000Z", "2027-01-15T09:30:00.000Z",
    ]);
    expect(dates({}, new Date(first))).toHaveLength(3);
    expect(dates({ endsAt: "2027-12-24T00:00:00Z" }, start, new Date("2028-01-01T00:00:00Z"))).toHaveLength(52);
    expect(dates({ timeZone: "America/Los_Angeles" })[0]).toBe("2026-12-26T01:30:00.000Z");
    expect(dates({ timeZone: "Asia/Kathmandu" })[0]).toBe("2026-12-25T11:45:00.000Z");
  });

  it("moves through a DST gap and counts the first occurrence of a folded hour only once", () => {
    const sunday = { weekday: 0, timeZone: "America/New_York" };
    expect(dates({ ...sunday, hour: 2, endsAt: "2027-03-22T00:00:00Z" }, new Date("2027-03-06T00:00Z")))
      .toEqual(["2027-03-07T07:30:00.000Z", "2027-03-14T07:30:00.000Z", "2027-03-21T06:30:00.000Z"]);
    expect(dates({ ...sunday, hour: 1, endsAt: "2027-11-15T00:00:00Z" }, new Date("2027-11-01T00:00Z")))
      .toEqual(["2027-11-07T05:30:00.000Z", "2027-11-14T06:30:00.000Z"]);
  });

  it("rejects unknown zones, expired, empty and unbounded ranges at approval", () => {
    for (const patch of [
      { timeZone: "Invalid/Zone" }, { endsAt: start.toISOString() },
      { endsAt: "2026-12-25T09:29:59Z" }, { endsAt: "2027-12-25T00:00:01Z" },
    ]) expect(() => assertReportSchedule({ ...schedule, ...patch }, start)).toThrow(/回执/);
    expect(() => assertReportSchedule({ ...schedule, endsAt: dueAt }, start)).not.toThrow();
  });
});

describe("report obligations and evidence", () => {
  const view = (events: IndustryReportEvent[], now: string, basis = snapshot) =>
    projectReport(review, schedule, start, new Date(now), basis, new Map([[first, events]]));

  it("opens only the next week, with no fabricated sample, and separates early review from arrears", () => {
    const empty = projectReport(follow, schedule, start, start, snapshot, new Map());
    expect(empty).toMatchObject({ due: 0, submitted: 0, rate: null, nextDueAt: dueAt, nextSubmitAt: dueAt });
    expect(empty.periods).toHaveLength(1);
    expect(empty.periods[0]).toMatchObject({ status: "pending", canSubmit: true, history: [] });
    expect(() => reportDecision(empty, { ...submit, dueAt: "2027-01-01T09:30:00Z" })).toThrow(/周期/);
    const early = view([{ ...initial, createdAt: start.toISOString() }], "2026-12-25T09:29:59Z");
    expect(early).toMatchObject({ due: 0, rate: null, submitted: 0, awaitingReview: 1, reviewable: 1 });
    expect(view([], dueAt)).toMatchObject({ due: 1, overdue: 1, submitted: 0, rate: 0 });
  });

  it("counts a first response once after return and escalates the actual pending action", () => {
    const report = view([initial, returned], "2027-02-01T00:00Z");
    expect(report).toMatchObject({
      due: 4, submitted: 1, rate: 0.25, returned: 1, overdue: 3, awaitingReview: 0, nextDueAt: null,
    });
    expect(report.periods[0]).toMatchObject({ status: "returned", escalated: true, canReview: false });
    expect(view([initial, returned], "2026-12-25T13:59:59Z").periods[0].escalated).toBe(false);
    expect(view([initial, returned], "2026-12-25T14:00:00Z").periods[0].escalated).toBe(true);
    const pending = view([initial, returned, revised], "2026-12-25T14:30:00Z");
    expect(pending).toMatchObject({ submitted: 1, awaitingReview: 1, overdue: 0, returned: 0, rate: 1 });
    expect(pending.periods[0]).toMatchObject({ escalated: true, history: [initial, returned, revised] });
  });

  it("rejects recycled replies and time-only changes while allowing new evidence or corrected facts", () => {
    const resubmit = (basis = snapshot) => projectReport(follow, schedule, start, new Date("2026-12-25T14:00Z"),
      basis, new Map([[first, [initial, returned]]]));
    expect(() => reportDecision(resubmit(), { ...submit, minutes: 15 })).toThrow(/勘误/);
    expect(reportDecision(resubmit(), { ...submit, evidence: revised.evidence, correction: "document" }))
      .toMatchObject({ status: "submitted", correction: "document", evidence: revised.evidence });
    expect(reportDecision(resubmit({ ...snapshot, failed: 0, unknown: 2 }), submit).status).toBe("submitted");
    expect(industryCommandSchema.safeParse({ ...submit, correction: "missing" }).success).toBe(false);
    expect(industryCommandSchema.safeParse({ ...submit, snapshot }).success).toBe(false);
    expect(industryCommandSchema.safeParse({ ...submit, evidence: { source: "https://example.test", version: "v1" } })
      .success).toBe(false);
  });

  it("compares balances by unit and rejects an unchanged reference after a second return", () => {
    const units = [...snapshot.totals, { ...snapshot.totals[0], unit: "kg" }];
    const history = [initial, returned, { ...revised, snapshot: { ...snapshot, totals: units } }, returnedAgain];
    const report = projectReport(follow, schedule, start, new Date("2026-12-25T13:10Z"),
      { ...snapshot, totals: [...units].reverse() }, new Map([[first, history]]));
    expect(report.periods[0].changed).toBe(false);
    expect(() => reportDecision(report, { ...submit, correction: "document", evidence: { source: "d-1", version: "2" } }))
      .toThrow(/勘误/);
    expect(reportDecision(report, { ...submit, correction: "missing", evidence: revised.evidence }).correction)
      .toBe("missing");
  });

  it("does not count numeric aliases or cycling through rejected corrections as new work", () => {
    const evidence = { source: "0018", version: "007" };
    const history: IndustryReportEvent[] = [
      { ...initial, evidence, correction: "quantity" }, returned, { ...revised, evidence }, returnedAgain,
    ];
    const report = projectReport(follow, schedule, start, new Date("2026-12-25T13:10Z"),
      snapshot, new Map([[first, history]]));
    for (const alias of [{ source: "18", version: "007" }, { source: "0018", version: "0007" }]) {
      expect(() => reportDecision(report, { ...submit, evidence: alias })).toThrow(/勘误/);
    }
    expect(() => reportDecision(report, { ...submit, evidence, correction: "quantity" })).toThrow(/勘误/);
    expect(reportDecision(report, { ...submit, evidence, correction: "quality" }))
      .toMatchObject({ status: "submitted", evidence, correction: "quality" });
    const newRevision = { source: "0018", version: "008" };
    expect(reportDecision(report, { ...submit, evidence: newRevision, correction: "document" }).evidence)
      .toEqual(newRevision);
  });

  it("requires a return when the basis changes and preserves the final decision after later changes", () => {
    const current = { ...snapshot, totals: [{ ...snapshot.totals[0], pending: 1, qualified: 4 }] };
    const pending = view([initial], dueAt, current);
    expect(pending.periods[0]).toMatchObject({ changed: true, canReview: true, status: "submitted" });
    expect(() => reportDecision(pending, accept)).toThrow(/退回/);
    expect(reportDecision(pending, sendBack)).toMatchObject({ status: "returned", reason: "document" });
    const final = view([initial, { ...returned, reason: null, status: "accepted" }], "2027-01-16T00:00Z", current);
    expect(final.periods[0]).toMatchObject({ changed: true, canReview: false, escalated: false, status: "accepted" });
    expect(() => reportDecision(final, accept)).toThrow(/待核验/);
  });
});

describe("batch-scoped report service", () => {
  function context(events: IndustryReportEvent[] = [], inserted = true) {
    const calls: { sql: string; params: unknown[] }[] = [];
    const tx = drizzle(async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith("insert")) return { rows: inserted ? [["receipt"]] : [] };
      return { rows: events.map((e) => [
        dueAt, e.id, e.batchVersion, e.actorUserId, e.createdAt, e.status,
        e.minutes, e.correction, e.reason, e.evidence, e.snapshot,
      ]) };
    });
    const ctx = {
      tx, companyId: "company", quoteId, issueId: "issue", generation: "current", ...follow, role: "operator",
      batch: { id: batchId, version: 5, createdAt: start, companyId: "company", quoteId, issueId: "issue", schedule },
      now: async () => new Date("2026-12-25T13:30:00Z"),
    } as unknown as BatchContext;
    return { ctx, calls };
  }

  it("uses only the scoped ledger on read, projects current capabilities and never exposes generations", async () => {
    const { ctx, calls } = context([initial]);
    const report = await readReport({ ...ctx, userId: review.userId, roles: ["review"] }, snapshot);
    expect(industryReportSchema.parse(report)).toMatchObject({ reviewable: 1, awaitingReview: 1, overdue: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(["company", quoteId, batchId]);
    expect(calls[0].sql).toContain('from "industry"."reports"');
    expect(calls[0].sql).not.toMatch(/generation|price|quote_lines/);
    const owner = await readReport({ ...ctx, role: "owner", roles: [] }, snapshot);
    expect(owner.periods.every((period) => !period.canReview && !period.canSubmit)).toBe(true);
  });

  it("denies revoked, viewer, wrong-batch and owner-only writes before history lookup", async () => {
    const { ctx, calls } = context();
    await expect(readReport({ ...ctx, roles: [] }, snapshot)).rejects.toMatchObject({ status: 404 });
    await expect(readReport({ ...ctx, roles: ["receive", "inspect"] }, snapshot)).rejects.toMatchObject({ status: 404 });
    for (const scoped of [
      { ...ctx, role: "owner" as const, roles: [] }, { ...ctx, role: "viewer" as const }, { ...ctx, roles: [] },
      { ...ctx, companyId: "other" }, { ...ctx, issueId: "other" },
    ]) await expect(reportCommand(scoped, submit, snapshot)).rejects.toMatchObject({ status: 404 });
    await expect(reportCommand(ctx, { ...submit, batchId: "other" }, snapshot)).rejects.toMatchObject({ status: 404 });
    await expect(reportCommand(ctx, { ...submit, expectedVersion: 3 }, snapshot)).rejects.toMatchObject({ status: 412 });
    await expect(reportCommand(ctx, { ...submit, dueAt: "2026-12-25T09:30:00+99:00" }, snapshot))
      .rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(0);
  });

  it("prevents self-review after reassignment, duplicate submissions and conflicting persistence", async () => {
    const { ctx, calls } = context([initial, returned, { ...revised, actorUserId: "replacement" }]);
    await expect(reportCommand({ ...ctx, roles: ["review"] }, accept, snapshot)).rejects.toMatchObject({ status: 404 });
    await expect(reportCommand(ctx, submit, snapshot)).rejects.toMatchObject({ status: 409 });
    expect(calls.every(({ sql }) => sql.startsWith("select"))).toBe(true);
    await expect(reportCommand(context([], false).ctx, submit, snapshot)).rejects.toMatchObject({ status: 409 });
  });

  it("blocks reusing the first rejected source after an intervening report until the facts change", async () => {
    const evidence = { source: "E1", version: "03" };
    const original = { ...initial, actorUserId: "previous", evidence };
    const events = [original, returned, revised, returnedAgain];
    const { ctx, calls } = context(events);
    ctx.batch.version = 6;
    const command = { ...submit, expectedVersion: 5, minutes: 2, evidence };
    const report = await readReport(ctx, snapshot);
    expect(report).toMatchObject({ due: 1, submitted: 1, rate: 1, returned: 1 });
    expect(report.periods[0].history).toHaveLength(4);
    expect(report.periods[0].history[0]).toMatchObject(original);
    expect(reportDecision(report, { ...command, dueAt: "2027-01-01T09:30:00Z" }).status).toBe("submitted");
    await expect(reportCommand(ctx, command, snapshot)).rejects.toMatchObject({ status: 409 });
    await expect(reportCommand(ctx, { ...command, correction: "document" }, snapshot))
      .rejects.toMatchObject({ status: 409 });
    await expect(reportCommand(ctx, { ...command, evidence: { source: "e1", version: "3" } }, snapshot))
      .rejects.toMatchObject({ status: 409 });
    expect(calls.every(({ sql }) => sql.startsWith("select"))).toBe(true);
    const changed = { ...snapshot, totals: [{ ...snapshot.totals[0], pending: 1, qualified: 4 }] };
    await reportCommand(ctx, command, changed);
    expect(calls.at(-1)?.params).toEqual(expect.arrayContaining([JSON.stringify(evidence), JSON.stringify(changed)]));
  });

  it("appends the server snapshot and live actor/version, canonicalizing the submitted date", async () => {
    const { ctx, calls } = context();
    await reportCommand(ctx, { ...submit, dueAt: "2026-12-25T17:30:00+08:00" }, snapshot);
    expect(calls).toHaveLength(2);
    expect(calls[1].sql).toContain('insert into "industry"."reports"');
    expect(calls[1].params).toEqual(expect.arrayContaining([
      ctx.companyId, ctx.quoteId, batchId, 5, ctx.userId, ctx.generation, dueAt, "submitted", JSON.stringify(snapshot),
    ]));
    const reviewTx = context([initial]);
    await reportCommand({ ...reviewTx.ctx, roles: ["review"], userId: review.userId }, accept, snapshot);
    expect(reviewTx.calls[1].params).toContain("accepted");
  });
});
