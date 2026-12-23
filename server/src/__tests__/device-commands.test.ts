import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  deviceRequestSchema, deviceResponseSchema, deviceSigningText, type DeviceLease, type DeviceRequest,
} from "@paperclipai/shared/validators/devices";
import { forbidden } from "../errors.js";
import { withCoordination } from "../services/coordination/access.js";
import { lockDeviceAccess } from "../services/devices/access.js";
import { deviceIngress } from "../services/devices/ingress.js";
import { signDeviceResponse } from "../services/devices/keys.js";
import { deviceKeyFingerprint, devicePublicKeyBytes } from "../services/devices/signatures.js";

vi.mock("../services/coordination/access.js", () => ({ withCoordination: vi.fn() }));
vi.mock("../services/devices/access.js", () => ({ lockDeviceAccess: vi.fn() }));
vi.mock("../services/devices/keys.js", () => ({ signDeviceResponse: vi.fn() }));

const now = 1_900_000_000_000;
const origin = "https://example.invalid";
const random = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const devicePublicKey = devicePublicKeyBytes(publicKey).toString("base64url");
const bound = {
  protocol: "cap/1", capability: "inspect_csv@1", companyId: randomUUID(), bindingId: randomUUID(),
  generation: 3, deviceFingerprint: deviceKeyFingerprint(devicePublicKey), scope: random(),
} as const;
const lease: DeviceLease = {
  jobId: randomUUID(), issueId: randomUUID(), cardVersion: 4, fencingToken: 7, expiresAt: now + 60_000, nonce: random(),
};

function signed(action: DeviceRequest["action"], current: DeviceLease | null = null, issuedAt = now) {
  const request = deviceRequestSchema.parse({
    ...bound, kind: "request", action, lease: current, issuedAt, requestId: randomUUID(),
    result: action === "complete" ? { status: "failed" } : null,
    signature: Buffer.alloc(64).toString("base64url"),
  });
  request.signature = sign("sha256", Buffer.from(deviceSigningText(request)),
    { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return request;
}

// Exercise the real Drizzle predicates and projection without opening a socket.
// Ordered rows stand in for driver replies, never a persistent test tenant.
function harness(...responses: unknown[][][]) {
  vi.resetAllMocks();
  const lookup = { user_id: randomUUID(), session_id: randomUUID(), viewer_revision: hash(random()), device_public_key: devicePublicKey };
  const db = { execute: vi.fn(async () => [lookup]) } as unknown as Db;
  const queries: { sql: string; args: unknown[] }[] = [];
  const tx = drizzle(async (sql, args) => {
    queries.push({ sql, args });
    if (sql.includes("devices.signing_material")) return { rows: [{ material: {} }] };
    const rows = responses.shift();
    if (!rows) throw new Error("Unexpected query");
    return { rows };
  });
  const validUntil = vi.fn();
  const ctx = {
    tx, companyId: bound.companyId, userId: lookup.user_id, generation: randomUUID(),
    now: async () => new Date(now), accessExpiresAt: new Date(now + 90_000).toISOString(), validUntil,
  };
  vi.mocked(withCoordination).mockImplementation(async (_db, _actor, _revision, _write, run) =>
    run(ctx as unknown as Parameters<typeof run>[0]));
  const binding = {
    id: bound.bindingId, generation: bound.generation, issueId: lease.issueId, cardVersion: lease.cardVersion,
    devicePublicKey, sessionId: lookup.session_id, confirmedAt: new Date(now - 1000) as Date | null,
    expiresAt: new Date(now + 600_000),
  };
  vi.mocked(lockDeviceAccess).mockResolvedValue(binding as Awaited<ReturnType<typeof lockDeviceAccess>>);
  vi.mocked(signDeviceResponse).mockImplementation(async (message) =>
    deviceResponseSchema.parse({ ...message, signature: Buffer.alloc(64).toString("base64url") }));
  return {
    queries, binding, lookup, validUntil, db, ctx,
    exchange: (request: DeviceRequest) => deviceIngress(db, request, origin),
  };
}

describe("cap/1 device admission", () => {
  it("verifies the device before entering P2, then requires the exact stored principal and a current write grant", async () => {
    const { exchange, lookup, db, ctx, queries } = harness();
    const request = signed("poll");
    await expect(exchange({ ...request, scope: random() })).rejects.toMatchObject({ status: 403 });
    expect(withCoordination).not.toHaveBeenCalled();
    vi.mocked(lockDeviceAccess).mockRejectedValueOnce(forbidden());
    await expect(exchange(request)).rejects.toMatchObject({ status: 403 });
    expect(withCoordination).toHaveBeenCalledWith(db, {
      companyId: bound.companyId, userId: lookup.user_id, sessionId: lookup.session_id,
    }, lookup.viewer_revision, true, expect.any(Function));
    expect(lockDeviceAccess).toHaveBeenCalledWith(ctx, lookup.session_id, request, origin);
    expect(queries).toHaveLength(0);
    expect(signDeviceResponse).not.toHaveBeenCalled();
  });

  it.each([-30_001, 30_001])("rejects skew of %i ms before writing", async (offset) => {
    const { exchange, queries } = harness();
    await expect(exchange(signed("confirm", null, now + offset))).rejects.toMatchObject({ status: 403 });
    expect(queries).toHaveLength(0);
  });

  it("rejects a repeated request number before polling or signing", async () => {
    const { exchange, queries } = harness([[randomUUID()]]);
    await expect(exchange(signed("poll"))).rejects.toMatchObject({ status: 409 });
    expect(queries).toHaveLength(1);
    expect(signDeviceResponse).not.toHaveBeenCalled();
  });

  it("only activates a pending binding, and does not extend an existing confirmation", async () => {
    const pending = harness([], [[bound.bindingId]], [[randomUUID()]]);
    pending.binding.confirmedAt = null;
    await expect(pending.exchange(signed("confirm"))).resolves.toMatchObject({ status: "confirmed", lease: null });
    expect(pending.queries[1].sql).toContain("clock_timestamp()");
    expect(pending.queries[1].args).toEqual(expect.arrayContaining([bound.companyId, bound.bindingId, bound.generation]));
    expect(pending.queries[2].args).toContain(pending.lookup.session_id);
    const current = harness([], [[randomUUID()]]);
    await expect(current.exchange(signed("confirm"))).resolves.toMatchObject({ status: "confirmed", lease: null });
    expect(current.queries.some((query) => query.sql.startsWith("update"))).toBe(false);
  });

  it("propagates signing failure to the original transaction without a second attempt", async () => {
    const { exchange } = harness([], [[lease.jobId, 8, 7]], [[9]], [[randomUUID()]]);
    vi.mocked(signDeviceResponse).mockRejectedValueOnce(new Error("Unavailable"));
    await expect(exchange(signed("poll"))).rejects.toThrow("Unavailable");
    // The rejection propagates to the P2 transaction, with no second attempt.
    expect(withCoordination).toHaveBeenCalledOnce();
    expect(signDeviceResponse).toHaveBeenCalledOnce();
  });

  it("locks only waiting work, advances the prior fence and bounds the signed answer by current authority", async () => {
    const { exchange, queries, validUntil } = harness([], [[lease.jobId, 8, 7]], [[9]], [[randomUUID()]]);
    const request = signed("poll");
    const result = await exchange(request);
    expect(result).toMatchObject({
      ...bound, kind: "response", status: "leased", requestId: request.requestId,
      requestHash: hash(deviceSigningText(request)), issuedAt: now,
      lease: { jobId: lease.jobId, issueId: lease.issueId, cardVersion: 4, fencingToken: 8, expiresAt: now + 90_000 },
    });
    expect(validUntil).toHaveBeenCalledWith(new Date(now + 90_000));
    expect(queries[1].sql).toContain("for update");
    expect(queries[1].args).toEqual(expect.arrayContaining([bound.companyId, bound.bindingId, 3, lease.issueId, 4, "waiting"]));
    expect(queries[2].args).toContain(hash(result.lease!.nonce));
    expect(queries[3].args).toEqual(expect.arrayContaining([result.requestHash, "poll", lease.jobId, "leased"]));
    expect(JSON.stringify(queries)).not.toContain(result.lease!.nonce);
    expect(JSON.stringify(queries)).not.toContain(request.signature);
  });

  it("never reissues a missing or contended lease", async () => {
    const idle = harness([], [], [[randomUUID()]]);
    await expect(idle.exchange(signed("poll"))).resolves.toMatchObject({ status: "idle", lease: null });
    const contended = harness([], [[lease.jobId, 8, 7]], []);
    await expect(contended.exchange(signed("poll"))).rejects.toMatchObject({ status: 409 });
    expect(signDeviceResponse).not.toHaveBeenCalled();
  });

  it("matches the complete lease in the guarded mutation and retains only a digest for later checks", async () => {
    const { exchange, queries, validUntil } = harness([], [[10]], [[randomUUID()]]);
    const result = await exchange(signed("complete", lease));
    expect(result).toMatchObject({ status: "accepted", lease });
    expect(queries[1].sql).toMatch(/update .*clock_timestamp\(\)/);
    expect(queries[1].args).toEqual(expect.arrayContaining([
      bound.companyId, bound.bindingId, 3, lease.jobId, lease.issueId, 4, "leased", 7,
      hash(lease.nonce), new Date(lease.expiresAt).toISOString(), "failed",
    ]));
    expect(validUntil).toHaveBeenCalledWith(new Date(lease.expiresAt));
    const digest = hash(JSON.stringify(lease, Object.keys(lease).sort()));
    expect(queries[2].args).toEqual(expect.arrayContaining([digest, "accepted", lease.jobId, 10]));
    expect(JSON.stringify(queries)).not.toContain(lease.nonce);
  });

  it("can acknowledge an earlier completion after expiry but never dispatches or mutates a job on check", async () => {
    const { exchange, queries } = harness([], [[10]], [[randomUUID()]]);
    const expired = { ...lease, expiresAt: now - 1 };
    await expect(exchange(signed("check", expired))).resolves.toMatchObject({ status: "accepted", lease: expired });
    expect(queries[1].args).toEqual(expect.arrayContaining([
      "complete", "accepted", hash(JSON.stringify(expired, Object.keys(expired).sort())),
    ]));
    expect(queries.every((query) => !query.sql.includes('"jobs"'))).toBe(true);
    const active = harness([], [], [[9]], [[randomUUID()]]);
    await expect(active.exchange(signed("check", lease))).resolves.toMatchObject({ status: "leased", lease });
    expect(active.queries.every((query) => !query.sql.startsWith("update"))).toBe(true);
  });

  it("stops a stale card or lost lease without acknowledging a result", async () => {
    const stale = harness([], [[randomUUID()]]);
    await expect(stale.exchange(signed("complete", { ...lease, cardVersion: 3 })))
      .resolves.toMatchObject({ status: "stopped", lease: null });
    expect(stale.queries.some((query) => query.sql.startsWith("update"))).toBe(false);
    const lost = harness([], [], [[randomUUID()]]);
    await expect(lost.exchange(signed("complete", lease))).resolves.toMatchObject({ status: "stopped", lease: null });
    expect(lost.queries[2].args).not.toContain("accepted");
  });
});
