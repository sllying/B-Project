import { createHash } from "node:crypto";
import type { Request } from "express";
import type { SlackApproval } from "./bproject-installation.js";

export const SLACK_COMMAND_PATH = "/api/chat-webhooks/bproject-command/slack";
export const MAX_SLACK_COMMAND_BYTES = 16 * 1024;

// Classification only. Express decodes the generic webhook's two parameters
// and matches routes case-insensitively. Never authorize a normalized URL.
export function isSlackCommandPath(url: string) {
  let path = url.split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/]*/i, "");
  for (let depth = 0; depth < 4 && path.includes("%"); depth++) {
    path = path.replace(/%([0-7][\da-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  return path.toLowerCase().replace(/[/\\]+/g, "/").replace(/\/$/, "") === SLACK_COMMAND_PATH;
}

const formType = /^application\/x-www-form-urlencoded(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i;
const fields = new Set(["api_app_id", "team_id", "enterprise_id", "channel_id", "user_id", "command", "text", "trigger_id"]);
const ignored = new Set(["token", "team_domain", "enterprise_name", "enterprise_domain", "channel_name", "user_name",
  "response_url", "is_enterprise_install"]);

export function slackEnvelope(req: Request, approval: SlackApproval) {
  // headersDistinct retains duplicates that IncomingMessage.headers can drop.
  const values = req.headersDistinct;
  function one(name: string) {
    return values[name]?.length === 1 ? values[name][0] : undefined;
  }
  if (req.method !== "POST" || req.originalUrl !== SLACK_COMMAND_PATH) return 400;
  if (values.authorization || values.cookie || values["proxy-authorization"]
    || Object.keys(values).some(key => key.startsWith("x-paperclip-"))
    || (req.actor && req.actor.type !== "none")) return 403;
  if (!req.secure || "https://" + one("host") !== approval.origin || values.forwarded
    || (values["x-forwarded-port"] && one("x-forwarded-port") !== "443")
    || (values["x-forwarded-host"] && one("x-forwarded-host") !== one("host"))
    || (values["x-forwarded-proto"] && one("x-forwarded-proto") !== "https")) return 403;
  if (!formType.test(one("content-type") ?? "") || values["content-encoding"]) return 415;
  const length = one("content-length");
  if (values["content-length"] && (!length || !/^\d+$/.test(length) || values["transfer-encoding"])) return 400;
  // The generic parser also looks at headers, which may have discarded duplicates.
  if (req.headers["content-length"] !== length) return 400;
  const declaredBytes = length === undefined ? undefined : Number(length);
  if (declaredBytes === 0) return 400;
  if (declaredBytes !== undefined && declaredBytes > MAX_SLACK_COMMAND_BYTES) return 413;
  if (values["transfer-encoding"] && one("transfer-encoding")?.toLowerCase() !== "chunked") return 415;
  const timestamp = one("x-slack-request-timestamp");
  const signature = one("x-slack-signature");
  if (!timestamp || !/^[1-9]\d{9}$/.test(timestamp) || !signature || !/^v0=[a-f0-9]{64}$/.test(signature)
    || Math.abs(Date.now() - Number(timestamp) * 1000) >= 300_000) return 401;
  return {
    declaredBytes,
    headers: new Headers({ "x-slack-request-timestamp": timestamp, "x-slack-signature": signature }),
    signedAt: new Date(Number(timestamp) * 1000),
  };
}

function decode(value: string) {
  return decodeURIComponent(value.replace(/\+/g, " "));
}

function strictForm(body: Buffer) {
  // URLSearchParams repairs malformed escapes and UTF-8. Reject those and
  // duplicates (including escaped aliases and ignored Slack fields) instead.
  if (!body.length || body.length > MAX_SLACK_COMMAND_BYTES) return null;
  const encoded = body.toString("latin1");
  if (/[^!-~]/.test(encoded)) return null;
  const form = new Map<string, string>();
  try {
    for (const pair of encoded.split("&")) {
      const separator = pair.indexOf("=");
      if (separator <= 0) return null;
      const key = decode(pair.slice(0, separator));
      if (form.has(key) || (!fields.has(key) && !ignored.has(key))) return null;
      const value = decode(pair.slice(separator + 1));
      if (/[\x00-\x1f\x7f]/.test(value)) return null;
      form.set(key, fields.has(key) ? value : "");
    }
  } catch {
    return null;
  }
  return form;
}

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// Only call after verifying the original bytes. Drop identifiers and the
// one-time value here. No name, token or response URL crosses into the inbox.
export function parseVerifiedSlackCommand(body: Buffer, approval: SlackApproval, fingerprint: string) {
  const form = strictForm(body);
  if (!form || form.get("command") !== "/bproject") return 400;
  const { apiAppId, teamId, enterpriseId } = approval;
  if (form.get("api_app_id") !== apiAppId || form.get("team_id") !== teamId
    || form.get("enterprise_id") !== enterpriseId) return 401;
  const channel = form.get("channel_id");
  const user = form.get("user_id");
  const trigger = form.get("trigger_id");
  if (!channel || !/^[CG][A-Z0-9]{8,31}$/.test(channel)
    || !user || !/^[UW][A-Z0-9]{8,31}$/.test(user) || user === "USLACKBOT"
    || !trigger || trigger.length > 255 || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(trigger)) return 400;

  const text = form.get("text");
  const nonce = /^bind ([A-Za-z0-9_-]{43})$/.exec(text ?? "")?.[1];
  if (text !== "todo" && (!nonce || Buffer.from(nonce, "base64url").toString("base64url") !== nonce)) return 400;
  const command = nonce ? { kind: "bind" as const, nonceHash: digest(nonce) } : { kind: "todo" as const };
  const channelHash = digest(channel);
  const userHash = digest(user);
  // A retry remains the same event across re-approval or secret rotation.
  const triggerHash = digest(JSON.stringify([apiAppId, teamId, trigger]));
  const requestHash = digest(JSON.stringify([fingerprint, channelHash, userHash, triggerHash, command]));
  return { channelHash, userHash, triggerHash, requestHash, ...command };
}

// A misconfigured Slack app must not turn a controlled command into an
// Agent command at another public endpoint. Leave ordinary instances alone.
export function misroutedSlackCommand(req: Request) {
  if (process.env.BPROJECT_MANUAL_ONLY !== "1" && process.env.BPROJECT_SLACK_COMMANDS_ENABLED === undefined) return false;
  const body: unknown = (req as Request & { rawBody?: Buffer }).rawBody ?? req.body;
  if (!Buffer.isBuffer(body) || (!req.headers["x-slack-signature"] && !req.is("application/x-www-form-urlencoded"))) return false;
  return new URLSearchParams(body.toString("utf8")).getAll("command").includes("/bproject");
}
