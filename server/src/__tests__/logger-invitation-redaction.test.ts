import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createHttpLogger } from "../middleware/logger.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";

describe("invitation bearer HTTP logs", () => {
  it.each([
    ["post", "/api/companies/team/invites", 403, "/api/companies/:companyId/invites"],
    ["post", "/API/INVITES/private-token/ACCEPT/?source=private-query", 403, "/api/invites/:token/accept"],
    ["post", "/api/companies/team/%69nvites", 404, "/api/companies/:companyId/invites"],
    ["patch", "/api/companies/team/invites//", 403, "/api/companies/:companyId/invites"],
    ["put", "/api/%69nvites/private-token/accept", 429, "/api/invites/:token/accept"],
    ["get", "/api/invites//private-token/unknown", 500, "/api/invites/:token"],
  ] as const)("omits Puqi invitation data when %s %s is rejected before routing with %i", async (method, path, status, label) => {
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    let output = "";
    const stream = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
    const app = express();
    app.use(express.json(), createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use((_req, res) => { res.status(status).end(); });
    const call = request(app)[method](path);
    if (method !== "get") call.send({ email: "private-recipient@example.invalid" });
    await call.expect(status);
    expect(output).not.toContain("private-");
    const record = JSON.parse(output.trim());
    expect(record.req).toEqual({ id: expect.anything(), method: method.toUpperCase(), url: label });
    expect(record.res).toEqual({ statusCode: status });
  });

  it.each([202, 400, 500].flatMap(status => ["Referer", "Referrer"].map(header => ({ status, header }))))("keeps bearer paths private in $status request records with $header", async ({ status, header }) => {
    const canary = "synthetic-invitation-bearer-canary";
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    const router = express.Router();
    router.post("/invites/:token/accept", (_req, res) => res.status(status).end());
    app.use("/api", router);
    const response = await request(app).post(`/api/invites/${canary}/accept`).set(header, `https://board.example/invite/${canary}?source=email`);
    expect(response.status).toBe(status);
    const output = chunks.join("");
    expect(output).not.toContain(canary);
    const record = JSON.parse(output.trim());
    expect(record.req.method).toBe("POST");
    expect(record.req.url).toBe("/api/invites/[REDACTED]/accept");
    expect(record.req.headers[header.toLowerCase()]).toBe("https://board.example/invite/[REDACTED]");
    expect(record.res.statusCode).toBe(status);
    expect(record.msg).toContain(`POST /invites/[REDACTED]/accept ${status}`);
  });
});
