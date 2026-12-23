import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { httpLogger } from "../middleware/logger.js";
import { captureException } from "../sentry.js";
import { getTelemetryClient } from "../telemetry.js";

vi.mock("../sentry.js", () => ({ captureException: vi.fn() }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: vi.fn() }));
vi.mock("../modules/agent-lifecycle/index.js", () => ({ AgentLifecycleConflict: class extends Error {} }));
vi.mock("../services/tool-gateway.js", () => ({ ToolGatewayHttpError: class extends Error {} }));
vi.mock("../services/responsible-user-denial-run-outcomes.js", () => ({}));
vi.mock("../services/openrouter-models.js", () => ({}));
vi.mock("../services/environment-provider-unavailable-error.js", () => ({ readTransientSandboxCreationRefusal: () => null }));

// Inspect the real HTTP log projection without starting a transport.
vi.mock("pino", () => ({ default: Object.assign(vi.fn(), { transport: vi.fn() }) }));
vi.mock("pino-http", () => ({ pinoHttp: (options: unknown) => options }));
const log = httpLogger as unknown as { customProps(req: Request, res: Response): unknown };

const member = "/api/companies/c/join-requests/r/approve";
const agent = "/api/agents/a/resume";
const execution = "/api/companies/c/execution/commands";
const constraint = "execution_seat_limit";

function handle(originalUrl: string, error: unknown) {
  const req = {
    method: "POST", originalUrl, body: { name: "private-body" }, params: { id: "private-id" },
  } as unknown as Request;
  const res = {
    status: vi.fn((code: number) => { res.statusCode = code; return res; }),
    set: vi.fn().mockReturnThis(),
    json: vi.fn(),
  } as unknown as Response;
  errorHandler(error, req, res, vi.fn());
  return { res, props: log.customProps(req, res) };
}

describe("execution errors", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each(["55P03", "40001", "40P01"])("preserves execution 503 over %s", (code) => {
    const error = Object.assign(new HttpError(503, "private failure"), { code });
    const { res, props } = handle(execution, error);
    expect(res.statusCode).toBe(503);
    expect(res.json).toHaveBeenCalledWith({ error: "未能确认操作结果，请用原请求核对回执" });
    expect(props).toEqual({});
    expect(captureException).not.toHaveBeenCalled();
    const wrapper = Object.assign(new HttpError(503, "private failure"), { cause: { code } });
    expect(handle(execution, wrapper).res.statusCode).toBe(503);
    expect(handle(execution, { code }).res.statusCode).toBe(409);
    expect(handle("/api/companies/c/coordination/commands", error).res.statusCode).toBe(409);
  });

  it.each([
    [member, { code: "23514", constraint, detail: "private-member" }],
    [agent, { cause: { code: "23514", constraint_name: constraint, message: "private-agent" } }],
    [execution, new Error("private-query", { cause: { code: "23514", constraint_name: constraint } })],
    [execution, { status: 400, cause: { cause: { code: "23514", constraint, detail: "private-command" } } }],
  ] as const)("returns a fixed 409 without logging private data for %s (case %#)", (path, error) => {
    const { res, props } = handle(path, error);
    expect(res.statusCode).toBe(409);
    expect(res.json).toHaveBeenCalledWith({ error: "当前订阅或名额不允许此操作，请联系企业所有者核对" });
    expect(res).not.toHaveProperty("err");
    expect(JSON.stringify(props)).not.toMatch(/private-|23514|execution_seat_limit/);
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
    if (path === execution) {
      expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ "Cache-Control": "private, no-store" }));
    }
  });

  it.each([
    { code: "23514", constraint: "other_check", message: constraint },
    { code: "23514", cause: { constraint_name: constraint } },
    { constraint, cause: { code: "23514" } },
    { code: "22000", constraint },
  ])("leaves unrelated native failures on the existing error path (case %#)", (error) => {
    const { res } = handle(member, error);
    expect(res.statusCode).toBe(500);
    expect(captureException).toHaveBeenCalledOnce();
  });

  it("keeps the existing private command and P2 conflict responses", () => {
    const other = handle(execution, { code: "23514", constraint: "other_check" });
    expect(other.res.statusCode).toBe(500);
    expect(other.res.json).toHaveBeenCalledWith({ error: "未能确认操作结果，请用原请求核对回执" });
    const p2 = handle("/api/issues/i", { cause: { code: "23514", constraint_name: "coordination_issue_guard" } });
    expect(p2.res.statusCode).toBe(409);
    expect(p2.res.json).toHaveBeenCalledWith({ error: "工单有关联的协作约束，请先核对授权" });
  });
});
