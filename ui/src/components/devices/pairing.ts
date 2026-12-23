import {
  DEVICE_CLOCK_SKEW_MS, DEVICE_REGISTRATION_TTL_MS, deviceRegistrationSchema, deviceSigningText,
  type DevicePairing, type DeviceRegistration,
} from "@paperclipai/shared";

// cap/1 keys are nonnumeric. No legal value contains whitespace, escapes
// or a non-decimal integer. Compare BEFORE schema projection so JSON.parse
// cannot silently collapse duplicate fields (including nested fields).
export function readDeviceJson(text: string): unknown {
  try {
    if (!text || text.length > 131072 || /\\/.test(text)) return null;
    const value: unknown = JSON.parse(text);
    return JSON.stringify(value) === text.replace(/[ \t\r\n]/g, "") ? value : null;
  } catch {
    return null;
  }
}

function bytes(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

async function digest(input: BufferSource) {
  const hash = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function payload(message: DeviceRegistration | DevicePairing) {
  return new TextEncoder().encode(deviceSigningText(message));
}

async function verify(message: DeviceRegistration | DevicePairing, raw: Uint8Array) {
  const point = new Uint8Array(65);
  point[0] = 4;
  point.set(raw, 1);
  const key = await crypto.subtle.importKey("raw", point, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes(message.signature), payload(message));
}

export function validRegistrationTime(issuedAt: number, now = Date.now()) {
  return issuedAt <= now + DEVICE_CLOCK_SKEW_MS && now < issuedAt + DEVICE_REGISTRATION_TTL_MS;
}

export async function inspectRegistration(text: string) {
  if (text.length > 8192 || /[^\t\n\r\x20-\x7e]/.test(text)) return null;
  const { data } = deviceRegistrationSchema.safeParse(readDeviceJson(text));
  if (!data || !validRegistrationTime(data.issuedAt)) return null;
  const key = bytes(data.devicePublicKey);
  if (!await verify(data, key)) return null;
  return {
    registration: data,
    registrationHash: await digest(payload(data)),
    deviceFingerprint: await digest(key),
    scopeFingerprint: await digest(bytes(data.scope)),
    cutoff: data.issuedAt + DEVICE_REGISTRATION_TTL_MS,
  };
}

export type RegistrationPreview = NonNullable<Awaited<ReturnType<typeof inspectRegistration>>>;

export interface PairingReview {
  packet: DevicePairing;
  serverFingerprint: string;
  scopeFingerprint: string;
}

// The original registration may be older than ten minutes on a receipt
// lookup. Check the original issuance window, never mint a fresh packet.
export async function reviewPairing(
  registration: DeviceRegistration, packet: DevicePairing, origin: string,
): Promise<PairingReview> {
  const key = bytes(packet.serverPublicKey);
  if (packet.origin !== origin || registration.scope !== packet.scope || registration.devicePublicKey === packet.serverPublicKey
    || !validRegistrationTime(registration.issuedAt, packet.issuedAt)
    || packet.issuedAt > Date.now() + DEVICE_CLOCK_SKEW_MS || packet.expiresAt <= Date.now()
    || packet.registrationHash !== await digest(payload(registration))
    || packet.deviceFingerprint !== await digest(bytes(registration.devicePublicKey))
    || !await verify(packet, key)) throw new Error("配对回包核对失败");
  return { packet, serverFingerprint: await digest(key), scopeFingerprint: await digest(bytes(packet.scope)) };
}
