import { z } from "zod";
import { coordinationIdempotencyKeySchema, coordinationRevisionSchema } from "./coordination.js";

export const DEVICE_REGISTRATION_TTL_MS = 10 * 60 * 1000;
export const DEVICE_CLOCK_SKEW_MS = 30 * 1000;
export const DEVICE_BINDING_TTL_MS = 24 * 60 * 60 * 1000;
export const DEVICE_CSV_MAX_BYTES = 10 * 1024 * 1024;
export const DEVICE_CSV_MAX_ROWS = 100_000;
export const DEVICE_CSV_MAX_COLUMNS = 4096;
export const deviceIdempotencyKeySchema = coordinationIdempotencyKeySchema;

// The CNG client accepts RFC UUID versions 1–8, excluding nil and max UUIDs.
const id = z.string().uuid().lowercase().refine((value) => /^[1-8]$/.test(value[14]));
const version = z.number().int().positive().max(2147483647);
const digest = coordinationRevisionSchema;
const instant = z.number().int().positive().max(253402300799999); // Unix ms through year 9999
const timestamp = z.string().max(35).datetime({ offset: true });
const userId = z.string().min(1).max(255).regex(/^[^\s\u0000-\u001f\u007f]+$/u);

// Canonical unpadded base64url, including zero unused bits in the last sextet.
// Keys are big-endian P-256 X || Y. SHA-256 signatures are IEEE P1363 r || s.
// The crypto provider must import the point and verify the signature before use.
const random32 = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const raw64 = z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);
const capability = {
  protocol: z.literal("cap/1"), capability: z.literal("inspect_csv@1"), scope: random32,
};
const signed = { ...capability, issuedAt: instant, signature: raw64 };
const bound = { ...signed, companyId: id, bindingId: id, generation: version, deviceFingerprint: digest };

// A root only. The client must separately pin the origin and server key, and
// require explicit confirmation of the private SSH tunnel for the HTTP case.
export const deviceOriginSchema = z.string().min(1).max(300).refine((value) => {
  if (value === "http://127.0.0.1:17127") return true;
  if (!/^https:\/\/[a-z0-9.:[\]-]+$/.test(value)) return false;
  const url = URL.parse(value);
  if (!url || url.origin !== value || url.port === "0") return false;
  return url.hostname.startsWith("[") || (url.hostname.length <= 253 && url.hostname.split(".")
    .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)));
});

export const deviceRegistrationSchema = z.strictObject({
  ...signed, kind: z.literal("register"), devicePublicKey: raw64, pairingCode: random32,
});
export const devicePairingSchema = z.strictObject({
  ...bound, kind: z.literal("pair"), registrationHash: digest, serverPublicKey: raw64,
  origin: deviceOriginSchema, expiresAt: instant,
}).refine((p) => p.expiresAt > p.issuedAt && p.expiresAt - p.issuedAt <= DEVICE_BINDING_TTL_MS);

export const deviceLeaseSchema = z.strictObject({
  jobId: id, issueId: id, cardVersion: version, fencingToken: version, nonce: random32, expiresAt: instant,
});

// No path, name, contents, diagnostics or extensible arguments cross this boundary.
export const deviceResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("succeeded"), bytes: z.number().int().min(1).max(DEVICE_CSV_MAX_BYTES),
    sha256: digest, rows: version.max(DEVICE_CSV_MAX_ROWS), columns: version.max(DEVICE_CSV_MAX_COLUMNS),
  }).refine((r) => r.rows <= r.bytes && r.rows * r.columns <= r.bytes + 1),
  z.strictObject({ status: z.enum(["failed", "declined"]) }),
]);

const request = { ...bound, kind: z.literal("request"), requestId: id };
export const deviceRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...request, action: z.enum(["confirm", "poll"]), lease: z.null(), result: z.null() }),
  z.strictObject({ ...request, action: z.literal("check"), lease: deviceLeaseSchema, result: z.null() }),
  z.strictObject({ ...request, action: z.literal("complete"), lease: deviceLeaseSchema, result: deviceResultSchema }),
]);

// A lookup can acknowledge a prior completion after lease expiry. Only a
// current "leased" response to an eligible request permits work. Live expiry,
// authority, request correlation and replay checks belong to the endpoints.
const response = { ...bound, kind: z.literal("response"), requestId: id, requestHash: digest };
export const deviceResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...response, status: z.enum(["confirmed", "idle", "stopped"]), lease: z.null() }),
  z.strictObject({ ...response, status: z.enum(["leased", "accepted"]), lease: deviceLeaseSchema }),
]).refine((r) => r.status !== "leased" || r.lease.expiresAt > r.issuedAt);

export type DeviceRegistration = z.infer<typeof deviceRegistrationSchema>;
export type DevicePairing = z.infer<typeof devicePairingSchema>;
export type DeviceLease = z.infer<typeof deviceLeaseSchema>;
export type DeviceResult = z.infer<typeof deviceResultSchema>;
export type DeviceRequest = z.infer<typeof deviceRequestSchema>;
export type DeviceResponse = z.infer<typeof deviceResponseSchema>;

type SigningInput<T> = T extends unknown ? Omit<T, "signature"> & { signature?: string } : never;

/**
 * For a strict cap/1 message, sign the UTF-8 bytes of compact JSON with
 * ordinally sorted keys at every level, omitting only the outer signature.
 * All wire strings are ASCII with no escaping, all numbers are safe integers.
 * registrationHash/requestHash are lower-case hex SHA-256 of these same bytes.
 * deviceFingerprint is lower-case hex SHA-256 of the raw 64 public key bytes.
 */
export function deviceSigningText(
  { signature: _signature, ...payload }: SigningInput<DeviceRegistration | DevicePairing | DeviceRequest | DeviceResponse>,
): string {
  return JSON.stringify(payload, (_key, value) =>
    value !== null && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
}

// Workbench commands are authenticated by the existing coordination session.
// Actor, session, server origin, generation of the member and grants are never
// supplied as authority by the caller.
const card = { issueId: id, expectedVersion: version };
const binding = { bindingId: id, generation: version };
const job = { ...card, jobId: id, jobVersion: version };
export const deviceCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("pair"), ...card, registration: deviceRegistrationSchema }),
  z.strictObject({ action: z.literal("revoke"), ...binding }),
  z.strictObject({ action: z.literal("start"), ...binding, ...card }),
  z.strictObject({ action: z.enum(["cancel", "retry"]), ...job }),
]);

export const deviceBindingSchema = z.strictObject({
  id, generation: version, deviceFingerprint: digest, status: z.enum(["pending", "active", "expired", "revoked", "invalid"]),
  expiresAt: timestamp, mine: z.boolean(), issueId: id.nullable(), cardVersion: version.nullable(),
}).refine((b) => b.mine ? b.issueId !== null && b.cardVersion !== null : b.issueId === null && b.cardVersion === null);

export const deviceJobSchema = z.strictObject({
  id, version, issueId: id, cardVersion: version, bindingId: id,
  status: z.enum(["waiting", "leased", "succeeded", "failed", "declined", "cancelled", "expired"]),
  createdAt: timestamp, leaseExpiresAt: timestamp.nullable(), result: deviceResultSchema.nullable(),
}).refine((job) => {
  if ((job.status === "leased") !== (job.leaseExpiresAt !== null)) return false;
  return job.status === "succeeded" || job.status === "failed" || job.status === "declined"
    ? job.result?.status === job.status
    : job.result === null;
});

export const deviceBoardSchema = z.strictObject({
  companyId: id, userId, viewerRevision: coordinationRevisionSchema, accessExpiresAt: timestamp.nullable(),
  enabled: z.boolean(), canManage: z.boolean(),
  bindings: z.array(deviceBindingSchema).max(100), jobs: z.array(deviceJobSchema).max(100),
}).refine((board) => {
  const bindings = new Map(board.bindings.map((b) => [b.id, b]));
  if (bindings.size !== board.bindings.length || new Set(board.jobs.map((j) => j.id)).size !== board.jobs.length) {
    return false;
  }
  if (board.bindings.some((b) => (!b.mine && !board.canManage)
    || (!board.enabled && (b.status === "active" || b.status === "pending")))) return false;
  const inFlight = new Set<string>();
  return board.jobs.every((job) => {
    const b = bindings.get(job.bindingId);
    if (!b?.mine || b.status !== "active" || b.issueId !== job.issueId || b.cardVersion !== job.cardVersion) return false;
    if (job.status === "waiting" || job.status === "leased") {
      if (inFlight.has(job.bindingId)) return false;
      inFlight.add(job.bindingId);
    }
    return !job.leaseExpiresAt || Date.parse(job.leaseExpiresAt) <= Date.parse(b.expiresAt);
  });
});

export const deviceWriteResultSchema = z.strictObject({
  board: deviceBoardSchema, receipt: z.strictObject({ id, replayed: z.boolean() }), pairing: devicePairingSchema.nullable(),
}).refine(({ board, pairing }) => !pairing || (board.enabled && pairing.companyId === board.companyId
  && board.bindings.some((b) => b.mine && b.status === "pending" && b.id === pairing.bindingId
    && b.generation === pairing.generation && b.deviceFingerprint === pairing.deviceFingerprint
    && Date.parse(b.expiresAt) === pairing.expiresAt)));

export type DeviceCommand = z.infer<typeof deviceCommandSchema>;
export type DeviceBinding = z.infer<typeof deviceBindingSchema>;
export type DeviceJob = z.infer<typeof deviceJobSchema>;
export type DeviceBoard = z.infer<typeof deviceBoardSchema>;
export type DeviceWriteResult = z.infer<typeof deviceWriteResultSchema>;
