import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { z } from "zod";
import {
  devicePairingSchema, deviceResponseSchema, deviceSigningText, type DevicePairing, type DeviceResponse,
} from "@paperclipai/shared/validators/devices";
import { HttpError } from "../../errors.js";
import { localEncryptedProvider } from "../../secrets/local-encrypted-provider.js";
import { devicePublicKeyBytes } from "./signatures.js";

const { companyId, bindingId, generation, deviceFingerprint, scope } = devicePairingSchema.shape;
const bindingSchema = z.object({ companyId, bindingId, generation, deviceFingerprint, scope });
type KeyBinding = z.infer<typeof bindingSchema>;

export type DeviceServerKey = {
  serverPublicKey: string;
  serverPrivateKeyMaterial: Record<string, unknown>;
};

const encryptedMaterial = z.strictObject({
  scheme: z.literal("local_encrypted_v1"),
  iv: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
  tag: z.base64().length(24).endsWith("=="),
  ciphertext: z.base64().min(1).max(2048),
});

// The native provider authenticates the entire plaintext but has no external
// associated-data input. Keep the binding inside that authenticated envelope.
function keyPrefix(binding: KeyBinding): string {
  const b = bindingSchema.parse(binding);
  return JSON.stringify([
    "paperclip:cap/1:inspect_csv@1:server-key:v1",
    b.companyId, b.bindingId, b.generation, b.deviceFingerprint, b.scope,
  ]) + "\n";
}

function unavailable() {
  // Never propagate provider errors, paths, key fingerprints or parser input.
  return new HttpError(503, "Device signing unavailable");
}

export async function createDeviceServerKey(binding: KeyBinding): Promise<DeviceServerKey> {
  try {
    const prefix = keyPrefix(binding);
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const serverPublicKey = devicePublicKeyBytes(publicKey).toString("base64url");
    const { material } = await localEncryptedProvider.createSecret({
      value: prefix + privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    return { serverPublicKey, serverPrivateKeyMaterial: encryptedMaterial.parse(material) };
  } catch {
    throw unavailable();
  }
}

async function signBoundMessage(message: DevicePairing | DeviceResponse, stored: DeviceServerKey) {
  const prefix = keyPrefix(message);
  const envelope = await localEncryptedProvider.resolveVersion({
    material: encryptedMaterial.parse(stored.serverPrivateKeyMaterial), externalRef: null,
  });
  if (!envelope.startsWith(prefix)) throw unavailable();
  const privateKey = createPrivateKey(envelope.slice(prefix.length));
  const derived = devicePublicKeyBytes(createPublicKey(privateKey)).toString("base64url");
  if (derived !== stored.serverPublicKey || (message.kind === "pair" && message.serverPublicKey !== derived)) {
    throw unavailable();
  }
  return sign("sha256", Buffer.from(deviceSigningText(message), "utf8"),
    { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
}

// Validate the complete, domain-specific schema before key access. The wire
// schemas require a signature slot, which deviceSigningText excludes.
const emptySignature = Buffer.alloc(64).toString("base64url");
type Unsigned<T> = T extends unknown ? Omit<T, "signature"> : never;

export async function signDevicePairing(input: Unsigned<DevicePairing>, stored: DeviceServerKey): Promise<DevicePairing> {
  try {
    if ("signature" in input) throw unavailable();
    const pairing = devicePairingSchema.parse({ ...input, signature: emptySignature });
    return { ...pairing, signature: await signBoundMessage(pairing, stored) };
  } catch {
    throw unavailable();
  }
}

export async function signDeviceResponse(input: Unsigned<DeviceResponse>, stored: DeviceServerKey): Promise<DeviceResponse> {
  try {
    if ("signature" in input) throw unavailable();
    const response = deviceResponseSchema.parse({ ...input, signature: emptySignature });
    return { ...response, signature: await signBoundMessage(response, stored) };
  } catch {
    throw unavailable();
  }
}
