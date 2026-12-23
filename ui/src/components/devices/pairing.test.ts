import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEVICE_CLOCK_SKEW_MS, DEVICE_REGISTRATION_TTL_MS, devicePairingSchema, deviceSigningText,
  type DevicePairing, type DeviceRegistration,
} from "@paperclipai/shared";
import { inspectRegistration, readDeviceJson, reviewPairing, validRegistrationTime } from "./pairing";

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const point = publicKey.export({ format: "der", type: "spki" }).subarray(-64);
  return {
    publicKey: point.toString("base64url"),
    fingerprint: createHash("sha256").update(point).digest("hex"),
    sign(message: Omit<DeviceRegistration, "signature"> | Omit<DevicePairing, "signature">) {
      return sign("sha256", Buffer.from(deviceSigningText(message)),
        { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    },
  };
}

function registration() {
  const device = signer();
  const rawScope = randomBytes(32);
  const fields: Omit<DeviceRegistration, "signature"> = {
    capability: "inspect_csv@1", devicePublicKey: device.publicKey, issuedAt: Date.now(),
    kind: "register", pairingCode: randomBytes(32).toString("base64url"),
    protocol: "cap/1", scope: rawScope.toString("base64url"),
  };
  return {
    packet: { ...fields, signature: device.sign(fields) }, device,
    hash: createHash("sha256").update(JSON.stringify(fields)).digest("hex"),
    scopeFingerprint: createHash("sha256").update(rawScope).digest("hex"),
  };
}

describe("private cap/1 transfer", () => {
  it("verifies Node P1363 signatures and derives all comparison values from the original bytes", async () => {
    const { packet, device, hash, scopeFingerprint } = registration();
    const preview = await inspectRegistration(JSON.stringify(packet, null, 2));
    expect(preview).toMatchObject({ registrationHash: hash, deviceFingerprint: device.fingerprint, scopeFingerprint });
    const server = signer();
    const fields: Omit<DevicePairing, "signature"> = {
      protocol: packet.protocol, capability: packet.capability, kind: "pair", scope: packet.scope,
      registrationHash: hash, serverPublicKey: server.publicKey, deviceFingerprint: device.fingerprint,
      origin: "http://127.0.0.1:17127", companyId: randomUUID(), bindingId: randomUUID(),
      generation: 1, issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
    };
    const pair = devicePairingSchema.parse({ ...fields, signature: server.sign(fields) });
    expect(await reviewPairing(packet, pair, pair.origin)).toEqual({ packet: pair, serverFingerprint: server.fingerprint, scopeFingerprint });
    await expect(reviewPairing(packet, pair, "https://example.com")).rejects.toThrow();
    await expect(reviewPairing(packet, { ...pair, generation: 2 }, pair.origin)).rejects.toThrow();
    const differentHash = { ...fields, registrationHash: "a".repeat(64) };
    await expect(reviewPairing(packet, { ...differentHash, signature: server.sign(differentHash) }, pair.origin)).rejects.toThrow();
  });

  it("rejects duplicate and escaped keys, number coercion, unknown fields, oversized input and altered signatures", async () => {
    const { packet } = registration();
    const text = JSON.stringify(packet);
    const time = String(packet.issuedAt);
    for (const raw of [
      text.replace("{", '{"kind":"register",'),
      text.replace('"kind"', '"\\u006bind"'),
      text.replace(time, '"' + time + '"'),
      text.replace(time, time + ".0"),
      text.replace(time, time + "e0"),
      text.replace("{", '{"extra":true,'),
      text.padEnd(8193), text.slice(0, -1), text.replace("cap/1", "cap/2"),
      JSON.stringify({ ...packet, pairingCode: randomBytes(32).toString("base64url") }),
    ]) expect(await inspectRegistration(raw)).toBeNull();
    expect(readDeviceJson('{"pairing":{"generation":1,"generation":1}}')).toBeNull();
  });

  it("uses the same exclusive cutoff and clock tolerance as registration admission", () => {
    const now = Date.now();
    expect(validRegistrationTime(now - DEVICE_REGISTRATION_TTL_MS, now)).toBe(false);
    expect(validRegistrationTime(now - DEVICE_REGISTRATION_TTL_MS + 1, now)).toBe(true);
    expect(validRegistrationTime(now + DEVICE_CLOCK_SKEW_MS, now)).toBe(true);
    expect(validRegistrationTime(now + DEVICE_CLOCK_SKEW_MS + 1, now)).toBe(false);
  });
});
