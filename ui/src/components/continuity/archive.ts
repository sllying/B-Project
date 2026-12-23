import type {
  CompanyPortabilityFileEntry, ContinuityBoard, ContinuityCatalog, ContinuityCatalogInput, ContinuitySnapshot, ContinuitySnapshotInput,
} from "@paperclipai/shared";
import { accessDeadline, continuityApi, ContinuityMismatch, requireViewer } from "@/api/continuity";

const encoder = new TextEncoder();

function bytesOf(entry: CompanyPortabilityFileEntry) {
  if (typeof entry === "string") return encoder.encode(entry);
  const raw = atob(entry.data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function verify(bytes: BufferSource, expected: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("") !== expected) {
    throw new ContinuityMismatch();
  }
}

// The API has already parsed the strict shared path, count and size contract.
// Hash exactly the bytes the native ZIP writer will store, including raw attachments.
async function prepare(snapshot: ContinuitySnapshot, check: () => void) {
  const { manifest, files, manifestSha256 } = snapshot;
  const json = JSON.stringify(manifest);
  await verify(encoder.encode(json), manifestSha256);
  let total = 0;
  for (const file of manifest.files) {
    check();
    const bytes = bytesOf(files[file.path]);
    if (bytes.byteLength !== file.bytes) throw new ContinuityMismatch();
    total += bytes.byteLength;
    await verify(bytes, file.sha256);
  }
  if (Object.keys(files).length !== manifest.fileCount || total !== manifest.totalBytes) throw new ContinuityMismatch();
  const { createZipArchive } = await import("@/lib/zip");
  check();
  const name = `continuity-${manifest.kind}-${manifestSha256.slice(0, 12)}`;
  const archive = createZipArchive({
    ...files, "manifest.json": json, "manifest.sha256": `${manifestSha256}  manifest.json\n`,
  }, name);
  return { name, blob: new Blob([new Uint8Array(archive)], { type: "application/zip" }) };
}

// A row can move or disappear even when every byte of the ZIP is valid.
export class SelectionChanged extends ContinuityMismatch {}

function requireSelection(catalog: ContinuityCatalog, input: ContinuitySnapshotInput) {
  const items = new Map(catalog.items.map(item => [item.id, item.version]));
  if (catalog.kind !== input.kind
    || input.items.some(item => items.get(item.id) !== item.version)) throw new SelectionChanged();
}

// A verified attachment index can legitimately report omissions. Do not
// display server text or confuse successful integrity checks with coverage.
function attachmentGaps({ manifest, files }: ContinuitySnapshot) {
  if (manifest.kind !== "issue") return false;
  return manifest.items.some(item => {
    const raw = files[`issue/${item.id}/attachments.json`];
    if (typeof raw !== "string") return true;
    try {
      const index: unknown = JSON.parse(raw);
      return !index || typeof index !== "object" || "reason" in index || !("items" in index)
        || !Array.isArray(index.items) || index.items.some(row => !row || typeof row.path !== "string"
          || !Object.hasOwn(files, row.path) || "reason" in row);
    } catch {
      return true;
    }
  });
}

// One button press, one volume. Never retain a snapshot or URL for later reuse.
export async function downloadVolume(
  board: ContinuityBoard, catalog: ContinuityCatalog, page: ContinuityCatalogInput, input: ContinuitySnapshotInput,
  signal: AbortSignal, checkSession: () => void,
  readBoard: typeof continuityApi.board = continuityApi.board,
) {
  if (!board.canExport || page.kind !== input.kind) throw new ContinuityMismatch();
  requireSelection(catalog, input);
  requireViewer(board, catalog);
  checkSession();
  const snapshot = await continuityApi.snapshot(board, input, signal);
  const { manifest } = snapshot;
  const deadline = accessDeadline(board.accessExpiresAt, board.policy.readOnlyUntil,
    catalog.accessExpiresAt, manifest.accessExpiresAt, manifest.expiresAt);
  function check() {
    signal.throwIfAborted();
    checkSession();
    if (!(Date.now() < deadline)) throw new ContinuityMismatch();
  }
  check();
  const { name, blob } = await prepare(snapshot, check);
  const missingAttachments = attachmentGaps(snapshot);
  check();
  // An individual grant can disappear without changing company ownership.
  // Recheck the selected versions and the current policy after hashing.
  const latest = await continuityApi.catalog(board, page, signal);
  requireSelection(latest, input);
  check();
  const started = Date.now();
  const current = await readBoard(board, signal);
  const asOf = Date.parse(current.asOf);
  const clockOffset = Math.max(0, asOf - started);
  requireViewer(current, latest, Date.now() + clockOffset);
  if (!current.canExport || current.policy.state !== board.policy.state
    || asOf < Date.parse(manifest.createdAt) || Date.now() + clockOffset >= deadline) throw new ContinuityMismatch();
  check();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = name + ".zip";
    check();
    const now = Date.now() + clockOffset;
    requireViewer(current, latest, now);
    if (now >= deadline) throw new ContinuityMismatch();
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return { board: current, catalog: latest, missingAttachments, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes };
}
