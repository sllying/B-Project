import type { Request, Response } from "express";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AuthSession, CurrentUserProfile } from "@paperclipai/shared";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { HttpError } from "../errors.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { isSecretSensitiveHttpRequest } from "../middleware/http-log-policy.js";
import { httpLogger } from "../middleware/logger.js";
import { authRoutes } from "../routes/auth.js";
import { captureException } from "../sentry.js";
import { getTelemetryClient } from "../telemetry.js";

vi.mock("pino-http", () => ({ pinoHttp: (options: unknown) => options }));
vi.mock("../sentry.js", () => ({ captureException: vi.fn() }));
vi.mock("../telemetry.js", () => ({ getTelemetryClient: vi.fn() }));
vi.mock("../services/board-bootstrap.js", () => ({ loadBoardBootstrap: async () => undefined }));
vi.mock("../services/cloud-trial-inference.js", () => ({
  getDefaultCloudTrialInferenceController: () => ({ resolveOnboardingConfig: async () => null }),
}));

const userId = "member";
const sessionPath = "/api/auth/get-session";
const profilePath = "/api/auth/profile";
const host = "board.example.test";
const trustedOrigin = "https://" + host;
const signedIn = (id: string): BetterAuthSessionResult => ({ user: { id: userId }, session: { id, userId } });

// Use the registered handler and real Drizzle queries without a listener or database.
function fixture(failure?: "role" | "memberships" | "profile" | "ended" | "locked") {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    const operation = sql.includes('from "instance_user_roles"') ? "role"
      : sql.includes('from "company_memberships"') ? "memberships" : "profile";
    if (failure === "locked" && operation === "profile") {
      throw Object.assign(new Error("private lock detail"), { code: "55P03" });
    }
    if (failure === operation) throw new Error("private driver detail");
    if (operation !== "profile" || (failure === "ended" && sql.includes('from "session"'))) return { rows: [] };
    return { rows: [[userId, null, sql.startsWith("update") ? params[0] : null, null]] };
  }) as unknown as Db;

  async function authenticate(resolveSession: () => Promise<BetterAuthSessionResult | null>, path = sessionPath, method = "GET") {
    const req = { method, headers: {}, header: () => undefined, path, originalUrl: path } as unknown as Request;
    const next = vi.fn();
    await actorMiddleware(db, { deploymentMode: "authenticated", resolveSession })(req, {} as Response, next);
    expect(next).toHaveBeenCalledOnce();
    if (next.mock.calls[0]![0]) throw next.mock.calls[0]![0];
    return req.actor;
  }

  function read(actor: Request["actor"]) {
    return new Promise<AuthSession>((resolve, reject) => {
      const req = { actor, method: "GET", url: "/get-session", headers: {} } as Request;
      const res = { setHeader: vi.fn(), json: resolve } as unknown as Response;
      authRoutes(db)(req, res, reject);
    });
  }

  function patch(actor: Request["actor"], origin?: string, body: unknown = { name: "Changed" }) {
    return new Promise<CurrentUserProfile>((resolve, reject) => {
      const headers: Record<string, string | undefined> = { host, origin };
      const req = {
        actor, method: "PATCH", url: "/profile", headers, body, header: (key: string) => headers[key],
      } as unknown as Request;
      const res = {
        json: resolve,
        status: (status: number) => ({ json: (body: object) => reject({ status, ...body }) }),
      } as unknown as Response;
      authRoutes(db)(req, res, reject);
    });
  }
  return { queries, authenticate, read, patch };
}

describe("manual browser authentication", () => {
  beforeEach(() => { vi.stubEnv("BPROJECT_MANUAL_ONLY", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("binds the public id to one login, keeping raw ids server-side even before the first membership", async () => {
    const { queries, authenticate, read } = fixture();
    const actor = await authenticate(async () => signedIn("private-first"));
    expect(actor).toMatchObject({ sessionId: "private-first", companyIds: [], isInstanceAdmin: false });
    const first = await read(actor);
    expect(first.session.userId).toBe(userId);
    expect(first.session.id).not.toBe("paperclip:session:member");
    expect(JSON.stringify(first)).not.toContain("private-first");
    const refresh = await authenticate(async () => signedIn("private-first")).then(read);
    const relogin = await authenticate(async () => signedIn("private-next")).then(read);
    expect(refresh.session).toEqual(first.session);
    expect(relogin.session.id).not.toBe(first.session.id);
    const profile = queries.find(q => q.sql.includes('from "user"'))!;
    expect(profile.sql).toContain('"session"."user_id"');
    expect(profile.sql).toContain('"expires_at" > clock_timestamp()');
    expect(profile.params).toEqual([userId, "private-first", userId]);
    expect(profile.sql).not.toContain('"token"');
    expect(profile.sql).not.toContain("for share");
  });

  it("rejects absent, mismatched and no-longer-live sessions", async () => {
    const { authenticate, read } = fixture();
    await expect(read(await authenticate(async () => null))).rejects.toMatchObject({ status: 401 });
    const mismatch = { ...signedIn("private-first"), user: { id: "another" } };
    expect((await authenticate(async () => mismatch)).type).toBe("none");
    const actor = await authenticate(async () => signedIn("private-first"));
    await expect(read({ ...actor, sessionId: null })).rejects.toMatchObject({ status: 401 });
    await expect(fixture("ended").read(actor)).rejects.toMatchObject({ status: 401 });
  });

  it("checks the original login, owner and expiry in the profile update itself", async () => {
    const { authenticate, queries, patch } = fixture();
    const actor = await authenticate(async () => signedIn("private-first"), profilePath, "PATCH");
    const before = queries.length;
    await expect(patch(actor, trustedOrigin)).resolves.toEqual({ id: userId, name: "Changed", email: null, image: null });
    expect(queries).toHaveLength(before + 1);
    const update = queries[before]!;
    expect(update.sql).toContain('update "user"');
    expect(update.sql).toContain('exists (select "id" from "session"');
    expect(update.sql).toContain('"session"."id" =');
    expect(update.sql).toContain('"session"."user_id" =');
    expect(update.sql).toContain('"expires_at" > clock_timestamp()');
    expect(update.sql).toContain("for share nowait");
    expect(update.params.slice(-3)).toEqual([userId, "private-first", userId]);
    expect(update.sql).not.toContain('"token"');
  });

  it("refuses a missing login or one revoked or expired after authentication", async () => {
    const { authenticate, queries, patch } = fixture("ended");
    const actor = await authenticate(async () => signedIn("private-first"), profilePath, "PATCH");
    const before = queries.length;
    await expect(patch({ ...actor, sessionId: null }, trustedOrigin)).rejects.toMatchObject({ status: 401 });
    expect(queries).toHaveLength(before);
    await expect(patch(actor, trustedOrigin)).rejects.toMatchObject({ status: 401 });
    expect(queries).toHaveLength(before + 1);
  });

  it.each(["profile", "locked"] as const)("reports an uncertain %s update without driver details or a replay", async failure => {
    const { authenticate, queries, patch } = fixture(failure);
    const actor = await authenticate(async () => signedIn("private-first"), profilePath, "PATCH");
    const before = queries.length;
    await expect(patch(actor, trustedOrigin)).rejects.toMatchObject({
      status: 503,
      message: expect.not.stringMatching(/private|Changed|重试|重发|retry/i),
    });
    expect(queries).toHaveLength(before + 1);
  });

  it("authenticates before profile validation and checks the browser origin before writing", async () => {
    const { authenticate, queries, patch } = fixture();
    const anonymous = await authenticate(async () => null, profilePath, "PATCH");
    const actor = await authenticate(async () => signedIn("private-first"), profilePath, "PATCH");
    const before = queries.length;
    const invalid = { name: "private-name", image: "private-invalid-avatar" };
    await expect(patch(anonymous, undefined, invalid)).rejects.toMatchObject({ status: 401 });
    await expect(patch({ ...actor, sessionId: null }, trustedOrigin, invalid)).rejects.toMatchObject({ status: 401 });
    await expect(patch(actor)).rejects.toMatchObject({ status: 403 });
    await expect(patch(actor, "https://other.invalid")).rejects.toMatchObject({ status: 403 });
    await expect(patch(actor, "https://other.invalid", invalid)).rejects.toMatchObject({ status: 403 });
    await expect(patch(actor, trustedOrigin, invalid)).rejects.toMatchObject({ name: "ZodError" });
    expect(queries).toHaveLength(before);
  });

  it.each(["role", "memberships", "profile"] as const)("returns a clean retryable error on %s failure", async failure => {
    const { authenticate, read } = fixture(failure);
    const result = authenticate(async () => signedIn("private-first")).then(read);
    await expect(result).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining("private") });
  });

  it.each([
    { source: { statusCode: 401 }, status: 401 },
    { source: { status: "FORBIDDEN" }, status: 403 },
    { source: { statusCode: 500 }, status: 503 },
    { source: {}, status: 503 },
  ])("returns $status for $source on session reads, profile writes and receipt paths", async ({ source, status }) => {
    const { authenticate, queries } = fixture();
    const fail = async () => { throw Object.assign(new Error("private detail"), source); };
    await expect(authenticate(fail)).rejects.toMatchObject({ status, message: expect.not.stringContaining("private") });
    await expect(authenticate(fail, profilePath, "PATCH")).rejects.toMatchObject({
      status, message: expect.not.stringContaining("private"),
    });
    for (const family of ["assistant-handoffs", "devices", "coordination/channels/slack"]) {
      const path = `/api/companies/c/${family}/receipt`;
      const failure = await authenticate(fail, path, "POST").catch(error => error);
      expect(failure.status).toBe(status);
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), set: vi.fn() };
      errorHandler(failure, { originalUrl: path, method: "POST" } as Request, res as unknown as Response, vi.fn());
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.json).toHaveBeenCalledWith({ error: expect.not.stringContaining("private") });
    }
    expect(queries).toHaveLength(0);
  });

  it("keeps independent login, health, claim and static handlers reachable without granting an actor", async () => {
    const { authenticate } = fixture();
    for (const path of ["/api/auth/sign-in/email", "/api/auth/sign-out", "/api/bootstrap/claim", "/api/chat-webhooks/a/slack"]) {
      expect((await authenticate(async () => { throw new Error(); }, path, "POST")).type).toBe("none");
    }
    for (const path of ["/api/health", "/api/board-claim/preview", "/auth"]) {
      expect((await fixture("memberships").authenticate(async () => signedIn("private-first"), path)).type).toBe("none");
    }
    expect((await authenticate(async () => signedIn("private-first"), "/api/bootstrap/claim", "POST")).source).toBe("session");
  });

  it("preserves other sources and the non-manual session protocol", async () => {
    const { read, authenticate, patch, queries } = fixture();
    for (const source of ["cloud_tenant", "board_key", "local_implicit"] as const) {
      expect((await read({ type: "board", userId, source })).session.id).toBe(`paperclip:${source}:${userId}`);
      await expect(patch({ type: "board", userId, source })).resolves.toMatchObject({ id: userId });
    }
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    await expect(patch({ type: "none", source: "none" }, undefined, {})).rejects.toMatchObject({ name: "ZodError" });
    const original = await authenticate(async () => signedIn("private-first")).then(read);
    expect(original.session.id).toBe("paperclip:session:member");
    await expect(patch({ type: "board", userId, source: "session" })).resolves.toMatchObject({ id: userId });
    expect(queries.some(q => q.sql.includes('from "session"'))).toBe(false);
  });
});

describe("manual profile diagnostics", () => {
  beforeEach(() => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.clearAllMocks();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ["PATCH", "/API/Auth/Profile/?q=private-query", profilePath],
    ["GET", profilePath, profilePath],
    ["GET", "https://board.example.test/api/AUTH/get-session/?q=private-query", sessionPath],
    ["HEAD", sessionPath, sessionPath],
  ])("omits all profile data before actor resolution and on failure for %s %s", (method, originalUrl, canonical) => {
    // Pino serializes the request at entry and res.err separately at completion.
    const log = httpLogger as unknown as {
      serializers: { req(req: unknown): unknown; res(res: unknown): unknown };
      customProps(req: Request, res: Response): unknown;
      customErrorMessage(req: Request, res: Response, err: Error): string;
      customErrorObject(req: Request, res: Response, err: Error, value: unknown): unknown;
    };
    const req = {
      id: 1, method, originalUrl, url: "/profile?private-relative", headers: { extra: "private-header" },
      body: { name: "private-name", image: "private-image" }, rawBody: Buffer.from("private-body"),
      params: { id: "private-param" }, query: { q: "private-query" },
    } as unknown as Request;
    const err = Object.assign(new Error("private-error"), { detail: "private-sql" });
    const res = {
      statusCode: 503, writableFinished: true, err,
      __errorContext: { error: err, reqBody: req.body, reqParams: req.params },
    } as unknown as Response;
    expect(log.serializers.req({ ...req, url: originalUrl })).toEqual({ id: 1, method, url: canonical });
    expect(log.serializers.res({ statusCode: 503, raw: { req }, headers: { extra: "private-echo" } }))
      .toEqual({ statusCode: 503 });
    for (const statusCode of [400, 401, 403, 413]) {
      expect(log.customProps(req, { statusCode } as Response)).toEqual({});
    }
    expect(log.customProps(req, res)).toEqual({});
    expect(log.customErrorMessage(req, res, err)).toBe(`${method} ${canonical} 503 — request failed`);
    expect(JSON.stringify(log.customErrorObject(req, res, err, { err }))).not.toContain("private-");

    const early = { status: vi.fn().mockReturnThis(), json: vi.fn(), set: vi.fn() };
    errorHandler(new HttpError(503, "private-auth", req.body), req, early as unknown as Response, vi.fn());
    expect(early.status).toHaveBeenCalledWith(503);
    expect(early.json).toHaveBeenCalledWith({ error: "暂时无法核对会话，请稍后重试" });
    expect(early).not.toHaveProperty("err");
    expect(early).not.toHaveProperty("__errorContext");
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
  });

  it("keeps parser, validation, authentication and driver errors out of context and crash reporting", async () => {
    const { authenticate, patch } = fixture("profile");
    const actor = await authenticate(async () => signedIn("private-first"), profilePath, "PATCH");
    const invalid = await patch(actor, trustedOrigin, { name: "private-name", image: "private-image" }).catch(e => e);
    const write = await patch(actor, trustedOrigin).catch(e => e);
    const cases = [
      [Object.assign(new SyntaxError("private-json"), { status: 400, type: "entity.parse.failed" }), 400],
      [Object.assign(new Error("private-size"), { status: 413, type: "entity.too.large" }), 413],
      [invalid, 400],
      [new HttpError(401, "private-auth"), 401],
      [new HttpError(403, "private-denial"), 403],
      [write, 503],
      [new Error("private-query"), 500],
    ] as const;
    for (const [failure, status] of cases) {
      const req = {
        method: "PATCH", originalUrl: "/API/auth/PROFILE/?q=private-query", body: { name: "private-name" },
        ...(failure === write || failure === invalid ? { actor } : {}),
      } as Request;
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), set: vi.fn() };
      errorHandler(failure, req, res as unknown as Response, vi.fn());
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res).not.toHaveProperty("err");
      expect(res).not.toHaveProperty("__errorContext");
      expect(JSON.stringify(res.json.mock.calls)).not.toMatch(/private-|Changed|select |update /i);
      if (failure === write) expect(res.json).toHaveBeenCalledWith({ error: write.message });
    }
    expect(captureException).not.toHaveBeenCalled();
    expect(getTelemetryClient).not.toHaveBeenCalled();
  });

  it("keeps Better Auth, adjacent URLs and ordinary mode on their existing policy", () => {
    expect(isSecretSensitiveHttpRequest("PATCH", profilePath)).toBe(true);
    expect(isSecretSensitiveHttpRequest("GET", sessionPath)).toBe(true);
    expect(isSecretSensitiveHttpRequest("POST", sessionPath)).toBe(false);
    expect(isSecretSensitiveHttpRequest("POST", "/api/auth/sign-in/email")).toBe(false);
    expect(isSecretSensitiveHttpRequest("PATCH", profilePath + "-extra")).toBe(false);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    expect(isSecretSensitiveHttpRequest("PATCH", profilePath)).toBe(false);
  });
});
