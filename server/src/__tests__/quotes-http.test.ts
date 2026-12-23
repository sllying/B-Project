import { Writable } from "node:stream";
import { DrizzleQueryError } from "drizzle-orm";
import express, { type Request, type Response } from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { isPrivateQuoteHttpRequest } from "../middleware/http-log-policy.js";
import { createHttpLogger, logger } from "../middleware/logger.js";
import { quoteRoutes } from "../routes/quotes.js";
import { healthRoutes } from "../routes/health.js";

const companyId = "10000000-0000-4000-8000-000000000001";
const quoteId = "20000000-0000-4000-8000-000000000002";
const base = `/api/companies/${companyId}/quotes`;

function failureResponse(method: string, originalUrl: string, failure: Error) {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), set: vi.fn() } as unknown as Response;
  errorHandler(failure, { method, originalUrl } as Request, res, vi.fn());
  expect(res).not.toHaveProperty("err");
  expect(res).not.toHaveProperty("__errorContext");
  return res;
}

describe("quote ingress and privacy", () => {
  it("recognizes encoded quote paths even when another escape is malformed", () => {
    for (const path of [
      "/api/companies/c/%71uotes",
      "/api/companies/a%2Fb/%71uotes%2Fid",
      "https://host.invalid/API/COMPANIES/%ZZ/%2571UOTES%2Fid",
      "/%61pi/companies/c/qu%6Ftes/%E0%A4%A",
      "/api/companies/c/quotes%ZZ",
    ]) expect(isPrivateQuoteHttpRequest(path)).toBe(true);
    for (const path of ["/api/companies/c/%71uotes-extra", "/api/companies/c/quotes%2Dextra", "/api/companies/c/issues?next=/quotes"]) {
      expect(isPrivateQuoteHttpRequest(path)).toBe(false);
    }
  });

  it("omits session errors and rejected quote content from both auth and HTTP logs", async () => {
    const logs: string[] = [];
    const sink = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const app = express();
      app.use(createHttpLogger(pino({}, sink)));
      app.use(express.json());
      app.use(actorMiddleware({} as Db, {
        deploymentMode: "authenticated",
        resolveSession: async () => { throw new Error("params: private-canary"); },
      }));
      app.use((_req, res) => res.status(404).set("X-Detail", "private-canary").end());
      for (const section of ["quotes", "%71uotes", "%2571uotes"]) {
        await request(app).post(`/api/companies/${companyId}/${section}/private-canary%ZZ?key=private-canary`)
          .set("Idempotency-Key", "private-canary").send({ basis: "private-canary" }).expect(404);
      }
      expect(warn).toHaveBeenCalledTimes(3);
      for (const [fields] of warn.mock.calls) {
        expect(fields).toEqual({ method: "POST", url: "/api/companies/:companyId/quotes" });
      }
      expect(logs.join("")).toContain("/api/companies/:companyId/quotes");
      expect(logs.join("")).not.toMatch(/private-canary|reqBody|reqParams/);
    } finally {
      warn.mockRestore();
    }
  });

  it("denies non-session operators and foreign company requests before touching storage", async () => {
    const transaction = vi.fn();
    const routes = quoteRoutes({ transaction } as unknown as Db);
    const cases: Request["actor"][] = [
      { type: "agent", source: "agent_jwt", companyId },
      { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true },
      { type: "board", source: "board_key", companyIds: [companyId], userId: "owner" },
      { type: "board", source: "session", userId: "owner", companyIds: [companyId] },
      { type: "board", source: "session", sessionId: "s", userId: "owner", companyIds: [], isInstanceAdmin: true },
    ];
    for (const actor of cases) {
      const app = express();
      app.use((req, _res, next) => { req.actor = actor; next(); });
      app.use("/api", routes.router);
      app.use(errorHandler);
      const detail = await request(app).get(`${base}/${quoteId}`).expect(404);
      const write = await request(app).post(`${base}/${quoteId}/commands`).expect(404);
      expect(write.body).toEqual(detail.body);
      expect(detail.headers["cache-control"]).toContain("no-store");
    }
    expect(transaction).not.toHaveBeenCalled();
    await routes.close();
  });

  it("does not copy rejected bodies, raw URLs, or driver parameter errors to diagnostics", async () => {
    const logs: string[] = [];
    const sink = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } });
    const app = express();
    app.use(createHttpLogger(pino({}, sink)));
    app.use(express.json());
    app.post(`${base}/:id/commands`, (_req, _res, next) => next(new Error("params: private-canary")));
    app.get(`${base}/:id/export`, (_req, res) => res.status(404).json({ error: "不可见" }));
    app.use(errorHandler);
    const path = `${base}/private-canary/commands`;
    const failure = await request(app).post(path).set("Idempotency-Key", "private-canary")
      .send({ baseCents: 878787, basis: "private-canary", evidence: { source: "private-canary" } }).expect(500);
    await request(app).post(path).type("json").send('{"private-canary":').expect(400);
    await request(app).get(`${base}/private-canary/export?x=private-canary`).expect(404);
    expect(logs.join("")).toContain("/api/companies/:companyId/quotes");
    expect(logs.join("") + failure.text).not.toMatch(/private-canary|878787|baseCents|evidence/);
  });

  it.each([
    ["GET", base, "55P03"],
    ["GET", `${base}/${quoteId}`, "57014"],
    ["GET", `${base}/${quoteId}/export`, "08006"],
    ["GET", base, "57P01"],
    ["GET", base, "53300"],
    ["POST", base, "40001"],
    ["POST", `${base}/${quoteId}/commands`, "40P01"],
    ["POST", `${base}/${quoteId}/commands`, "08007"],
    ["POST", `${base}/${quoteId}/commands`, "CONNECTION_CLOSED"],
  ])("returns a private 503 for transient quote failures on %s %s (%s)", (method, url, code) => {
    const cause = Object.assign(new Error("private-canary"), { code });
    const res = failureResponse(method, url, new Error("params: private-canary", { cause }));
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: "询价服务暂不可用" });
  });

  it("returns a private 503 when postgres.js cannot open the quote transaction", () => {
    // On failure before BEGIN, the driver attaches these fields before it has their values.
    const refused = Object.defineProperties(Object.assign(new Error("private-canary"), { code: "ECONNREFUSED" }), {
      query: { value: undefined }, parameters: { value: undefined },
    });
    const res = failureResponse("GET", base, refused);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: "询价服务暂不可用" });
  });

  it.each(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH"])(
    "returns a private 503 only for database connection failures (%s)",
    (code) => {
      const cause = Object.assign(new Error("private-canary"), { code });
      const query = new DrizzleQueryError("select $1", ["private-canary"], cause);
      const res = failureResponse("GET", `${base}/${quoteId}`, new Error("private-canary", { cause: query }));
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({ error: "询价服务暂不可用" });
      const unrelated = failureResponse("GET", base, new Error("private-canary", { cause }));
      expect(unrelated.status).toHaveBeenCalledWith(500);
      expect(unrelated.json).toHaveBeenCalledWith({ error: "询价服务暂不可用" });
    },
  );

  it("keeps non-transient Drizzle failures at 500 without exposing the query", () => {
    for (const code of ["42501", "23505", "08P01", "CERT_HAS_EXPIRED", "ERR_INTERNAL_ASSERTION"]) {
      const cause = Object.assign(new Error("ECONNREFUSED"), { code });
      const query = new DrizzleQueryError("select $1", ["private-canary"], cause);
      const res = failureResponse("POST", `${base}/${quoteId}/commands`, query);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ error: "询价服务暂不可用" });
    }
  });

  it("keeps unclassified quote failures at 500 and respects existing rejections and route boundaries", () => {
    for (const code of ["XX000", "42501", "23505", "08P01", "ECONNRESET"]) {
      const failure = new Error("private-canary 57014 CONNECTION_CLOSED", { cause: { code } });
      const res = failureResponse("GET", base, failure);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ error: "询价服务暂不可用" });
    }
    const unavailable = failureResponse("POST", base, new HttpError(503, "private-canary"));
    expect(unavailable.status).toHaveBeenCalledWith(503);
    expect(unavailable.json).toHaveBeenCalledWith({ error: "询价服务暂不可用" });
    const cause = { code: "55P03" };
    for (const status of [403, 404, 409, 412]) {
      const rejection = Object.assign(new HttpError(status, "rejected"), { cause });
      expect(failureResponse("POST", base, rejection).status).toHaveBeenCalledWith(status);
    }
    const other = `/api/companies/${companyId}/coordination/commands`;
    expect(failureResponse("POST", other, new Error("private-canary", { cause })).status).toHaveBeenCalledWith(409);
  });

  it("maps a linked issue closure rejection to conflict without reflecting the query", async () => {
    const app = express();
    app.patch("/api/issues/:id", (_req, _res, next) => next(new Error("private-canary", {
      cause: { code: "23514", constraint_name: "quote_issue_guard" },
    })));
    app.use(errorHandler);
    const response = await request(app).patch("/api/issues/id").expect(409);
    expect(response.text).not.toContain("private-canary");
  });

  it("keeps the configured sign-up status on public and authenticated health projections", async () => {
    for (const signUpDisabled of [false, true]) {
      const app = express();
      app.use((req, _res, next) => {
        req.actor = req.get("X-Test-Board") ? { type: "board" } : { type: "none" };
        next();
      });
      app.use("/api/health", healthRoutes(undefined, {
        deploymentMode: "authenticated", deploymentExposure: "private", authReady: true,
        companyDeletionEnabled: false, signUpDisabled, runtimeEnv: {},
      }));
      const anonymous = await request(app).get("/api/health").expect(200);
      const board = await request(app).get("/api/health").set("X-Test-Board", "1").expect(200);
      expect(anonymous.body.signUpDisabled).toBe(signUpDisabled);
      expect(anonymous.body.serverInfo).toBeUndefined();
      expect(board.body.signUpDisabled).toBe(signUpDisabled);
    }
  });
});
