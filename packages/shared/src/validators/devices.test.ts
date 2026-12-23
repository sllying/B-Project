import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEVICE_BINDING_TTL_MS, DEVICE_CSV_MAX_BYTES,
  deviceBoardSchema, deviceCommandSchema, deviceOriginSchema, devicePairingSchema,
  deviceRegistrationSchema, deviceRequestSchema, deviceResponseSchema, deviceResultSchema,
  deviceSigningText, deviceWriteResultSchema,
} from "./devices.js";

const companyId = "ba000000-0000-4000-8000-000000000001";
const bindingId = "ba000000-0000-4000-8000-000000000002";
const issueId = "ba000000-0000-4000-8000-000000000003";
const jobId = "ba000000-0000-4000-8000-000000000004";
const requestId = "ba000000-0000-4000-8000-000000000005";
const issuedAt = 1900000000000;
const expiresAt = issuedAt + DEVICE_BINDING_TTL_MS;
const digest = "a".repeat(64);
const signed = {
  protocol: "cap/1", capability: "inspect_csv@1", scope: "a".repeat(42) + "A",
  issuedAt, signature: "A".repeat(86),
};
const registration = {
  ...signed, kind: "register", devicePublicKey: "w".repeat(86), pairingCode: "E".repeat(43),
};
const bound = { ...signed, companyId, bindingId, generation: 1, deviceFingerprint: digest };
const pairing = {
  ...bound, kind: "pair", origin: "https://work.example", expiresAt, registrationHash: digest,
  serverPublicKey: "Q".repeat(86),
};
const lease = { jobId, issueId, cardVersion: 3, fencingToken: 2, nonce: "8".repeat(43), expiresAt: issuedAt + 60000 };
const result = { status: "succeeded", bytes: 11, rows: 3, columns: 4, sha256: digest };
const request = { ...bound, kind: "request", requestId, action: "complete", lease, result };
const response = { ...bound, kind: "response", requestId, requestHash: digest, status: "leased", lease };

describe("cap/1 CSV protocol", () => {
  it("uses the same sorted compact UTF-8 bytes before and after signing, including nested fields", () => {
    const message = deviceRequestSchema.parse(request);
    const text = deviceSigningText(message);
    expect(text).toBe(JSON.stringify({
      action: "complete", bindingId, capability: "inspect_csv@1", companyId, deviceFingerprint: digest,
      generation: 1, issuedAt, kind: "request",
      lease: { cardVersion: 3, expiresAt: lease.expiresAt, fencingToken: 2, issueId, jobId, nonce: lease.nonce },
      protocol: "cap/1", requestId, result: { bytes: 11, columns: 4, rows: 3, sha256: digest, status: "succeeded" },
      scope: signed.scope,
    }));
    const { signature: _, ...payload } = message;
    expect(deviceSigningText(payload)).toBe(text);
    expect(deviceSigningText(deviceRequestSchema.parse({ ...request, lease: { ...lease, fencingToken: 3 } })))
      .not.toBe(text);
  });

  it("round-trips an ephemeral P-256 public key and IEEE P1363 signature using Node crypto", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { x, y } = publicKey.export({ format: "jwk" });
    const raw = Buffer.concat([Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]);
    const message = deviceRegistrationSchema.parse({ ...registration, devicePublicKey: raw.toString("base64url") });
    const bytes = Buffer.from(deviceSigningText(message));
    const signature = sign("sha256", bytes, { key: privateKey, dsaEncoding: "ieee-p1363" });
    const parsed = deviceRegistrationSchema.parse({ ...message, signature: signature.toString("base64url") });
    expect(verify("sha256", Buffer.from(deviceSigningText(parsed)), { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(parsed.signature, "base64url"))).toBe(true);
    expect(devicePairingSchema.safeParse({
      ...pairing, registrationHash: createHash("sha256").update(bytes).digest("hex"),
      deviceFingerprint: createHash("sha256").update(raw).digest("hex"),
    }).success).toBe(true);
  });

  it("rejects ambiguous encodings, paths, authority overrides and unbounded pairings", () => {
    for (const patch of [
      { protocol: "cap/2" }, { capability: "shell" }, { filename: "input.csv" }, { userId: "self" },
      { signature: "B".repeat(86) }, { signature: signed.signature + "==" }, { devicePublicKey: "0".repeat(85) },
      { pairingCode: "B".repeat(43) }, { scope: "A".repeat(42) + "/" }, { issuedAt: 1.5 },
    ]) expect(deviceRegistrationSchema.safeParse({ ...registration, ...patch }).success).toBe(false);
    for (const patch of [
      { generation: 0 }, { generation: 2147483648 }, { companyId: companyId.toUpperCase() },
      { expiresAt: issuedAt }, { expiresAt: expiresAt + 1 }, { deviceFingerprint: digest.toUpperCase() },
      { registrationHash: undefined }, { serverPrivateKey: "unwanted" }, { pairingCode: registration.pairingCode },
    ]) expect(devicePairingSchema.safeParse({ ...pairing, ...patch }).success).toBe(false);
  });

  it("only accepts canonical HTTPS origins or the exact private tunnel origin", () => {
    for (const origin of ["https://work.example", "https://work.example:8443", "http://127.0.0.1:17127"]) {
      expect(deviceOriginSchema.safeParse(origin).success).toBe(true);
    }
    for (const origin of [
      "http://127.0.0.1", "http://127.0.0.1:17127/", "http://127.1:17127", "http://localhost:17127",
      "http://127.0.0.1:17127@work.example", "http://127.0.0.1:17128", "http://work.example",
      "https://work.example/", "https://work.example/a", "https://work.example?", "https://work.example#x",
      "https://a@work.example", "https://work.example:0", "https://..", "https://work.example\n",
    ]) expect(deviceOriginSchema.safeParse(origin).success).toBe(false);
  });

  it("requires exactly one lease for checks and completions, with no arbitrary commands or input", () => {
    for (const action of ["confirm", "poll"]) {
      expect(deviceRequestSchema.safeParse({ ...request, action, lease: null, result: null }).success).toBe(true);
      expect(deviceRequestSchema.safeParse({ ...request, action, result: null }).success).toBe(false);
    }
    expect(deviceRequestSchema.safeParse({ ...request, action: "check", result: null }).success).toBe(true);
    for (const patch of [
      { action: "check" }, { action: "run" }, { result: null }, { requestId: "bad" }, { lease: null },
      { requestId: "00000000-0000-0000-0000-000000000000" }, { requestId: "ffffffff-ffff-ffff-ffff-ffffffffffff" },
      { lease: [lease] }, { lease: { ...lease, nonce: undefined } }, { lease: { ...lease, fencingToken: 0 } },
      { lease: { ...lease, path: "input.csv" } }, { sessionId: jobId }, { command: "inspect_csv" },
    ]) expect(deviceRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  });

  it("permits late receipt lookup but never describes an expired lease as executable", () => {
    expect(deviceResponseSchema.safeParse(response).success).toBe(true);
    const late = { ...response, issuedAt: lease.expiresAt };
    expect(deviceResponseSchema.safeParse(late).success).toBe(false);
    expect(deviceResponseSchema.safeParse({ ...late, status: "accepted" }).success).toBe(true);
    for (const status of ["confirmed", "idle", "stopped"]) {
      expect(deviceResponseSchema.safeParse({ ...response, status, lease: null }).success).toBe(true);
      expect(deviceResponseSchema.safeParse({ ...response, status }).success).toBe(false);
    }
    for (const patch of [{ requestHash: null }, { requestId: undefined }, { result }, { lease: null }]) {
      expect(deviceResponseSchema.safeParse({ ...response, ...patch }).success).toBe(false);
    }
  });

  it("bounds logical CSV dimensions and accepts no diagnostics or contents, even on failure", () => {
    expect(deviceResultSchema.safeParse({ ...result, bytes: DEVICE_CSV_MAX_BYTES }).success).toBe(true);
    for (const dimensions of [{ rows: 100000 }, { columns: 4096 }]) {
      expect(deviceResultSchema.safeParse({ ...result, bytes: DEVICE_CSV_MAX_BYTES, ...dimensions }).success).toBe(true);
    }
    for (const patch of [
      { bytes: DEVICE_CSV_MAX_BYTES, rows: 100001 }, { bytes: DEVICE_CSV_MAX_BYTES, columns: 4097 },
      { bytes: DEVICE_CSV_MAX_BYTES + 1 }, { bytes: 0 }, { bytes: 10 }, { columns: 0 },
      { rows: 1.1 }, { rows: 100 }, { sha256: digest.toUpperCase() }, { content: "" },
    ]) expect(deviceResultSchema.safeParse({ ...result, ...patch }).success).toBe(false);
    for (const status of ["declined", "failed"]) {
      expect(deviceResultSchema.safeParse({ status }).success).toBe(true);
      expect(deviceResultSchema.safeParse({ status, error: "details" }).success).toBe(false);
      expect(deviceResultSchema.safeParse({ ...result, status }).success).toBe(false);
    }
  });
});

describe("device workbench", () => {
  const card = { issueId, expectedVersion: 3 };
  const binding = {
    id: bindingId, generation: 1, deviceFingerprint: digest, status: "pending", mine: true,
    issueId, cardVersion: 3, expiresAt: new Date(expiresAt).toISOString(),
  };
  const job = {
    id: jobId, version: 1, issueId, cardVersion: 3, bindingId, status: "succeeded",
    createdAt: new Date(issuedAt).toISOString(), leaseExpiresAt: null, result,
  };
  const board = {
    companyId, userId: "member", viewerRevision: digest, enabled: true, canManage: false,
    accessExpiresAt: null, bindings: [binding], jobs: [],
  };

  it("uses P2 issue versions for every command except revocation and forbids client-selected authority", () => {
    for (const command of [
      { action: "pair", ...card, registration }, { action: "revoke", bindingId, generation: 1 },
      { action: "start", ...card, bindingId, generation: 1 }, { action: "cancel", ...card, jobId, jobVersion: 1 },
      { action: "retry", ...card, jobId, jobVersion: 1 },
    ]) {
      expect(deviceCommandSchema.safeParse(command).success).toBe(true);
      for (const extra of [{ userId: "other" }, { companyId }, { expiresAt }, { origin: pairing.origin }]) {
        expect(deviceCommandSchema.safeParse({ ...command, ...extra }).success).toBe(false);
      }
      const missing = command.action === "revoke" ? { generation: undefined } : { expectedVersion: undefined };
      expect(deviceCommandSchema.safeParse({ ...command, ...missing }).success).toBe(false);
    }
    expect(deviceCommandSchema.safeParse({ action: "retry", ...card, jobId, jobVersion: 1, bindingId }).success)
      .toBe(false);
  });

  it("only projects a matching pending activation into the original session, including on receipt lookup", () => {
    const write = { board, receipt: { id: requestId, replayed: true }, pairing };
    expect(deviceWriteResultSchema.safeParse(write).success).toBe(true);
    for (const patch of [
      { status: "active" }, { status: "revoked" }, { generation: 2 }, { deviceFingerprint: "b".repeat(64) },
      { mine: false, issueId: null, cardVersion: null }, { expiresAt: new Date(expiresAt + 1).toISOString() },
    ]) {
      const current = { ...board, canManage: true, bindings: [{ ...binding, ...patch }] };
      expect(deviceWriteResultSchema.safeParse({ ...write, board: current }).success).toBe(false);
    }
    expect(deviceWriteResultSchema.safeParse({ ...write, pairing: { ...pairing, companyId: jobId } }).success)
      .toBe(false);
  });

  it("isolates owner revocation from job data and guards card, result and lease projections", () => {
    const other = { ...binding, mine: false, issueId: null, cardVersion: null };
    expect(deviceBoardSchema.safeParse({ ...board, bindings: [other] }).success).toBe(false);
    const owner = { ...board, canManage: true, bindings: [other] };
    expect(deviceBoardSchema.safeParse(owner).success).toBe(true);
    expect(deviceBoardSchema.safeParse({ ...owner, jobs: [job] }).success).toBe(false);
    const mine = { ...board, bindings: [{ ...binding, status: "active" }], jobs: [job] };
    expect(deviceBoardSchema.safeParse(mine).success).toBe(true);
    expect(deviceBoardSchema.safeParse({ ...mine, enabled: false }).success).toBe(false);
    for (const status of ["pending", "expired", "invalid", "revoked"]) {
      expect(deviceBoardSchema.safeParse({ ...mine, bindings: [{ ...binding, status }] }).success).toBe(false);
    }
    const waiting = { ...job, status: "waiting", result: null };
    for (const jobs of [
      [waiting, { ...waiting, id: requestId }],
      [{ ...waiting, status: "leased", leaseExpiresAt: new Date(expiresAt + 1).toISOString() }],
      [job, job], [{ ...job, cardVersion: 4 }], [{ ...job, issueId: companyId }], [{ ...job, result: null }],
      [{ ...job, status: "failed" }], [{ ...job, status: "leased", result: null }], Array(101).fill(job),
    ]) expect(deviceBoardSchema.safeParse({ ...mine, jobs }).success).toBe(false);
  });
});
