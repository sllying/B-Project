import type { Db } from "@paperclipai/db";
import type { Request, RequestHandler, Response } from "express";
import type { QuoteTx } from "../../quote-access.js";
import { createInviteRateLimiter } from "../../invite-rate-limit.js";
import { acceptBprojectSlackCommand, withBprojectCommandDeadline } from "../inbound/bproject-command.js";
import { createSlackInstallation, type SlackCommandRuntime } from "./bproject-installation.js";
import {
  MAX_SLACK_COMMAND_BYTES, isSlackCommandPath, parseVerifiedSlackCommand, slackEnvelope,
} from "./bproject-protocol.js";

export type { BprojectSlackInstallationReader } from "./bproject-installation.js";

export type BprojectSlackCommand = Exclude<ReturnType<typeof parseVerifiedSlackCommand>, number> & {
  companyId: string;
  fingerprint: string;
  expiresAt: Date;
  signedAt: Date;
  deadlineMs: number;
  revalidate: (tx: QuoteTx) => Promise<boolean>;
};

const ACCEPTANCE_MS = 2500;
const WINDOW_MS = 60_000;
const MAX_INGRESS = 600;
const MAX_PER_SOURCE = 60;

function commandRateLimit() {
  const ingress = createInviteRateLimiter({ windowMs: WINDOW_MS, maxRequests: MAX_INGRESS });
  const sources = new Map<string, number[]>();
  return (key: string) => {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    const retry = (oldest: number) => Math.max(1, Math.ceil((oldest - cutoff) / 1000));
    // In last-admitted order. At most one key per global slot, with no
    // eviction of live limits and no retained entries for rejected addresses.
    for (const [ip, hits] of sources) {
      const last = hits[hits.length - 1];
      if (last > cutoff) {
        if (sources.size >= MAX_INGRESS && !sources.has(key)) return retry(last);
        break;
      }
      sources.delete(ip);
    }
    const recent = (sources.get(key) ?? []).filter(time => time > cutoff);
    if (recent.length >= MAX_PER_SOURCE) return retry(recent[0]);
    const capacity = ingress.consume("slack");
    if (!capacity.allowed) return capacity.retryAfterSeconds;
    recent.push(now);
    sources.delete(key);
    sources.set(key, recent);
    return 0;
  };
}

type Intake = { deadlineMs: number; body: Buffer; open: () => boolean };

function canRespond(req: Request, res: Response) {
  return !req.aborted && !req.socket?.destroyed && !res.closed && !res.destroyed && !res.headersSent && !res.writableEnded;
}

// Bound chunks before retaining them as in cloud-trial-proxy. Disabling
// iterator destruction lets us return an empty 413 without waiting for EOF
// or destroying the HTTP socket before the response is written.
async function readCommand(req: Request, declaredBytes: number | undefined, deadlineMs: number) {
  // Do not retain potentially much larger backing buffers of small slices.
  const bytes = Buffer.alloc(declaredBytes ?? MAX_SLACK_COMMAND_BYTES);
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (Date.now() >= deadlineMs) return 503;
      if (!Buffer.isBuffer(chunk)) return 400;
      if (size + chunk.length > MAX_SLACK_COMMAND_BYTES) return 413;
      if (size + chunk.length > bytes.length) return 400;
      size += chunk.copy(bytes, size);
    }
    // express.raw skips a complete, no-longer-readable IncomingMessage.
    if (!req.complete || req.readable || !req.readableEnded || !size
      || (declaredBytes !== undefined && size !== declaredBytes)) return 400;
    return bytes.subarray(0, size);
  } catch {
    return 400;
  }
}

export function createBprojectSlackCommands(db: Db, runtime: SlackCommandRuntime): {
  start: RequestHandler;
  installation: ReturnType<typeof createSlackInstallation>["installation"];
  webhook: RequestHandler;
} {
  const { current, installation, verify } = createSlackInstallation(runtime);
  const pending = new WeakMap<Request, Intake>();
  const retryAfter = commandRateLimit();

  // Runs before chatWebhookBodyParser and actor resolution. Do not use a
  // browser session or API bearer as a source of authority for this route.
  const start: RequestHandler = async (req, res, next) => {
    if (!isSlackCommandPath(req.originalUrl)) return next();
    const deadlineMs = Date.now() + ACCEPTANCE_MS;
    let stopped = false;
    const open = () => !stopped && canRespond(req, res);
    if (!open()) return;
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    function reject(status: number) {
      if (!open()) return;
      if (!req.complete) res.set("Connection", "close");
      req.resume();
      res.status(status).end();
    }
    const approval = current();
    if (!approval) return reject(404);
    const retry = retryAfter(req.ip || req.socket.remoteAddress || "unknown");
    if (retry) {
      res.set("Retry-After", String(retry));
      return reject(429);
    }
    const envelope = slackEnvelope(req, approval);
    if (typeof envelope === "number") return reject(envelope);

    // Include raw body parsing and the intervening middleware in Slack's
    // three seconds. Both DB transactions stop at the earlier shared deadline.
    const timer = setTimeout(() => {
      reject(503);
      stop();
    }, Math.max(0, deadlineMs + 250 - Date.now()));
    function stop() {
      stopped = true;
      clearTimeout(timer);
      pending.delete(req);
      req.off("aborted", stop);
      res.off("finish", stop);
      res.off("close", stop);
    }
    req.once("aborted", stop);
    res.once("finish", stop);
    res.once("close", stop);
    const body = await readCommand(req, envelope.declaredBytes, deadlineMs);
    if (!open()) return stop();
    if (Date.now() >= deadlineMs) return reject(503);
    if (typeof body === "number") return reject(body);
    // Continue through the normal hostname and actor checks. Keep the
    // original bytes out of req.body, rawBody and HTTP diagnostics.
    pending.set(req, { body, deadlineMs, open });
    next();
  };

  async function handle(req: Request, { body, deadlineMs, open }: Intake): Promise<number | "accepted"> {
    const approval = current();
    if (!approval) return 404;
    const envelope = slackEnvelope(req, approval);
    if (typeof envelope === "number") return envelope;
    if (!open() || Date.now() >= deadlineMs) return 503;
    const fingerprint = await withBprojectCommandDeadline(db, deadlineMs, async (tx, remaining) => {
      remaining();
      if (!open()) return null;
      return verify(tx, approval, envelope.headers, body);
    });
    if (fingerprint === false) return 401;
    if (!fingerprint || !open() || current() !== approval || Date.now() >= deadlineMs) return 503;
    const command = parseVerifiedSlackCommand(body, approval, fingerprint);
    if (typeof command === "number") return command;

    const { companyId, expiresMs } = approval;
    const outcome = await acceptBprojectSlackCommand(db, {
      ...command, companyId, fingerprint, expiresAt: new Date(expiresMs), signedAt: envelope.signedAt, deadlineMs,
      // Rotation can happen after signature verification. Lock the very same
      // version again inside the transaction that consumes the trigger.
      revalidate: async tx => open() && (await installation(tx, companyId))?.fingerprint === fingerprint && open(),
    });
    if (outcome === "rejected") return 200;
    if (outcome !== "accepted" || current() !== approval || Date.now() >= deadlineMs) return 503;
    return "accepted";
  }

  const webhook: RequestHandler = async (req, res) => {
    if (!canRespond(req, res)) return;
    const intake = pending.get(req);
    if (!intake) {
      res.status(400).end();
      return;
    }
    pending.delete(req);
    try {
      const result = await handle(req, intake);
      if (!intake.open()) return;
      if (result === "accepted") {
        res.status(200).json({ response_type: "ephemeral", text: "请登录 B-Project 工作台查看。" });
      } else {
        res.status(result).end();
      }
    } catch {
      // Neither provider text nor a credential/driver error belongs in logs.
      if (intake.open()) res.status(503).end();
    }
  };

  return { start, installation, webhook };
}
