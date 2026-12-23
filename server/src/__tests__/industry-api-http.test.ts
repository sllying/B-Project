import { Writable } from "node:stream";
import express, { type Request } from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { createHttpLogger } from "../middleware/logger.js";
import { industryRoutes } from "../routes/industry.js";

const companyId = "10000000-0000-4000-8000-000000000001";
const base = `/api/companies/${companyId}/industry`;
const detail = base + "/quotes/10000000-0000-4000-8000-000000000002";
const headers = { "X-Coordination-User-Id": "actor-canary", "X-Coordination-Revision": "f".repeat(64) };

describe("industry HTTP boundary", () => {
  it("rejects non-session, delegated, out-of-company and stale requests before any transaction", async () => {
    const transaction = vi.fn();
    const app = express();
    const session: Request["actor"] = {
      type: "board", source: "session", userId: "actor-canary", sessionId: "session", companyIds: [companyId],
    };
    let actor: Request["actor"] = { type: "none", source: "none" };
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", industryRoutes({ transaction } as unknown as Db));
    app.use(errorHandler);
    await request(app).get(base).expect(401);
    const invalid: Request["actor"][] = [
      { type: "agent", source: "agent_jwt", companyId },
      { ...session, source: "board_key" }, { ...session, source: "local_implicit" },
      { ...session, sessionId: undefined }, { ...session, onBehalfOfUserId: "other" },
      { ...session, authorizingUserId: "other" }, { ...session, isInstanceAdmin: true, companyIds: [] },
    ];
    for (actor of invalid) {
      await request(app).get(base).set(headers).expect(404);
      await request(app).get(detail).set(headers).expect(404);
      await request(app).post(base + "/commands").set(headers).expect(404);
    }
    actor = session;
    await request(app).get(base).set("X-Coordination-User-Id", "other").expect(412);
    await request(app).get(detail).set("X-Coordination-User-Id", "actor-canary").expect(412);
    await request(app).post(base + "/commands").set("X-Coordination-User-Id", "actor-canary").expect(412);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("redacts the real route, request headers and database errors on a failed registration", async () => {
    const logs: string[] = [];
    const app = express();
    const sink = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } });
    app.use(createHttpLogger(pino({}, sink)), express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "session", userId: "actor-canary", sessionId: "session", companyIds: [companyId] };
      next();
    });
    const transaction = vi.fn().mockRejectedValue(new Error("query params: database-canary"));
    app.use("/api", industryRoutes({ transaction } as unknown as Db));
    app.use(errorHandler);
    const response = await request(app).post(base + "/commands?q=query-canary")
      .set(headers).set("Idempotency-Key", "key-canary").send({ document: "document-canary" }).expect(500);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(logs.join("")).toContain("/api/companies/:companyId/industry");
    expect(logs.join("") + response.text).not.toMatch(/canary|reqBody|10000000-0000/);
  });
});
