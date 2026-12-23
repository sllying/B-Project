import type { NextFunction, Request, Response } from "express";
import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { privateCompanyRoute } from "../middleware/http-log-policy.js";
import { httpLogger } from "../middleware/logger.js";
import { knowledgeRoutes } from "../routes/knowledge.js";
import { captureException } from "../sentry.js";
import { getTelemetryClient } from "../telemetry.js";

// Exercise the registered handlers and logger without listening on a port,
// loading a database, or resolving any real session.
type Register = (path: string, handler: (req: Request, res: Response) => Promise<void>) => void;
const hooks = vi.hoisted(() => ({
  get: vi.fn<Register>(), post: vi.fn<Register>(), options: {},
  read: vi.fn((_req: Request, _res: Response, next: NextFunction) => next()),
  service: vi.fn(), board: vi.fn(), preview: vi.fn(), command: vi.fn(), receipt: vi.fn(),
}));
vi.mock("express", () => ({
  Router: () => ({ get: hooks.get, post: hooks.post }),
  raw: (options: object) => {
    Object.assign(hooks.options, options);
    return hooks.read;
  },
}));
vi.mock("../services/knowledge/index.js", () => ({ knowledgeService: hooks.service }));
vi.mock("../services/authorization.js", () => ({}));
vi.mock("../services/responsibility-privacy.js", () => ({}));
vi.mock("../services/settings-visibility.js", () => ({}));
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
const runtime = { deploymentMode: "authenticated", authReady: true, authPublicBaseUrl: origin };
const env = { BPROJECT_MANUAL_ONLY: "1" };
const companyId = "10000000-0000-4000-8000-000000000001";
const quoteId = "20000000-0000-4000-8000-00000000000a";
const line = { quoteId, lineId: "30000000-0000-4000-8000-000000000003", lineVersion: 2 };
const principal = { companyId, userId: "member", sessionId: "private-session" };
const session: Request["actor"] = {
  type: "board", source: "session", userId: principal.userId, sessionId: principal.sessionId,
  companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "operator" }],
};
const revision = "a".repeat(64);
const key = "private-key";
const marker = "private-canary";
const base = "/companies/:companyId/knowledge";
const board = "/quotes/:quoteId";
const protection = { "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" };
const command = { action: "confirm", ...line, previewDigest: "b".repeat(64), previewedAt: "2026-01-01T00:00:00Z" };

function request(path: string, bytes = Buffer.from(JSON.stringify(command))) {
  const get = path === board;
  const headers: Record<string, string[]> = {
    host: [host], "sec-fetch-site": ["same-origin"], "x-coordination-user-id": [principal.userId],
  };
  if (!get) {
    headers.origin = [origin];
    headers["content-type"] = ["application/json; charset=utf-8"];
    headers["x-coordination-revision"] = [revision];
    if (path !== "/preview") headers["idempotency-key"] = [key];
  }
  const req = {
    method: get ? "GET" : "POST", protocol: "https", actor: session, headersDistinct: headers,
    originalUrl: "/api" + base.replace(":companyId", companyId) + path.replace(":quoteId", quoteId),
    params: { companyId, quoteId }, body: get ? undefined : bytes,
  } as unknown as Request;
  const res = {
    set: vi.fn().mockReturnThis(), status: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(),
    json: vi.fn(), end: vi.fn(), writableFinished: true,
  } as unknown as Response;
  const invoke = async () => {
    const next = vi.fn();
    const routes = knowledgeRoutes(db, runtime, env);
    routes.ingress(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    const [, handle] = (get ? hooks.get : hooks.post).mock.calls.find(([pattern]) => pattern === base + path)!;
    await handle(req, res);
  };
  return { req, res, headers, invoke };
}

describe("purchase rule HTTP boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.service.mockReturnValue(hooks);
  });

  it("keeps the namespace closed before parsing outside authenticated manual mode", () => {
    for (const routes of [
      knowledgeRoutes(db, runtime, {}),
      knowledgeRoutes(db, runtime, { BPROJECT_MANUAL_ONLY: "0" }),
      knowledgeRoutes(db, { ...runtime, deploymentMode: "local_trusted" }, env),
      knowledgeRoutes(db, { ...runtime, authReady: false }, env),
    ]) {
      const { req, res } = request("/commands");
      expect(routes.router).toBeNull();
      expect(() => routes.ingress(req, res, vi.fn())).toThrow(expect.objectContaining({ status: 404 }));
      expect(res.set).toHaveBeenCalledWith(protection);
    }
    expect(hooks.service).not.toHaveBeenCalled();
    expect(hooks.read).not.toHaveBeenCalled();
  });

  it("bootstraps a revision for this quote without a conditional GET or a body", async () => {
    const { req, res, invoke } = request(board);
    req.params.quoteId = quoteId.toUpperCase();
    hooks.board.mockResolvedValueOnce({ viewerRevision: revision });
    await invoke();
    expect(hooks.board).toHaveBeenCalledExactlyOnceWith(principal, quoteId);
    expect(hooks.read).not.toHaveBeenCalled();
    expect(res.set).toHaveBeenCalledExactlyOnceWith(protection);
    expect(res.type).toHaveBeenCalledWith("application/json");
    expect(res.end).toHaveBeenCalledWith(JSON.stringify({ viewerRevision: revision }));
  });

  it("keeps previews and original-key lookups separate from mutations", async () => {
    const input = {
      mode: "historical", ...line, effectiveAt: "2026-01-01T00:00:00Z", knownAt: "2026-01-02T00:00:00Z",
    };
    await request("/preview", Buffer.from(JSON.stringify(input))).invoke();
    expect(hooks.preview).toHaveBeenCalledExactlyOnceWith(principal, revision, input);
    const lookup = request("/receipt");
    await lookup.invoke();
    expect(hooks.receipt).toHaveBeenCalledExactlyOnceWith(principal, revision, command, key);
    expect(hooks.command).not.toHaveBeenCalled();
    expect(lookup.req.body).toBeUndefined();
    await request("/commands").invoke();
    expect(hooks.command).toHaveBeenCalledExactlyOnceWith(principal, revision, command, key);
  });

  it("requires a real session and current non-viewer company membership even for instance admins", async () => {
    for (const variation of [
      { source: "board_key" }, { source: "cloud_tenant" }, { source: "local_implicit" }, { type: "agent" },
      { sessionId: null }, { userId: "local-board" }, { agentId: marker }, { keyId: marker }, { runId: marker },
      { authorizingUserId: marker }, { onBehalfOfUserId: marker }, { identityContextId: marker },
      { companyIds: [] }, { memberships: [] }, { memberships: [{ companyId, status: "inactive" }] },
      { memberships: [{ companyId, status: "active", membershipRole: "viewer" }] },
    ] as const) {
      const { req, invoke } = request("/commands");
      req.actor = Object.assign({ ...session, isInstanceAdmin: true }, variation);
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    const anonymous = request(board);
    anonymous.req.actor = { type: "none", source: "none" };
    await expect(anonymous.invoke()).rejects.toMatchObject({ status: 401 });
    expect(hooks.read).not.toHaveBeenCalled();
    expect(hooks.board).not.toHaveBeenCalled();
  });

  it("rejects alternate authority, ambiguous paths and cross-origin requests before reading the body", async () => {
    for (const name of ["authorization", "proxy-authorization", "x-api-key", "x-paperclip-cloud-user-id",
      "x-paperclip-run-id", "x-paperclip-source-run-token"]) {
      const { headers, invoke } = request("/commands");
      headers[name] = [marker];
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    for (const change of [
      { origin: ["https://other.invalid"], referer: [origin] }, { origin: [origin, origin] },
      { referer: ["https://other.invalid/path"] }, { "sec-fetch-site": ["same-site"] },
      { "x-forwarded-host": ["other.invalid"] }, { "x-forwarded-proto": ["http"] },
      { host: ["other.invalid"], origin: ["https://other.invalid"] },
    ]) {
      const { headers, invoke } = request("/preview");
      Object.assign(headers, change);
      await expect(invoke()).rejects.toMatchObject({ status: 403 });
    }
    const missing = request("/receipt");
    delete missing.headers.origin;
    await expect(missing.invoke()).rejects.toMatchObject({ status: 403 });
    const direct = request(board);
    delete direct.headers["sec-fetch-site"];
    await expect(direct.invoke()).rejects.toMatchObject({ status: 403 });
    for (const segment of ["import", "%ZZ", companyId + "/extra", companyId + "%2f"]) {
      const { req, invoke } = request("/commands");
      req.originalUrl = req.originalUrl.replace(companyId, segment);
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    const query = request(board);
    query.req.originalUrl += "?userId=" + marker;
    await expect(query.invoke()).rejects.toMatchObject({ status: 404 });
    const body = request(board);
    body.headers["transfer-encoding"] = ["chunked"];
    await expect(body.invoke()).rejects.toMatchObject({ status: 404 });
    expect(hooks.board).not.toHaveBeenCalled();
    expect(hooks.read).not.toHaveBeenCalled();
  });

  it("requires exactly one of each applicable P2 precondition", async () => {
    for (const path of [board, "/preview", "/commands", "/receipt"]) {
      const { headers } = request(path);
      for (const name of Object.keys(headers).filter((h) => h.startsWith("x-coordination-") || h === "idempotency-key")) {
        for (const values of [[], [marker + "!"], [...headers[name], marker]]) {
          const attempt = request(path);
          attempt.headers[name] = values;
          await expect(attempt.invoke()).rejects.toMatchObject({ status: name === "idempotency-key" ? 422 : 412 });
        }
      }
    }
    expect(hooks.read).not.toHaveBeenCalled();
    expect(hooks.board).not.toHaveBeenCalled();
  });

  it("bounds all POST bodies and rejects ambiguous, compressed or invalid UTF-8 JSON", async () => {
    expect(hooks.options).toMatchObject({ limit: 8192, inflate: false });
    for (const path of ["/preview", "/commands", "/receipt"]) {
      for (const bytes of [
        Buffer.from('{"action":"confirm","\\u0061ction":"approve"}'), Buffer.from('{"lineVersion":1.00000000000000001}'),
        Buffer.from("[]"), Buffer.from("\uFEFF{}"), Buffer.from([0x7b, 0xff, 0x7d]),
      ]) {
        await expect(request(path, bytes).invoke()).rejects.toMatchObject({ status: 400 });
      }
      for (const change of [{ "content-type": ["text/plain"] }, { "content-encoding": ["gzip"] },
        { "content-type": ["application/json", "application/json"] }]) {
        const { headers, invoke } = request(path);
        Object.assign(headers, change);
        await expect(invoke()).rejects.toMatchObject({ status: 415 });
      }
      hooks.read.mockImplementationOnce((_req, _res, next) => next({ status: 413, body: marker }));
      await expect(request(path).invoke()).rejects.toMatchObject({ status: 413 });
    }
    for (const operation of [hooks.preview, hooks.command, hooks.receipt]) expect(operation).not.toHaveBeenCalled();
  });

  it("keeps failures out of telemetry and redacts identifiers, parser input, keys and driver causes", () => {
    const log = httpLogger as unknown as {
      serializers: { req(req: Request): unknown; res(res: unknown): unknown };
      customProps(req: Request, res: Response): unknown;
      customErrorMessage(req: Request, res: Response, err: Error): string;
      customErrorObject(req: Request, res: Response, err: Error, value: unknown): unknown;
    };
    for (const [failure, status] of [
      [new HttpError(412, marker, { raw: marker }), 412], [new HttpError(422, marker), 422],
      [{ status: 413, body: marker }, 413], [new Error(marker, { cause: { code: "42501" } }), 404],
      [new Error(marker, { cause: { code: "23505" } }), 503],
      [Object.assign(new HttpError(503, marker), { cause: { code: "23514", constraint: "execution_seat_limit" } }), 503],
    ] as const) {
      const { req, res } = request("/commands", Buffer.from(marker));
      req.originalUrl = "https://example.invalid/API/companies/%ZZ/%256Bnowledge/" + marker + "?q=" + marker;
      expect(privateCompanyRoute(req.originalUrl)).toBe("knowledge");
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
      ])).not.toMatch(/private-|reqBody|reqParams|10000000-0000|20000000-0000/);
    }
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
    expect(privateCompanyRoute("/api/companies/c/knowledge-extra")).toBeNull();
    expect(privateCompanyRoute("/api/companies/c/assistant-handoffs")).toBe("assistant-handoffs");
  });

  it("distinguishes a rule limit and a failed preview from an unknown command outcome", () => {
    const limit = request("/preview");
    errorHandler(new HttpError(409, marker, { code: "knowledge_rule_limit", detail: marker }), limit.req, limit.res, vi.fn());
    expect(limit.res.json).toHaveBeenCalledWith({ code: "knowledge_rule_limit", error: expect.stringContaining("超限") });
    for (const path of [board, "/preview", "/commands", "/receipt"]) {
      const { req, res } = request(path);
      errorHandler(new Error(marker), req, res, vi.fn());
      expect(res.status).toHaveBeenCalledWith(503);
      const error = path === board || path === "/preview" ? expect.not.stringContaining("回执") : expect.stringContaining("回执");
      expect(res.json).toHaveBeenCalledWith({ error });
    }
  });
});
