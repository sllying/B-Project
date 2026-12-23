import { describe, expect, it } from "vitest";
import {
  industryCommandSchema, industryDetailSchema, industryDocumentIdentity, industryDocumentSchema, industryQuoteLineSchema,
  industryReportSnapshotSchema, industryResultSchema, industryRoleSchema,
} from "./industry.js";

const id = "f0000000-0000-4000-8000-000000000001";
const timestamp = "2030-10-25T10:00:00Z";
const evidence = { source: "archive/row-1", version: "V1" };
const document = { system: "office", number: "A-10", position: "03", evidence };
const batch = { quoteId: id, batchId: id, expectedVersion: 1 };
const line = {
  lineId: id, lineVersion: 1, originalSku: null, sku: "A", quantity: 1, unit: "pc", document, outcome: "verified",
};
const assignments = industryRoleSchema.options.map((role) => ({ role, userId: role, expiresAt: timestamp }));
const opening = {
  action: "preflight", quoteId: id, quoteVersion: 1, assignments, lines: [line],
  schedule: {
    timeZone: "Asia/Shanghai", weekday: 5, hour: 18, minute: 0, template: "outstanding",
    escalateAfterHours: 24, endsAt: timestamp,
  },
};
const valid = (command: unknown) => industryCommandSchema.safeParse(command).success;

describe("industry contracts", () => {
  it("binds approval to a digest and one scope per signed line and duty", () => {
    expect(valid(opening)).toBe(true);
    expect(valid({ ...opening, action: "confirm" })).toBe(false);
    expect(valid({ ...opening, action: "confirm", digest: "a".repeat(64) })).toBe(true);
    expect(valid({ ...opening, lines: [line, { ...line, lineId: id.toUpperCase() }] })).toBe(false);
    expect(valid({ ...opening, assignments: [...assignments.slice(1), assignments[1]] })).toBe(false);
    expect(valid({ ...opening, lines: [{ ...line, quantity: 1.5 }] })).toBe(false);
    expect(valid({ ...batch, action: "retry", lines: [line], digest: "a".repeat(64) })).toBe(false);
    expect(valid({ ...batch, action: "preflightRetry", line })).toBe(true);
  });

  it("preserves the original expiry of an inactive holder only in the owner's detail", () => {
    const holder = { ...assignments[0], inactive: true };
    const summary = {
      id, quoteId: id, issueId: id, version: 1, roles: [], createdAt: timestamp, timeZone: opening.schedule.timeZone,
      quoteVersion: 1, schedule: opening.schedule, report: null, lines: [], totals: [], registered: 0, failed: 0, unknown: 0,
    };
    const detail = {
      companyId: id, viewerRevision: "a".repeat(64), accessExpiresAt: null, canManage: true,
      issueId: id, quoteId: id, quoteVersion: 1, lines: [], batches: [{ ...summary, assignments: [holder] }],
      // Rejoining the candidate list does not reactivate the previous generation's grant.
      candidates: [{ userId: holder.userId, name: "Follow" }],
    };
    expect(industryDetailSchema.parse(detail).batches[0].assignments).toEqual([holder]);
    expect(industryDetailSchema.safeParse({ ...detail, canManage: false, candidates: [] }).success).toBe(false);
    const output = (item: unknown) => industryDetailSchema.safeParse({
      ...detail, batches: [{ ...summary, assignments: [item] }],
    }).success;
    expect(output(assignments[0])).toBe(true);
    expect(output({ ...holder, inactive: false })).toBe(false);
    expect(output({ ...holder, expiresAt: null })).toBe(false);
    expect(output({ ...holder, membershipGeneration: id })).toBe(false);
  });

  it("rejects an output-only activity flag on every roster command", () => {
    for (const inactive of [true, false]) {
      const holder = { ...assignments[0], inactive };
      const request = { ...opening, assignments: [holder, ...assignments.slice(1)] };
      expect(valid(request)).toBe(false);
      expect(valid({ ...request, action: "confirm", digest: "a".repeat(64) })).toBe(false);
      expect(valid({ ...batch, action: "assign", ...holder })).toBe(false);
    }
  });

  it("keeps an absent legacy mapping explicit and rejects pricing and decision data", () => {
    const { document: _document, outcome: _outcome, ...source } = line;
    const projection = { ...source, lineNo: 1, source: evidence };
    expect(industryQuoteLineSchema.parse(projection).originalSku).toBeNull();
    for (const extra of [{ pricing: null }, { supplier: "x" }, { decision: "accept" }, { correction: "x" }]) {
      expect(industryQuoteLineSchema.safeParse({ ...projection, ...extra }).success).toBe(false);
    }
    expect(industryReportSnapshotSchema.safeParse({
      registered: 0, failed: 0, unknown: 0, totals: [], lines: [],
    }).success).toBe(false);
  });

  it("separates document identity from evidence revisions and rejects free-form references", () => {
    const identity = industryDocumentIdentity(document);
    expect(industryDocumentIdentity({
      ...document, system: "OFFICE", number: "a-10", position: "3", evidence: { ...evidence, version: "V2" },
    })).toBe(identity);
    expect(industryDocumentIdentity({ ...document, position: "4" })).not.toBe(identity);
    for (const ref of [{ ...evidence, cost: 1 }, { ...evidence, version: " " }, { ...evidence, source: "https://x" }]) {
      expect(industryDocumentSchema.safeParse({ ...document, evidence: ref }).success).toBe(false);
    }
    expect(valid({ ...batch, action: "reconcile", lineId: id, outcome: "verified" })).toBe(false);
  });

  it("requires a real arrival reference and a positive, bounded inspection size", () => {
    const check = { ...batch, action: "inspect", lineId: id, document, qualified: 1, rejected: 0 };
    expect(valid(check)).toBe(false);
    expect(valid({ ...check, arrivalId: id })).toBe(true);
    expect(valid({ ...check, arrivalId: id, qualified: 0 })).toBe(false);
    expect(valid({ ...check, arrivalId: id, rejected: 2147483647 })).toBe(false);
    expect(valid({ ...check, arrivalId: id, rejected: -1 })).toBe(false);
  });

  it("distinguishes revocation, correction and return from ordinary submissions", () => {
    const revoke = { ...batch, action: "assign", role: "follow", userId: null, expiresAt: null };
    expect(valid(revoke)).toBe(true);
    expect(valid({ ...revoke, userId: "follow" })).toBe(false);
    const submit = { ...batch, dueAt: timestamp, action: "submitReport", minutes: 0, correction: "quality" };
    expect(valid({ ...submit, evidence: null })).toBe(false);
    expect(valid({ ...submit, evidence })).toBe(true);
    const review = { ...batch, dueAt: timestamp, action: "reviewReport", decision: "return" };
    expect(valid({ ...review, reason: null })).toBe(false);
    expect(valid({ ...review, reason: "missing" })).toBe(true);
    expect(industryResultSchema.safeParse({
      action: "preflight", receipt: { id, batchId: id, version: 1, replayed: false },
    }).success).toBe(false);
  });
});
