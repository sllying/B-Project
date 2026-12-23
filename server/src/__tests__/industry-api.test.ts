import { getTableColumns, type Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import { companyMemberships, industryBatches, industryLines, industryReceipts, type Db } from "@paperclipai/db";
import type { IndustryCommand, IndustryRole } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";
import { viewerRevision } from "../services/coordination/context.js";
import { purchaseKey } from "../services/industry/batch-rules.js";
import { checkTotals } from "../services/industry/dashboard.js";
import { industryService } from "../services/industry/index.js";

vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));

const id = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const actor = { companyId: id(1), userId: "operator", sessionId: "session" };
const issueId = id(2), quoteId = id(3), batchId = id(4), generation = id(5);
const revision = viewerRevision(actor, generation);
const now = new Date("2026-03-01T00:00:00Z");
const expiry = new Date(now.getTime() + 10_000);
const holder = "other-operator", holderGeneration = id(8);
const grantExpiry = new Date(+expiry + 10_000);
const selection = {
  lineId: id(7), lineVersion: 5, originalSku: "ABC", sku: "SKU-2", quantity: 3, unit: "kg", outcome: "verified",
  document: { system: "docs", number: "PO-9", position: "1", evidence: { source: "REF9", version: "v2" } },
} as const;
const schedule = {
  weekday: 5, hour: 10, minute: 30, timeZone: "Asia/Shanghai", endsAt: "2026-03-31T12:00:00Z",
  template: "quality" as const, escalateAfterHours: 24,
};
const batch = {
  id: batchId, quoteId, issueId, companyId: actor.companyId, version: 3, quoteVersion: 4, schedule,
  createdByUserId: "owner", creatorGeneration: id(9), digest: "a".repeat(64), createdAt: now, updatedAt: now,
};
const command = {
  action: "assign", batchId, quoteId, role: "receive", userId: null, expiresAt: null, expectedVersion: 3,
} satisfies IndustryCommand;

function row(table: Table, values: object) {
  return Object.keys(getTableColumns(table)).map((key) => Reflect.get(values, key) ?? null);
}

type AssignmentRow = [role: IndustryRole, userId: string, generation: string, expiresAt: Date, version: number];

// Run the actual P1/P2 checks and industry handlers against Drizzle's in-memory
// query proxy. No account, external document or database connection is used.
function fixture(options: {
  role?: "operator" | "owner" | "admin" | "viewer"; duty?: IndustryRole; revoked?: boolean;
  stale?: boolean; expire?: boolean; hidden?: boolean; spent?: boolean; lostGrant?: boolean;
  receipt?: Partial<typeof industryReceipts.$inferSelect>; empty?: boolean; denyWrite?: boolean; version?: number;
  assignments?: AssignmentRow[]; holderLostGrant?: boolean; lineError?: Error;
} = {}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const role = options.role ?? "operator";
  let grants = 0;
  let summarized = false;
  const tx = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    const other = params.includes(holder);
    if (sql.includes("from pg_roles")) return { rows: [{ role: "bproject_app", safe: true }] };
    if (sql.includes('from "session"')) return { rows: [[actor.sessionId]] };
    if (sql.includes("set_config('bproject.session_id'") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("extract(epoch from clock_timestamp())")) {
      return { rows: [{ ms: String(options.expire && summarized ? +expiry : +now) }] };
    }
    if (sql.includes('from "company_memberships"') && !sql.includes('from "quotes"') && !sql.includes('from "issues"')) {
      if (sql.includes('"user"."name"')) {
        return { rows: options.assignments ? [[actor.userId, "A"], [holder, "B"]] : [[actor.userId, "A"]] };
      }
      const membershipRole = other ? "operator" : role;
      if (sql.includes("for share")) return { rows: [[membershipRole]] };
      if (sql.startsWith('select "quote_access_generation"')) return { rows: [[other ? holderGeneration : generation]] };
      const principalId = other ? holder : actor.userId;
      return { rows: [row(companyMemberships, { membershipRole, status: "active", principalId })] };
    }
    if (sql.includes('from "issues"')) {
      if (/for (share|update)/.test(sql)) {
        return { rows: options.hidden ? [] :
          [[issueId, actor.companyId, null, null, "done", "company", null, null, null, null, null]] };
      }
      if (sql.includes('"origin_kind"')) return { rows: [[issueId, actor.companyId, "manual", null, "company"]] };
      if (sql.includes('"status_version"')) return { rows: [[null, null, null, 0, null, 1, now]] };
      return { rows: [[issueId]] };
    }
    if (sql.includes('from "quotes"')) {
      if (sql.includes('left join "quote_grants"')) {
        if (other) return { rows: options.holderLostGrant ? [] : [[holder, ["read"], grantExpiry]] };
        grants++;
        return { rows: options.lostGrant && grants > 1 ? [] : [[actor.userId, ["read"], grantExpiry]] };
      }
      if (sql.startsWith('select "issue_id"')) return { rows: [[issueId]] };
      if (sql.includes("for share")) return { rows: [[7]] };
      return { rows: [[quoteId, actor.companyId, "other"]] };
    }
    if (sql.includes('from "industry"."batches"')) {
      if (options.empty) return { rows: [] };
      return { rows: sql.startsWith("select distinct") ? [[issueId, quoteId]] :
        [row(industryBatches, { ...batch, version: options.version ?? batch.version })] };
    }
    if (sql.includes('from "industry"."assignments"')) {
      if (options.assignments) return { rows: options.assignments };
      return { rows: options.duty ? [[options.duty, options.revoked ? null : actor.userId,
        options.stale ? id(91) : generation, expiry, 2]] : [] };
    }
    if (sql.includes("industry.summary(")) {
      summarized = true;
      return { rows: [{ summary: { registered: 0, failed: 1, unknown: 0, totals: [] } }] };
    }
    if (sql.includes('from "industry"."reports"')) return { rows: [] };
    if (sql.includes('from "industry"."receipts"')) {
      return { rows: options.receipt ? [row(industryReceipts, options.receipt)] : [] };
    }
    if (sql.includes("industry.receipt_taken")) return { rows: [{ taken: !!options.spent }] };
    if (sql.includes("industry.purchase_taken")) {
      const keys: string[] = JSON.parse(String(params.at(-1)));
      return { rows: keys.map((effect) => ({ effect, taken: false })) };
    }
    if (sql.includes("bool_or")) return { rows: [] };
    if (sql.startsWith('insert into "industry"."batches"')) return { rows: [[batchId]] };
    if (sql.startsWith('insert into "industry"."lines"')) return { rows: [[id(7)]] };
    if (sql.startsWith('update "industry"."batches"')) {
      if (options.denyWrite) throw Object.assign(new Error("private diagnostic"), { code: "42501" });
      return { rows: [row(industryBatches, { ...batch, version: 4 })] };
    }
    if (sql.startsWith('insert into "industry"."assignments"')) return { rows: [] };
    if (sql.startsWith('insert into "industry"."receipts"')) return { rows: [[id(11)]] };
    if (sql.includes('from "quote_lines"')) return { rows: [
      [id(6), 1, 2, "sheet-1", "v2", null, "SKU-1", 12, "pc"],
      [id(7), 2, 5, "sheet-2", "v1", "ABC", "SKU-2", 34, "kg"],
    ] };
    if (sql.includes('from "industry"."line_history"') && sql.includes("is not null")) return { rows: [] };
    if (sql.startsWith('select "evidence", "document" from "industry"."line_history"')) {
      return { rows: [[null, selection.document]] };
    }
    if (sql.includes('from "industry"."lines"') || sql.includes('from "industry"."line_history"')) {
      if (params.includes("registered")) return { rows: [] };
      const status = options.duty === "follow" ? "unknown" : "failed";
      return { rows: [row(industryLines, {
        ...selection, lineNo: 2, source: { source: "sheet-2", version: "v1" }, acceptedQuantity: 34,
        batchVersion: 1, actorUserId: "owner", updatedAt: now, effectKey: purchaseKey(selection.document),
        status, outcome: "unknown",
      })] };
    }
    if (sql.startsWith('update "industry"."lines"')) {
      if (options.lineError) throw options.lineError;
      return { rows: [[selection.lineId]] };
    }
    throw new Error("Unexpected query " + sql);
  });
  const db = Object.assign(tx, { transaction: (run: (conn: unknown) => Promise<unknown>) => run(tx) }) as unknown as Db;
  return { service: industryService(db), calls, sql: () => calls.map((item) => item.sql).join("\n") };
}

describe("industry session and role boundaries", () => {
  it("uses the current session on a completed Issue and projects only the review summary", async () => {
    const { service, calls, sql } = fixture({ duty: "review" });
    const data = await service.detail(actor, revision, quoteId);
    expect(data).toMatchObject({
      companyId: actor.companyId, issueId, quoteVersion: 7, viewerRevision: revision, canManage: false,
      accessExpiresAt: expiry.toISOString(), lines: [], candidates: [],
      batches: [{ id: batchId, quoteVersion: 4, roles: ["review"], lines: [], assignments: [
        { role: "review", userId: actor.userId, expiresAt: expiry.toISOString() },
      ] }],
    });
    expect(data.batches[0].report?.periods).toHaveLength(1);
    expect(calls.some(({ sql, params }) => sql.includes("bproject.session_id") && params.includes(actor.sessionId))).toBe(true);
    expect(sql()).not.toMatch(/quote_terms|quote_lines|"lines"|"arrivals"|inspections|activity_log|^insert|^update/im);
    expect(JSON.stringify(data)).not.toContain(generation);
  });

  it("does not grant authority through administrator, revoked or previous-generation roles", async () => {
    for (const options of [{ role: "admin" }, { duty: "receive", revoked: true }, { duty: "review", stale: true },
      { duty: "review", hidden: true }, { role: "viewer" }] as const) {
      const { service, sql } = fixture(options);
      expect((await service.board(actor)).batches).toEqual([]);
      await expect(service.detail(actor, revision, quoteId)).rejects.toMatchObject({ status: 404 });
      expect(sql()).not.toContain("industry.summary");
    }
  });

  it("invalidates stale viewers and discards a late read on grant loss or expiry", async () => {
    const { service, sql } = fixture({ duty: "review" });
    await expect(service.detail({ ...actor, sessionId: "other" }, revision, quoteId)).rejects.toMatchObject({ status: 412 });
    expect(sql()).not.toContain('from "quotes"');
    for (const options of [{ expire: true }, { lostGrant: true }]) {
      await expect(fixture({ ...options, duty: "review" }).service.board(actor)).rejects.toMatchObject({ status: 404 });
    }
  });

  it("guards the transaction with other participants' deadlines without expiring the owner's draft", async () => {
    const mine = new Date(+grantExpiry + 10_000);
    const assignments: AssignmentRow[] = [
      ["receive", holder, holderGeneration, expiry, 1], ["inspect", actor.userId, generation, mine, 2],
    ];
    const view = (expire: boolean) => fixture({ role: "owner", assignments, expire }).service.detail(actor, revision, quoteId);
    const detail = await view(false);
    expect(detail.accessExpiresAt).toBe(mine.toISOString());
    expect(detail.batches[0].roles).toEqual(["inspect"]);
    expect(detail.batches[0].assignments).toContainEqual({ role: "receive", userId: holder, expiresAt: expiry.toISOString() });
    await expect(view(true)).rejects.toMatchObject({ status: 404 });
    const discarded = fixture({ role: "owner", assignments: [
      ...assignments, ["review", holder, holderGeneration, expiry, batch.version + 1],
    ] });
    await expect(discarded.service.detail(actor, revision, quoteId))
      .resolves.toMatchObject({ batches: [], accessExpiresAt: null });
  });

  it("keeps stale and expired grants removable only by an owner, including the owner's prior generation", async () => {
    const assignments: AssignmentRow[] = [
      ["follow", actor.userId, id(91), expiry, 1], ["receive", holder, id(92), expiry, 1],
      ["inspect", holder, holderGeneration, now, 2],
    ];
    const owner = fixture({ role: "owner", assignments });
    const detail = await owner.service.detail(actor, revision, quoteId);
    expect(detail.candidates.map((item) => item.userId)).toContain(holder);
    expect(detail.accessExpiresAt).toBeNull();
    expect(detail.batches[0].roles).toEqual([]);
    expect(detail.batches[0].assignments).toEqual(assignments.map(([role, userId, , end]) =>
      ({ role, userId, expiresAt: end.toISOString(), inactive: true })));
    await expect(owner.service.command(actor, revision, { ...command, inactive: true }, "bad"))
      .rejects.toMatchObject({ status: 422 });
    await expect(owner.service.command(actor, revision, {
      action: "reconcile", quoteId, batchId, expectedVersion: 3, lineId: selection.lineId,
      outcome: "verified", evidence: { source: "D-1", version: "v2" },
    }, "stale")).rejects.toMatchObject({ status: 404 });
    const reader = fixture({ assignments: [...assignments, ["review", actor.userId, generation, expiry, 3]] });
    const visible = await reader.service.detail(actor, revision, quoteId);
    expect(visible.batches[0].assignments).toEqual([{ role: "review", userId: actor.userId, expiresAt: expiry.toISOString() }]);
  });

  it("uses only signed source fields, preserves old null SKUs and lets an owner open the first batch", async () => {
    const { service, sql, calls } = fixture({ role: "owner", empty: true });
    const data = await service.detail(actor, revision, quoteId);
    expect(data.candidates).toEqual([{ userId: actor.userId, name: "A" }]);
    expect(data.lines.map((line) => line.originalSku)).toEqual([null, "ABC"]);
    expect(data.lines[1].source).toEqual({ source: "sheet-2", version: "v1" });
    expect(sql()).toMatch(/->>'originalSku'/);
    expect(sql()).not.toMatch(/customer|quote_terms|pricing|correction|supplement|reason|email|^insert|^update/im);
    const opening = {
      quoteId, quoteVersion: 7, schedule,
      assignments: ["follow", "receive", "inspect", "review"].map((role) => ({
        role, userId: actor.userId, expiresAt: expiry.toISOString(),
      })),
      lines: [selection],
    };
    const result = await service.command(actor, revision, { action: "preflight", ...opening }, "preview");
    if (!("preflight" in result)) throw new Error("Missing preview");
    expect(result.preflight.lines).toEqual([{ lineId: id(7), status: "ready", reason: null }]);
    expect(sql()).not.toMatch(/^insert|^update/im);
    const beforeConfirm = calls.length;
    const saved = await service.command(actor, revision, {
      ...opening, action: "confirm", digest: result.preflight.digest,
    }, "approve");
    expect(saved).toEqual({ action: "confirm", receipt: { id: id(11), batchId, version: 1, replayed: false } });
    expectIssueLockBeforeHistory(calls.slice(beforeConfirm));
    expect(sql().match(/^insert into "industry"\."\w+"/gm)).toEqual([
      'insert into "industry"."batches"', 'insert into "industry"."lines"',
      'insert into "industry"."assignments"', 'insert into "industry"."receipts"',
    ]);
    expect(sql()).not.toMatch(/^update |activity_log|quote_terms/im);
  });
});

function expectIssueLockBeforeHistory(calls: { sql: string; params: unknown[] }[]) {
  const lock = calls.findIndex(({ sql, params }) => sql.includes('from "issues"') && sql.includes("for update") &&
    params.includes(issueId));
  const history = calls.findIndex(({ sql, params }) => sql.includes('from "industry"."line_history"') &&
    params.includes(quoteId));
  expect(lock).toBeGreaterThanOrEqual(0);
  expect(history).toBeGreaterThan(lock);
}

describe("industry write ordering and audit", () => {
  it("locks the same Issue as confirm before checking historical proof on a different request key", async () => {
    const { service, calls } = fixture({ duty: "follow" });
    await service.command(actor, revision, {
      action: "reconcile", quoteId, batchId, lineId: selection.lineId, expectedVersion: 3,
      outcome: "not_executed", evidence: { source: "D-1", version: "v2" },
    }, "check");
    expectIssueLockBeforeHistory(calls);
  });

  it("maps only the evidence guard to a static conflict without disclosing hidden history", async () => {
    const reconcile = {
      action: "reconcile", quoteId, batchId, lineId: selection.lineId, expectedVersion: 3,
      outcome: "verified", evidence: { source: "D-1", version: "v2" },
    } satisfies IndustryCommand;
    const guard = "industry_evidence_guard";
    for (const field of ["constraint_name", "constraint"]) {
      const cause = { code: "23514", [field]: guard, detail: "hidden-batch" };
      const { service, sql } = fixture({ duty: "follow", lineError: new Error("private SQL", { cause }) });
      const result = service.command(actor, revision, reconcile, "check");
      await expect(result).rejects.toMatchObject({ status: 409, message: "该证据版本已登记，请提供新的依据", details: undefined });
      await expect(result).rejects.not.toHaveProperty("cause");
      expect(sql()).not.toContain('insert into "industry"."receipts"');
    }
    for (const cause of [{ code: "23514", constraint: "other" }, { code: "23503", constraint: guard }]) {
      const { service } = fixture({ duty: "follow", lineError: new Error(guard, { cause }) });
      await expect(service.command(actor, revision, reconcile, "check")).rejects.not.toBeInstanceOf(HttpError);
    }
  });

  it("asks the authorized owner to reassign before either retry step, keeping actor denials private", async () => {
    const retry = { batchId, quoteId, expectedVersion: 3, line: selection };
    const assignments: AssignmentRow[] = [
      ["follow", holder, holderGeneration, expiry, 1], ["receive", actor.userId, generation, expiry, 1],
      ["inspect", actor.userId, generation, expiry, 2], ["review", actor.userId, generation, expiry, 2],
    ];
    const owner = fixture({ role: "owner", assignments, holderLostGrant: true });
    const detail = await owner.service.detail(actor, revision, quoteId);
    expect(detail.batches[0].assignments).toContainEqual({
      role: "follow", userId: holder, expiresAt: expiry.toISOString(), inactive: true,
    });
    for (const body of [{ ...retry, action: "preflightRetry" }, { ...retry, action: "retry", digest: batch.digest }]) {
      await expect(owner.service.command(actor, revision, body, "again"))
        .rejects.toMatchObject({ status: 409, message: expect.stringContaining("先改派") });
      const hidden = fixture({ role: "owner", assignments, holderLostGrant: true, lostGrant: true });
      await expect(hidden.service.command(actor, revision, body, "again")).rejects.toMatchObject({ status: 404 });
    }
    expect(owner.sql()).not.toMatch(/^insert|^update/im);
  });

  it("advances once, revokes by appending, seals with a digest and replays without another write", async () => {
    const initial = fixture({ role: "owner", duty: "receive" });
    const key = "private-key";
    const result = await initial.service.command(actor, revision, command, key);
    expect(result).toEqual({ action: "assign", receipt: { id: id(11), batchId, version: 4, replayed: false } });
    const writes = initial.calls.filter(({ sql }) => /^(update|insert)/.test(sql));
    expect(writes.map(({ sql }) => sql.split('"')[3])).toEqual(["batches", "assignments", "receipts"]);
    const locks = initial.calls.filter(({ sql }) => /pg_advisory_xact_lock|for update|from "quotes".*for share/.test(sql));
    expect(locks[0].sql).toContain("pg_advisory_xact_lock");
    expect(locks[1].sql).toContain('from "issues"');
    expect(locks[2].sql).toContain('from "quotes"');
    expect(locks[3].sql).toContain('from "industry"."batches"');
    expect(JSON.stringify(writes[2])).not.toMatch(/private-key|receive|expiresAt/);
    expect(writes[1].params).toContain(null);
    const requestHash = writes[2].params.find((p) => p !== locks[0].params[0] && /^[a-f0-9]{64}$/.test(String(p)));
    expect(requestHash).toBeDefined();
    const receipt = {
      action: command.action, id: id(11), quoteId, batchId, batchVersion: 4,
      actorGeneration: generation, requestHash: String(requestHash),
    };
    const replay = fixture({ role: "owner", receipt, version: 5 });
    await expect(replay.service.command(actor, revision, command, key)).resolves.toMatchObject({
      receipt: { id: id(11), batchId, version: 4, replayed: true },
    });
    await expect(replay.service.command(actor, revision, { ...command, expectedVersion: 4 }, key))
      .rejects.toMatchObject({ status: 409 });
    expect(replay.sql()).not.toMatch(/^insert|^update/im);
    for (const options of [{ role: "admin", duty: "receive" }, { role: "owner", spent: true },
      { role: "owner", receipt: { ...receipt, actorGeneration: id(77) } }] as const) {
      const denied = fixture(options);
      await expect(denied.service.command(actor, revision, command, key)).rejects.toMatchObject({ status: 404 });
      expect(denied.sql()).not.toMatch(/^insert|^update/im);
    }
  });

  it("rejects late messages, unauthorized actions and invalid keys before changing any batch", async () => {
    const { service, sql } = fixture({ role: "owner" });
    await expect(service.command(actor, revision, { ...command, expectedVersion: 2 }, "new"))
      .rejects.toMatchObject({ status: 412 });
    await expect(service.command(actor, revision, command, "")).rejects.toMatchObject({ status: 422 });
    await expect(service.command(actor, revision, { ...command, price: 99 }, "unknown")).rejects.toMatchObject({ status: 422 });
    await expect(service.command(actor, revision, {
      action: "reconcile", quoteId, batchId, lineId: id(6), expectedVersion: 3,
      outcome: "verified", evidence: { source: "D-1", version: "v2" },
    }, "other")).rejects.toMatchObject({ status: 404 });
    expect(sql()).not.toMatch(/^insert|^update|quote_lines/im);
  });

  it("binds a replacement to the current membership and rejects an RLS denial after locking", async () => {
    const change = { ...command, userId: actor.userId, expiresAt: expiry.toISOString() };
    const { service, calls } = fixture({ role: "owner", revoked: true, duty: "receive" });
    await service.command(actor, revision, change, "replace");
    const grant = calls.find(({ sql }) => sql.startsWith('insert into "industry"."assignments"'));
    expect(grant?.params.filter((param) => param === generation)).toHaveLength(2);
    expect(grant?.params).toContain(expiry.toISOString());
    const expired = { ...change, expiresAt: now.toISOString() };
    await expect(service.command(actor, revision, expired, "expired")).rejects.toMatchObject({ status: 422 });
    const denied = fixture({ role: "owner", denyWrite: true });
    await expect(denied.service.command(actor, revision, change, "again")).rejects.toMatchObject({ status: 404 });
    expect(denied.sql()).not.toMatch(/^insert/im);
  });

  it("fails closed on missing reconciliation and divergent unit totals", () => {
    const quantities = { received: 3, qualified: 1, rejected: 1, pending: 1, outstanding: 4 };
    const line = {
      status: "registered" as const, unit: "kg", quantity: 7, reconciliation: { ...quantities, arrivals: [] },
    };
    const totals = [{ ...quantities, unit: "kg", ordered: 7 }];
    const snapshot = { registered: 1, failed: 0, unknown: 0, totals };
    expect(() => checkTotals([line], snapshot)).not.toThrow();
    expect(() => checkTotals([{ ...line, reconciliation: null }], snapshot)).toThrow();
    expect(() => checkTotals([{ ...line, unit: "pc" }], snapshot)).toThrow();
    expect(() => checkTotals([line], { ...snapshot, totals: [{ ...totals[0], pending: 2 }] })).toThrow();
  });

  it("recognizes private routes even before JSON parsing and authentication", () => {
    for (const url of [`/api/companies/${actor.companyId}/industry/quotes/${quoteId}`,
      "https://example.invalid/API/COMPANIES/%ZZ/%2569ndustry%2Fcommands%ZZ?q=X"]) {
      expect(secretSensitiveRouteFamily("POST", url)).toBe("industry");
      expect(secretSensitiveRouteFamily("GET", url)).toBe("industry");
    }
  });
});
