import { raw, Router, type Request, type RequestHandler, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared/agent-url-key";
import { parseAssistantJson } from "@paperclipai/shared/validators/assistant-artifact";
import { assistantHandoffIdempotencyKeySchema } from "@paperclipai/shared/validators/assistant-handoffs";
import { coordinationRevisionSchema } from "@paperclipai/shared/validators/coordination";
import { badRequest, HttpError, unprocessable, unsupportedMediaType } from "../errors.js";
import { assistantHandoffService } from "../services/assistant-handoffs/index.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess, hasCompanyAccess } from "./authz.js";

const base = "/companies/:companyId/assistant-handoffs";
const readBytes = raw({ type: () => true, limit: 72 * 1024, inflate: false });

function header(req: Request, name: string) {
  const entries = req.headersDistinct[name];
  return entries?.length === 1 ? entries[0] : undefined;
}

// Before the global JSON parser and actor middleware. Do not resolve bearer
// credentials or produce agent activity for a private browser-only operation.
export const assistantHandoffIngress: RequestHandler = (req, res, next) => {
  res.set({ "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" });
  // Reject malformed paths here, before a company segment such as "import"
  // can select the much larger company-portability body parser.
  const route = /^\/api\/companies\/([^/]+)\/assistant-handoffs(?:\/(commands|receipt))?\/?$/i.exec(req.originalUrl);
  if (!route || !isUuidLike(route[1]) || req.method !== (route[2] ? "POST" : "GET")) throw invisible();
  const headers = req.headersDistinct;
  if (req.method === "GET" && (headers["transfer-encoding"] ||
      (headers["content-length"] && header(req, "content-length") !== "0"))) throw invisible();
  if (headers["sec-fetch-site"] && header(req, "sec-fetch-site") !== "same-origin") throw invisible();
  if (headers.authorization || headers["proxy-authorization"] || headers["x-api-key"] || headers["x-paperclip-run-id"] ||
      headers["x-paperclip-source-run-token"] || Object.keys(headers).some((key) => key.startsWith("x-paperclip-cloud-"))) {
    throw invisible();
  }
  next();
};

function viewer(req: Request) {
  assertAuthenticated(req);
  const companyId = String(req.params.companyId).toLowerCase();
  const { actor } = req;
  if (!isUuidLike(companyId) || companyId !== companyId.trim() ||
      actor.type !== "board" || actor.source !== "session" || !actor.sessionId ||
      !actor.userId || actor.userId === "local-board" || actor.keyId || actor.agentId || actor.runId ||
      actor.onBehalfOfUserId || actor.authorizingUserId || actor.identityContextId || actor.onBehalfOfMemberships ||
      actor.keyScope || actor.keyCompanyId || actor.keyLockedProfile || actor.keyScopes ||
      !hasCompanyAccess(req, companyId) ||
      (actor.memberships && !actor.memberships.some((m) => m.companyId === companyId && m.status === "active"))) {
    throw invisible();
  }
  assertBoard(req);
  const revision = coordinationRevisionSchema.safeParse(header(req, "x-coordination-revision"));
  if (!revision.success || header(req, "x-coordination-user-id") !== actor.userId) throw changedViewer();
  // P2 rechecks this original session, active membership and generation under lock.
  return { principal: { companyId, userId: actor.userId, sessionId: actor.sessionId }, revision: revision.data };
}

async function commandBody(req: Request, res: Response) {
  if (req.headersDistinct["content-encoding"] ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(header(req, "content-type") ?? "")) {
    throw unsupportedMediaType("Expected UTF-8 JSON");
  }
  await new Promise<void>((resolve, reject) => {
    readBytes(req, res, (error?: unknown) => error ? reject(error) : resolve());
  });
  const bytes: unknown = req.body;
  req.body = undefined;
  if (!Buffer.isBuffer(bytes)) throw badRequest("Expected JSON bytes");
  let text: string;
  try {
    // Keep a BOM visible to the strict parser. Never repair invalid byte sequences.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw badRequest("Invalid UTF-8");
  }
  const body = parseAssistantJson(text);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Invalid JSON");
  return body;
}

// Do not generate a representation ETag or reuse an earlier projection on a 304.
function respond(res: Response, projection: unknown) {
  res.type("application/json").end(JSON.stringify(projection));
}

export function assistantHandoffRoutes(
  db: Db, runtime: { deploymentMode: string; authReady: boolean }, env: NodeJS.ProcessEnv = process.env,
) {
  if (runtime.deploymentMode !== "authenticated" || env.BPROJECT_MANUAL_ONLY !== "1") return null;
  // A disabled manual workbench still needs redacted status and revocation.
  const enabled = runtime.authReady && env.PAPERCLIP_ADAPTERS === "[]" && env.BPROJECT_CARD_RISK_ENABLED !== "1";
  const service = assistantHandoffService(db, enabled);
  const router = Router();
  router.get(base, async (req, res) => {
    const { principal, revision } = viewer(req);
    respond(res, await service.board(principal, revision));
  });
  for (const [path, operation] of [["commands", service.command], ["receipt", service.receipt]] as const) {
    router.post(`${base}/${path}`, async (req, res) => {
      const { principal, revision } = viewer(req);
      const key = assistantHandoffIdempotencyKeySchema.safeParse(header(req, "idempotency-key"));
      if (!key.success) throw unprocessable("Invalid operation key");
      const body = await commandBody(req, res);
      // assertCompanyAccess treats every POST as a write. An active viewer
      // may still withdraw their own grant and look up that withdrawal.
      if (!("action" in body) || body.action !== "revoke") {
        try {
          assertCompanyAccess(req, principal.companyId);
        } catch (error) {
          if (error instanceof HttpError && error.status === 403) throw invisible();
          throw error;
        }
      }
      // The service validates the strict command schema and original import.raw
      // text, then projects a fresh result from the private receipt.
      respond(res, await operation(principal, revision, body, key.data));
    });
  }
  router.use(base, () => { throw invisible(); });
  return router;
}
