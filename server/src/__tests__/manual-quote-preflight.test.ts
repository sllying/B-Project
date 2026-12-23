import { parse } from "node:querystring";
import { DrizzleQueryError } from "drizzle-orm";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { captureException } from "../sentry.js";
import { getTelemetryClient } from "../telemetry.js";

vi.mock("../sentry.js", () => ({ captureException: vi.fn() }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: vi.fn() }));

const access = "/api/cli-auth/me";
const health = "/api/health";
const core = "/api/issues/i?view=core";
const summaries = "/api/companies/c/issues/summaries?ids=10000000-0000-4000-8000-000000000001";

function respond(originalUrl: string, error: Error, method = "GET") {
  const [path, query] = originalUrl.split("?");
  const req = { originalUrl, path, query: parse(query ?? ""), method, actor: { type: "board", source: "session" } };
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), set: vi.fn().mockReturnThis() };
  errorHandler(error, req as unknown as Request, res as unknown as Response, vi.fn());
  return res;
}

function queryError(code: string) {
  return new DrizzleQueryError("select $1", ["private-canary"], Object.assign(new Error("db"), { code }));
}

describe("manual quote access and task preflight", () => {
  beforeEach(() => { vi.stubEnv("BPROJECT_MANUAL_ONLY", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it.each([
    [access, "57014"],
    [health, "08006"],
    [health + "/", "57014"],
    ["/api/companies?scope=accessible", "CONNECTION_CLOSED"],
    [summaries, "55P03"],
    [core, "ECONNRESET"],
  ])("returns a private 503 for %s on %s without reporting SQL parameters", (url, code) => {
    const res = respond(url, new Error("lookup", { cause: queryError(code) }));
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ "Cache-Control": "private, no-store" }));
    expect(res.json).toHaveBeenCalledWith({ error: "暂时无法核对访问权限，请稍后重试" });
    expect(res).not.toHaveProperty("err");
    expect(res).not.toHaveProperty("__errorContext");
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404, 409, 422, 429])("preserves an explicit %i even with a database cause", status => {
    for (const url of [access, health]) {
      const res = respond(url, Object.assign(new HttpError(status, "rejected"), { cause: queryError("57014") }));
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.json).toHaveBeenCalledWith({ error: "rejected" });
    }
  });

  it("keeps explicit client errors and strips query details from wrapped server failures", () => {
    for (const field of ["status", "statusCode"]) {
      const res = respond(core, Object.assign(queryError("57014"), { [field]: 403 }));
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res).not.toHaveProperty("err");
    }
    const wrapped = Object.assign(new HttpError(500, "private-canary"), { cause: queryError("08006") });
    const res = respond(core, wrapped);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res).not.toHaveProperty("__errorContext");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps other reads, writes, interactive login and ordinary deployments on the native path", () => {
    const canceled = queryError("57014");
    for (const url of [
      "/api/companies", "/api/companies/c/issues", "/api/issues/i", core + "&view=full",
      "/api/issues/i/comments?view=core", "/api/cli-auth/me/other",
      "/api/health/dev-server/restart", "/api/healthcheck",
    ]) {
      expect(respond(url, canceled).status).toHaveBeenCalledWith(500);
    }
    expect(respond("/api/auth/sign-in/email", canceled, "POST").status).toHaveBeenCalledWith(500);
    for (const method of ["HEAD", "POST", "PATCH"]) {
      expect(respond(access, canceled, method).status).toHaveBeenCalledWith(500);
      expect(respond(health, canceled, method).status).toHaveBeenCalledWith(500);
    }
    vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
    expect(respond(core, canceled).status).toHaveBeenCalledWith(500);
    expect(respond(health, canceled).status).toHaveBeenCalledWith(500);
  });

  it("does not mistake unrelated sockets, database denials or bugs for temporary access failures", () => {
    for (const error of [
      Object.assign(new Error("network"), { code: "ECONNRESET" }), queryError("42501"),
      queryError("23505"), new Error("57014 CONNECTION_CLOSED"), new HttpError(500, "failed"),
    ]) {
      expect(respond(summaries, error).status).toHaveBeenCalledWith(500);
      expect(respond(health, error).status).toHaveBeenCalledWith(500);
    }
  });
});
