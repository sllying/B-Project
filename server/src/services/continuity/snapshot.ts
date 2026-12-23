import { isDeepStrictEqual } from "node:util";
import {
  CONTINUITY_MAX_BYTES, CONTINUITY_MAX_ITEMS, CONTINUITY_SNAPSHOT_TTL_MS,
  continuityManifestSchema, continuitySnapshotInputSchema, continuitySnapshotSchema,
  type ContinuitySnapshot, type ContinuitySnapshotInput,
} from "@paperclipai/shared";
import { badRequest, unprocessable } from "../../errors.js";
import { changedSelection, readContinuity } from "./access.js";
import type { ContinuityContext, ContinuityRead, ContinuityRequest } from "./context.js";
import { createVolume, sha256, volumeLimit } from "./files.js";
import { issueSnapshot } from "./issues.js";
import { ledgerSnapshot } from "./ledger.js";
import { skillSnapshot } from "./skills.js";

const projections = { issue: issueSnapshot, ledger: ledgerSnapshot, skill: skillSnapshot };
const maxResponseBytes = 2 * CONTINUITY_MAX_BYTES + 64 * 1024;

async function project(ctx: ContinuityContext, input: ContinuitySnapshotInput, retain: boolean) {
  const volume = createVolume(input.kind, retain);
  // Follow the native Issue lock order even if the user clicked out of order.
  // Manifest selections retain the caller's order, paths have a stable sort.
  for (const item of [...input.items].sort((a, b) => a.id.localeCompare(b.id))) {
    ctx.signal.throwIfAborted();
    const before = volume.fileCount;
    await projections[input.kind](ctx, item, volume.forItem(item.id));
    if (volume.fileCount === before) throw unprocessable("所选项目缺少可核对的文件，请刷新后重试。");
  }
  return volume.finish();
}

function assemble(input: ContinuitySnapshotInput, { viewer, asOf, data }: ContinuityRead<Awaited<ReturnType<typeof project>>>) {
  const createdAt = new Date(asOf);
  const deadline = Math.min(
    createdAt.getTime() + CONTINUITY_SNAPSHOT_TTL_MS,
    viewer.accessExpiresAt === null ? Infinity : Date.parse(viewer.accessExpiresAt),
  );
  const manifest = continuityManifestSchema.parse({
    ...viewer, kind: input.kind, items: input.items, createdAt: createdAt.toISOString(), expiresAt: new Date(deadline).toISOString(),
    fileCount: data.manifestFiles.length, totalBytes: data.totalBytes, files: data.manifestFiles,
  });
  const value = continuitySnapshotSchema.parse({
    manifest, manifestSha256: sha256(JSON.stringify(manifest)), files: data.files,
  });
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > maxResponseBytes) throw volumeLimit();
  return { value, bytes: Buffer.from(encoded) };
}

export async function snapshotForDelivery(
  request: ContinuityRequest, body: ContinuitySnapshotInput,
): Promise<{ value: ContinuitySnapshot; bytes: Buffer }> {
  if (Array.isArray(body?.items) && body.items.length > CONTINUITY_MAX_ITEMS) throw volumeLimit();
  const parsed = continuitySnapshotInputSchema.safeParse(body);
  if (!parsed.success) throw badRequest("请明确选择同一类别的项目和当前版本，不能重复选择。");
  const input = parsed.data;
  return readContinuity(request, "snapshot",
    (ctx) => project(ctx, input, true),
    (captured) => assemble(input, captured),
    async (ctx, data) => {
      // Re-read the original bytes as well as each projection's selected
      // version. Even a replaced file of the same size invalidates this volume.
      const current = await project(ctx, input, false);
      if (!isDeepStrictEqual(current.manifestFiles, data.manifestFiles)) throw changedSelection();
    });
}
