import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { deviceOriginSchema } from "@paperclipai/shared/validators/devices";
import { forbidden, tooManyRequests, unprocessable, unsupportedMediaType } from "../errors.js";
import { invisible } from "../services/coordination/context.js";
import { deviceIngress } from "../services/devices/ingress.js";
import { parseDeviceRequest } from "../services/devices/signatures.js";
import { createInviteRateLimiter } from "../services/invite-rate-limit.js";

const endpoint = "/api/device-commands/cap1";
const WINDOW_MS = 60_000;
const MAX_INGRESS = 600;
// The desktop can check its lease every 750 ms while inspecting a file.
const MAX_PER_SOURCE = 120;

function deviceRateLimit() {
  const ingress = createInviteRateLimiter({ windowMs: WINDOW_MS, maxRequests: MAX_INGRESS });
  const sources = new Map<string, number[]>();
  return (source: string) => {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    const retry = (oldest: number) => Math.max(1, Math.ceil((oldest - cutoff) / 1000));
    const recent = (sources.get(source) ?? []).filter(time => time > cutoff);
    if (recent.length >= MAX_PER_SOURCE) return retry(recent[0]);

    // As on Slack ingress, keep keys in last-admitted order. Never evict
    // a live source or allocate a slot for a globally rejected request.
    for (const [key, hits] of sources) {
      const last = hits[hits.length - 1];
      if (last > cutoff) {
        if (sources.size >= MAX_INGRESS && !sources.has(source)) return retry(last);
        break;
      }
      sources.delete(key);
    }
    const capacity = ingress.consume("cap1");
    if (!capacity.allowed) return capacity.retryAfterSeconds;
    recent.push(now);
    sources.delete(source);
    sources.set(source, recent);
    return 0;
  };
}

function singleHeader(req: Request, name: string) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

export function assertDeviceTransport(req: Request, origin: string): void {
  // Like the Slack command endpoint, check duplicates before using a header
  // and trust Express's secure flag only under the configured proxy policy.
  if (!deviceOriginSchema.safeParse(origin).success) throw invisible();
  const headers = req.headersDistinct;
  const host = singleHeader(req, "host")?.toLowerCase();
  if (!host || headers.forwarded) throw forbidden();
  if (origin === "http://127.0.0.1:17127") {
    if (req.protocol !== "http" || host !== "127.0.0.1:17127" || headers.via
        || Object.keys(headers).some((key) => key.startsWith("x-forwarded-"))) throw forbidden();
  } else if (!req.secure || "https://" + host !== origin
      || (headers["x-forwarded-host"] && singleHeader(req, "x-forwarded-host")?.toLowerCase() !== host)
      || (headers["x-forwarded-proto"] && singleHeader(req, "x-forwarded-proto") !== "https")
      || (headers["x-forwarded-port"] && singleHeader(req, "x-forwarded-port") !== (new URL(origin).port || "443"))) {
    throw forbidden();
  }
}

function assertEnvelope(req: Request) {
  const headers = req.headersDistinct;
  if ((req.actor && req.actor.type !== "none") || headers.authorization || headers.cookie
      || headers["proxy-authorization"] || headers["x-api-key"] || headers.origin || headers["idempotency-key"]
      || Object.keys(headers).some((key) => /^(?:x-paperclip-|x-coordination-)/.test(key))) throw forbidden();
  if (headers["content-encoding"]
      || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(singleHeader(req, "content-type") ?? "")) {
    throw unsupportedMediaType("Expected UTF-8 JSON");
  }
}

// Mounted before actorMiddleware. No login, API key or agent principal can
// stand in for the device signature and the locked original P2 session.
export function deviceCommandRoutes(db: Db, origin: string | null) {
  const router = Router();
  const retryAfter = deviceRateLimit();
  router.post(endpoint, async (req, res) => {
    res.set({ "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" });
    if (!origin || req.originalUrl !== endpoint) throw invisible();
    assertDeviceTransport(req, origin);
    const retry = retryAfter(req.ip || req.socket?.remoteAddress || "unknown");
    if (retry) {
      res.set("Retry-After", String(retry));
      throw tooManyRequests();
    }
    assertEnvelope(req);
    const request = parseDeviceRequest((req as { rawBody?: Buffer }).rawBody);
    if (!request) throw unprocessable("Invalid device request");
    res.json(await deviceIngress(db, request, origin));
  });
  router.use("/api/device-commands", () => { throw invisible(); });
  return router;
}
