import {
  continuityBoardSchema,
  continuityCatalogInputSchema,
  continuityCatalogSchema,
  continuitySnapshotInputSchema,
  continuitySnapshotSchema,
  type ContinuityCatalogInput,
  type ContinuitySnapshotInput,
  type ContinuityViewer,
} from "@paperclipai/shared";
import { ApiError, requestResponse } from "./client";
import { readApiJson } from "./response";

export function accessDeadline(...values: (string | null)[]) {
  return Math.min(...values.map(value => value === null ? Infinity : Date.parse(value)));
}

export function requireViewer(expected: ContinuityViewer, actual: ContinuityViewer, now = Date.now()) {
  if (expected.companyId !== actual.companyId || expected.userId !== actual.userId
    || expected.viewerRevision !== actual.viewerRevision) {
    throw new ApiError("登录身份或成员权限已变化", 412, null);
  }
  if (!(now < accessDeadline(expected.accessExpiresAt, actual.accessExpiresAt))) {
    throw new ApiError("授权已到期", 403, null);
  }
}

// Keep per-viewer reads out of the path-only coalescing client and all caches.
async function read(
  viewer: ContinuityViewer,
  signal: AbortSignal,
  request?: { path: "catalog"; body: ContinuityCatalogInput } | { path: "snapshot"; body: ContinuitySnapshotInput },
) {
  requireViewer(viewer, viewer);
  const root = `/companies/${encodeURIComponent(viewer.companyId)}/continuity`;
  const response = await requestResponse(request ? `${root}/${request.path}` : root, {
    method: request ? "POST" : "GET",
    body: request ? JSON.stringify(request.body) : undefined,
    headers: {
      "X-Coordination-User-Id": viewer.userId,
      "X-Coordination-Revision": viewer.viewerRevision,
    },
    cache: "no-store", mode: "same-origin", redirect: "error", credentials: "same-origin",
    signal: typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal,
  });
  const payload = await readApiJson(response);
  signal.throwIfAborted();
  return payload;
}

export class ContinuityMismatch extends Error {}

export const continuityApi = {
  async board(viewer: ContinuityViewer, signal: AbortSignal) {
    const result = continuityBoardSchema.safeParse(await read(viewer, signal));
    if (!result.success) throw new ContinuityMismatch();
    requireViewer(viewer, result.data, Math.max(Date.now(), Date.parse(result.data.asOf)));
    return result.data;
  },

  async catalog(viewer: ContinuityViewer, input: ContinuityCatalogInput, signal: AbortSignal) {
    const body = continuityCatalogInputSchema.parse(input);
    const result = continuityCatalogSchema.safeParse(await read(viewer, signal, { path: "catalog", body }));
    if (!result.success || result.data.kind !== body.kind) throw new ContinuityMismatch();
    requireViewer(viewer, result.data);
    return result.data;
  },

  async snapshot(viewer: ContinuityViewer, input: ContinuitySnapshotInput, signal: AbortSignal) {
    const body = continuitySnapshotInputSchema.parse(input);
    const result = continuitySnapshotSchema.safeParse(await read(viewer, signal, { path: "snapshot", body }));
    if (!result.success) throw new ContinuityMismatch();
    const { manifest } = result.data;
    requireViewer(viewer, manifest);
    const selected = new Map(body.items.map(item => [item.id, item.version]));
    if (manifest.kind !== body.kind || manifest.items.length !== selected.size
      || manifest.items.some(item => selected.get(item.id) !== item.version)) throw new ContinuityMismatch();
    return result.data;
  },
};
