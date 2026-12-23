import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const accessServiceMock = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canUser: vi.fn(),
  getMembership: vi.fn(),
  hasPermission: vi.fn(),
  ensureMembership: vi.fn(),
  setPrincipalGrants: vi.fn(),
}));
const logActivityMock = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => accessServiceMock,
  agentService: () => ({
    getById: vi.fn(),
  }),
  boardAuthService: () => ({
    createChallenge: vi.fn(),
    resolveBoardAccess: vi.fn(),
    assertCurrentBoardKey: vi.fn(),
    revokeBoardApiKey: vi.fn(),
  }),
  deduplicateAgentName: vi.fn(),
  logActivity: logActivityMock,
  notifyHireApproved: vi.fn(),
}));

type QueryHooks = {
  onSet?: (value: unknown) => void;
  onValues?: (value: unknown) => void;
};

function createQuery(rows: unknown[], hooks: QueryHooks = {}) {
  const query = {
    from: vi.fn(() => query),
    innerJoin: vi.fn(() => query),
    leftJoin: vi.fn(() => query),
    limit: vi.fn(() => query),
    offset: vi.fn(() => query),
    where: vi.fn(() => query),
    for: vi.fn(() => query),
    orderBy: vi.fn(() => query),
    set: vi.fn((value: unknown) => {
      hooks.onSet?.(value);
      return query;
    }),
    values: vi.fn((value: unknown) => {
      hooks.onValues?.(value);
      return query;
    }),
    returning: vi.fn(() => query),
    then(resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
      return Promise.resolve(rows).then(resolve, reject);
    },
  };
  return query;
}

function createDbStub() {
  const updateMock = vi.fn();
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "human",
    tokenHash: "hash",
    defaultsPayload: { humanRole: "viewer" },
    expiresAt: new Date("2027-03-10T00:00:00.000Z"),
    invitedByUserId: "user-1",
    revokedAt: null,
    acceptedAt: null,
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:00:00.000Z"),
  };

  const db = {
    select() {
      return {
        from() {
          return {
            where() {
              return Promise.resolve([invite]);
            },
          };
        },
      };
    },
    update(...args: unknown[]) {
      updateMock(...args);
      return {
        set() {
          return {
            where() {
              return {
                returning() {
                  return Promise.resolve([]);
                },
              };
            },
          };
        },
      };
    },
  };

  return { db, updateMock };
}

function createAgentInviteDbStub() {
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "agent",
    tokenHash: "hash",
    defaultsPayload: null,
    expiresAt: new Date("2027-03-10T00:00:00.000Z"),
    invitedByUserId: "user-1",
    revokedAt: null,
    acceptedAt: null,
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:00:00.000Z"),
  };
  const insert = vi.fn();
  const update = vi.fn();
  const db = {
    select() {
      return createQuery([invite]);
    },
    insert,
    update,
  };
  return { db, insert, update };
}

function createApp(db: Record<string, unknown>) {
  return createAppWithActor(db, {
    type: "board",
    source: "session",
    userId: "user-1",
    sessionId: "session-1",
    companyIds: ["company-1"],
    memberships: [
      {
        companyId: "company-1",
        membershipRole: "owner",
        status: "active",
      },
    ],
  });
}

function createAppWithActor(db: Record<string, unknown>, actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use(
    "/api",
    accessRoutes(db as any, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use(errorHandler);
  return app;
}

function createDirectHumanInviteDbStub(
  defaultsPayload: Record<string, unknown>,
  race?: "consume" | "reuse" | "approve",
) {
  const insertedValues: unknown[] = [];
  const updateValues: unknown[] = [];
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "human",
    tokenHash: "hash",
    defaultsPayload,
    expiresAt: new Date(Date.now() + 60_000),
    invitedByUserId: "inviter-user",
    revokedAt: null,
    acceptedAt: null,
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:00:00.000Z"),
  };
  const createdJoinRequest = {
    id: "join-1",
    inviteId: "invite-1",
    companyId: "company-1",
    requestType: "human",
    status: "pending_approval",
    requestIp: "::ffff:127.0.0.1",
    requestingUserId: "invitee-user",
    requestEmailSnapshot: "invitee@example.com",
    agentName: null,
    adapterType: null,
    capabilities: null,
    agentDefaultsPayload: null,
    claimSecretHash: null,
    claimSecretExpiresAt: null,
    claimSecretConsumedAt: null,
    createdAgentId: null,
    approvedByUserId: null,
    approvedAt: null,
    rejectedByUserId: null,
    rejectedAt: null,
    createdAt: new Date("2026-03-07T00:01:00.000Z"),
    updatedAt: new Date("2026-03-07T00:01:00.000Z"),
  };
  const approvedJoinRequest = {
    ...createdJoinRequest,
    status: "approved",
    approvedByUserId: "inviter-user",
    approvedAt: new Date("2026-03-07T00:02:00.000Z"),
    updatedAt: new Date("2026-03-07T00:02:00.000Z"),
  };
  const selectResponses: unknown[][] = [
    [invite],
    [{ email: "invitee@example.com" }],
    race === "reuse" ? [createdJoinRequest] : [],
  ];
  const updateResponses = [
    race === "consume" || race === "reuse" ? [] : [{ id: invite.id }],
    race === "approve" ? [] : [approvedJoinRequest],
  ];
  const insertResponses = [[createdJoinRequest]];

  const db = {
    select() {
      return createQuery(selectResponses.shift() ?? []);
    },
    update() {
      return createQuery(updateResponses.shift() ?? [], {
        onSet: (value) => updateValues.push(value),
      });
    },
    insert() {
      return createQuery(insertResponses.shift() ?? [], {
        onValues: (value) => insertedValues.push(value),
      });
    },
    transaction(callback: (tx: unknown) => unknown) {
      return callback(db);
    },
  };

  return { db, invite, createdJoinRequest, selectResponses, insertedValues, updateValues };
}

function createAcceptedHumanInviteReplayDbStub(status: string) {
  const invite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "human",
    tokenHash: "hash",
    defaultsPayload: { human: { role: "operator" } },
    expiresAt: new Date("2027-03-10T00:00:00.000Z"),
    invitedByUserId: "inviter-user",
    revokedAt: null,
    acceptedAt: new Date("2026-03-07T00:05:00.000Z"),
    createdAt: new Date("2026-03-07T00:00:00.000Z"),
    updatedAt: new Date("2026-03-07T00:05:00.000Z"),
  };
  const joinRequest = {
    id: "join-1",
    inviteId: "invite-1",
    companyId: "company-1",
    requestType: "human",
    status,
    requestIp: "::ffff:127.0.0.1",
    requestingUserId: "invitee-user",
    requestEmailSnapshot: "invitee@example.com",
    agentName: null,
    adapterType: null,
    capabilities: null,
    agentDefaultsPayload: null,
    claimSecretHash: null,
    claimSecretExpiresAt: null,
    claimSecretConsumedAt: null,
    createdAgentId: null,
    approvedByUserId: null,
    approvedAt: null,
    rejectedByUserId: null,
    rejectedAt: null,
    createdAt: new Date("2026-03-07T00:01:00.000Z"),
    updatedAt: new Date("2026-03-07T00:01:00.000Z"),
  };
  const selectResponses = [[invite], [joinRequest], [{ email: joinRequest.requestEmailSnapshot }]];
  return {
    select: () => createQuery(selectResponses.shift() ?? []),
    update: vi.fn(),
    insert: vi.fn(),
    transaction: vi.fn(),
  };
}

describe("Puqi human invitations", () => {
  const actor = {
    type: "board", source: "session", userId: "invitee-user", sessionId: "session-1",
    userEmail: "Invitee@EXAMPLE.com", companyIds: [], memberships: [],
  };
  const defaults = { puqiRecipientSecret: "invitee@example.com", human: { role: "viewer" } };
  const path = "/api/invites/pcp_invite_test/accept";
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PUQI_WORKSPACE", "1");
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    accessServiceMock.canUser.mockResolvedValue(true);
    accessServiceMock.getMembership.mockResolvedValue({ status: "active", membershipRole: "owner" });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("keeps the recipient out of preview, list, revoke and join request responses", async () => {
    const { invite, createdJoinRequest } = createDirectHumanInviteDbStub(defaults);
    const requester = { id: actor.userId, email: defaults.puqiRecipientSecret, name: "Member" };
    const reads: unknown[][] = [
      [invite], [], [], // preview, branding, inviter
      [invite], [], [], [], // list, inviter, join references, company
      [invite], // revoke
      [createdJoinRequest], [invite], [requester], // join requests
    ];
    const app = createApp({
      select: () => createQuery(reads.shift() ?? []),
      update: () => createQuery([{ ...invite, revokedAt: new Date() }]),
    });
    const summary = await request(app).get("/api/invites/pcp_invite_test").expect(200);
    const list = await request(app).get("/api/companies/company-1/invites").expect(200);
    const revoked = await request(app).post("/api/invites/invite-1/revoke").send({}).expect(200);
    const joins = await request(app).get("/api/companies/company-1/join-requests").expect(200);
    expect(summary.body.humanRole).toBe("viewer");
    expect(list.body.invites[0].humanRole).toBe("viewer");
    expect(joins.body[0]).toMatchObject({ requestEmailSnapshot: null, requesterUser: { email: null } });
    expect(JSON.stringify([summary.body, list.body, revoked.body, joins.body])).not.toContain(defaults.puqiRecipientSecret);
    expect(accessServiceMock.getMembership).toHaveBeenCalledWith("company-1", "user", "user-1");
  });

  it.each([
    ["owner", "active", true, true],
    ["admin", "active", true, true],
    ["operator", "active", true, false],
    ["viewer", "active", true, false],
    ["admin", "suspended", true, false],
    ["owner", "active", false, false],
  ] as const)("checks %s (%s, invite grant %s) for summary, listing and revocation", async (
    membershipRole, status, granted, allowed,
  ) => {
    const { invite } = createDirectHumanInviteDbStub(defaults);
    accessServiceMock.getMembership.mockResolvedValue({ membershipRole, status });
    accessServiceMock.canUser.mockImplementation(async (_companyId, _userId, key) => key !== "users:invite" || granted);
    const update = vi.fn(() => createQuery([{ ...invite, revokedAt: new Date() }]));
    const select = vi.fn(() => createQuery([]));
    const app = createApp({ select, update });
    const summary = await request(app).get("/api/companies/company-1/members").expect(200);
    expect(summary.body.access.canInviteUsers).toBe(allowed);
    await request(app).get("/api/companies/company-1/invites").expect(allowed ? 200 : 403);
    select.mockReturnValueOnce(createQuery([invite]));
    await request(app).post("/api/invites/invite-1/revoke").send({}).expect(allowed ? 200 : 403);
    expect(update).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(logActivityMock).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it.each(["owner", "admin"])("grants the bound viewer role after rechecking the login and %s issuer", async (membershipRole) => {
    const { db, invite, selectResponses, insertedValues } = createDirectHumanInviteDbStub(defaults);
    selectResponses.splice(0, 3, [invite], [], [{ email: actor.userEmail }], [{ status: "active", membershipRole }]);
    const res = await request(createAppWithActor(db, actor)).post(path)
      .send({ requestType: "human", humanRole: "owner", companyId: "company-2" }).expect(202);
    expect(res.body).toMatchObject({ status: "approved", companyId: "company-1", requestEmailSnapshot: null });
    expect(insertedValues).toMatchObject([{ requestingUserId: actor.userId, requestEmailSnapshot: defaults.puqiRecipientSecret }]);
    expect(accessServiceMock.canUser).toHaveBeenCalledWith("company-1", "inviter-user", "users:invite");
    expect(accessServiceMock.ensureMembership).toHaveBeenCalledWith("company-1", "user", actor.userId, "viewer", "active");
    expect(accessServiceMock.setPrincipalGrants).toHaveBeenCalledWith(
      "company-1", "user", actor.userId, [{ permissionKey: "commentary:view", scope: null }], "inviter-user",
    );
    expect(JSON.stringify([res.body, logActivityMock.mock.calls])).not.toContain(defaults.puqiRecipientSecret);
  });

  it.each([
    [{ source: "board_key" }, 401], [{ sessionId: undefined }, 401], [{ onBehalfOfUserId: "other" }, 401],
    [{ userEmail: "another@example.com" }, 403], [{ userEmail: null }, 403],
  ] as const)("ignores a self-reported email for %j", async (changes, status) => {
    const { db, updateValues } = createDirectHumanInviteDbStub(defaults);
    const app = createAppWithActor(db, { ...actor, ...changes });
    const res = await request(app).post(path).send({ requestType: "human", email: defaults.puqiRecipientSecret });
    expect(res.status).toBe(status);
    expect(JSON.stringify(res.body)).not.toContain(defaults.puqiRecipientSecret);
    expect(updateValues).toHaveLength(0);
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
  });

  it("refuses stale sessions, changed account emails and unrelated pending requests before consumption", async () => {
    for (const reason of ["expired", "changed", "pending"]) {
      const { db, selectResponses, invite, createdJoinRequest, updateValues } = createDirectHumanInviteDbStub(defaults);
      selectResponses.splice(0, 3, [invite],
        reason === "pending" ? [{ ...createdJoinRequest, inviteId: "older-invite" }] : [],
        reason === "expired" ? [] : [{ email: "changed@example.com" }]);
      await request(createAppWithActor(db, actor)).post(path).send({ requestType: "human" })
        .expect(reason === "pending" ? 409 : reason === "expired" ? 401 : 403);
      expect(updateValues).toHaveLength(0);
    }
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
  });

  it("rejects unbound, mixed, elevated, revoked, expired and consumed links", async () => {
    for (const changes of [
      { defaultsPayload: { human: { role: "operator" } } }, { allowedJoinTypes: "both" }, { companyId: null },
      { defaultsPayload: { ...defaults, human: { role: "owner" } } },
      { defaultsPayload: { ...defaults, human: { role: "viewer", grants: [{ permissionKey: "users:invite" }] } } },
      { revokedAt: new Date() }, { expiresAt: new Date(0) }, { acceptedAt: new Date() },
    ]) {
      const { db, invite, updateValues } = createDirectHumanInviteDbStub(defaults);
      Object.assign(invite, changes);
      await request(createAppWithActor(db, actor)).post(path).send({ requestType: "human" }).expect(404);
      expect(updateValues).toHaveLength(0);
    }
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
  });

  it.each([
    ["operator", "active", true],
    ["viewer", "active", true],
    ["owner", "archived", true],
    [null, null, true],
    ["admin", "active", false],
  ] as const)("refuses a matching email after the issuer changes to %s (%s, grant %s)", async (membershipRole, status, granted) => {
    const { db, invite, selectResponses } = createDirectHumanInviteDbStub(defaults);
    const issuer = membershipRole ? [{ membershipRole, status }] : [];
    selectResponses.splice(0, 3, [invite], [], [{ email: actor.userEmail }], issuer);
    accessServiceMock.canUser.mockResolvedValue(granted);
    await request(createAppWithActor(db, actor)).post(path).send({ requestType: "human" }).expect(403);
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
    expect(accessServiceMock.setPrincipalGrants).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
  });

  it("does not grant a legacy human request through the separate approval endpoint", async () => {
    const { db, invite, selectResponses, createdJoinRequest, updateValues } = createDirectHumanInviteDbStub({ human: { role: "owner" } });
    selectResponses.splice(0, 3, [createdJoinRequest], [invite]);
    await request(createApp(db)).post("/api/companies/company-1/join-requests/join-1/approve").send({}).expect(404);
    expect(updateValues).toHaveLength(0);
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
  });
});

describe("POST /invites/:token/accept", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not consume a human invite when the signed-in user is already a company member", async () => {
    const { db, updateMock } = createDbStub();
    const app = createApp(db);

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("You already belong to this company");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("rejects Paperclip Runner before an agent invite creates a join request", async () => {
    const { db, insert, update } = createAgentInviteDbStub();
    const app = createApp(db);

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({
        requestType: "agent",
        agentName: "Native Agent",
        adapterType: "paperclip_runner",
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe(
      "Paperclip Runner is not available through agent invite onboarding.",
    );
    expect(insert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("leaves an owner invite pending without granting membership or permissions", async () => {
    const { db, insertedValues, updateValues } = createDirectHumanInviteDbStub({ human: { role: "owner" } });
    const app = createAppWithActor(db, {
      type: "board", source: "session", userId: "invitee-user", sessionId: "invitee-session",
      companyIds: [], memberships: [],
    });

    const res = await request(app).post("/api/invites/pcp_invite_test/accept").send({ requestType: "human" }).expect(202);

    expect(res.body).toMatchObject({ id: "join-1", status: "pending_approval", approvedByUserId: null, approvedAt: null });
    expect(insertedValues).toEqual([expect.objectContaining({
      inviteId: "invite-1", companyId: "company-1", requestingUserId: "invitee-user", status: "pending_approval",
    })]);
    expect(updateValues).toEqual([expect.objectContaining({ acceptedAt: expect.any(Date) })]);
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
    expect(accessServiceMock.setPrincipalGrants).not.toHaveBeenCalled();
    expect(logActivityMock).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), expect.objectContaining({ action: "join.requested", entityId: "join-1" }),
    );
  });

  it("grants company access immediately for an operator invite", async () => {
    const { db, insertedValues, updateValues } = createDirectHumanInviteDbStub({ human: { role: "operator" } });
    const app = createAppWithActor(db, {
      type: "board",
      source: "session",
      userId: "invitee-user",
      sessionId: "invitee-session",
      companyIds: [],
      memberships: [],
    });

    const res = await request(app)
      .post("/api/invites/pcp_invite_test/accept")
      .send({ requestType: "human" });

    expect(res.status).toBe(202);
    expect(res.body.status).toBe("approved");
    expect(insertedValues).toEqual([
      expect.objectContaining({
        inviteId: "invite-1",
        companyId: "company-1",
        requestType: "human",
        status: "pending_approval",
        requestingUserId: "invitee-user",
        requestEmailSnapshot: "invitee@example.com",
      }),
    ]);
    expect(updateValues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          acceptedAt: expect.any(Date),
        }),
        expect.objectContaining({
          status: "approved",
          approvedByUserId: "inviter-user",
          approvedAt: expect.any(Date),
        }),
      ]),
    );
    expect(accessServiceMock.ensureMembership).toHaveBeenCalledWith(
      "company-1",
      "user",
      "invitee-user",
      "operator",
      "active",
    );
    expect(accessServiceMock.setPrincipalGrants).toHaveBeenCalledExactlyOnceWith(
      "company-1",
      "user",
      "invitee-user",
      expect.arrayContaining([
        expect.objectContaining({ permissionKey: "users:invite" }),
        expect.objectContaining({ permissionKey: "tasks:assign" }),
      ]),
      "inviter-user",
    );
    expect(accessServiceMock.setPrincipalGrants.mock.lastCall?.[3]).not.toContainEqual(
      expect.objectContaining({ permissionKey: "users:manage_permissions" }),
    );
    expect(logActivityMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "join.approved",
        entityId: "join-1",
        details: expect.objectContaining({ source: "human_invite_accept" }),
      }),
    );
  });

  it("grants commentary when accepting a pre-upgrade operator invite without widening its saved scopes", async () => {
    const legacyGrants = [
      { permissionKey: "tasks:assign", scope: { projectId: "project-1" } },
      { permissionKey: "audit:view_agent_actions", scope: null },
    ];
    const { db } = createDirectHumanInviteDbStub({ human: { role: "operator", grants: legacyGrants } });
    const app = createAppWithActor(db, {
      type: "board", source: "session", userId: "invitee-user", companyIds: [], memberships: [],
    });
    const res = await request(app).post("/api/invites/pcp_invite_test/accept").send({ requestType: "human" }).expect(202);
    expect(res.body.status).toBe("approved");
    expect(accessServiceMock.ensureMembership).toHaveBeenCalledWith("company-1", "user", "invitee-user", "operator", "active");
    expect(accessServiceMock.setPrincipalGrants).toHaveBeenCalledWith(
      "company-1", "user", "invitee-user", [...legacyGrants, { permissionKey: "commentary:view", scope: null }], "inviter-user",
    );
  });

  it.each([
    ["pending_approval", "invitee-user", "pending", 202],
    ["pending_approval", "another-user", "pending", 409],
    ["approved", "invitee-user", "suspended", 409],
    ["approved", "invitee-user", "archived", 409],
    ["rejected", "invitee-user", "archived", 409],
  ] as const)("keeps consumed %s invitations read-only for %s (%s)", async (status, userId, memberStatus, expected) => {
    const db = createAcceptedHumanInviteReplayDbStub(status);
    const app = createAppWithActor(db, {
      type: "board", source: "session", userId, companyIds: [],
      memberships: [{ companyId: "company-1", status: memberStatus }],
    });
    const res = await request(app).post("/api/invites/pcp_invite_test/accept").send({ requestType: "human" });
    expect(res.status).toBe(expected);
    if (expected === 202) expect(res.body).toMatchObject({ id: "join-1", status: "pending_approval" });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
    expect(accessServiceMock.setPrincipalGrants).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
  });

  it.each(["consume", "reuse", "approve"] as const)("stops a concurrent human invite change at %s", async race => {
    const { db, insertedValues } = createDirectHumanInviteDbStub({ human: { role: "operator" } }, race);
    const app = createAppWithActor(db, {
      type: "board", source: "session", userId: "invitee-user", companyIds: [], memberships: [],
    });
    await request(app).post("/api/invites/pcp_invite_test/accept").send({ requestType: "human" }).expect(409);
    expect(insertedValues).toHaveLength(race === "approve" ? 1 : 0);
    expect(accessServiceMock.ensureMembership).not.toHaveBeenCalled();
    expect(accessServiceMock.setPrincipalGrants).not.toHaveBeenCalled();
    expect(logActivityMock).not.toHaveBeenCalled();
  });
});
