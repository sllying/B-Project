import { raw, Router, type Request, type RequestHandler, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  CONTINUITY_MAX_ITEMS, CONTINUITY_SNAPSHOT_TTL_MS, continuityCatalogInputSchema,
  continuitySnapshotInputSchema, coordinationRevisionSchema, isUuidLike, type ContinuityViewer,
} from "@paperclipai/shared";
import { parseAssistantJson } from "@paperclipai/shared/validators/assistant-artifact";
import { badRequest, forbidden, payloadTooLarge, tooManyRequests, unprocessable, unsupportedMediaType } from "../errors.js";
import { volumeLimit } from "../services/continuity/files.js";
import { continuityService } from "../services/continuity/index.js";
import { changedViewer, invisible } from "../services/coordination/context.js";
import { createInviteRateLimiter } from "../services/invite-rate-limit.js";
import type { Principal } from "../services/quote-access.js";
import type { StorageService } from "../storage/types.js";
import { assertAuthenticated, assertBoard, hasCompanyAccess } from "./authz.js";

const base = "/companies/:companyId/continuity";
const MAX_BODY_BYTES = 8192;
const readBytes = raw({ type: () => true, limit: MAX_BODY_BYTES, inflate: false });
type Mode = "board" | "catalog" | "snapshot";
type Runtime = {
  deploymentMode: string;
  authReady: boolean;
  authPublicBaseUrl?: string;
  storageService: StorageService;
};

function header(req: Request, name: string) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function tenant(value: unknown) {
  if (typeof value !== "string" || value !== value.trim() || !isUuidLike(value)) throw invisible();
  return value.toLowerCase();
}

// Reject alternate authority before actorMiddleware can touch an agent key,
// resolve a cloud identity or start run accounting. No command or link routes.
function continuityIngress(enabled: boolean): RequestHandler {
  return (req, res, next) => {
    res.set({ "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" });
    const path = /^\/api\/companies\/([^/]+)\/continuity(?:\/(catalog|snapshot))?\/?$/i.exec(req.originalUrl);
    if (!enabled || !path || req.method !== (path[2] ? "POST" : "GET")) throw invisible();
    tenant(path[1]);
    const headers = req.headersDistinct;
    if (req.method === "GET" && (headers["transfer-encoding"] || headers["content-encoding"] ||
        (headers["content-length"] && header(req, "content-length") !== "0"))) throw invisible();
    if (headers.authorization || headers["proxy-authorization"] || headers["x-api-key"] || headers["idempotency-key"] ||
        headers["x-paperclip-run-id"] || headers["x-paperclip-source-run-token"] ||
        headers["x-paperclip-runner-scope-token"] || headers["x-paperclip-github-capability"] ||
        Object.keys(headers).some((name) => name.startsWith("x-paperclip-cloud-"))) throw invisible();
    next();
  };
}

// The native mutation guard also trusts development origins. Require every
// supplied browser and proxy signal to agree, including on the GET.
function assertSameOrigin(req: Request, publicUrl: string | undefined) {
  const headers = req.headersDistinct;
  const host = header(req, "host")?.toLowerCase();
  const origin = `${req.protocol}://${host}`;
  const referer = header(req, "referer");
  if (!host || URL.parse(origin)?.origin !== origin ||
      (publicUrl && URL.parse(publicUrl)?.origin !== origin) ||
      (headers["x-forwarded-host"] && header(req, "x-forwarded-host")?.toLowerCase() !== host) ||
      (headers["x-forwarded-proto"] && header(req, "x-forwarded-proto") !== req.protocol) ||
      (headers["sec-fetch-site"] && header(req, "sec-fetch-site") !== "same-origin") ||
      (headers.origin && header(req, "origin") !== origin) ||
      (headers.referer && (!referer || URL.parse(referer)?.origin !== origin)) ||
      (!headers.origin && !referer && !(req.method === "GET" && headers["sec-fetch-site"]))) throw forbidden();
}

function viewer(req: Request, publicUrl: string | undefined, mode: Mode) {
  assertAuthenticated(req);
  const { actor } = req;
  const companyId = tenant(req.params.companyId);
  const member = actor.memberships?.find((m) => m.companyId === companyId);
  if (actor.type !== "board" || actor.source !== "session" || !actor.sessionId ||
      !actor.userId || actor.userId === "local-board" || actor.keyId || actor.agentId || actor.runId ||
      actor.onBehalfOfUserId || actor.authorizingUserId || actor.identityContextId || actor.onBehalfOfMemberships ||
      actor.keyScope || actor.keyCompanyId || actor.keyLockedProfile || actor.keyScopes ||
      !hasCompanyAccess(req, companyId) || member?.status !== "active" ||
      (mode !== "board" && member.membershipRole !== "owner")) throw invisible();
  assertBoard(req);
  assertSameOrigin(req, publicUrl);
  const revision = coordinationRevisionSchema.safeParse(header(req, "x-coordination-revision"));
  if (!revision.success || header(req, "x-coordination-user-id") !== actor.userId) throw changedViewer();
  // Neither header grants authority. The service revalidates the original
  // session, membership generation and current access in both P2 passes.
  const principal: Principal = { companyId, userId: actor.userId, sessionId: actor.sessionId };
  return { principal, revision: revision.data };
}

async function readBody(req: Request, res: Response) {
  if (req.headersDistinct["content-encoding"] ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(header(req, "content-type") ?? "")) {
    throw unsupportedMediaType("Expected UTF-8 JSON");
  }
  if (Number(header(req, "content-length")) > MAX_BODY_BYTES) throw payloadTooLarge("Request too large");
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
  // Reject duplicate keys, including escaped aliases, before schema parsing.
  const body = parseAssistantJson(text);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Invalid JSON");
  return body;
}

// Per-process limits use the authenticated user across companies and sessions.
// Keep the slot until the service actually stops and any response drains.
function admission(maxRequests: number, perUser: number, total: number) {
  const limiter = createInviteRateLimiter({ maxRequests, windowMs: 60_000 });
  const users = new Map<string, number>();
  let busy = 0;
  return {
    check(userId: string, res: Response) {
      const rate = limiter.consume(userId);
      if (!rate.allowed) {
        res.set("Retry-After", String(rate.retryAfterSeconds));
        throw tooManyRequests();
      }
    },
    acquire(userId: string) {
      const current = users.get(userId) ?? 0;
      if (current >= perUser || busy >= total) throw tooManyRequests();
      users.set(userId, current + 1);
      busy++;
      return () => {
        busy--;
        const remaining = (users.get(userId) ?? 1) - 1;
        if (remaining > 0) users.set(userId, remaining);
        else users.delete(userId);
      };
    },
  };
}

async function deliver(
  res: Response, principal: Principal, revision: string, current: ContinuityViewer, bytes: Buffer, volumeDeadline = Infinity,
) {
  if (res.destroyed) return;
  // The service includes the session deadline even without a contract cutoff.
  const deadline = Math.min(Date.parse(current.accessExpiresAt ?? ""), volumeDeadline);
  const remaining = deadline - Date.now();
  if (current.companyId !== principal.companyId || current.userId !== principal.userId ||
      current.viewerRevision !== revision || !(remaining > 0)) throw changedViewer();
  // Send the verified bytes directly. No ETag, conditional 304 or deferred
  // compression. A slow reader cannot keep an expired volume queued forever.
  const timeout = setTimeout(() => res.destroy(), Math.min(remaining, CONTINUITY_SNAPSHOT_TTL_MS));
  try {
    await new Promise<void>((resolve) => {
      res.once("finish", resolve);
      res.once("close", resolve);
      res.type("application/json").end(bytes);
    });
  } finally {
    clearTimeout(timeout);
  }
}

export function continuityRoutes(
  db: Db, runtime: Runtime, env: NodeJS.ProcessEnv = process.env,
): { ingress: RequestHandler; router: Router | null } {
  const enabled = runtime.deploymentMode === "authenticated" && runtime.authReady && env.BPROJECT_MANUAL_ONLY === "1";
  const ingress = continuityIngress(enabled);
  if (!enabled) return { ingress, router: null };
  const publicUrl = runtime.authPublicBaseUrl ?? env.PAPERCLIP_PUBLIC_URL;
  const service = continuityService(db, runtime.storageService);
  const router = Router();
  const reads = admission(60, 2, 8);
  const volumes = admission(6, 1, 2);

  function handle(mode: Mode): RequestHandler {
    return async (req, res) => {
      const { principal, revision } = viewer(req, publicUrl, mode);
      const budget = mode === "snapshot" ? volumes : reads;
      budget.check(principal.userId, res);
      // Do not reserve a shared database or export slot for a slow upload.
      const body = mode === "board" ? null : await readBody(req, res);
      if (res.destroyed || req.readableAborted) return;
      const release = budget.acquire(principal.userId);
      const controller = new AbortController();
      const abort = () => { if (!res.writableFinished) controller.abort(); };
      res.once("close", abort);
      try {
        const { signal } = controller;
        if (mode === "snapshot") {
          if (body && "items" in body && Array.isArray(body.items) && body.items.length > CONTINUITY_MAX_ITEMS) {
            throw volumeLimit();
          }
          const input = continuitySnapshotInputSchema.safeParse(body);
          if (!input.success) throw unprocessable("Invalid selection");
          const { value, bytes } = await service.snapshotForDelivery(principal, revision, input.data, signal);
          await deliver(res, principal, revision, value.manifest, bytes, Date.parse(value.manifest.expiresAt));
        } else {
          const input = mode === "catalog" ? continuityCatalogInputSchema.safeParse(body) : null;
          if (input && !input.success) throw unprocessable("Invalid catalog request");
          const value = input ? await service.catalog(principal, revision, input.data, signal)
            : await service.board(principal, revision, signal);
          await deliver(res, principal, revision, value, Buffer.from(JSON.stringify(value)));
        }
      } finally {
        res.off("close", abort);
        release();
      }
    };
  }

  router.get(base, handle("board"));
  router.post(`${base}/catalog`, handle("catalog"));
  router.post(`${base}/snapshot`, handle("snapshot"));
  return { ingress, router };
}
