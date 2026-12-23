import { Writable } from "node:stream";
import express, { type Request } from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { createHttpLogger } from "../middleware/logger.js";
import { coordinationRoutes } from "../routes/coordination.js";

const companyId = "10000000-0000-4000-8000-000000000001";
const base = `/api/companies/${companyId}/coordination`;
const session: Request["actor"] = {
  type: "board", source: "session", sessionId: "session", userId: "owner", companyIds: [companyId],
};

describe("coordination HTTP boundary", () => {
  it("checks all four endpoints before accessing storage, with no administrator fallback", async () => {
    const transaction = vi.fn();
    const app = express();
    let actor: Request["actor"] = session;
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", coordinationRoutes({ transaction } as unknown as Db));
    app.use(errorHandler);
    const rejected: Request["actor"][] = [
      { type: "board", source: "local_implicit", isInstanceAdmin: true, userId: "local-board" },
      { type: "board", source: "board_key", companyIds: [companyId], userId: "owner" },
      { type: "agent", source: "agent_jwt", companyId },
      { ...session, sessionId: undefined },
      { ...session, agentId: "agent" },
      { ...session, onBehalfOfUserId: "owner" },
      { ...session, isInstanceAdmin: true, companyIds: [] },
    ];
    for (actor of rejected) {
      const result = await request(app).get(base).expect(404);
      expect(result.headers["cache-control"]).toContain("no-store");
      await request(app).get(base + "/notes").expect(404);
      await request(app).get(base + "/cards/" + companyId).expect(404);
      await request(app).post(base + "/commands").expect(404);
    }
    actor = session;
    await request(app).get(base).set("X-Coordination-User-Id", "other").expect(412);
    await request(app).post(base + "/commands").set("X-Coordination-User-Id", "owner").expect(412);
    await request(app).get(base + "/notes").set("X-Coordination-User-Id", "owner").expect(412);
    actor = { type: "none", source: "none" };
    await request(app).get(base).expect(401);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("keeps malformed bodies, headers, error causes and identifiers out of diagnostics", async () => {
    const logs: string[] = [];
    const sink = new Writable({ write(chunk, _encoding, done) { logs.push(String(chunk)); done(); } });
    const app = express();
    app.use(createHttpLogger(pino({}, sink)));
    app.use(express.json());
    app.use((_req, res, next) => {
      res.set("X-Detail", "private-canary");
      next(new Error("params: private-canary", { cause: new Error("private-canary") }));
    });
    app.use(errorHandler);
    for (const section of ["coordination", "%2563oordination", "industry", "%69ndustry"]) {
      const path = `/api/companies/${companyId}/${section}/private-canary%ZZ?q=private-canary`;
      const result = await request(app).post(path).set("Idempotency-Key", "private-canary")
        .set("X-Coordination-User-Id", "private-canary").send({ content: "private-canary" }).expect(500);
      const malformed = await request(app).post(path).type("json").send('{"private-canary":').expect(400);
      expect(result.text + malformed.text).not.toContain("private-canary");
      expect(malformed.headers["cache-control"]).toContain("no-store");
    }
    expect(logs.join("")).toContain("/api/companies/:companyId/coordination");
    expect(logs.join("")).toContain("/api/companies/:companyId/industry");
    expect(logs.join("")).not.toMatch(/private-canary|reqBody|reqParams|10000000-0000/);
  });

  it("maps the native guard and transaction conflicts without echoing database diagnostics", async () => {
    const app = express();
    app.patch("/api/issues/:id", (_req, _res, next) => next(new Error("private-canary", {
      cause: { code: "23514", constraint_name: "coordination_issue_guard" },
    })));
    app.post(base + "/commands", (_req, _res, next) => next(new Error("private-canary", {
      cause: { code: "40P01" },
    })));
    app.use(errorHandler);
    const native = await request(app).patch("/api/issues/id").expect(409);
    const conflict = await request(app).post(base + "/commands").expect(409);
    expect(native.text + conflict.text).not.toContain("private-canary");
  });
});
