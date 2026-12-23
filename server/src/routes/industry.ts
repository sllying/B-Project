import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { industryRevisionSchema, isUuidLike } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { industryService } from "../services/industry/index.js";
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
      !actor.userId || actor.userId === "local-board" || actor.keyId || actor.agentId ||
      actor.onBehalfOfUserId || actor.authorizingUserId) throw invisible();
  assertBoard(req);
  try {
    assertCompanyAccess(req, companyId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) throw invisible();
    throw error;
  }
  if (req.get("X-Coordination-User-Id") !== actor.userId) throw changedViewer();
  return { companyId, userId: actor.userId, sessionId: actor.sessionId };
}

function revision(req: Request) {
  const value = industryRevisionSchema.safeParse(req.get("X-Coordination-Revision"));
  if (!value.success) throw changedViewer();
  return value.data;
}

export function industryRoutes(db: Db) {
  const router = Router();
  const base = "/companies/:companyId/industry";
  const service = industryService(db);
  router.use(base, (_req, res, next) => {
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    next();
  });
  router.get(base, async (req, res) => {
    res.json(await service.board(principal(req)));
  });
  router.get(`${base}/quotes/:quoteId`, async (req, res) => {
    res.json(await service.detail(principal(req), revision(req), resourceId(req.params.quoteId)));
  });
  router.post(`${base}/commands`, async (req, res) => {
    res.json(await service.command(principal(req), revision(req), req.body, req.get("Idempotency-Key")));
  });
  return router;
}
