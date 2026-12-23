import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import {
  deviceCommandSchema, devicePairingSchema, deviceRegistrationSchema, deviceRequestSchema, deviceResponseSchema,
  deviceSigningText, type DeviceCommand, type DevicePairing, type DeviceRegistration, type DeviceRequest, type DeviceResponse,
} from "@paperclipai/shared/validators/devices";

// cap/1 keys are non-numeric and no legal string contains whitespace or escapes.
// Comparing before Zod projects the fields preserves member order and catches
// duplicate keys (also nested), escape aliases and non-decimal integer spellings.
function readWireBody(raw: unknown): unknown {
  if (!Buffer.isBuffer(raw) || !raw.length || raw.length > 8192) return null;
  try {
    const text = raw.toString("utf8");
    if (/[^\t\n\r\x20-\x7e]|\\/.test(text)) return null;
    const value: unknown = JSON.parse(text);
    return JSON.stringify(value) === text.replace(/[ \t\r\n]/g, "") ? value : null;
  } catch {
    return null;
  }
}

export function parseDeviceCommand(raw: unknown): DeviceCommand | null {
  return deviceCommandSchema.safeParse(readWireBody(raw)).data ?? null;
}

export function parseDeviceRequest(raw: unknown): DeviceRequest | null {
  return deviceRequestSchema.safeParse(readWireBody(raw)).data ?? null;
}

// DER SubjectPublicKeyInfo for id-ecPublicKey / prime256v1, up to and
// including the uncompressed SEC1 point marker. Only X || Y goes over the wire.
const p256Spki = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d03010703420004", "hex");

export function devicePublicKeyBytes(publicKey: KeyObject): Buffer {
  const der = publicKey.export({ type: "spki", format: "der" });
  if (der.length !== p256Spki.length + 64 || !der.subarray(0, p256Spki.length).equals(p256Spki)) {
    throw new Error("Expected an uncompressed P-256 public key");
  }
  return der.subarray(p256Spki.length);
}

function importPublicKey(encoded: string) {
  const point = deviceRegistrationSchema.shape.devicePublicKey.parse(encoded);
  const bytes = Buffer.from(point, "base64url");
  // Let OpenSSL validate the point on the fixed curve, including for fingerprints.
  const key = createPublicKey({ type: "spki", format: "der", key: Buffer.concat([p256Spki, bytes]) });
  return { key, fingerprint: createHash("sha256").update(bytes).digest("hex") };
}

/** Both peers compare the SHA-256 digest of X || Y, never the SPKI or base64 text. */
export function deviceKeyFingerprint(rawPublicKey: string): string {
  return importPublicKey(rawPublicKey).fingerprint;
}

export function deviceMessageHash(message: DeviceRegistration | DeviceRequest): string {
  return createHash("sha256").update(deviceSigningText(message), "utf8").digest("hex");
}

type SignedMessage = DeviceRegistration | DeviceRequest | DevicePairing | DeviceResponse;

function verifyMessage(message: SignedMessage, publicKey: string): boolean {
  try {
    const { key, fingerprint } = importPublicKey(publicKey);
    if (message.kind === "request" && message.deviceFingerprint !== fingerprint) return false;
    return verify("sha256", Buffer.from(deviceSigningText(message), "utf8"),
      { key, dsaEncoding: "ieee-p1363" }, Buffer.from(message.signature, "base64url"));
  } catch {
    return false;
  }
}

// Signature verification is separate from checking the database clock, live
// authorization, replay ledger and lease. Always verify in the expected domain.
export function verifyDeviceRegistration(registration: DeviceRegistration): boolean {
  const parsed = deviceRegistrationSchema.safeParse(registration);
  return parsed.success && verifyMessage(parsed.data, parsed.data.devicePublicKey);
}

export function verifyDeviceRequest(request: DeviceRequest, devicePublicKey: string): boolean {
  const parsed = deviceRequestSchema.safeParse(request);
  return parsed.success && verifyMessage(parsed.data, devicePublicKey);
}

export function verifyDevicePairing(pairing: DevicePairing, serverPublicKey: string): boolean {
  const parsed = devicePairingSchema.safeParse(pairing);
  return parsed.success && parsed.data.serverPublicKey === serverPublicKey && verifyMessage(parsed.data, serverPublicKey);
}

export function verifyDeviceResponse(response: DeviceResponse, serverPublicKey: string): boolean {
  const parsed = deviceResponseSchema.safeParse(response);
  return parsed.success && verifyMessage(parsed.data, serverPublicKey);
}
