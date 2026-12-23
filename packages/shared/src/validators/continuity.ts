import { z } from "zod";
import type { CompanyPortabilityFileEntry } from "../types/company-portability.js";
import { coordinationRevisionSchema } from "./coordination.js";
import { executionUnitsSchema } from "./execution.js";

export const CONTINUITY_PAGE_SIZE = 20;
export const CONTINUITY_MAX_ITEMS = 5;
export const CONTINUITY_MAX_FILES = 100;
export const CONTINUITY_MAX_BYTES = 16 * 1024 * 1024;
export const CONTINUITY_SNAPSHOT_TTL_MS = 60_000;

const id = z.string().uuid().toLowerCase();
const digest = coordinationRevisionSchema;
const timestamp = z.string().datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const label = (max: number) => z.string().min(1).max(max)
  .regex(/^[^\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/u)
  .refine((value) => value === value.trim() && !value.includes("://"));

export const continuityViewerSchema = z.strictObject({
  companyId: id, userId: label(255), viewerRevision: coordinationRevisionSchema, accessExpiresAt: timestamp.nullable(),
});

// Service availability and wallet status do not determine contract termination.
// The server refuses expired access before returning any projection.
export const continuityPolicySchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("active"), effectiveAt: z.null(), readOnlyUntil: z.null(),
    retainUntil: z.null(), backupRotateAt: z.null(), pointsPolicy: z.null(),
  }),
  z.strictObject({
    state: z.literal("read_only"), effectiveAt: timestamp, readOnlyUntil: timestamp,
    retainUntil: timestamp, backupRotateAt: timestamp, pointsPolicy: z.literal("manual_review"),
  }),
]).refine((policy) => policy.state === "active" || (
  Date.parse(policy.effectiveAt) < Date.parse(policy.readOnlyUntil)
  && Date.parse(policy.readOnlyUntil) <= Date.parse(policy.retainUntil)
  && Date.parse(policy.retainUntil) <= Date.parse(policy.backupRotateAt)
));

export const continuityLedgerSummarySchema = z.strictObject({
  opened: z.boolean(), entryCount: executionUnitsSchema,
  issuedUnits: executionUnitsSchema, availableUnits: executionUnitsSchema, heldUnits: executionUnitsSchema,
  spentUnits: executionUnitsSchema, expiredUnits: executionUnitsSchema, pendingCount: executionUnitsSchema,
});

export const continuityBoardSchema = continuityViewerSchema.extend({
  asOf: timestamp, policy: continuityPolicySchema, canExport: z.boolean(), ledger: continuityLedgerSummarySchema.nullable(),
}).refine(({ asOf, accessExpiresAt, policy, canExport, ledger }) => {
  if (canExport !== (ledger !== null)) return false;
  const at = Date.parse(asOf);
  if (accessExpiresAt !== null && Date.parse(accessExpiresAt) <= at) return false;
  return policy.state === "active" || (accessExpiresAt !== null && Date.parse(policy.effectiveAt) <= at
    && Date.parse(accessExpiresAt) <= Date.parse(policy.readOnlyUntil));
});

export const continuityKindSchema = z.enum(["issue", "skill", "ledger"]);
export const continuitySelectionSchema = z.strictObject({ id, version: digest });
export const continuityCatalogItemSchema = continuitySelectionSchema.extend({ label: label(160) });
const cursor = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_.-]+$/);
const uniqueIds = (items: { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length;

export const continuityCatalogInputSchema = z.strictObject({ kind: continuityKindSchema, cursor: cursor.optional() });
export const continuityCatalogSchema = continuityViewerSchema.extend({
  kind: continuityKindSchema,
  items: z.array(continuityCatalogItemSchema).max(CONTINUITY_PAGE_SIZE).refine(uniqueIds),
  nextCursor: cursor.nullable(),
});
export const continuitySnapshotInputSchema = z.strictObject({
  kind: continuityKindSchema,
  items: z.array(continuitySelectionSchema).min(1).max(CONTINUITY_MAX_ITEMS).refine(uniqueIds),
});

// Only server-generated names may reach the ZIP writer. No source paths, titles or URLs.
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const path = z.string().regex(new RegExp(
  "^(?:issue/" + uuid + "/(?:(?:task|events|acceptance|attachments)\\.json|quotes\\.csv|attachment-" + uuid + "\\.bin)"
  + "|skill/" + uuid + "/(?:version\\.json|(?:skill|file-[0-9]{1,3})\\.txt)"
  + "|ledger/" + uuid + "/ledger\\.json)$",
));
const bytes = z.number().int().nonnegative().max(CONTINUITY_MAX_BYTES);
export const continuityManifestFileSchema = z.strictObject({ path, bytes, sha256: digest });

// The parsed field order defines the UTF-8 JSON.stringify bytes for manifestSha256.
// fileCount and totalBytes cover the payload only, excluding the manifest itself.
export const continuityManifestSchema = continuityViewerSchema.extend({
  ...continuitySnapshotInputSchema.shape,
  createdAt: timestamp, expiresAt: timestamp,
  fileCount: z.number().int().min(1).max(CONTINUITY_MAX_FILES), totalBytes: bytes,
  files: z.array(continuityManifestFileSchema).min(1).max(CONTINUITY_MAX_FILES),
}).refine(({ createdAt, expiresAt, accessExpiresAt }) => {
  const end = Date.parse(expiresAt);
  const ttl = end - Date.parse(createdAt);
  return ttl > 0 && ttl <= CONTINUITY_SNAPSHOT_TTL_MS && (accessExpiresAt === null || end <= Date.parse(accessExpiresAt));
}).refine(({ kind, items, files, fileCount, totalBytes }) => {
  if (files.length !== fileCount || new Set(files.map((file) => file.path)).size !== fileCount
      || files.reduce((total, file) => total + file.bytes, 0) !== totalBytes) return false;
  const included = new Set(files.map((file) => file.path.slice(0, file.path.lastIndexOf("/"))));
  return included.size === items.length && items.every((item) => included.has(kind + "/" + item.id));
});

// Keep the native file representation but reject extra binary metadata, malformed
// padding and non-canonical trailing bits. Avoid a repeated group on large inputs.
const base64 = z.string().max(4 * Math.ceil(CONTINUITY_MAX_BYTES / 3)).regex(/^[A-Za-z0-9+/]*={0,2}$/)
  .refine((data) => data.length % 4 === 0 && (!data.endsWith("=")
    || (data.endsWith("==") ? /[AQgw]==$/.test(data) : /[AEIMQUYcgkosw048]=$/.test(data))));
const fileEntry: z.ZodType<CompanyPortabilityFileEntry> = z.union([
  z.string().max(CONTINUITY_MAX_BYTES).refine((text) => !/[\ud800-\udfff]/u.test(text)),
  z.strictObject({ encoding: z.literal("base64"), data: base64, contentType: z.literal("application/octet-stream").optional() }),
]);
function byteLength(entry: CompanyPortabilityFileEntry) {
  if (typeof entry === "string") return new TextEncoder().encode(entry).byteLength;
  return entry.data.length / 4 * 3 - (entry.data.endsWith("==") ? 2 : entry.data.endsWith("=") ? 1 : 0);
}

// Check the original keys first. Zod's record parser silently drops __proto__.
const payload = z.preprocess((value) => {
  if (value && typeof value === "object" && (Object.hasOwn(value, "__proto__")
      || Object.keys(value).length > CONTINUITY_MAX_FILES)) return undefined;
  return value;
}, z.record(path, fileEntry));

// The service and browser separately verify hashes, the requested selection,
// current viewer and wall clock before handing off any bytes.
export const continuitySnapshotSchema = z.strictObject({
  manifest: continuityManifestSchema, manifestSha256: digest, files: payload,
}).refine(({ manifest, files }) => Object.keys(files).length === manifest.fileCount
  && manifest.files.every((file) => Object.hasOwn(files, file.path)
    && file.path.endsWith(".bin") === (typeof files[file.path] !== "string")
    && byteLength(files[file.path]) === file.bytes));

export type ContinuityViewer = z.infer<typeof continuityViewerSchema>;
export type ContinuityPolicy = z.infer<typeof continuityPolicySchema>;
export type ContinuityLedgerSummary = z.infer<typeof continuityLedgerSummarySchema>;
export type ContinuityBoard = z.infer<typeof continuityBoardSchema>;
export type ContinuityKind = z.infer<typeof continuityKindSchema>;
export type ContinuitySelection = z.infer<typeof continuitySelectionSchema>;
export type ContinuityCatalogItem = z.infer<typeof continuityCatalogItemSchema>;
export type ContinuityCatalogInput = z.infer<typeof continuityCatalogInputSchema>;
export type ContinuityCatalog = z.infer<typeof continuityCatalogSchema>;
export type ContinuitySnapshotInput = z.infer<typeof continuitySnapshotInputSchema>;
export type ContinuityManifestFile = z.infer<typeof continuityManifestFileSchema>;
export type ContinuityManifest = z.infer<typeof continuityManifestSchema>;
export type ContinuitySnapshot = z.infer<typeof continuitySnapshotSchema>;
