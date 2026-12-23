import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { Db } from "@paperclipai/db";
import {
  CONTINUITY_MAX_BYTES, CONTINUITY_MAX_FILES, CONTINUITY_MAX_ITEMS,
  type ContinuityPolicy, type ContinuitySnapshotInput,
} from "@paperclipai/shared";
import type { StorageService } from "../../storage/types.js";
import { viewerRevision } from "../coordination/context.js";
import { createVolume } from "./files.js";
import { continuityService } from "./index.js";
import { issueCatalog, issueSnapshot } from "./issues.js";

// Isolate the domain readers. Keep the actual P1 session and P2 access code,
// database clock, ledger summary, Drizzle query generation and wire schemas.
vi.mock("../authorization.js", () => ({}));
vi.mock("./skills.js", () => ({ skillSnapshot: vi.fn(), skillCatalog: vi.fn() }));
vi.mock("./issues.js", () => ({ issueSnapshot: vi.fn(), issueCatalog: vi.fn() }));

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const actor = { companyId: id(1), userId: "member", sessionId: "session" };
const generation = id(2);
const revision = viewerRevision(actor, generation);
const selection = { id: id(3), version: "b".repeat(64) };
const input: ContinuitySnapshotInput = { kind: "issue", items: [selection] };
const path = `issue/${selection.id}/events.json`;
const iso = (ms: number) => new Date(ms).toISOString();
const dbTime = (ms: number, us = 0) => iso(ms).replace("Z", String(us).padStart(3, "0") + "Z");
const active: ContinuityPolicy = {
  state: "active", effectiveAt: null, readOnlyUntil: null, retainUntil: null, backupRotateAt: null, pointsPolicy: null,
};
const readOnly: ContinuityPolicy = {
  state: "read_only", effectiveAt: iso(1000), readOnlyUntil: iso(4000), retainUntil: iso(5000),
  backupRotateAt: iso(6000), pointsPolicy: "manual_review",
};
const noCredits = {
  opened: false, entryCount: "0", pendingCount: "0", issuedUnits: "0", availableUnits: "0",
  spentUnits: "0", expiredUnits: "0", heldUnits: "0",
};

type State = {
  role?: string; generation?: string; policy?: ContinuityPolicy; sessionUntil?: number;
  revoked?: boolean; endSession?: boolean; now?: number; endTime?: number; missingPolicy?: boolean;
  micros?: number; ledger?: typeof noCredits; entries?: object[];
};

function service(first: State = {}, second: State = first) {
  const calls: string[] = [];
  const isolation: string[] = [];
  const ledgerArgs: unknown[][] = [];
  const db = {
    async transaction(run: (connection: unknown) => Promise<unknown>, config: { isolationLevel: string }) {
      const state = isolation.length ? second : first;
      isolation.push(config.isolationLevel);
      const policy = state.policy ?? active;
      const tx = drizzle(async (sql, args) => {
        calls.push(sql);
        if (sql.includes("set local statement_timeout")) return { rows: [] };
        if (sql.includes('from "companies"')) return { rows: [[actor.companyId]] };
        if (sql.includes("from pg_roles")) return { rows: [{ role: "bproject_app", safe: true }] };
        if (sql.includes('from "session"')) {
          if (sql.includes('join "company_memberships"')) return { rows: [[iso(state.sessionUntil ?? 90_000)]] };
          if (state.revoked || (state.endSession && !sql.includes("for share"))) return { rows: [] };
          return { rows: [[actor.sessionId, policy.readOnlyUntil ? String(Date.parse(policy.readOnlyUntil)) : "active"]] };
        }
        if (sql.includes('from "company_memberships"')) {
          return { rows: [[sql.includes("quote_access_generation") ? state.generation ?? generation : state.role ?? "owner"]] };
        }
        if (sql.includes("from continuity.status")) return { rows: state.missingPolicy ? [] : [policy] };
        if (sql.includes("to_char(clock_timestamp()")) {
          return { rows: [{ asOf: dbTime(state.now ?? 2000, state.micros) }] };
        }
        if (sql.includes("extract(epoch from clock_timestamp())")) {
          return { rows: [{ ms: String(state.endTime ?? state.now ?? 2000) }] };
        }
        if (sql.includes("metering.batch_expiry")) ledgerArgs.push(args);
        if (sql.includes("as reconciled")) return { rows: [{ summary: state.ledger ?? noCredits, reconciled: true }] };
        if (sql.includes("as movement")) return { rows: state.entries ?? [] };
        throw new Error("Unexpected data access");
      });
      return run(Object.assign(tx, { transaction: (nested: typeof run) => nested(tx) }));
    },
  } as unknown as Db;
  return { api: continuityService(db, {} as StorageService), calls, isolation, ledgerArgs };
}

beforeEach(() => {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
  vi.mocked(issueSnapshot).mockImplementation(async (_ctx, item, files) => {
    files.json(`issue/${item.id}/events.json`, ["核对"]);
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

describe("continuity read and delivery", () => {
  it("allows manual reconciliation at zero credits and withholds the ledger and catalog from nonowners", async () => {
    const { api, calls } = service();
    expect(await api.board(actor, revision)).toEqual({
      companyId: actor.companyId, userId: actor.userId, viewerRevision: revision, accessExpiresAt: iso(90_000),
      asOf: iso(2000), policy: active, ledger: noCredits, canExport: true,
    });
    expect(calls.join(" ")).not.toMatch(/quote_terms|adapter_config|token"|\b(insert|update|delete)\b/i);
    const admin = service({ role: "admin", policy: readOnly });
    expect(await admin.api.board(actor, revision)).toMatchObject({
      policy: readOnly, canExport: false, ledger: null, accessExpiresAt: iso(4000),
    });
    await expect(admin.api.catalog(actor, revision, { kind: "issue" })).rejects.toMatchObject({ status: 404 });
    await expect(admin.api.snapshot(actor, revision, input)).rejects.toMatchObject({ status: 404 });
    expect(admin.calls.join(" ")).not.toMatch(/metering/);
    expect(issueCatalog).not.toHaveBeenCalled();
    expect(issueSnapshot).not.toHaveBeenCalled();
  });

  it("keeps the first board time unless the second pass observes a changed balance", async () => {
    const ledger = { ...noCredits, opened: true, entryCount: "1", issuedUnits: "1", availableUnits: "1" };
    const first = { now: 2000, ledger };
    const second = { now: 2001, ledger };
    await expect(service(first, second).api.board(actor, revision)).resolves.toMatchObject({
      asOf: iso(2000), accessExpiresAt: iso(90_000), ledger,
    });
    const expired = { ...ledger, availableUnits: "0", expiredUnits: "1" };
    await expect(service(first, { ...second, ledger: expired }).api.board(actor, revision))
      .rejects.toMatchObject({ status: 412 });
  });

  it("binds each ledger pass to its exact clock and withholds a change within one millisecond", async () => {
    const expiresAt = dbTime(2000, 456);
    const entry = {
      movement: { id: id(5), createdAt: dbTime(1000), kind: "grant", originalId: null, units: "1" },
      batch: {
        id: id(6), source: "purchase", purpose: "card_risk", cancellationPolicy: "expire_at_end",
        validFrom: dbTime(1000), grantedExpiresAt: expiresAt, expiresAt, expired: false,
        issuedUnits: "1", availableUnits: "1", heldUnits: "0", spentUnits: "0", expiredUnits: "0",
      },
      effectId: null, allocation: null,
    };
    const ledger = { ...noCredits, opened: true, entryCount: "1", issuedUnits: "1", availableUnits: "1" };
    const before = { micros: 455, ledger, entries: [entry] };
    const at = {
      micros: 456, ledger: { ...ledger, availableUnits: "0", expiredUnits: "1" },
      entries: [{ ...entry, batch: { ...entry.batch, expired: true } }],
    };
    const { items: [item] } = await service(before).api.catalog(actor, revision, { kind: "ledger" });
    const request: ContinuitySnapshotInput = { kind: "ledger", items: [{ id: item.id, version: item.version }] };
    const reads: ((api: ReturnType<typeof continuityService>) => Promise<unknown>)[] = [
      api => api.board(actor, revision),
      api => api.catalog(actor, revision, { kind: "ledger" }),
      api => api.snapshotForDelivery(actor, revision, request),
    ];
    for (const read of reads) {
      const { api, calls, isolation, ledgerArgs } = service(before, at);
      await expect(read(api)).rejects.toMatchObject({ status: 412 });
      expect(isolation).toEqual(["repeatable read", "read committed"]);
      expect(calls.filter(query => /to_char\(clock_timestamp\(\).*SS\.US/.test(query))).toHaveLength(2);
      expect(ledgerArgs).toEqual([expect.arrayContaining([dbTime(2000, 455)]), expect.arrayContaining([expiresAt])]);
    }
    const earlier = { ...before, micros: 454 };
    await expect(service(earlier, before).api.board(actor, revision)).resolves.toMatchObject({ asOf: iso(2000), ledger });
    const { value } = await service(earlier, before).api.snapshotForDelivery(actor, revision, request);
    expect(value.manifest).toMatchObject({ createdAt: iso(2000), expiresAt: iso(62_000), accessExpiresAt: iso(90_000) });
    await expect(service(before, earlier).api.board(actor, revision)).rejects.toMatchObject({ status: 412 });
  });

  it("binds bytes to the session, selection and read-only cutoff, then recomputes them on a new transaction", async () => {
    const { api, isolation } = service({ policy: readOnly }, { policy: readOnly, now: 2500 });
    vi.mocked(issueSnapshot).mockImplementation(async (ctx, item, files) => {
      expect(ctx.sessionId).toBe(actor.sessionId);
      files.json(path, ["核对"]);
      files.add(`issue/${item.id}/attachment-${id(4)}.bin`, { encoding: "base64", data: "/wA=" });
    });
    const { value, bytes } = await api.snapshotForDelivery(actor, revision, input);
    expect(isolation).toEqual(["repeatable read", "read committed"]);
    expect(issueSnapshot).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(issueSnapshot).mock.calls;
    expect(calls[0]![0].tx).not.toBe(calls[1]![0].tx);
    expect(calls.map(([ctx]) => ctx.asOf)).toEqual([dbTime(2000), dbTime(2500)]);
    expect(JSON.parse(bytes.toString())).toEqual(value);
    const { manifest } = value;
    expect(manifest).toMatchObject({
      ...input, viewerRevision: revision, createdAt: iso(2000), accessExpiresAt: iso(4000), expiresAt: iso(4000),
      fileCount: 2, totalBytes: Buffer.byteLength('["核对"]') + 2,
    });
    const hash = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
    expect(manifest.files.map(f => f.sha256)).toEqual([hash(Buffer.from([255, 0])), hash('["核对"]')]);
    expect(value.manifestSha256).toBe(hash(JSON.stringify(manifest)));
    expect(bytes.toString()).not.toContain(actor.sessionId);
  });

  it("rejects a stale page and never treats the cursor or version as a grant", async () => {
    const page = { items: [{ ...selection, label: "工单" }], nextCursor: id(5) };
    vi.mocked(issueCatalog).mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, items: [] });
    await expect(service().api.catalog(actor, revision, { kind: "issue" })).rejects.toMatchObject({ status: 412 });
    vi.mocked(issueCatalog).mockResolvedValue(page);
    expect(await service().api.catalog(actor, revision, { kind: "issue", cursor: id(4) })).toMatchObject(page);
  });

  it("rechecks every item in lock order and withholds the entire volume if the last item loses access", async () => {
    const items = [{ ...selection, id: id(7) }, selection];
    const { api } = service();
    const snapshot = await api.snapshot(actor, revision, { ...input, items });
    const calls = vi.mocked(issueSnapshot).mock.calls;
    expect(calls.map(([, item]) => item.id)).toEqual([id(3), id(7), id(3), id(7)]);
    expect(snapshot.manifest).toMatchObject({ items, fileCount: 2, expiresAt: iso(62_000) });
    let projections = 0;
    vi.mocked(issueSnapshot).mockImplementation(async (ctx, item, files) => {
      if (++projections === 4) ctx.validUntil(new Date(2000), true);
      files.json(`issue/${item.id}/events.json`, ["核对"]);
    });
    await expect(service().api.snapshotForDelivery(actor, revision, { ...input, items }))
      .rejects.toMatchObject({ status: 412 });
  });

  it("rejects same-size replacements, partial selections and lost sources without returning file data", async () => {
    vi.mocked(issueSnapshot).mockImplementationOnce(async (_ctx, _item, files) => files.json(path, ["更新"]));
    await expect(service().api.snapshot(actor, revision, input)).rejects.toMatchObject({ status: 412 });
    vi.mocked(issueSnapshot).mockResolvedValueOnce(undefined);
    await expect(service().api.snapshot(actor, revision, input)).rejects.toMatchObject({ status: 422 });
    vi.mocked(issueSnapshot).mockRejectedValueOnce(new Error("/private/source"));
    await expect(service().api.snapshot(actor, revision, input)).rejects.toMatchObject({
      status: 503, message: expect.not.stringContaining("private"),
    });
  });

  it("fails closed on revocation, expired clocks, generation or contract changes and missing policy", async () => {
    for (const second of [
      { revoked: true }, { endSession: true }, { role: "admin" }, { generation: id(6) }, { policy: readOnly },
      { missingPolicy: true }, { endTime: 62_000 }, { sessionUntil: 2000 },
    ]) {
      await expect(service({}, second).api.snapshot(actor, revision, input)).rejects.toMatchObject({
        status: expect.toBeOneOf([404, 412]),
      });
    }
    await expect(service({ policy: readOnly, endTime: 4000 }).api.snapshot(actor, revision, input))
      .rejects.toMatchObject({ status: 404 });
  });

  it("does not fetch originals again after the first grant has expired even if the session remains live", async () => {
    vi.mocked(issueSnapshot).mockImplementation(async (ctx, _item, files) => {
      ctx.validUntil(new Date(3000), true);
      files.json(path, []);
    });
    const { api } = service({}, { now: 3000 });
    await expect(api.snapshot(actor, revision, input)).rejects.toMatchObject({ status: 412 });
    expect(issueSnapshot).toHaveBeenCalledTimes(1);
  });

  it("refuses caller clocks, duplicate items, oversized requests, missing revisions and non-manual sessions", async () => {
    const { api, isolation } = service();
    const forged = { ...input, createdAt: iso(0) };
    await expect(api.snapshot(actor, revision, forged)).rejects.toMatchObject({ status: 400 });
    await expect(api.snapshot(actor, revision, { ...input, items: [selection, selection] })).rejects.toMatchObject({ status: 400 });
    await expect(api.snapshot(actor, revision, { ...input, items: Array(CONTINUITY_MAX_ITEMS + 1).fill(selection) }))
      .rejects.toMatchObject({ status: 413, details: { code: "CONTINUITY_VOLUME_LIMIT" } });
    await expect(api.board(actor, "")).rejects.toMatchObject({ status: 412 });
    await expect(api.snapshot(actor, revision, input, AbortSignal.abort())).rejects.toMatchObject({ status: 503 });
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    await expect(api.board(actor, revision)).rejects.toMatchObject({ status: 404 });
    expect(isolation).toEqual([]);
  });

  it("rejects unsafe names, foreign selections, duplicate paths, noncanonical data and volume overflows", () => {
    const files = createVolume("issue", true).forItem(selection.id);
    expect(() => files.add(`issue/${id(4)}/task.json`, "")).toThrow();
    expect(() => files.add(`issue/${selection.id}/../task.json`, "")).toThrow();
    expect(() => files.add(path, { encoding: "base64", data: "AB==" })).toThrow();
    files.add(path, "a");
    expect(() => files.add(path, "b")).toThrow();
    expect(() => files.add(`issue/${selection.id}/task.json`, "a".repeat(CONTINUITY_MAX_BYTES)))
      .toThrow(expect.objectContaining({ status: 413 }));
    const verify = createVolume("skill", false);
    const skill = verify.forItem(id(4));
    for (let i = 0; i < CONTINUITY_MAX_FILES; ++i) skill.add(`skill/${id(4)}/file-${i}.txt`, "b");
    expect(() => skill.add(`skill/${id(4)}/version.json`, "")).toThrow(expect.objectContaining({ status: 413 }));
    expect(verify.finish().files).toEqual({});
  });
});
