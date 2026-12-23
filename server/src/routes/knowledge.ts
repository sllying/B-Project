import { raw, Router, type Request, type RequestHandler, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { isUuidLike, knowledgeIdempotencyKeySchema, knowledgeRevisionSchema } from "@paperclipai/shared";
import { parseAssistantJson } from "@paperclipai/shared/validators/assistant-artifact";
import { badRequest, forbidden, HttpError, unprocessable, unsupportedMediaType } from "../errors.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { knowledgeService } from "../services/knowledge/index.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess } from "./authz.js";

const base = "/companies/:companyId/knowledge";
const readBytes = raw({ type: () => true, limit: 8192, inflate: false });

function header(req: Request, name: string) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function resourceId(value: unknown) {
  if (typeof value !== "string" || value !== value.trim() || !isUuidLike(value)) throw invisible();
  return value.toLowerCase();
}

// Reject alternate credentials before actorMiddleware can resolve an agent,
// record a run, or apply a cloud identity. Also keep malformed paths out of
// the larger company import parser, including on disabled instances.
function knowledgeIngress(enabled: boolean): RequestHandler {
  return (req, res, next) => {
    res.set({ "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" });
    const path = /^\/api\/companies\/([^/]+)\/knowledge\/(?:quotes\/([^/]+)|preview|commands|receipt)\/?$/i.exec(req.originalUrl);
    if (!enabled || !path || req.method !== (path[2] ? "GET" : "POST")) throw invisible();
    resourceId(path[1]);
    if (path[2]) resourceId(path[2]);
    const headers = req.headersDistinct;
    if (req.method === "GET" && (headers["transfer-encoding"] ||
        (headers["content-length"] && header(req, "content-length") !== "0"))) throw invisible();
    if (headers.authorization || headers["proxy-authorization"] || headers["x-api-key"] || headers["x-paperclip-run-id"] ||
        headers["x-paperclip-source-run-token"] || Object.keys(headers).some((key) => key.startsWith("x-paperclip-cloud-"))) {
      throw invisible();
    }
    next();
  };
}

// The native board guard also accepts development origins and falls back to
// Referer. Here every supplied browser signal must agree with this origin.
function assertSameOrigin(req: Request, publicUrl: string | undefined) {
  const headers = req.headersDistinct;
  const host = header(req, "host")?.toLowerCase();
  const origin = `${req.protocol}://${host}`;
  const referer = header(req, "referer");
  if (!host || (publicUrl && URL.parse(publicUrl)?.origin !== origin) ||
      (headers["x-forwarded-host"] && header(req, "x-forwarded-host")?.toLowerCase() !== host) ||
      (headers["x-forwarded-proto"] && header(req, "x-forwarded-proto") !== req.protocol) ||
      (headers["sec-fetch-site"] && header(req, "sec-fetch-site") !== "same-origin") ||
      (headers.origin && header(req, "origin") !== origin) ||
      (headers.referer && (!referer || URL.parse(referer)?.origin !== origin)) ||
      (!headers.origin && !referer && !(req.method === "GET" && headers["sec-fetch-site"]))) throw forbidden();
}

function principal(req: Request, publicUrl: string | undefined) {
  assertAuthenticated(req);
  const companyId = resourceId(req.params.companyId);
  const { actor } = req;
  const membership = actor.memberships?.find((m) => m.companyId === companyId);
  if (actor.type !== "board" || actor.source !== "session" || !actor.sessionId ||
      !actor.userId || actor.userId === "local-board" || actor.keyId || actor.agentId || actor.runId ||
      actor.onBehalfOfUserId || actor.authorizingUserId || actor.identityContextId || actor.onBehalfOfMemberships ||
      actor.keyScope || actor.keyCompanyId || actor.keyLockedProfile || actor.keyScopes ||
      membership?.status !== "active" || membership.membershipRole === "viewer") throw invisible();
  assertBoard(req);
  try {
    assertCompanyAccess(req, companyId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) throw invisible();
    throw error;
  }
  assertSameOrigin(req, publicUrl);
  // Headers are preconditions. withCoordination checks this session and
  // generation under lock, then the service rechecks the signed quote.
  if (header(req, "x-coordination-user-id") !== actor.userId) throw changedViewer();
  return { companyId, userId: actor.userId, sessionId: actor.sessionId };
}

function revision(req: Request) {
  const result = knowledgeRevisionSchema.safeParse(header(req, "x-coordination-revision"));
  if (!result.success) throw changedViewer();
  return result.data;
}

async function readBody(req: Request, res: Response) {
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
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw badRequest("Invalid UTF-8");
  }
  // Reuse the bounded JSON decoder for these small, shallow objects. Reject
  // duplicate keys and rounded numbers before validating the original command.
  const body = parseAssistantJson(text);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Invalid JSON");
  return body;
}

function respond(res: Response, projection: unknown) {
  // Avoid ETags and conditional 304 reuse across viewer revisions.
  res.type("application/json").end(JSON.stringify(projection));
}

export function knowledgeRoutes(
  db: Db, runtime: { deploymentMode: string; authReady: boolean; authPublicBaseUrl?: string },
  env: NodeJS.ProcessEnv = process.env,
): { ingress: RequestHandler; router: Router | null } {
  const enabled = runtime.deploymentMode === "authenticated" && runtime.authReady && env.BPROJECT_MANUAL_ONLY === "1";
  const ingress = knowledgeIngress(enabled);
  if (!enabled) return { ingress, router: null };
  const publicUrl = runtime.authPublicBaseUrl ?? env.PAPERCLIP_PUBLIC_URL;
  const service = knowledgeService(db);
  const router = Router();
  router.get(`${base}/quotes/:quoteId`, async (req, res) => {
    respond(res, await service.board(principal(req, publicUrl), resourceId(req.params.quoteId)));
  });
  router.post(`${base}/preview`, async (req, res) => {
    respond(res, await service.preview(principal(req, publicUrl), revision(req), await readBody(req, res)));
  });
  function keyed(operation: typeof service.command): RequestHandler {
    return async (req, res) => {
      const actor = principal(req, publicUrl);
      const current = revision(req);
      const key = knowledgeIdempotencyKeySchema.safeParse(header(req, "idempotency-key"));
      if (!key.success) throw unprocessable("Invalid operation key");
      respond(res, await operation(actor, current, await readBody(req, res), key.data));
    };
  }
  router.post(`${base}/commands`, keyed(service.command));
  router.post(`${base}/receipt`, keyed(service.receipt));
  return { ingress, router };
}
