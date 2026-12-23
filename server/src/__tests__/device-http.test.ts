import type { Request, Response } from "express";
import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { httpLogger } from "../middleware/logger.js";
import { privateCompanyRoute } from "../middleware/http-log-policy.js";
import { assertDeviceTransport, deviceCommandRoutes } from "../routes/device-commands.js";
import { deviceIngress } from "../services/devices/ingress.js";
import { captureException } from "../sentry.js";
import { getTelemetryClient } from "../telemetry.js";

// Exercise the registered handler and actual logging projections without
// a listener, a logging transport or a live identity provider.
const post = vi.hoisted(() => vi.fn());
vi.mock("express", () => ({ Router: () => ({ post, use: vi.fn() }) }));
vi.mock("../services/devices/ingress.js", () => ({ deviceIngress: vi.fn() }));
vi.mock("../sentry.js", () => ({ captureException: vi.fn() }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: vi.fn() }));
vi.mock("../modules/agent-lifecycle/index.js", () => ({ AgentLifecycleConflict: class extends Error {} }));
vi.mock("../services/tool-gateway.js", () => ({ ToolGatewayHttpError: class extends Error {} }));
vi.mock("../services/responsible-user-denial-run-outcomes.js", () => ({}));
vi.mock("../services/openrouter-models.js", () => ({}));
vi.mock("../services/environment-provider-unavailable-error.js", () => ({}));
vi.mock("pino", () => ({ default: Object.assign(vi.fn(), { transport: vi.fn() }) }));
vi.mock("pino-http", () => ({ pinoHttp: (options: unknown) => options }));

const log = httpLogger as unknown as {
  serializers: { req(req: Request): unknown; res(res: unknown): unknown };
  customProps(req: Request, res: Response): unknown;
  customErrorObject(req: Request, res: Response, err: Error, value: unknown): unknown;
  customErrorMessage(req: Request, res: Response, err: Error): string;
};
const endpoint = "/api/device-commands/cap1";
const ssh = "http://127.0.0.1:17127";
const https = "https://example.invalid";
const marker = "private-canary";
const body = {
  protocol: "cap/1", kind: "request", action: "poll", capability: "inspect_csv@1", generation: 1,
  scope: "A".repeat(43), signature: "A".repeat(86), deviceFingerprint: "a".repeat(64),
  bindingId: "10000000-0000-4000-8000-000000000001", companyId: "20000000-0000-4000-8000-000000000001",
  requestId: "30000000-0000-4000-8000-000000000001", issuedAt: 1_900_000_000_000, lease: null, result: null,
};
const wire = JSON.stringify(body);

function response() {
  const res = {
    status: vi.fn((code: number) => { res.statusCode = code; return res; }),
    set: vi.fn().mockReturnThis(), json: vi.fn(), writableFinished: true,
  } as unknown as Response;
  return res;
}

function commandHandler(origin: string | null) {
  deviceCommandRoutes({} as Db, origin);
  const [route, handle] = post.mock.calls.at(-1)!;
  expect(route).toBe(endpoint);
  return handle;
}

async function submit(origin: string | null, headers: Record<string, string[]> = {}, raw = wire, url = endpoint) {
  const handle = commandHandler(origin);
  const target = new URL(origin ?? https);
  const res = response();
  await handle({
    originalUrl: url, protocol: target.protocol.slice(0, -1), secure: target.protocol === "https:",
    headersDistinct: { host: [target.host], "content-type": ["application/json"], ...headers },
    body, rawBody: Buffer.from(raw),
  }, res);
  return res;
}

describe("private device HTTP boundaries", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shares only transport checks with the authenticated workbench", () => {
    const req = {
      secure: true, headersDistinct: {
        host: ["example.invalid"], "x-forwarded-proto": ["https"], origin: [https], cookie: [marker],
      },
    } as unknown as Request;
    expect(() => assertDeviceTransport(req, https)).not.toThrow();
    expect(() => assertDeviceTransport(req, ssh)).toThrow();
    expect(() => assertDeviceTransport({ ...req, secure: false } as Request, https)).toThrow();
  });

  it.each([ssh, https])("admits only strict wire bytes from the configured root %s", async (origin) => {
    const res = await submit(origin);
    expect(deviceIngress).toHaveBeenCalledWith({}, body, origin);
    expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ "Cache-Control": expect.stringContaining("no-store") }));
    await expect(submit(origin, {}, wire.replace("{", '{"generation":1,'))).rejects.toMatchObject({ status: 422 });
    await expect(submit(origin, {}, wire, endpoint + "?x=1")).rejects.toMatchObject({ status: 404 });
    expect(deviceIngress).toHaveBeenCalledTimes(1);
  });

  it("rejects disabled traffic, alternate authority, ambiguous headers and proxying the tunnel", async () => {
    await expect(submit(null)).rejects.toMatchObject({ status: 404 });
    const disabled = { originalUrl: endpoint, get ip() { throw new Error("disabled ingress read the source"); } };
    await expect(commandHandler(null)(disabled, response())).rejects.toMatchObject({ status: 404 });
    await expect(submit("http://localhost:17127")).rejects.toMatchObject({ status: 404 });
    for (const header of ["cookie", "authorization", "origin", "x-coordination-user-id", "x-paperclip-run-id",
      "proxy-authorization", "x-forwarded-for", "forwarded", "via"]) {
      await expect(submit(ssh, { [header]: [marker] })).rejects.toMatchObject({ status: 403 });
    }
    await expect(submit(ssh, { host: ["localhost:17127"] })).rejects.toMatchObject({ status: 403 });
    await expect(submit(https, { host: ["example.invalid", "example.invalid"] })).rejects.toMatchObject({ status: 403 });
    await expect(submit(https, { "x-forwarded-proto": ["http"] })).rejects.toMatchObject({ status: 403 });
    await expect(submit(ssh, { "content-type": ["application/json", "text/plain"] })).rejects.toMatchObject({ status: 415 });
    expect(deviceIngress).not.toHaveBeenCalled();
  });

  it("limits the resolved source before charging global capacity or looking up a device", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const handle = commandHandler(https);
    const res = response();
    const req = {
      originalUrl: endpoint, secure: true, socket: { remoteAddress: "192.0.2.1" }, rawBody: Buffer.from(wire),
      headersDistinct: { host: ["example.invalid"], "content-type": ["application/json"] },
    };
    const attempt = (ip?: string) => handle({ ...req, ip }, res);
    for (let i = 0; i < 120; i++) await attempt();
    await expect(handle({
      ...req, ip: "192.0.2.1", headersDistinct: { ...req.headersDistinct, "x-forwarded-for": [marker] },
    }, res)).rejects.toMatchObject({ status: 429 });
    expect(res.set).toHaveBeenCalledWith("Retry-After", "60");
    expect(deviceIngress).toHaveBeenCalledTimes(120);

    vi.advanceTimersByTime(1000);
    for (let i = 0; i < 480; i++) await attempt(`2001:db8::${i}`);
    await expect(attempt("192.0.2.2")).rejects.toMatchObject({ status: 429 });
    expect(deviceIngress).toHaveBeenCalledTimes(600);
    vi.advanceTimersByTime(59_000);
    for (let i = 480; i < 600; i++) await attempt(`2001:db8::${i}`);
    await expect(attempt("192.0.2.2")).rejects.toMatchObject({ status: 429 });
    expect(res.set).toHaveBeenLastCalledWith("Retry-After", "1");
    vi.advanceTimersByTime(1000);
    await attempt("192.0.2.2");
    expect(deviceIngress).toHaveBeenCalledTimes(721);
  });

  it.each([
    endpoint, "/API/%2564evice-commands/bad%ZZ", "/api/companies/private-canary/devices/commands",
    "https://example.invalid/api/companies/%ZZ/%2564evices/receipt",
  ])("excludes the entire private request from logs, errors and crash telemetry on %s", (path) => {
    const req = {
      method: "POST", originalUrl: path + "?q=" + marker, body: { pairingCode: marker }, rawBody: Buffer.from(marker),
      params: { id: marker }, headers: { other: marker },
    } as unknown as Request;
    expect(privateCompanyRoute(req.originalUrl)).toBe("devices");
    const error = new Error(marker, { cause: new Error(marker) });
    const res = response();
    errorHandler(error, req, res, vi.fn());
    expect(res.statusCode).toBe(503);
    expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ "Cache-Control": expect.stringContaining("no-store") }));
    expect(res).not.toHaveProperty("__errorContext");
    expect(res).not.toHaveProperty("err");
    expect(log.customProps(req, res)).toEqual({});
    const fields = [
      log.serializers.req(req), log.serializers.res({ raw: { req }, headers: { detail: marker }, statusCode: 503 }),
      log.customErrorMessage(req, res, error), log.customErrorObject(req, res, error, { err: marker }),
      vi.mocked(res.json).mock.calls,
    ];
    expect(JSON.stringify(fields)).not.toMatch(/private-canary|rawBody|pairingCode|reqBody|reqParams/);
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
  });

  it("retains explicit pending outcomes over SQL causes and never reflects rejection details", () => {
    const req = { originalUrl: "/api/companies/c/devices/receipt", method: "POST" } as Request;
    for (const [failure, status] of [
      [{ status: 400, message: marker }, 400], [{ status: 413 }, 413],
      [new HttpError(403, marker), 403], [new HttpError(412, marker), 412], [new HttpError(429, marker), 429],
      [{ cause: { code: "42501" } }, 404], [{ cause: { code: "23505" } }, 409],
      [Object.assign(new HttpError(503, marker), { cause: { code: "40001" } }), 503],
    ] as const) {
      const res = response();
      errorHandler(failure, req, res, vi.fn());
      expect(res.statusCode).toBe(status);
      expect(JSON.stringify(vi.mocked(res.json).mock.calls)).not.toContain(marker);
    }
    expect(privateCompanyRoute("/api/companies/c/devices-other")).toBeNull();
    expect(privateCompanyRoute("/api/device-commands-other")).toBeNull();
  });
});
