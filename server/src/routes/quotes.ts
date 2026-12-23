import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { isUuidLike, quoteListQuerySchema } from "@paperclipai/shared";
import { HttpError, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { createCompanySearchRateLimiter } from "../services/company-search-rate-limit.js";
import { invisible } from "../services/quote-workflow.js";
import { quoteService } from "../services/quotes.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";

function principal(req: Request) {
  assertAuthenticated(req);
  const companyId = String(req.params.companyId).toLowerCase();
  if (!isUuidLike(companyId) || req.actor.type !== "board" || req.actor.source !== "session" ||
    !req.actor.userId || !req.actor.sessionId || req.actor.userId === "local-board" ||
    req.actor.onBehalfOfUserId || req.actor.agentId || req.actor.keyId || req.actor.authorizingUserId) throw invisible();
  assertBoard(req);
  try {
    assertCompanyAccess(req, companyId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) throw invisible();
    throw error;
  }
  return { companyId, userId: req.actor.userId, sessionId: req.actor.sessionId };
}

function quoteId(req: Request) {
  const id = String(req.params.quoteId).toLowerCase();
  if (!isUuidLike(id)) throw invisible();
  return id;
}

function version(res: Response, value: number) {
  return res.set("ETag", `"${value}"`);
}

export function quoteRoutes(db: Db) {
  const router = Router();
  const service = quoteService(db);
  const pricingLimit = createCompanySearchRateLimiter();
  const base = "/companies/:companyId/quotes";
  const single = `${base}/:quoteId`;

  router.use(base, (_req, res, next) => {
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    next();
  });

  router.get(base, async (req, res) => {
    const actor = principal(req);
    const parsed = quoteListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw unprocessable("请检查工单编号");
    res.json(await service.list(actor, parsed.data.issueId));
  });

  router.post(base, async (req, res) => {
    const actor = principal(req);
    const result = await service.create(actor, req.body, req.get("Idempotency-Key"));
    version(res, result.quote.version).status(result.receipt.replayed ? 200 : 201).json(result);
  });

  router.get(single, async (req, res) => {
    const result = await service.get(principal(req), quoteId(req));
    version(res, result.version).json(result);
  });

  router.post(`${single}/commands`, async (req, res) => {
    const actor = principal(req);
    const id = quoteId(req);
    if (req.body?.action === "price") {
      const rate = pricingLimit.consume({ companyId: actor.companyId, actorType: "board", actorId: actor.userId });
      if (!rate.allowed) {
        logger.warn({ companyId: actor.companyId, userId: actor.userId }, "Quote pricing request rate exceeded");
        res.set("Retry-After", String(rate.retryAfterSeconds)).status(429).json({ error: "操作频繁，请稍后重试" });
        return;
      }
    }
    const result = await service.command(actor, id, req.body, req.get("Idempotency-Key"), req.get("If-Match"));
    version(res, result.quote.version).json(result);
  });

  router.get(`${single}/export`, async (req, res) => {
    const actor = principal(req);
    const id = quoteId(req);
    const csv = await service.export(actor, id);
    res.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="quote-${id}.csv"`,
    }).send(csv);
  });

  return { router, close: service.close };
}
