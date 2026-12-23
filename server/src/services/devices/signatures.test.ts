import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceSigningText, type DeviceRequest, type DeviceResponse } from "@paperclipai/shared/validators/devices";
import { createDeviceServerKey, signDevicePairing, signDeviceResponse } from "./keys.js";
import {
  deviceKeyFingerprint, deviceMessageHash, devicePublicKeyBytes, parseDeviceCommand, parseDeviceRequest,
  verifyDevicePairing, verifyDeviceRegistration, verifyDeviceRequest, verifyDeviceResponse,
} from "./signatures.js";

const token = () => randomBytes(32).toString("base64url");
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const tokenHash = () => sha256(randomBytes(32));
const issuedAt = 1_900_000_000_000;

function exchange() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]);
  const devicePublicKey = point.toString("base64url");
  const capability = { protocol: "cap/1", capability: "inspect_csv@1", scope: token() } as const;
  const unsigned = { ...capability, kind: "register", issuedAt, devicePublicKey, pairingCode: token() } as const;
  const signature = (input: Parameters<typeof deviceSigningText>[0]) =>
    sign("sha256", Buffer.from(deviceSigningText(input)), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  const registration = { ...unsigned, signature: signature(unsigned) };
  const binding = {
    ...capability, companyId: randomUUID(), bindingId: randomUUID(), generation: 1, deviceFingerprint: sha256(point),
  };
  const lease = {
    jobId: randomUUID(), issueId: randomUUID(), cardVersion: 3, fencingToken: 2, nonce: token(), expiresAt: issuedAt + 60_000,
  };
  const complete = {
    ...binding, kind: "request", action: "complete", requestId: randomUUID(), issuedAt, lease,
    result: { status: "succeeded", bytes: 8, sha256: tokenHash(), rows: 2, columns: 2 },
  } as const;
  const request = { ...complete, signature: signature(complete) };
  const response = {
    ...binding, kind: "response", requestId: request.requestId, requestHash: deviceMessageHash(request),
    issuedAt, status: "accepted", lease,
  } as const;
  return { point, publicKey, devicePublicKey, registration, binding, request, response, signature };
}

describe("cap/1 signed CSV exchanges", () => {
  // Exercise the real local_encrypted provider without resolving a key file.
  beforeEach(() => { vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("hex")); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("authenticates raw P-256 coordinates and the exact device message domain", () => {
    const { point, publicKey, devicePublicKey, registration, request, signature } = exchange();
    expect(devicePublicKeyBytes(publicKey)).toEqual(point);
    expect(deviceKeyFingerprint(devicePublicKey)).toBe(sha256(point));
    expect(deviceMessageHash(registration)).toBe(sha256(deviceSigningText(registration)));
    expect(verifyDeviceRegistration(registration)).toBe(true);
    expect(verifyDeviceRegistration({ ...registration, pairingCode: token() })).toBe(false);
    expect(verifyDeviceRegistration({ ...registration, signature: registration.signature + "=" })).toBe(false);
    expect(verifyDeviceRegistration({ ...registration, devicePublicKey: Buffer.alloc(64).toString("base64url") })).toBe(false);
    expect(verifyDeviceRequest(request, devicePublicKey)).toBe(true);
    expect(verifyDeviceRequest({ ...request, lease: { ...request.lease, fencingToken: 3 } }, devicePublicKey)).toBe(false);
    const wrongIdentity = { ...request, deviceFingerprint: tokenHash() };
    expect(verifyDeviceRequest({ ...wrongIdentity, signature: signature(wrongIdentity) }, devicePublicKey)).toBe(false);
    expect(verifyDeviceRequest(registration as unknown as DeviceRequest, devicePublicKey)).toBe(false);
    expect(() => devicePublicKeyBytes(generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey)).toThrow();
  });

  it("rejects ambiguous raw JSON on both ingress paths before verifying signatures", () => {
    const { registration, request } = exchange();
    const command = { action: "pair", issueId: request.lease.issueId, expectedVersion: 3, registration };
    const board = JSON.stringify(command);
    const raw = JSON.stringify(request);
    expect(parseDeviceCommand(Buffer.from(board))).toEqual(command);
    expect(parseDeviceRequest(Buffer.from(JSON.stringify(request, null, 2)))).toEqual(request);
    expect(parseDeviceCommand(Buffer.from(board.replace('"kind":', '"kind":"register","kind":')))).toBeNull();
    expect(parseDeviceCommand(Buffer.from(board.replace('"expectedVersion":3', '"expectedVersion":"3"')))).toBeNull();
    for (const body of [
      raw.replace('"generation":1', '"generation":1,"generation":1'),
      raw.replace('"rows":2', '"rows":1,"rows":2'),
      raw.replace('"rows":2', '"rows":2.0'),
      raw.replace('"rows":2', '"rows":2e0'),
      raw.replace('"rows":2', '"rows":2,"path":"x"'),
      raw.replace('"rows":2', '"rows":2,"__proto__":{}'),
      raw.replace(request.bindingId, "BA000000-0000-4000-8000-000000000001"),
      raw.replace("cap/1", "cap\\/1"),
      raw.replace("complete", "\\u0063omplete"),
      raw + " ".repeat(8192), raw + "{}", "{",
    ]) expect(parseDeviceRequest(Buffer.from(body))).toBeNull();
    expect(parseDeviceRequest(request)).toBeNull();
  });

  it("pins the server key and verifies the pairing and acceptance receipt via independent JWK import", async () => {
    const { registration, binding, response } = exchange();
    const stored = await createDeviceServerKey(binding);
    const { serverPublicKey, serverPrivateKeyMaterial } = stored;
    expect(Object.keys(stored).sort()).toEqual(["serverPrivateKeyMaterial", "serverPublicKey"]);
    expect(Object.keys(serverPrivateKeyMaterial).sort()).toEqual(["ciphertext", "iv", "scheme", "tag"]);
    expect(serverPrivateKeyMaterial.scheme).toBe("local_encrypted_v1");
    const unsigned = {
      ...binding, kind: "pair", registrationHash: deviceMessageHash(registration), serverPublicKey,
      origin: "http://127.0.0.1:17127", issuedAt, expiresAt: issuedAt + 180_000,
    } as const;
    await expect(signDevicePairing({ ...unsigned, serverPublicKey: registration.devicePublicKey }, stored))
      .rejects.toMatchObject({ status: 503 });
    const pairing = await signDevicePairing(unsigned, stored);
    expect(verifyDevicePairing(pairing, serverPublicKey)).toBe(true);
    expect(verifyDevicePairing(pairing, registration.devicePublicKey)).toBe(false);
    expect(verifyDevicePairing({ ...pairing, origin: "https://example.org" }, serverPublicKey)).toBe(false);
    const signed = await signDeviceResponse(response, stored);
    expect(verifyDeviceResponse(signed, serverPublicKey)).toBe(true);
    expect(verifyDeviceResponse({ ...signed, requestHash: tokenHash() }, serverPublicKey)).toBe(false);
    expect(verifyDeviceResponse(pairing as unknown as DeviceResponse, serverPublicKey)).toBe(false);
    const raw = Buffer.from(serverPublicKey, "base64url");
    expect(deviceKeyFingerprint(serverPublicKey)).toBe(sha256(raw));
    const key = createPublicKey({ format: "jwk", key: {
      kty: "EC", crv: "P-256", x: raw.subarray(0, 32).toString("base64url"), y: raw.subarray(32).toString("base64url"),
    } });
    for (const message of [pairing, signed]) {
      const signature = Buffer.from(message.signature, "base64url");
      expect(signature.length).toBe(64);
      expect(verify("sha256", Buffer.from(deviceSigningText(message)), { key, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
    }
  });

  it("refuses key substitution, invalid response domains and unavailable key material without leaking errors", async () => {
    const { binding, response, request } = exchange();
    const stored = await createDeviceServerKey(binding);
    const other = await createDeviceServerKey({ ...binding, bindingId: randomUUID() });
    const error = { status: 503, message: "Device signing unavailable" };
    for (const change of [
      { companyId: randomUUID() }, { bindingId: randomUUID() }, { generation: 2 },
      { scope: token() }, { deviceFingerprint: tokenHash() }, { extra: "unexpected" },
    ]) await expect(signDeviceResponse({ ...response, ...change }, stored)).rejects.toMatchObject(error);
    await expect(signDeviceResponse(response, other)).rejects.toMatchObject(error);
    await expect(signDeviceResponse(response, { ...stored, serverPublicKey: other.serverPublicKey })).rejects.toMatchObject(error);
    await expect(signDeviceResponse(response, {
      ...stored, serverPrivateKeyMaterial: { ...stored.serverPrivateKeyMaterial, tag: "" },
    })).rejects.toMatchObject(error);
    await expect(signDeviceResponse(request as unknown as typeof response, stored)).rejects.toMatchObject(error);
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("hex"));
    await expect(signDeviceResponse(response, stored)).rejects.toMatchObject({ ...error, details: undefined });
  });
});
