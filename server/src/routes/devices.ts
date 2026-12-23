import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { coordinationRevisionSchema, deviceOriginSchema, isUuidLike } from "@paperclipai/shared";
import { forbidden, HttpError } from "../errors.js";
import { trustedBoardMutationOrigin } from "../middleware/board-mutation-guard.js";
import { parseTrustProxyEnv } from "../middleware/trust-proxy.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { deviceService } from "../services/devices/index.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";
import { assertDeviceTransport } from "./device-commands.js";

type Runtime = {
  deploymentMode: string;
  deploymentExposure: string;
  authReady: boolean;
  authPublicBaseUrl?: string;
};

// Never derive a pairing origin from request headers. Keep the workbench
// available for revocation when admission or device traffic is switched off.
export function deviceOrigin(runtime: Runtime, env: NodeJS.ProcessEnv = process.env) {
  const origin = deviceOriginSchema.safeParse(env.PAPERCLIP_PUBLIC_URL);
  if (!origin.success || origin.data !== runtime.authPublicBaseUrl ||
      env.BPROJECT_DEVICES_ENABLED !== "1" || env.BPROJECT_MANUAL_ONLY !== "1" ||
      env.PAPERCLIP_ADAPTERS !== "[]" || runtime.deploymentMode !== "authenticated" || !runtime.authReady ||
      (env.PAPERCLIP_AUTH_BASE_URL_MODE !== undefined && env.PAPERCLIP_AUTH_BASE_URL_MODE !== "explicit")) return null;
  const proxy = parseTrustProxyEnv(env.TRUST_PROXY);
  if (proxy !== undefined && (!Array.isArray(proxy) || proxy.some((entry) => /\/0+$/.test(entry)))) return null;
  if (origin.data.startsWith("http:") && (runtime.deploymentExposure !== "private" || proxy !== undefined)) return null;
  return origin.data;
}

function viewer(req: Request) {
  assertAuthenticated(req);
  const companyId = String(req.params.companyId).toLowerCase();
  const { actor } = req;
  if (!isUuidLike(companyId) || companyId !== companyId.trim() ||
      actor.type !== "board" || actor.source !== "session" || !actor.sessionId ||
      !actor.userId || actor.userId === "local-board" || actor.keyId || actor.agentId || actor.runId ||
      actor.onBehalfOfUserId || actor.authorizingUserId || actor.identityContextId) throw invisible();
  assertBoard(req);
  try {
    assertCompanyAccess(req, companyId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) throw invisible();
    throw error;
  }
  const revision = coordinationRevisionSchema.safeParse(req.get("X-Coordination-Revision"));
  if (!revision.success || req.get("X-Coordination-User-Id") !== actor.userId) throw changedViewer();
  const principal = { companyId, userId: actor.userId, sessionId: actor.sessionId };
  return { principal, revision: revision.data };
}

export function deviceRoutes(db: Db, origin: string | null) {
  const router = Router();
  const service = deviceService(db, origin);
  const base = "/companies/:companyId/devices";
  router.use(base, (_req, res, next) => {
    res.set({ "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" });
    next();
  });
  router.get(base, async (req, res) => {
    const { principal, revision } = viewer(req);
    if (origin) assertDeviceTransport(req, origin);
    res.json(await service.board(principal, revision));
  });
  for (const [path, operation] of [["commands", service.command], ["receipt", service.receipt]] as const) {
    router.post(`${base}/${path}`, async (req, res) => {
      const { principal, revision } = viewer(req);
      if (origin) {
        assertDeviceTransport(req, origin);
        if ((req.get("Origin") ?? trustedBoardMutationOrigin(req)) !== origin) throw forbidden();
      }
      const raw = (req as Request & { rawBody?: Buffer }).rawBody;
      res.json(await operation(principal, revision, raw, req.get("Idempotency-Key")));
    });
  }
  return router;
}
