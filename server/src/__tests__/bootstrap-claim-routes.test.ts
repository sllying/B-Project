import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { accessRoutes } from "../routes/access.js";
import { boardMutationGuard } from "../middleware/board-mutation-guard.js";
import { errorHandler } from "../middleware/index.js";

const claimFirstInstanceAdminMock = vi.hoisted(() => vi.fn());
const accessServiceMock = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canUser: vi.fn(),
  hasPermission: vi.fn(),
  ensureMembership: vi.fn(),
  setPrincipalGrants: vi.fn(),
}));

vi.mock("../first-admin-claim.js", () => ({
  claimFirstInstanceAdmin: claimFirstInstanceAdminMock,
}));

vi.mock("../services/index.js", () => ({
  accessService: () => accessServiceMock,
  agentService: () => ({
    getById: vi.fn(),
  }),
  boardAuthService: () => ({
    createCliAuthChallenge: vi.fn(),
    resolveBoardAccess: vi.fn(),
    assertCurrentBoardKey: vi.fn(),
    revokeBoardApiKey: vi.fn(),
  }),
  deduplicateAgentName: vi.fn(),
  logActivity: vi.fn(),
  notifyHireApproved: vi.fn(),
}));

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function createDb(invite?: Record<string, unknown>) {
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve(invite ? [invite] : [])),
      })),
    })),
  } as any;
}

function createApp(input: {
  actor?: Record<string, unknown>;
  deploymentMode?: "authenticated" | "local_trusted";
  deploymentExposure?: "private" | "public";
  signUpDisabled?: boolean;
  bindHost?: string;
  guardMutations?: boolean;
  db?: Record<string, unknown>;
}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = input.actor ?? {
      type: "board",
      source: "session",
      userId: "user-1",
    };
    next();
  });
  if (input.guardMutations) {
    app.use(boardMutationGuard());
  }
  app.use(
    "/api",
    accessRoutes(input.db as any ?? createDb(), {
      deploymentMode: input.deploymentMode ?? "authenticated",
      deploymentExposure: input.deploymentExposure ?? "private",
      signUpDisabled: input.signUpDisabled,
      bindHost: input.bindHost ?? "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use(errorHandler);
  return app;
}

describe("POST /bootstrap/claim", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.clearAllMocks();
    claimFirstInstanceAdminMock.mockResolvedValue({
      status: "claimed",
      userId: "user-1",
      value: null,
    });
  });

  it("claims first admin for an authenticated private browser session", async () => {
    const app = createApp({});

    const res = await request(app).post("/api/bootstrap/claim").send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ claimed: true, userId: "user-1" });
    expect(claimFirstInstanceAdminMock).toHaveBeenCalledWith(expect.anything(), { userId: "user-1" });
  });

  it("disables Puqi browser claims even with signup enabled and keeps isolated recovery", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_PRIVATE_CLAIM", "0");
    const app = createApp({ signUpDisabled: false });
    await request(app).post("/api/bootstrap/claim").send({}).expect(404);
    await request(app).get("/api/board-claim/link").expect(404);
    await request(app).post("/api/board-claim/link/claim").send({}).expect(404);
    vi.stubEnv("BPROJECT_PRIVATE_CLAIM", "1");
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("PAPERCLIP_BIND", "loopback");
    await request(createApp({ bindHost: "0.0.0.0" })).post("/api/bootstrap/claim").send({}).expect(404);
    expect(claimFirstInstanceAdminMock).not.toHaveBeenCalled();
    await request(createApp({})).post("/api/bootstrap/claim").send({}).expect(200);
  });

  it.each([
    [undefined, "127.0.0.1", "loopback", "127.0.0.1", "private", 404],
    ["0", "127.0.0.1", "loopback", "127.0.0.1", "private", 404],
    ["1", "0.0.0.0", "loopback", "127.0.0.1", "private", 404],
    ["1", "127.0.0.1", "lan", "127.0.0.1", "private", 404],
    ["1", "127.0.0.1", "loopback", "0.0.0.0", "private", 404],
    ["1", "127.0.0.1", "loopback", "127.0.0.1", "public", 404],
    ["1", "127.0.0.1", "loopback", "127.0.0.1", "private", 200],
  ] as const)("gates disabled-signup claims for %s, %s, %s, %s, %s", async (
    flag, host, bind, bindHost, deploymentExposure, status,
  ) => {
    vi.stubEnv("BPROJECT_PRIVATE_CLAIM", flag);
    vi.stubEnv("HOST", host);
    vi.stubEnv("PAPERCLIP_BIND", bind);
    const app = createApp({ signUpDisabled: true, bindHost, deploymentExposure });
    await request(app).post("/api/bootstrap/claim").send({}).expect(status);
    expect(claimFirstInstanceAdminMock).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it("is not exposed in authenticated public mode", async () => {
    const app = createApp({ deploymentExposure: "public" });

    const res = await request(app).post("/api/bootstrap/claim").send({});

    expect(res.status).toBe(404);
    expect(claimFirstInstanceAdminMock).not.toHaveBeenCalled();
  });

  it("is not exposed in local trusted mode", async () => {
    const app = createApp({ deploymentMode: "local_trusted" });

    const res = await request(app).post("/api/bootstrap/claim").send({});

    expect(res.status).toBe(404);
    expect(claimFirstInstanceAdminMock).not.toHaveBeenCalled();
  });

  it.each<[Record<string, unknown>, string]>([
    [{ type: "none", source: "none" }, "anonymous caller"],
    [{ type: "agent", source: "agent_key", agentId: "agent-1" }, "agent key"],
    [{ type: "board", source: "board_key", userId: "user-1" }, "board API key"],
    [{ type: "board", source: "local_implicit", userId: "local-board" }, "local implicit board"],
  ])("rejects %s before opening the first-admin transaction", async (actor) => {
    const app = createApp({ actor });

    const res = await request(app).post("/api/bootstrap/claim").send({});

    expect(res.status).toBe(401);
    expect(claimFirstInstanceAdminMock).not.toHaveBeenCalled();
  });

  it("returns conflict when first admin has already been claimed", async () => {
    claimFirstInstanceAdminMock.mockResolvedValueOnce({
      status: "already_claimed",
      existingUserId: "user-2",
      value: null,
    });
    const app = createApp({});

    const res = await request(app).post("/api/bootstrap/claim").send({});

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("already claimed");
  });

  it("stays behind the board mutation origin guard", async () => {
    const app = createApp({ guardMutations: true });

    const blocked = await request(app).post("/api/bootstrap/claim").send({});
    expect(blocked.status).toBe(403);
    expect(claimFirstInstanceAdminMock).not.toHaveBeenCalled();

    const allowed = await request(app)
      .post("/api/bootstrap/claim")
      .set("Host", "paperclip.local")
      .set("Origin", "http://paperclip.local")
      .send({});
    expect(allowed.status).toBe(200);
    expect(claimFirstInstanceAdminMock).toHaveBeenCalledTimes(1);
  });
});

describe("bootstrap invite first-admin acceptance", () => {
  afterEach(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function createBootstrapInvite() {
    return {
      id: "invite-1",
      companyId: null,
      inviteType: "bootstrap_ceo",
      allowedJoinTypes: "human",
      tokenHash: hashToken("pcp_invite_test"),
      defaultsPayload: {},
      expiresAt: new Date(Date.now() + 60_000),
      invitedByUserId: null,
      revokedAt: null,
      acceptedAt: null,
      createdAt: new Date("2026-03-07T00:00:00.000Z"),
      updatedAt: new Date("2026-03-07T00:00:00.000Z"),
    };
  }

  it("does not expose or redeem a bootstrap invite in Puqi", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.stubEnv("PUQI_WORKSPACE", "1");
    const app = createApp({ db: createDb(createBootstrapInvite()) });
    await request(app).get("/api/invites/pcp_invite_test").expect(404);
    await request(app).post("/api/invites/pcp_invite_test/accept").send({ requestType: "human" }).expect(404);
    expect(claimFirstInstanceAdminMock).not.toHaveBeenCalled();
  });

  it("uses the shared first-admin helper for bootstrap invite acceptance", async () => {
    const invite = createBootstrapInvite();
    claimFirstInstanceAdminMock.mockResolvedValueOnce({
      status: "claimed",
      userId: "user-1",
      value: { ...invite, acceptedAt: new Date("2026-03-07T00:01:00.000Z") },
    });
    const app = createApp({ db: createDb(invite) });

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      inviteId: "invite-1",
      inviteType: "bootstrap_ceo",
      bootstrapAccepted: true,
      userId: "user-1",
    });
    expect(claimFirstInstanceAdminMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "user-1", onClaim: expect.any(Function) }),
    );
  });

  it("conflicts cleanly when browser claim already won before invite acceptance", async () => {
    claimFirstInstanceAdminMock.mockResolvedValueOnce({
      status: "already_claimed",
      existingUserId: "user-2",
      value: null,
    });
    const app = createApp({ db: createDb(createBootstrapInvite()) });

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("already claimed");
  });
});
