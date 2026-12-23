import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { coordinationRevisionSchema, isUuidLike } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import type { BprojectSlackInstallationReader } from "../services/chat-channels/slack/bproject-installation.js";
import { channelService } from "../services/coordination/channels.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";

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

export function coordinationChannelRoutes(db: Db, installation: BprojectSlackInstallationReader) {
  const router = Router();
  const service = channelService(db, installation);
  const base = "/companies/:companyId/coordination/channels/slack";
  router.use(base, (_req, res, next) => {
    // A one-time code must also bypass the API compression buffer.
    res.set({ "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" });
    next();
  });
  router.get(base, async (req, res) => {
    const { principal, revision } = viewer(req);
    res.json(await service.board(principal, revision));
  });
  router.post(`${base}/commands`, async (req, res) => {
    const { principal, revision } = viewer(req);
    res.json(await service.command(principal, revision, req.body, req.get("Idempotency-Key")));
  });
  router.post(`${base}/receipt`, async (req, res) => {
    const { principal, revision } = viewer(req);
    res.json(await service.receipt(principal, revision, req.body, req.get("Idempotency-Key")));
  });
  return router;
}
