import type { Request, Response } from "express";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Db } from "@paperclipai/db";
import type { Company } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { continuityGuard, navigationCompanies } from "../middleware/continuity-guard.js";
import { assertCompanyAccess, hasCompanyAccess } from "../routes/authz.js";
import { boardAuthService } from "../services/board-auth.js";
import { withCoordination } from "../services/coordination/access.js";
import { viewerRevision } from "../services/coordination/context.js";
import { pluginJobStore } from "../services/plugin-job-store.js";
import { needsPricing, withQuoteSession } from "../services/quote-session.js";

vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../services/activity-log.js", () => ({}));
vi.mock("../services/agent-lifecycle.js", () => ({}));
vi.mock("../services/authorization.js", () => ({ responsibleUserAuthzShadowMode: () => false }));
vi.mock("../services/responsibility-privacy.js", () => ({}));
vi.mock("../services/settings-visibility.js", () => ({}));

const open = "10000000-0000-4000-8000-000000000001";
const closed = "20000000-0000-4000-8000-000000000002";
const actor = { userId: "member", sessionId: "original", companyId: closed };
const cutoff = "1893456000000";
const path = `/api/companies/${closed}`;

function request(method: string, url: string, overrides: Partial<Request["actor"]> = {}) {
  return {
    method, path: url, query: {},
    actor: {
      type: "board", source: "session", userId: actor.userId, sessionId: actor.sessionId,
      companyIds: [closed, open],
      memberships: [closed, open].map(companyId => ({ companyId, status: "active", membershipRole: "operator" })),
      ...overrides,
    },
  } as unknown as Request;
}

// Keep real Drizzle SQL generation, savepoints and session reads. Only
// supply driver results. A null window covers missing/expired status rows.
function fixture(windows: Array<string | null> = [cutoff, cutoff], closedIds = [closed]) {
  const db = drizzle.mock();
  const statements: string[] = [];
  const client = db.$client as unknown as object;
  const transaction = (callback: (tx: object) => Promise<unknown>) => callback(client);
  Object.assign(client, {
    begin: transaction, savepoint: transaction,
    unsafe(query: string, params: unknown[]) {
      statements.push(query);
      if (query.includes("continuity.is_closed")) {
        const ids = JSON.parse(String(params[0])) as string[];
        return Promise.resolve(ids.map(id => ({ id, closed: closedIds.includes(id) })));
      }
      if (query.includes("set_config")) {
        expect(params).toEqual([actor.companyId, actor.userId, actor.sessionId]);
        return Promise.resolve([{ role: "bproject_app", safe: true }]);
      }
      if (query.includes('from "session"')) {
        expect(query).toContain("continuity.status");
        expect(query).toContain("read_only_until > clock_timestamp()");
        expect(params).toEqual([actor.companyId, actor.sessionId, actor.userId]);
        return { values: async () => [[actor.sessionId, windows.shift()]] };
      }
      if (query.includes('from "company_memberships"')) {
        return { values: async () => [[query.includes("quote_access_generation") ? "generation" : "operator"]] };
      }
      if (query.includes("clock_timestamp()")) return Promise.resolve([{ ms: String(Number(cutoff) - 1) }]);
      throw new Error("Unexpected query");
    },
  });
  return { db: db as unknown as Db, statements };
}

async function admit(req: Request, db = fixture().db) {
  const next = vi.fn();
  await continuityGuard(db, "authenticated")(req, { set: vi.fn() } as unknown as Response, next);
  expect(next).toHaveBeenCalledOnce();
}

describe("manual company continuity", () => {
  beforeEach(() => { vi.stubEnv("BPROJECT_MANUAL_ONLY", "1"); });
  afterEach(() => vi.unstubAllEnvs());

  it("keeps claims and other companies independent, including a zero-company admin", async () => {
    const empty = { companyIds: [], memberships: [], isInstanceAdmin: true };
    const { db, statements } = fixture();
    await admit(request("POST", "/api/bootstrap/claim", empty), db);
    await admit(request("POST", "/api/companies", empty), db);
    expect(statements).toEqual([]);
    const req = request("POST", `/api/companies/${open}/coordination/commands`);
    await admit(req, db);
    expect(() => assertCompanyAccess(req, open)).not.toThrow();
    expect(req.actor.companyIds).toEqual([open]);
    expect(statements).toHaveLength(1);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    await admit(request("POST", path + "/coordination/commands"), db);
    expect(statements).toHaveLength(1);
  });

  it("keeps indirect task and asset lookups inside active companies, even for an admin", async () => {
    const req = request("GET", "/api/assets/opaque/content", { isInstanceAdmin: true });
    await admit(req);
    expect(req.actor.memberships?.map(m => m.companyId)).toEqual([open]);
    expect(hasCompanyAccess(req, open)).toBe(true);
    expect(hasCompanyAccess(req, closed)).toBe(false);
    expect(() => assertCompanyAccess(req, closed)).toThrow();
    const indirect = request("POST", "/api/board-api-keys");
    indirect.body = { companyId: closed };
    await expect(admit(indirect)).rejects.toMatchObject({ status: 403 });
  });

  it("recognizes alternate tenant spellings without granting an admin membership", async () => {
    const admin = { isInstanceAdmin: true, companyIds: [open], memberships: [] };
    const compact = closed.replaceAll("-", "");
    await expect(admit(request("GET", `/api/companies/%7B${compact}%7D/activity`, admin)))
      .rejects.toMatchObject({ status: 404 });
    const headless = request("GET", "/api/whoami", admin);
    headless.query = { company: closed };
    await expect(admit(headless)).rejects.toMatchObject({ status: 403 });
    const transfer = request("POST", "/api/companies/import", admin);
    transfer.body = { target: { companyId: compact } };
    await expect(admit(transfer)).rejects.toMatchObject({ status: 403 });
  });

  it("filters board-key audit after selecting the original scope, without admin fallback", async () => {
    const db = drizzle.mock();
    let members = [closed, open];
    Object.assign(db.$client as unknown as object, {
      unsafe(query: string, params: unknown[]) {
        if (query.includes("jsonb_array_elements_text")) {
          expect(JSON.parse(String(params[0]))).toEqual(members);
          return Promise.resolve(members.map(id => ({ id, closed: id === closed })));
        }
        if (query.includes('from "company_memberships"')) {
          return { values: async () => members.map(id => [id, "operator", "active"]) };
        }
        if (query.includes('from "instance_user_roles"')) return { values: async () => [["admin"]] };
        if (query.includes('from "user"')) return { values: async () => [[actor.userId, null, null]] };
        if (query.includes('from "board_api_keys"')) {
          expect(query).toContain("continuity.is_closed");
          return { values: async () => [] };
        }
        throw new Error("Unexpected company scope");
      },
    });
    const service = boardAuthService(db as unknown as Db);
    await expect(service.resolveBoardActivityCompanyIds(actor)).resolves.toEqual([open]);
    members = [closed];
    await expect(service.resolveBoardActivityCompanyIds(actor)).resolves.toEqual([]);
    await expect(service.listBoardApiKeys(actor.userId, { includeInactive: true })).resolves.toEqual([]);
  });

  it("keeps instance rows and the original tenant restriction on operational history", async () => {
    const db = drizzle.mock();
    const queries: string[] = [];
    Object.assign(db.$client as unknown as object, {
      unsafe(query: string) {
        queries.push(query);
        return { values: async () => [] };
      },
    });
    const jobs = pluginJobStore(db as unknown as Db);
    await jobs.listRunsByJob("job", 1, null);
    await jobs.listRunsByPlugin("plugin", undefined, 1, [open]);
    expect(queries[0]).toContain('"company_id" is null or continuity.is_closed');
    expect(queries[1]).toContain('"company_id" in (');
    expect(queries[1]).toContain("continuity.is_closed");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    await jobs.listRunsByJob("job", 1, null);
    expect(queries[2]).not.toContain("continuity.");
  });

  it.each([
    ["POST", "/coordination/commands"], ["GET", "/quotes/id/export"], ["PATCH", ""], ["DELETE", ""],
    ["POST", "/archive"], ["GET", "/activity"], ["POST", "/execution/commands"],
    ["GET", "/assistant-handoffs"], ["POST", "/devices/commands"], ["POST", "/continuity/snapshot/more"],
  ])("rejects %s %s for the closed tenant", async (method, suffix) => {
    await expect(admit(request(method, path + suffix, { isInstanceAdmin: true }))).rejects.toMatchObject({ status: 404 });
  });

  it.each([
    ["GET", "/coordination"], ["GET", "/coordination/cards/" + open], ["GET", "/execution"],
    ["GET", "/industry"], ["GET", "/continuity"], ["POST", "/continuity/catalog"],
    ["POST", "/continuity/snapshot"], ["POST", "/execution/receipt"], ["POST", "/knowledge/receipt"],
  ])("allows only the scoped personal reader for %s %s", async (method, suffix) => {
    const req = request(method, path + suffix);
    await admit(req);
    expect(() => assertCompanyAccess(req, closed)).not.toThrow();
    expect(hasCompanyAccess(req, open)).toBe(false);
    for (const override of [{ source: "board_key" as const }, { runId: "run" }, { sessionId: null },
      { type: "agent" as const, companyId: closed }, { isInstanceAdmin: true, memberships: [] }]) {
      await expect(admit(request(method, path + suffix, override))).rejects.toMatchObject({ status: expect.any(Number) });
    }
  });

  it("fails closed on absent and invalid contract results", async () => {
    for (const rows of [[], [{ id: closed, closed: null }]]) {
      const db = { execute: async () => rows } as unknown as Db;
      await expect(admit(request("GET", path + "/coordination"), db)).rejects.toMatchObject({ status: 503 });
    }
  });

  it("limits the P2 response to the contract window and rechecks it after projection", async () => {
    const run = (windows: Array<string | null>) => withCoordination(fixture(windows).db, actor, null, false,
      async ctx => ctx.accessExpiresAt);
    await expect(run([cutoff, cutoff])).resolves.toBe(new Date(Number(cutoff)).toISOString());
    await expect(run([cutoff, null])).rejects.toMatchObject({ status: 404 });
    await expect(run(["active", cutoff])).rejects.toMatchObject({ status: 404 });
    await expect(run([null])).rejects.toMatchObject({ status: 404 });
    const operation = vi.fn();
    await expect(withCoordination(fixture().db, actor, null, true, operation)).rejects.toMatchObject({ status: 404 });
    expect(operation).not.toHaveBeenCalled();
  });

  it("retains active service writes and rejects stale generation even for reads", async () => {
    const current = viewerRevision(actor, "generation");
    const stale = viewerRevision(actor, "replaced");
    const project = vi.fn(async () => "ok");
    await expect(withCoordination(fixture(["active", "active"]).db, actor, current, true, project))
      .resolves.toBe("ok");
    await expect(withCoordination(fixture().db, actor, stale, false, project)).rejects.toMatchObject({ status: 412 });
    await expect(withCoordination(fixture().db, actor, current, true, project)).rejects.toMatchObject({ status: 404 });
    expect(project).toHaveBeenCalledOnce();
  });

  it("never opens the pricing pool from a read-only session", async () => {
    const pricing = vi.fn();
    await expect(withQuoteSession(fixture().db, pricing, actor, async () => { throw needsPricing; }, true))
      .rejects.toMatchObject({ status: 404 });
    expect(pricing).not.toHaveBeenCalled();
  });

  const navigationRows = [open, closed].map(id => ({
    id, name: "company", issuePrefix: "A", status: "archived", description: "private",
  })) as Company[];

  function navigationRequest(overrides: Partial<Request["actor"]> = {}) {
    const req = request("GET", "/api/companies", overrides);
    req.query = { scope: "accessible" };
    return req;
  }

  it("returns only routing fields and the verified UTC deadline for read-only navigation", async () => {
    const req = navigationRequest();
    const until = "2030-01-01T00:00:00.123Z";
    const deadline = String(Date.parse(until));
    const { db } = fixture([deadline, deadline]);
    await admit(req, db);
    const visible = await navigationCompanies(db, req, navigationRows);
    expect(visible).toStrictEqual([
      navigationRows[0],
      { id: closed, name: "company", issuePrefix: "A", status: "archived", continuityReadOnlyUntil: until },
    ]);
    expect(visible[0]).not.toHaveProperty("continuityReadOnlyUntil");
  });

  it("leaves ordinary navigation unmarked without checking continuity", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    const { db, statements } = fixture();
    const visible = await navigationCompanies(db, navigationRequest(), navigationRows);
    expect(visible).toStrictEqual(navigationRows);
    for (const row of visible) expect(row).not.toHaveProperty("continuityReadOnlyUntil");
    expect(statements).toEqual([]);
  });

  it("omits a closed company without a personal membership or a stable, unexpired window", async () => {
    for (const override of [
      { source: "board_key" as const }, { sessionId: null }, { memberships: [], isInstanceAdmin: true },
    ]) {
      const other = navigationRequest(override);
      expect(await navigationCompanies(fixture().db, other, navigationRows)).toEqual([navigationRows[0]]);
    }
    const req = navigationRequest();
    const early = String(Number(cutoff) - 2);
    for (const windows of [[null], [cutoff, null], [cutoff, early], ["active", "active"]]) {
      expect(await navigationCompanies(fixture(windows).db, req, navigationRows)).toEqual([navigationRows[0]]);
    }
    const mixed = fixture([early, early], [closed, open]);
    const single = navigationRequest({ companyIds: [closed] });
    expect(await navigationCompanies(mixed.db, single, navigationRows)).toEqual([]);
  });
});
