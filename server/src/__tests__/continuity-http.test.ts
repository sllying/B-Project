import { Writable } from "node:stream";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { Db } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { continuityGuard } from "../middleware/continuity-guard.js";
import { errorHandler } from "../middleware/error-handler.js";
import { privateCompanyRoute, secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";
import { httpLogger } from "../middleware/logger.js";
import { continuityRoutes } from "../routes/continuity.js";
import { captureException } from "../sentry.js";
import type { StorageService } from "../storage/types.js";
import { getTelemetryClient } from "../telemetry.js";

// Exercise the registered handlers, real input validators, native rate limiter
// and Node stream lifecycle without a listener, database or external identity.
const hooks = vi.hoisted(() => ({
  routes: new Map<string, RequestHandler>(), options: {},
  read: vi.fn((_req: Request, _res: Response, next: NextFunction) => next()),
  service: vi.fn(), board: vi.fn(), catalog: vi.fn(), snapshotForDelivery: vi.fn(),
}));
vi.mock("express", () => ({
  Router: () => ({
    get: (path: string, handler: RequestHandler) => hooks.routes.set("GET " + path, handler),
    post: (path: string, handler: RequestHandler) => hooks.routes.set("POST " + path, handler),
  }),
  raw: (options: object) => {
    Object.assign(hooks.options, options);
    return hooks.read;
  },
}));
vi.mock("../services/continuity/index.js", () => ({ continuityService: hooks.service }));
vi.mock("../services/authorization.js", () => ({}));
vi.mock("../services/responsibility-privacy.js", () => ({}));
vi.mock("../services/settings-visibility.js", () => ({}));
vi.mock("../services/agent-invokability.js", () => ({ isManualOnly: () => true }));
vi.mock("../services/quote-session.js", () => ({}));
vi.mock("../sentry.js", () => ({ captureException: vi.fn() }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: vi.fn() }));
vi.mock("../modules/agent-lifecycle/index.js", () => ({ AgentLifecycleConflict: class extends Error {} }));
vi.mock("../services/tool-gateway.js", () => ({ ToolGatewayHttpError: class extends Error {} }));
vi.mock("../services/responsible-user-denial-run-outcomes.js", () => ({}));
vi.mock("../services/openrouter-models.js", () => ({}));
vi.mock("../services/environment-provider-unavailable-error.js", () => ({}));
vi.mock("pino", () => ({ default: Object.assign(vi.fn(), { transport: vi.fn() }) }));
vi.mock("pino-http", () => ({ pinoHttp: (options: unknown) => options }));

const db = {} as Db;
const host = "workbench.invalid";
const origin = "https://" + host;
const runtime = {
  deploymentMode: "authenticated", authReady: true, authPublicBaseUrl: origin, storageService: {} as StorageService,
};
const env = { BPROJECT_MANUAL_ONLY: "1" };
const companyId = "10000000-0000-4000-8000-000000000001";
const actor = { companyId, userId: "member", sessionId: "private-session" };
const member = { companyId, membershipRole: "owner", status: "active" };
const session: Request["actor"] = {
  type: "board", source: "session", userId: actor.userId, sessionId: actor.sessionId,
  companyIds: [companyId], memberships: [member],
};
const revision = "a".repeat(64);
const base = "/companies/:companyId/continuity";
const marker = "private-canary";
const protection = { "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" };
const item = { id: "20000000-0000-4000-8000-000000000002", version: "b".repeat(64) };
const selection = { kind: "issue", items: [item] };
const catalog = { kind: "issue", cursor: "opaque.1" };
const future = () => new Date(Date.now() + 30_000).toISOString();
const current = () => ({ companyId, userId: actor.userId, viewerRevision: revision, accessExpiresAt: future() });
function snapshot(change = {}) {
  const value = { manifest: { ...current(), ...selection, expiresAt: future(), ...change } };
  return { value, bytes: Buffer.from(JSON.stringify(value)) };
}

let routes: ReturnType<typeof continuityRoutes>;
function request(path = "", body: unknown = path === "/catalog" ? catalog : selection, slow = false) {
  const method = path ? "POST" : "GET";
  const headers: Record<string, string[]> = {
    host: [host], "sec-fetch-site": ["same-origin"], "x-coordination-user-id": [actor.userId],
    "x-coordination-revision": [revision], "content-type": ["application/json; charset=utf-8"],
  };
  if (path) headers.origin = [origin];
  const req = {
    method, protocol: "https", actor: { ...session }, headersDistinct: headers, query: {},
    originalUrl: "/api" + base.replace(":companyId", companyId) + path, params: { companyId },
    body: !path ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)),
  } as unknown as Request;
  const chunks: Buffer[] = [];
  let writing!: () => void;
  const started = new Promise<void>((resolve) => { writing = resolve; });
  const res = Object.assign(new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      writing();
      if (!slow) done();
    },
  }), {
    type: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), json: vi.fn(),
  }) as unknown as Response;
  const invoke = async (guard?: RequestHandler) => {
    const next = vi.fn();
    routes.ingress(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    if (guard) {
      Object.assign(req, { path: req.originalUrl });
      next.mockClear();
      await guard(req, res, next);
      expect(next).toHaveBeenCalledExactlyOnceWith();
    }
    await hooks.routes.get(method + " " + base + path)!(req, res, next);
  };
  return { req, res, headers, invoke, chunks, started };
}

describe("authenticated manual continuity reads", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    hooks.routes.clear();
    hooks.service.mockReturnValue(hooks);
    routes = continuityRoutes(db, runtime, env);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("only registers three reads and closes the namespace before auth or parsing when disabled", async () => {
    expect([...hooks.routes.keys()]).toEqual(["GET " + base, "POST " + base + "/catalog", "POST " + base + "/snapshot"]);
    expect(hooks.service).toHaveBeenCalledExactlyOnceWith(db, runtime.storageService);
    for (routes of [
      continuityRoutes(db, runtime, {}), continuityRoutes(db, runtime, { BPROJECT_MANUAL_ONLY: "0" }),
      continuityRoutes(db, { ...runtime, authReady: false }, env),
      continuityRoutes(db, { ...runtime, deploymentMode: "local_trusted" }, env),
    ]) {
      const { res, invoke } = request("/snapshot");
      expect(routes.router).toBeNull();
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
      expect(res.set).toHaveBeenCalledWith(protection);
    }
    expect(hooks.service).toHaveBeenCalledOnce();
    expect(hooks.read).not.toHaveBeenCalled();
  });

  it("keeps viewer access to the board and passes owner reads with the verified P2 principal", async () => {
    const root = request();
    root.req.actor.memberships = [{ ...member, membershipRole: "viewer" }];
    root.headers["if-none-match"] = ["*"];
    const board = { ...current(), canExport: false, ledger: null };
    hooks.board.mockResolvedValueOnce(board);
    await root.invoke();
    expect(hooks.board).toHaveBeenCalledExactlyOnceWith(actor, revision, expect.any(AbortSignal));
    expect(hooks.read).not.toHaveBeenCalled();
    expect(root.chunks[0].toString()).toBe(JSON.stringify(board));
    const page = request("/catalog");
    hooks.catalog.mockResolvedValueOnce({ ...current(), items: [], nextCursor: null });
    await page.invoke();
    expect(hooks.catalog).toHaveBeenCalledExactlyOnceWith(actor, revision, catalog, expect.any(AbortSignal));
    const volume = request("/snapshot");
    const result = snapshot();
    hooks.snapshotForDelivery.mockResolvedValueOnce(result);
    await volume.invoke();
    expect(hooks.snapshotForDelivery).toHaveBeenCalledExactlyOnceWith(actor, revision, selection, expect.any(AbortSignal));
    expect(volume.chunks[0]).toBe(result.bytes);
    for (const { req, res } of [root, page, volume]) {
      expect(res.set).toHaveBeenCalledExactlyOnceWith(protection);
      expect(res.type).toHaveBeenCalledWith("application/json");
      expect(res.json).not.toHaveBeenCalled();
      expect(req.body).toBeUndefined();
    }
  });

  it("allows all three scoped reads through the manual guard during a read-only contract", async () => {
    const execute = vi.fn().mockResolvedValue([{ id: companyId, closed: true }]);
    const guard = continuityGuard({ execute } as unknown as Db, "authenticated");
    hooks.board.mockResolvedValueOnce(current());
    hooks.catalog.mockResolvedValueOnce(current());
    hooks.snapshotForDelivery.mockResolvedValueOnce(snapshot());
    for (const path of ["", "/catalog", "/snapshot"]) {
      const { invoke, chunks } = request(path);
      await invoke(guard);
      expect(chunks).toHaveLength(1);
    }
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("denies anonymous, alternate, delegated and non-member actors regardless of instance admin", async () => {
    const anon = request();
    anon.req.actor = { type: "none", source: "none" };
    await expect(anon.invoke()).rejects.toMatchObject({ status: 401 });
    for (const change of [
      { source: "board_key" }, { source: "cloud_control" }, { type: "agent" }, { source: "local_implicit" },
      { sessionId: null }, { userId: "local-board" }, { keyId: marker }, { agentId: marker }, { runId: marker },
      { onBehalfOfUserId: marker }, { authorizingUserId: marker }, { identityContextId: marker },
      { companyIds: [] }, { memberships: [] }, { memberships: [{ ...member, status: "inactive" }] },
    ]) {
      const { req, invoke } = request();
      Object.assign(req.actor, { isInstanceAdmin: true }, change);
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    for (const path of ["/catalog", "/snapshot"]) {
      const { req, invoke } = request(path);
      req.actor.isInstanceAdmin = true;
      req.actor.memberships = [{ ...member, membershipRole: "operator" }];
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    expect(hooks.board).not.toHaveBeenCalled();
    expect(hooks.read).not.toHaveBeenCalled();
  });

  it("rejects alternate authority, body-bearing GETs, query strings and termination paths at ingress", async () => {
    for (const key of ["authorization", "proxy-authorization", "x-api-key", "idempotency-key", "x-paperclip-run-id",
      "x-paperclip-source-run-token", "x-paperclip-cloud-control", "transfer-encoding", "content-length"]) {
      const { headers, invoke } = request();
      headers[key] = [marker];
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    for (const path of ["/exit", "/terminate", "/snapshot?selection=" + marker, "/%73napshot", "/snapshot/download"]) {
      await expect(request(path).invoke()).rejects.toMatchObject({ status: 404 });
    }
    for (const method of ["HEAD", "OPTIONS", "POST", "DELETE"]) {
      const { req, invoke } = request();
      req.method = method;
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    const invalid = request("/catalog");
    invalid.req.originalUrl = invalid.req.originalUrl.replace(companyId, "import");
    await expect(invalid.invoke()).rejects.toMatchObject({ status: 404 });
    expect(hooks.read).not.toHaveBeenCalled();
  });

  it("requires agreeing single-origin signals and both unique P2 headers on every read", async () => {
    for (const path of ["", "/catalog", "/snapshot"]) {
      for (const change of [
        { host: ["other.invalid"], origin: ["https://other.invalid"] }, { origin: [origin, origin] },
        { origin: ["https://other.invalid"], referer: [origin] }, { referer: ["https://other.invalid"] },
        { "sec-fetch-site": ["same-site"] }, { "x-forwarded-host": ["other.invalid"] }, { "x-forwarded-proto": ["http"] },
      ]) {
        const { headers, invoke } = request(path);
        Object.assign(headers, change);
        await expect(invoke()).rejects.toMatchObject({ status: 403 });
      }
      const missing = request(path);
      delete missing.headers.origin;
      delete missing.headers["sec-fetch-site"];
      await expect(missing.invoke()).rejects.toMatchObject({ status: 403 });
      for (const name of ["x-coordination-user-id", "x-coordination-revision"]) {
        for (const values of [[], [marker], [marker, marker]]) {
          const { headers, invoke } = request(path);
          headers[name] = values;
          await expect(invoke()).rejects.toMatchObject({ status: 412 });
        }
      }
    }
    expect(hooks.read).not.toHaveBeenCalled();
    expect(hooks.board).not.toHaveBeenCalled();
  });

  it("rejects compressed or ambiguous JSON before any catalog or export work", async () => {
    expect(hooks.options).toMatchObject({ limit: 8192, inflate: false });
    for (const change of [{ "content-type": ["text/plain"] }, { "content-encoding": ["gzip"] },
      { "content-type": ["application/json", "application/json"] }]) {
      const { headers, invoke } = request("/snapshot");
      Object.assign(headers, change);
      await expect(invoke()).rejects.toMatchObject({ status: 415 });
    }
    const large = request("/snapshot");
    large.headers["content-length"] = ["8193"];
    await expect(large.invoke()).rejects.toMatchObject({ status: 413 });
    expect(hooks.read).not.toHaveBeenCalled();
    for (const bytes of [
      Buffer.from('{"kind":"skill","\\u006bind":"issue"}'), Buffer.from("\uFEFF{}"), Buffer.from([0x7b, 0xff, 0x7d]),
    ]) await expect(request("/catalog", bytes).invoke()).rejects.toMatchObject({ status: 400 });
    expect(hooks.catalog).not.toHaveBeenCalled();
    expect(hooks.snapshotForDelivery).not.toHaveBeenCalled();
  });

  it("only accepts explicit single-kind selections and distinguishes over-limit volumes", async () => {
    await expect(request("/catalog", { ...catalog, companyId }).invoke()).rejects.toMatchObject({ status: 422 });
    for (const items of [[], [item, item], [{ id: item.id }], [{ ...item, kind: "skill" }]]) {
      await expect(request("/snapshot", { kind: "issue", items }).invoke()).rejects.toMatchObject({ status: 422 });
    }
    await expect(request("/snapshot", { kind: "issue", items: Array(6).fill(item) }).invoke())
      .rejects.toMatchObject({ status: 413, details: { code: "CONTINUITY_VOLUME_LIMIT" } });
    expect(hooks.catalog).not.toHaveBeenCalled();
    expect(hooks.snapshotForDelivery).not.toHaveBeenCalled();
  });

  it.each([
    { companyId: item.id }, { userId: marker }, { viewerRevision: marker },
    { accessExpiresAt: new Date(0).toISOString() }, { accessExpiresAt: null },
    { expiresAt: new Date(0).toISOString() }, { expiresAt: undefined },
  ])("rejects expired or mismatched volumes at handoff (%j)", async (change) => {
    const { invoke, chunks } = request("/snapshot");
    hooks.snapshotForDelivery.mockResolvedValueOnce(snapshot(change));
    await expect(invoke()).rejects.toMatchObject({ status: 412 });
    expect(chunks).toHaveLength(0);
  });

  it("discards expired board and catalog projections", async () => {
    const now = new Date().toISOString();
    hooks.board.mockResolvedValueOnce({ ...current(), accessExpiresAt: now });
    await expect(request().invoke()).rejects.toMatchObject({ status: 412 });
    hooks.catalog.mockResolvedValueOnce({ ...current(), accessExpiresAt: now });
    await expect(request("/catalog").invoke()).rejects.toMatchObject({ status: 412 });
  });

  it("bounds aggregate export buffers while ordinary reads remain available", async () => {
    function owner(userId: string) {
      const volume = request("/snapshot", selection, true);
      volume.req.actor.userId = userId;
      volume.headers["x-coordination-user-id"] = [userId];
      return volume;
    }
    const first = owner("first");
    const second = owner("second");
    hooks.snapshotForDelivery.mockResolvedValueOnce(snapshot({ userId: "first" }))
      .mockResolvedValueOnce(snapshot({ userId: "second" }));
    const pending = [first.invoke(), second.invoke()];
    await Promise.all([first.started, second.started]);
    try {
      await expect(owner("third").invoke()).rejects.toMatchObject({ status: 429 });
      expect(hooks.snapshotForDelivery).toHaveBeenCalledTimes(2);
      hooks.board.mockResolvedValueOnce(current());
      await request().invoke();
    } finally {
      first.res.destroy();
      second.res.destroy();
      await Promise.all(pending);
    }
  });

  it("holds the per-person slot through a slow response, destroys it on expiry, and bounds repeated reads", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const slow = request("/snapshot", selection, true);
    hooks.snapshotForDelivery.mockResolvedValueOnce(snapshot({ expiresAt: new Date(Date.now() + 100).toISOString() }));
    const done = slow.invoke();
    await slow.started;
    const second = request("/snapshot");
    second.req.actor.sessionId = "another-session";
    await expect(second.invoke()).rejects.toMatchObject({ status: 429 });
    hooks.board.mockResolvedValueOnce(current());
    await request().invoke();
    vi.advanceTimersByTime(100);
    await done;
    expect(slow.res.destroyed).toBe(true);
    for (let i = 0; i < 4; i++) {
      hooks.snapshotForDelivery.mockResolvedValueOnce(snapshot());
      await request("/snapshot").invoke();
    }
    const denied = request("/snapshot");
    await expect(denied.invoke()).rejects.toMatchObject({ status: 429 });
    expect(denied.res.set).toHaveBeenCalledWith("Retry-After", "60");
    expect(hooks.snapshotForDelivery).toHaveBeenCalledTimes(5);
  });

  it("signals a disconnect without releasing the slot before the underlying read stops", async () => {
    let entered!: (signal: AbortSignal) => void;
    let release!: () => void;
    const started = new Promise<AbortSignal>((resolve) => { entered = resolve; });
    const stop = new Promise<void>((resolve) => { release = resolve; });
    hooks.snapshotForDelivery.mockImplementationOnce(async (_actor, _revision, _input, signal) => {
      entered(signal);
      await stop;
      return snapshot();
    });
    const { invoke, res, chunks } = request("/snapshot");
    const pending = invoke();
    const signal = await started;
    res.destroy();
    await new Promise<void>((resolve) => res.once("close", resolve));
    expect(signal.aborted).toBe(true);
    await expect(request("/snapshot").invoke()).rejects.toMatchObject({ status: 429 });
    release();
    await pending;
    expect(chunks).toHaveLength(0);
    hooks.snapshotForDelivery.mockResolvedValueOnce(snapshot());
    await request("/snapshot").invoke();
  });

  it("keeps private identifiers, raw bodies and storage failures out of diagnostics and responses", () => {
    const log = httpLogger as unknown as {
      serializers: { req(req: Request): unknown; res(res: unknown): unknown };
      customProps(req: Request, res: Response): unknown;
      customErrorMessage(req: Request, res: Response, err: Error): string;
      customErrorObject(req: Request, res: Response, err: Error, value: unknown): unknown;
    };
    for (const [failure, status] of [
      [new HttpError(401, marker), 401], [new HttpError(412, marker, { detail: marker }), 412],
      [new HttpError(422, marker), 422], [{ status: 413, body: marker }, 413],
      [new Error(marker, { cause: { code: "42501" } }), 404], [new Error(marker), 503],
      [Object.assign(new HttpError(503, marker), { cause: { code: "23514", constraint: "execution_seat_limit" } }), 503],
    ] as const) {
      const { req, res } = request("/snapshot", Buffer.from(marker));
      req.originalUrl = "https://example.invalid/API/companies/%ZZ/%2563ontinuity/" + marker + "?q=" + marker;
      expect(secretSensitiveRouteFamily(req.method, req.originalUrl)).toBe("continuity");
      errorHandler(failure, req, res, vi.fn());
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.set).toHaveBeenCalledWith(protection);
      expect(res).not.toHaveProperty("err");
      expect(res).not.toHaveProperty("__errorContext");
      const err = new Error(marker);
      expect(JSON.stringify([
        log.serializers.req(req), log.serializers.res({ raw: { req }, headers: { detail: marker } }),
        log.customProps(req, res), log.customErrorMessage(req, res, err),
        log.customErrorObject(req, res, err, { err: marker }), vi.mocked(res.json).mock.calls,
      ])).not.toMatch(/private-|reqBody|reqParams|10000000-0000|回执|CONTINUITY_VOLUME_LIMIT/);
    }
    const { req, res } = request("/snapshot");
    const code = "CONTINUITY_VOLUME_LIMIT";
    errorHandler(new HttpError(413, marker, { code, detail: marker }), req, res, vi.fn());
    expect(res.json).toHaveBeenCalledWith({ code, error: expect.stringContaining("分卷") });
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
    expect(privateCompanyRoute("/api/companies/c/continuity-extra")).toBeNull();
  });
});
