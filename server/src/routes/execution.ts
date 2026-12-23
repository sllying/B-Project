import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { coordinationRevisionSchema, isUuidLike } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { executionService } from "../services/execution/index.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";

function resourceId(value: unknown) {
  if (typeof value !== "string" || value !== value.trim() || !isUuidLike(value)) throw invisible();
  return value.toLowerCase();
}

function principal(req: Request) {
  assertAuthenticated(req);
  const companyId = resourceId(req.params.companyId);
  const { actor } = req;
  if (actor.type !== "board" || actor.source !== "session" || !actor.sessionId ||
      !actor.userId || actor.userId === "local-board" || actor.keyId || actor.agentId || actor.runId ||
      actor.onBehalfOfUserId || actor.authorizingUserId || actor.identityContextId) throw invisible();
  assertBoard(req);
  try {
    assertCompanyAccess(req, companyId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) throw invisible();
    throw error;
  }
  // Optimistic identity checks only. withCoordination verifies the real session
  // and current membership, including for instance administrators.
  if (req.get("X-Coordination-User-Id") !== actor.userId) throw changedViewer();
  return { companyId, userId: actor.userId, sessionId: actor.sessionId };
}

function revision(req: Request) {
  const result = coordinationRevisionSchema.safeParse(req.get("X-Coordination-Revision"));
  if (!result.success) throw changedViewer();
  return result.data;
}

export function executionRoutes(db: Db) {
  const router = Router();
  const base = "/companies/:companyId/execution";
  const service = executionService(db);
  router.use(base, (_req, res, next) => {
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    next();
  });
  router.get(base, async (req, res) => {
    res.json(await service.board(principal(req)));
  });
  router.get(`${base}/cards/:issueId`, async (req, res) => {
    res.json(await service.detail(principal(req), resourceId(req.params.issueId)));
  });
  router.post(`${base}/commands`, async (req, res) => {
    res.json(await service.command(principal(req), revision(req), req.body, req.get("Idempotency-Key")));
  });
  // Same request body and headers, but lookup cannot create or dispatch work.
  router.post(`${base}/receipt`, async (req, res) => {
    res.json(await service.receipt(principal(req), revision(req), req.body, req.get("Idempotency-Key")));
  });
  return router;
}
