import type { NextFunction, Request, Response } from "express";
import type { Db } from "@paperclipai/db";
import { assistantHandoffCommandSchema } from "@paperclipai/shared/validators/assistant-handoffs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { privateCompanyRoute } from "../middleware/http-log-policy.js";
import { httpLogger } from "../middleware/logger.js";
import { assistantHandoffIngress, assistantHandoffRoutes } from "../routes/assistant-handoffs.js";
import { captureException } from "../sentry.js";
import { getTelemetryClient } from "../telemetry.js";

// Capture the registered handlers and log projections without starting a
// listener, opening a database or issuing any real packages.
const hooks = vi.hoisted(() => ({
  route: vi.fn<(path: string, handler: (req: Request, res: Response) => Promise<void>) => void>(),
  options: {},
  read: vi.fn((_req: Request, _res: Response, next: NextFunction) => next()),
  board: vi.fn(), command: vi.fn(), receipt: vi.fn(), service: vi.fn(),
}));
vi.mock("express", () => ({
  Router: () => ({ get: hooks.route, post: hooks.route, use: vi.fn() }),
  raw: (options: object) => {
    Object.assign(hooks.options, options);
    return hooks.read;
  },
}));
vi.mock("../services/assistant-handoffs/index.js", () => ({ assistantHandoffService: hooks.service }));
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
const runtime = { deploymentMode: "authenticated", authReady: true };
const env = { BPROJECT_MANUAL_ONLY: "1", PAPERCLIP_ADAPTERS: "[]", BPROJECT_CARD_RISK_ENABLED: "0" };
const companyId = "10000000-0000-4000-8000-000000000001";
const principal = { companyId, userId: "member", sessionId: "private-session" };
const revision = "a".repeat(64);
const session: Request["actor"] = {
  type: "board", source: "session", userId: principal.userId, sessionId: principal.sessionId,
  companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "operator" }],
};
const base = "/companies/:companyId/assistant-handoffs";
const key = "private-key";
const revoke = { action: "revoke", handoffId: "20000000-0000-4000-8000-000000000002", handoffVersion: 1 };
const marker = "private-canary";
const protection = { "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" };

function request(path: string, body = Buffer.from(JSON.stringify(revoke))) {
  const req = {
    method: path ? "POST" : "GET", originalUrl: "/api" + base.replace(":companyId", companyId) + path,
    params: { companyId }, actor: session, body,
    headersDistinct: {
      "content-type": ["application/json; charset=utf-8"], "x-coordination-user-id": [principal.userId],
      "x-coordination-revision": [revision], "idempotency-key": [key],
    },
  } as unknown as Request;
  const res = {
    set: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(), end: vi.fn(), json: vi.fn(),
    status: vi.fn().mockReturnThis(), writableFinished: true,
  } as unknown as Response;
  const invoke = async () => {
    const next = vi.fn();
    assistantHandoffIngress(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    const [, handle] = hooks.route.mock.calls.find(([pattern]) => pattern === base + path)!;
    await handle(req, res);
  };
  return { req, res, invoke };
}

describe("private assistant handoff HTTP boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.service.mockReturnValue(hooks);
    assistantHandoffRoutes(db, runtime, env);
  });

  it("only mounts on authenticated manual instances and keeps disabled access redacted by the service", () => {
    expect(hooks.service).toHaveBeenCalledWith(db, true);
    expect(assistantHandoffRoutes(db, runtime, {})).toBeNull();
    expect(assistantHandoffRoutes(db, { ...runtime, deploymentMode: "local_trusted" }, env)).toBeNull();
    expect(hooks.service).toHaveBeenCalledOnce();
    for (const override of [{ PAPERCLIP_ADAPTERS: undefined }, { BPROJECT_CARD_RISK_ENABLED: "1" }]) {
      expect(assistantHandoffRoutes(db, runtime, { ...env, ...override })).not.toBeNull();
      expect(hooks.service).toHaveBeenLastCalledWith(db, false);
    }
  });

  it("requires the actual account, company, session and P2 preconditions before reading any bytes", async () => {
    for (const variation of [
      { source: "board_key" }, { source: "cloud_tenant" }, { type: "agent" }, { sessionId: null },
      { userId: "local-board" }, { agentId: marker }, { keyId: marker }, { runId: marker },
      { authorizingUserId: marker }, { onBehalfOfUserId: marker }, { identityContextId: marker },
      { companyIds: [], isInstanceAdmin: true }, { memberships: [{ companyId, status: "inactive" }] },
    ] as const) {
      const { req, invoke } = request("/commands");
      req.actor = Object.assign({ ...session }, variation);
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    const anonymous = request("");
    anonymous.req.actor = { type: "none", source: "none" };
    await expect(anonymous.invoke()).rejects.toMatchObject({ status: 401 });
    for (const name of ["authorization", "proxy-authorization", "x-paperclip-cloud-user-id",
      "x-paperclip-run-id", "x-paperclip-source-run-token", "sec-fetch-site"]) {
      const { req, invoke } = request("/receipt");
      req.headersDistinct[name] = [marker];
      await expect(invoke()).rejects.toMatchObject({ status: 404 });
    }
    for (const name of ["x-coordination-user-id", "x-coordination-revision", "idempotency-key"]) {
      const { req, invoke } = request("/commands");
      req.headersDistinct[name]!.push(marker);
      await expect(invoke()).rejects.toMatchObject({ status: name === "idempotency-key" ? 422 : 412 });
    }
    expect(hooks.read).not.toHaveBeenCalled();
    expect(hooks.command).not.toHaveBeenCalled();
  });

  it("returns private JSON without ETags and does not treat GET bodies or query strings as operations", async () => {
    const board = request("");
    delete board.req.headersDistinct["idempotency-key"];
    hooks.board.mockResolvedValueOnce({ handoffs: [] });
    await board.invoke();
    expect(hooks.board).toHaveBeenCalledWith(principal, revision);
    expect(board.res.set).toHaveBeenCalledWith(protection);
    expect(board.res.type).toHaveBeenCalledWith("application/json");
    expect(board.res.end).toHaveBeenCalledWith('{"handoffs":[]}');
    const body = request("");
    body.req.headersDistinct["content-length"] = ["1"];
    await expect(body.invoke()).rejects.toMatchObject({ status: 404 });
    const query = request("");
    query.req.originalUrl += "?userId=" + marker;
    await expect(query.invoke()).rejects.toMatchObject({ status: 404 });
    const invalid = request("/commands");
    invalid.req.originalUrl = invalid.req.originalUrl.replace(companyId, "import");
    await expect(invalid.invoke()).rejects.toMatchObject({ status: 404 });
    expect(hooks.read).not.toHaveBeenCalled();
    expect(hooks.board).toHaveBeenCalledExactlyOnceWith(principal, revision);
  });

  it("keeps the original import string and does not admit a command on read-only lookup", async () => {
    const raw = JSON.stringify({
      version: 1, delegationId: "40000000-0000-4000-8000-000000000004", packageDigest: "b".repeat(64),
      fileName: "candidate.txt", content: "核对表头", toolName: "检查工具", toolVersion: "1", evidence: ["未测试"],
    }, null, 2);
    const command = {
      ...revoke, action: "import", issueId: "30000000-0000-4000-8000-000000000003",
      expectedVersion: 2, raw,
    };
    expect(assistantHandoffCommandSchema.safeParse(command).success).toBe(true);
    command.raw = raw.replace("{", '{"\\u0063ontent":"duplicate",');
    const { req, invoke } = request("/receipt", Buffer.from(JSON.stringify(command)));
    await invoke();
    expect(hooks.receipt).toHaveBeenCalledWith(principal, revision, command, key);
    expect(assistantHandoffCommandSchema.safeParse(hooks.receipt.mock.calls[0]![2]).success).toBe(false);
    expect(req.body).toBeUndefined();
    expect(hooks.command).not.toHaveBeenCalled();
  });

  it("admits only withdrawals and their receipts for a demoted active member", async () => {
    for (const path of ["/commands", "/receipt"]) {
      const withdraw = request(path);
      withdraw.req.actor = { ...session, memberships: [{ companyId, status: "active", membershipRole: "viewer" }] };
      await withdraw.invoke();
      const other = request(path, Buffer.from('{"action":"issue"}'));
      other.req.actor = withdraw.req.actor;
      await expect(other.invoke()).rejects.toMatchObject({ status: 404 });
    }
    for (const operation of [hooks.command, hooks.receipt]) {
      expect(operation).toHaveBeenCalledExactlyOnceWith(principal, revision, revoke, key);
    }
  });

  it("rejects ambiguous JSON, non-UTF-8 bytes, compressed and oversized requests on both POSTs", async () => {
    expect(hooks.options).toMatchObject({ limit: 72 * 1024, inflate: false });
    for (const path of ["/commands", "/receipt"]) {
      for (const wire of ['{"action":"issue","\\u0061ction":"revoke"}', '{"v":1e0}', '[]', '\uFEFF{}']) {
        await expect(request(path, Buffer.from(wire)).invoke()).rejects.toMatchObject({ status: 400 });
      }
      await expect(request(path, Buffer.from([0x7b, 0xff, 0x7d])).invoke()).rejects.toMatchObject({ status: 400 });
      for (const headers of [{ "content-type": ["application/json;charset=utf-16"] },
        { "content-type": ["application/json", "text/plain"] }, { "content-encoding": ["gzip"] }]) {
        const { req, invoke } = request(path);
        Object.assign(req.headersDistinct, headers);
        await expect(invoke()).rejects.toMatchObject({ status: 415 });
      }
      hooks.read.mockImplementationOnce((_req, _res, next) => next({ status: 413, body: marker }));
      await expect(request(path).invoke()).rejects.toMatchObject({ status: 413 });
    }
    expect(hooks.command).not.toHaveBeenCalled();
    expect(hooks.receipt).not.toHaveBeenCalled();
  });

  it("redacts malformed paths, parser and driver failures in responses, HTTP logs and crash sinks", () => {
    const log = httpLogger as unknown as {
      serializers: { req(req: Request): unknown; res(res: unknown): unknown };
      customProps(req: Request, res: Response): unknown;
      customErrorMessage(req: Request, res: Response, err: Error): string;
      customErrorObject(req: Request, res: Response, err: Error, value: unknown): unknown;
    };
    for (const [failure, status] of [
      [new HttpError(422, marker, { raw: marker }), 422], [{ status: 413, body: marker }, 413],
      [new Error(marker, { cause: { code: "23505" } }), 503],
      [Object.assign(new HttpError(503, marker), { cause: { code: "23514", constraint: "execution_seat_limit" } }), 503],
    ] as const) {
      const { req, res } = request("/commands", Buffer.from(marker));
      req.originalUrl = "https://example.invalid/API/companies/%ZZ/%2561ssistant-handoffs/" + marker + "?q=" + marker;
      expect(privateCompanyRoute(req.originalUrl)).toBe("assistant-handoffs");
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
      ])).not.toMatch(/private-|reqBody|reqParams|10000000-0000/);
    }
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
    expect(privateCompanyRoute("/api/companies/c/assistant-handoffs-extra")).toBeNull();
    expect(privateCompanyRoute("/api/companies/c/devices")).toBe("devices");
  });
});
