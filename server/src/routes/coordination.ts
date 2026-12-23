import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { coordinationRevisionSchema, isUuidLike } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { coordinationService } from "../services/coordination/index.js";
import type { PuqiDeployment } from "../services/puqi-workspace.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";

function principal(req: Request) {
  assertAuthenticated(req);
  const companyId = String(req.params.companyId).toLowerCase();
  const actor = req.actor;
  if (!isUuidLike(companyId) || companyId !== companyId.trim() || actor.type !== "board" || actor.source !== "session" ||
    !actor.userId || actor.userId === "local-board" || !actor.sessionId ||
    actor.onBehalfOfUserId || actor.authorizingUserId || actor.agentId || actor.keyId) throw invisible();
  assertBoard(req);
  try {
    assertCompanyAccess(req, companyId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) throw invisible();
    throw error;
  }
  // Optimistic identity precondition only. Neither header supplies authority.
  if (req.get("X-Coordination-User-Id") !== actor.userId) throw changedViewer();
  return { companyId, userId: actor.userId, sessionId: actor.sessionId };
}

function revision(req: Request) {
  const result = coordinationRevisionSchema.safeParse(req.get("X-Coordination-Revision"));
  if (!result.success) throw changedViewer();
  return result.data;
}

export function coordinationRoutes(db: Db, deployment?: PuqiDeployment) {
  const router = Router();
  const service = coordinationService(db, deployment);
  const base = "/companies/:companyId/coordination";
  router.use(base, (_req, res, next) => {
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    next();
  });

  router.get(base, async (req, res) => {
    res.json(await service.board(principal(req)));
  });
  router.get(`${base}/cards/:issueId`, async (req, res) => {
    const actor = principal(req);
    const issueId = String(req.params.issueId).toLowerCase();
    if (!isUuidLike(issueId) || issueId !== issueId.trim()) throw invisible();
    res.json(await service.detail(actor, revision(req), issueId));
  });
  router.get(`${base}/notes`, async (req, res) => {
    res.json(await service.notes(principal(req), revision(req)));
  });
  router.post(`${base}/commands`, async (req, res) => {
    res.json(await service.command(principal(req), revision(req), req.body, req.get("Idempotency-Key")));
  });
  return router;
}
