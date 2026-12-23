import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockCompanyService = vi.hoisted(() => ({
  create: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  ensureMembership: vi.fn(),
  ensureRoleDefaultGrants: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  agentService: () => ({}),
  budgetService: () => mockBudgetService,
  companyArtifactsService: () => ({}),
  companyPortabilityService: () => ({}),
  companyService: () => mockCompanyService,
  feedbackService: () => ({}),
  logActivity: mockLogActivity,
  workTimelineService: () => ({}),
}));

const createdCompany = {
  id: "company-new",
  name: "New Company",
  budgetMonthlyCents: 0,
};

async function createApp(actor: Record<string, unknown>, db: object = {}) {
  const [{ companyRoutes }, { errorHandler }] = await Promise.all([
    import("../routes/companies.js"),
    import("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api/companies", companyRoutes(db as any));
  app.use(errorHandler);
  return app;
}

describe("POST /api/companies Cloud floor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    delete process.env.PAPERCLIP_MANAGED_CONFIG;
    mockCompanyService.create.mockResolvedValue(createdCompany);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN;
    delete process.env.PAPERCLIP_MANAGED_CONFIG;
  });

  it("checks manual wizard headers, personal login and the original name before any write", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    const actor = { type: "board", source: "session", isInstanceAdmin: true, userId: randomUUID(), sessionId: randomUUID() };
    const app = await createApp(actor);
    const headers = { "Idempotency-Key": randomUUID(), "X-Company-Session": "different-login" };
    const post = () => request(app).post("/api/companies");
    const body = { name: "Company" };
    await post().set("Idempotency-Key", randomUUID()).send(body).expect(400);
    await post().set("X-Company-Session", "different-login").send(body).expect(400);
    await post().set({ ...headers, "Idempotency-Key": "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" }).send(body).expect(400);
    await post().set(headers).send({ ...body, id: randomUUID() }).expect(400);
    await post().set(headers).send({ ...body, description: "extra" }).expect(400);
    await post().set(headers).send({ ...body, budgetMonthlyCents: 1 }).expect(400);
    await post().set(headers).send({ name: "  " }).expect(400);
    await post().set(headers).send(body).expect(412);
    actor.source = "board_key";
    await post().set(headers).send(body).expect(403);
    expect(mockCompanyService.create).not.toHaveBeenCalled();
  });

  it("keeps a failed manual transaction private and never retries it automatically", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    const transaction = vi.fn().mockRejectedValue(Object.assign(new Error("private driver detail"), { code: "CONNECTION_CLOSED" }));
    const app = await createApp({
      type: "board", source: "session", isInstanceAdmin: true, userId: randomUUID(), sessionId: randomUUID(),
    }, { transaction });
    const res = await request(app).post("/api/companies").send({ name: "Company", description: "legacy" }).expect(503);
    expect(res.text).not.toContain("private driver detail");
    expect(transaction).toHaveBeenCalledOnce();
    expect(mockCompanyService.create).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("returns 403 cloud_managed before creating a second company on Cloud", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "tenant-secret";
    const app = await createApp({
      type: "board",
      source: "cloud_tenant",
      userId: "cloud-user",
      isInstanceAdmin: true,
    });

    const res = await request(app).post("/api/companies").send({ name: "Second Company" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "cloud_managed" });
    expect(mockCompanyService.create).not.toHaveBeenCalled();
    expect(mockAccessService.ensureMembership).not.toHaveBeenCalled();
  });

  it("applies the Cloud floor before request-body validation", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = "tenant-secret";
    const app = await createApp({
      type: "board",
      source: "cloud_tenant",
      userId: "cloud-user",
      isInstanceAdmin: true,
    });

    const res = await request(app).post("/api/companies").send({ name: "" });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "cloud_managed" });
    expect(mockCompanyService.create).not.toHaveBeenCalled();
  });

  it("preserves self-hosted company creation", async () => {
    const app = await createApp({
      type: "board",
      source: "local_implicit",
      userId: "local-user",
      isInstanceAdmin: true,
    });

    const res = await request(app).post("/api/companies").send({ name: "New Company" });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(createdCompany);
    expect(mockCompanyService.create).toHaveBeenCalledWith(expect.objectContaining({
      name: "New Company",
      defaultResponsibleUserId: "local-user",
    }));
    expect(mockAccessService.ensureMembership).toHaveBeenCalledWith(
      "company-new",
      "user",
      "local-user",
      "owner",
      "active",
    );
  });
});
