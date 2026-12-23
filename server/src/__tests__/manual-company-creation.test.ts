import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { Request, Response } from "express";
import { afterEach, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { isUuidLike, type Company } from "@paperclipai/shared";
import { companyRoutes } from "../routes/companies.js";
import { subscribeAllCompanyLiveEvents } from "../services/live-events.js";
import { manualSessionProjection } from "../services/session-projection.js";

afterEach(() => vi.unstubAllEnvs());

// Drive the registered handler and native services without an HTTP listener or
// a database. Only the transaction runner can issue SQL, including savepoints.
function fixture(puqi = false, options?: Parameters<typeof companyRoutes>[2]) {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
  vi.stubEnv("PUQI_WORKSPACE", puqi ? "1" : undefined);
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_MODE", "authenticated");
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", "private");
  const actor = {
    type: "board", source: "session", isInstanceAdmin: !puqi, userId: randomUUID(), sessionId: randomUUID(),
    onBehalfOfUserId: undefined as string | undefined,
  };
  const state = { name: "Company", id: "", receipt: "", live: true, admin: !puqi, owner: true, closed: false, failAudit: false };
  const writes: string[] = [];
  const inserts = new Map<string, unknown[]>();
  const tx = drizzle(async (query, params) => {
    const table = /^insert into "([^"]+)"/.exec(query)?.[1];
    if (table) {
      writes.push(table);
      inserts.set(table, params);
    }
    if (table === "companies") {
      if (!query.includes('on conflict ("issue_prefix") do nothing')) throw new Error("unsafe prefix conflict");
      if (params.includes("COM")) return { rows: [] };
      state.id = isUuidLike(params[0]) ? params[0] : randomUUID();
      return { rows: [[state.id, state.name]] };
    }
    if (table === "environments") return { rows: [[randomUUID(), "Local", null, "local", "active"]] };
    if (table === "activity_log") {
      if (state.failAudit) throw new Error("private driver detail");
      state.receipt = params[0];
      return { rows: [[state.receipt]] };
    }
    if (query.includes('from "session"')) {
      const live = state.live && params.includes(actor.sessionId) && params.includes(actor.userId)
        && query.includes("clock_timestamp()") && query.includes("for share");
      return { rows: live ? [[actor.userId]] : [] };
    }
    if (query.includes('from "instance_user_roles"')) {
      const admin = state.admin && params.includes(actor.userId) && params.includes("instance_admin") && query.includes("for share");
      return { rows: admin ? [["admin"]] : [] };
    }
    if (query.includes("continuity.is_closed")) return { rows: [{ id: state.id, closed: state.closed }] };
    if (query.includes('from "companies"')) return { rows: state.id && params.includes(state.id) ? [[state.id, state.name]] : [] };
    if (query.includes('from "activity_log"')) {
      const matches = [state.receipt, state.id, actor.userId, "company.created", "company", "user"].every(v => params.includes(v));
      return { rows: matches ? [[state.receipt]] : [] };
    }
    if (query.includes('from "company_memberships"') && query.includes('join "session"')) {
      return { rows: state.owner ? [["users:manage_permissions"]] : [] };
    }
    if (!query.includes("for update") && query.startsWith('select "id",')
      && /from "(company_memberships|principal_permission_grants)"/.test(query)) {
      return { rows: [[randomUUID()]] };
    }
    return { rows: [] };
  });
  Object.assign(tx, { transaction: (run: (connection: typeof tx) => unknown) => run(tx) });
  const db = { transaction: async (run: (connection: typeof tx) => Promise<unknown>) => {
    const result = await run(tx);
    writes.push("commit");
    return result;
  } } as unknown as Db;
  const router = companyRoutes(db, undefined, options);
  const key = randomUUID();
  function post(name = "Company", paired = true, extra: Record<string, unknown> = {}, login?: string) {
    const headers: Record<string, string> = paired ? {
      "idempotency-key": key, "x-company-session": login ?? manualSessionProjection(actor.userId, actor.sessionId),
    } : {};
    return new Promise<{ status: number; company: Company }>((resolve, reject) => {
      const req = { actor, body: { name, ...extra }, method: "POST", url: "/", headers, header: (k: string) => headers[k] } as unknown as Request;
      const res = { set: vi.fn(), status: (status: number) => ({ json: (company: Company) => resolve({ status, company }) }) };
      router(req, res as unknown as Response, reject);
    });
  }
  function get(companyId: string) {
    return new Promise<Company>((resolve, reject) => {
      const req = { actor, method: "GET", url: `/${companyId}` } as unknown as Request;
      router(req, { json: resolve } as unknown as Response, reject);
    });
  }
  return { actor, state, writes, inserts, post, get };
}

it("uses the resolved private deployment for both the route and the creation transaction", async () => {
  const { post } = fixture(true, { deploymentMode: "authenticated", deploymentExposure: "private" });
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", undefined);
  await expect(post()).resolves.toMatchObject({ status: 201 });
  const publicWorkspace = fixture(true, { deploymentMode: "authenticated", deploymentExposure: "public" });
  await expect(publicWorkspace.post()).rejects.toMatchObject({ status: 403 });
});

it("grants a Puqi creator ownership only in their company and scopes retries to that user", async () => {
  const { actor, state, writes, inserts, post, get } = fixture(true);
  const { company, status } = await post();
  expect(status).toBe(201);
  expect(inserts.get("companies")).toContain(actor.userId);
  expect(inserts.get("company_memberships")).toEqual([company.id, "user", actor.userId, "active", "owner"]);
  expect(inserts.get("principal_permission_grants")).toEqual(expect.arrayContaining([
    company.id, "user", actor.userId, "users:manage_permissions", "users:invite",
  ]));
  expect(writes).not.toContain("instance_user_roles");
  writes.length = 0;
  await expect(post()).resolves.toMatchObject({ status: 200, company: { id: company.id } });
  state.owner = false;
  await expect(post()).rejects.toMatchObject({ status: 403 });
  expect(writes).toEqual(["commit"]);

  actor.userId = randomUUID();
  actor.sessionId = randomUUID();
  await expect(get(company.id)).rejects.toMatchObject({ status: 403 });
  state.owner = true;
  const other = await post();
  expect(other.status).toBe(201);
  expect(other.company.id).not.toBe(company.id);
  expect(inserts.get("company_memberships")).toEqual([other.company.id, "user", actor.userId, "active", "owner"]);
});

it("requires a live personal login, both original headers and just a name in a private Puqi workspace", async () => {
  const { actor, state, writes, post } = fixture(true);
  await expect(post("Company", false)).rejects.toMatchObject({ status: 403 });
  await expect(post("Company", true, {}, "different-login")).rejects.toMatchObject({ status: 412 });
  for (const extra of [{ defaultResponsibleUserId: randomUUID() }, { budgetMonthlyCents: 0 }, { description: null }]) {
    await expect(post("Company", true, extra)).rejects.toMatchObject({ status: 400 });
  }
  await expect(post("  ")).rejects.toMatchObject({ status: 400 });
  actor.source = "board_key";
  await expect(post()).rejects.toMatchObject({ status: 403 });
  actor.source = "session";
  actor.onBehalfOfUserId = randomUUID();
  await expect(post()).rejects.toMatchObject({ status: 403 });
  actor.onBehalfOfUserId = undefined;
  state.live = false;
  await expect(post()).rejects.toMatchObject({ status: 401 });
  state.live = true;
  actor.isInstanceAdmin = true;
  await expect(post()).rejects.toMatchObject({ status: 403 });
  actor.isInstanceAdmin = false;
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", "public");
  await expect(post()).rejects.toMatchObject({ status: 403 });
  vi.stubEnv("PAPERCLIP_DEPLOYMENT_EXPOSURE", "private");
  vi.stubEnv("PUQI_WORKSPACE", undefined);
  await expect(post()).rejects.toMatchObject({ status: 403 });
  expect(writes).toEqual([]);
});

it("replays the original manual creation after a rename, with no second write or event", async () => {
  const { actor, state, writes, post } = fixture();
  const stop = subscribeAllCompanyLiveEvents(event => {
    if (event.payload.action === "company.created") writes.push("publish");
  });
  try {
    const created = await post();
    expect(created.status).toBe(201);
    expect(isUuidLike(created.company.id)).toBe(true);
    expect(writes.splice(0)).toEqual(["companies", "companies", "environments", "company_memberships",
      "principal_permission_grants", "activity_log", "commit", "publish"]);
    state.name = "Renamed";
    await expect(post()).resolves.toMatchObject({ status: 200, company: { id: created.company.id, name: state.name } });
    await expect(post(state.name)).rejects.toMatchObject({ status: 409 });
    const receipt = state.receipt;
    state.receipt = "";
    await expect(post()).rejects.toMatchObject({ status: 409 });
    state.receipt = receipt;
    actor.sessionId = randomUUID();
    await expect(post()).rejects.toMatchObject({ status: 409 });
    state.owner = false;
    await expect(post()).rejects.toMatchObject({ status: 403 });
    state.closed = true;
    state.owner = true;
    await expect(post()).rejects.toMatchObject({ status: 403 });
    expect(writes).toEqual(["commit"]);
  } finally { stop(); }
});

it("checks live authority and aborts even a headerless creation before commit on audit failure", async () => {
  const { state, writes, post } = fixture();
  state.live = false;
  await expect(post()).rejects.toMatchObject({ status: 401 });
  state.live = true;
  state.admin = false;
  await expect(post()).rejects.toMatchObject({ status: 403 });
  state.admin = true;
  state.failAudit = true;
  await expect(post("Company", false)).rejects.toMatchObject({ status: 503, details: undefined });
  expect(writes.at(-1)).toBe("activity_log");
  expect(writes).not.toContain("commit");
});
