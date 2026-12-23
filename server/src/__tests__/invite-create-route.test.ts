import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logActivityMock = vi.fn();
const canUserMock = vi.fn();
const getMembershipMock = vi.fn();
const insertMock = vi.fn();
const failureMock = vi.fn();

function registerModuleMocks() {
  vi.doMock("../services/agent-lifecycle.js", () => ({
    createAgentLifecycle: () => ({}),
    AgentLifecycleConflict: class extends Error {},
  }));
  vi.doMock("../services/index.js", () => ({
    accessService: () => ({
      isInstanceAdmin: vi.fn(),
      canUser: (...args: unknown[]) => canUserMock(...args),
      getMembership: getMembershipMock,
      hasPermission: vi.fn().mockResolvedValue(true),
    }),
    agentService: () => ({
      getById: vi.fn().mockResolvedValue({ companyId: "company-1", role: "ceo" }),
    }),
    boardAuthService: () => ({
      createChallenge: vi.fn(),
      resolveBoardAccess: vi.fn(),
      assertCurrentBoardKey: vi.fn(),
      revokeBoardApiKey: vi.fn(),
    }),
    deduplicateAgentName: vi.fn(),
    logActivity: (...args: unknown[]) => logActivityMock(...args),
    notifyHireApproved: vi.fn(),
  }));
}

function createDbStub() {
  const createdInvite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "human",
    tokenHash: "hash",
    defaultsPayload: { humanRole: "viewer" },
    expiresAt: new Date("2027-03-10T00:00:00.000Z"),
    invitedByUserId: null,
    revokedAt: null,
    acceptedAt: null,
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:00:00.000Z"),
  };

  return {
    insert() {
      return {
        values(values: Record<string, unknown>) {
          insertMock(values);
          return {
            returning() {
              return Promise.resolve([{ ...createdInvite, ...values }]);
            },
          };
        },
      };
    },
    select(_shape?: unknown) {
      return {
        from() {
          const query = {
            leftJoin() {
              return query;
            },
            where() {
              return Promise.resolve([{
                name: "Acme Robotics",
                logoAssetId: "logo-1",
              }]);
            },
          };
          return query;
        },
      };
    },
  };
}

async function createApp(
  source: "local_implicit" | "session" = "local_implicit",
  deploymentMode: "authenticated" | "local_trusted" = "local_trusted",
  actorOverrides: Record<string, unknown> = {},
) {
  const [{ accessRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/access.js"),
    import("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      source,
      userId: source === "session" ? "inviter-1" : null,
      sessionId: source === "session" ? "session-1" : null,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "operator", status: "active" }],
      ...actorOverrides,
    };
    next();
  });
  app.use(
    "/api",
    accessRoutes(createDbStub() as any, {
      deploymentMode,
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use((err: Error, req: express.Request, _res: express.Response, next: express.NextFunction) => {
    failureMock(err.message, req.body);
    next(err);
  });
  app.use(errorHandler);
  return app;
}

describe("POST /companies/:companyId/invites", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../services/index.js");
    vi.doUnmock("../routes/access.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    logActivityMock.mockReset();
    canUserMock.mockReset();
    getMembershipMock.mockResolvedValue({ status: "active", membershipRole: "admin" });
    insertMock.mockReset();
    canUserMock.mockImplementation(async (_companyId, _userId, permissionKey) => permissionKey === "users:invite");
  });

  it("returns an absolute invite URL using the request base URL", async () => {
    const app = await createApp();

    const res = await request(app)
      .post("/api/companies/company-1/invites")
      .set("host", "paperclip.example")
      .set("x-forwarded-proto", "https")
      .send({
        allowedJoinTypes: "human",
        humanRole: "viewer",
      });

    expect(res.status).toBe(201);
    expect(res.body.companyName).toBe("Acme Robotics");
    expect(res.body.invitePath).toMatch(/^\/invite\/pcp_invite_/);
    expect(res.body.inviteUrl).toMatch(/^https:\/\/paperclip\.example\/invite\/pcp_invite_/);
  });

  it.each(["owner", "admin"])("binds Puqi links from an active %s to a private normalized email", async (membershipRole) => {
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    getMembershipMock.mockResolvedValue({ status: "active", membershipRole });
    const app = await createApp("session", "authenticated");
    for (const humanRole of ["operator", "viewer"]) {
      const res = await request(app).post("/api/companies/company-1/invites")
        .send({ allowedJoinTypes: "human", email: "  Recipient@Example.com ", humanRole }).expect(201);
      expect(insertMock.mock.lastCall?.[0]).toMatchObject({
        companyId: "company-1", invitedByUserId: "inviter-1", allowedJoinTypes: "human",
        defaultsPayload: { human: { role: humanRole }, puqiRecipientSecret: "recipient@example.com" },
      });
      expect(res.body.invitePath).toBe(`/invite/${res.body.token}`);
      expect(JSON.stringify([res.body, logActivityMock.mock.calls]).toLowerCase()).not.toContain("recipient@example.com");
    }
    expect(insertMock.mock.calls[0]?.[0].tokenHash).not.toBe(insertMock.mock.calls[1]?.[0].tokenHash);
    expect(getMembershipMock).toHaveBeenCalledWith("company-1", "user", "inviter-1");
    expect(canUserMock).toHaveBeenCalledWith("company-1", "inviter-1", "users:invite");
  });

  it("checks current Puqi membership for human, agent and OpenClaw invites despite a cached owner role", async () => {
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    const app = await createApp("session", "authenticated", {
      memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
    });
    for (const membership of [
      { status: "active", membershipRole: "operator" },
      { status: "active", membershipRole: "viewer" },
      { status: "suspended", membershipRole: "owner" },
      null,
    ]) {
      getMembershipMock.mockResolvedValue(membership);
      await request(app).post("/api/companies/company-1/invites")
        .send({ allowedJoinTypes: "human", email: "recipient@example.com", humanRole: "viewer" }).expect(403);
      await request(app).post("/api/companies/company-1/invites").send({ allowedJoinTypes: "agent" }).expect(403);
      await request(app).post("/api/companies/company-1/openclaw/invite-prompt").send({}).expect(403);
    }
    expect(insertMock).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
  });

  it("requires a personal Puqi session even with invite permission or CEO agent access", async () => {
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    for (const changes of [
      { source: "board_key", keyId: "key-1" }, { sessionId: null }, { onBehalfOfUserId: "another-user" },
      { type: "agent", source: "agent_key", agentId: "agent-1", companyId: "company-1", userId: null },
    ]) {
      const app = await createApp("session", "authenticated", changes);
      await request(app).post("/api/companies/company-1/invites")
        .send({ allowedJoinTypes: "human", email: "recipient@example.com", humanRole: "viewer" }).expect(403);
      await request(app).post("/api/companies/company-1/openclaw/invite-prompt").send({}).expect(403);
    }
    expect(insertMock).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
  });

  it("rejects missing targets, mixed joins, custom grants and elevated roles even for privileged inviters", async () => {
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    canUserMock.mockResolvedValue(true);
    const app = await createApp("session", "authenticated");
    const input = { allowedJoinTypes: "human", humanRole: "viewer", email: "recipient@example.com" };
    for (const override of [
      { allowedJoinTypes: undefined }, { allowedJoinTypes: "both" }, { humanRole: undefined },
      { humanRole: "admin" }, { humanRole: "owner" }, { email: undefined }, { email: "invalid" },
      { defaultsPayload: { human: { role: "owner" } } }, { grants: [{ permissionKey: "users:manage_permissions" }] },
    ]) {
      await request(app).post("/api/companies/company-1/invites").send({ ...input, ...override }).expect(400);
    }
    await request(app).post("/api/companies/company-2/invites").send(input).expect(403);
    canUserMock.mockResolvedValue(false);
    await request(app).post("/api/companies/company-1/invites").send(input).expect(403);
    expect(insertMock).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
    expect(JSON.stringify(failureMock.mock.calls)).not.toContain(input.email);
    canUserMock.mockResolvedValue(true);
    insertMock.mockImplementationOnce(() => { throw new Error(`query parameters: ${input.email}`); });
    const failure = await request(app).post("/api/companies/company-1/invites").send(input).expect(500);
    expect(JSON.stringify([failure.body, failureMock.mock.calls])).not.toContain(input.email);
  });

  it.each(["operator", "viewer"])("allows Operators to invite %s members", async (humanRole) => {
    const res = await request(await createApp("session"))
      .post("/api/companies/company-1/invites")
      .send({ allowedJoinTypes: "human", humanRole });

    expect(res.status).toBe(201);
    expect(insertMock).toHaveBeenCalledOnce();
    expect(getMembershipMock).not.toHaveBeenCalled();
  });

  it("allows the default Operator role for mixed human and agent invitations", async () => {
    const res = await request(await createApp("session"))
      .post("/api/companies/company-1/invites")
      .send({ allowedJoinTypes: "both" });

    expect(res.status).toBe(201);
    expect(canUserMock).not.toHaveBeenCalledWith("company-1", "inviter-1", "joins:approve");
    expect(canUserMock).not.toHaveBeenCalledWith("company-1", "inviter-1", "users:manage_permissions");
  });

  it("does not require human membership permissions for agent-only invitations", async () => {
    const res = await request(await createApp("session"))
      .post("/api/companies/company-1/invites")
      .send({ allowedJoinTypes: "agent", humanRole: "owner" });

    expect(res.status).toBe(201);
    expect(canUserMock).not.toHaveBeenCalledWith("company-1", "inviter-1", "joins:approve");
    expect(canUserMock).not.toHaveBeenCalledWith("company-1", "inviter-1", "users:manage_permissions");
  });

  it.each(["admin", "owner"])("prevents Operators from inviting %s members", async (humanRole) => {
    const res = await request(await createApp("session"))
      .post("/api/companies/company-1/invites")
      .send({ allowedJoinTypes: "human", humanRole });

    expect(res.status).toBe(403);
    expect(insertMock).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
  });

  it("requires member-permission management to invite Owners even when join approval is allowed", async () => {
    canUserMock.mockImplementation(async (_companyId, _userId, permissionKey) =>
      permissionKey === "users:invite" || permissionKey === "joins:approve",
    );
    const res = await request(await createApp("session"))
      .post("/api/companies/company-1/invites")
      .send({ allowedJoinTypes: "human", humanRole: "owner" });

    expect(res.status).toBe(403);
    expect(canUserMock).toHaveBeenCalledWith("company-1", "inviter-1", "users:manage_permissions");
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("allows Owner invitations when both membership permissions are granted", async () => {
    canUserMock.mockResolvedValue(true);
    const res = await request(await createApp("session"))
      .post("/api/companies/company-1/invites")
      .send({ allowedJoinTypes: "human", humanRole: "owner" });

    expect(res.status).toBe(201);
    expect(canUserMock).toHaveBeenCalledWith("company-1", "inviter-1", "joins:approve");
    expect(canUserMock).toHaveBeenCalledWith("company-1", "inviter-1", "users:manage_permissions");
  });
});
