import { createHash } from "node:crypto";
import { companySecrets, companySecretVersions } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { parseChatWebhookPublicBaseUrl } from "../../../chat-webhook-public-url.js";
import { parseTrustProxyEnv } from "../../../middleware/trust-proxy.js";
import type { QuoteTx } from "../../quote-access.js";
import { secretService } from "../../secrets.js";
import { slackRequestSignatureIsValid } from "./request-signature.js";

export type SlackCommandRuntime = {
  deploymentMode: string;
  authReady: boolean;
  authPublicBaseUrl?: string;
  chatWebhookPublicBaseUrl?: string;
};

const allowedSettings = new Set([
  "COMMANDS_ENABLED", "APPROVAL_ID", "PUBLIC_ORIGIN", "COMPANY_ID", "API_APP_ID", "TEAM_ID",
  "ENTERPRISE_ID", "SIGNING_SECRET_ID", "SIGNING_SECRET_VERSION", "EXPIRES_AT",
].map(key => "BPROJECT_SLACK_" + key));

function canonicalUuid(value: string | undefined): value is string {
  return !!value && isUuidLike(value) && value === value.trim().toLowerCase();
}

function approvedOrigin(value: string | undefined): value is string {
  if (!value || value.length > 261) return false;
  try {
    if (parseChatWebhookPublicBaseUrl(value) !== value) return false;
    const host = new URL(value).host;
    return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
      && !/\.(?:localhost|local|internal)$/.test(host);
  } catch {
    return false;
  }
}

function trustedProxySetting(value: string | undefined) {
  try {
    const proxy = parseTrustProxyEnv(value);
    // Direct TLS or operator-specified proxy addresses. A hop count alone
    // cannot authenticate the origin of a forwarded protocol or client IP.
    return proxy === undefined || (Array.isArray(proxy) && !proxy.some(entry => /\/0+$/.test(entry)));
  } catch {
    return false;
  }
}

// One operator approval per deployment. No per-request overrides, fallback
// vaults, value-bearing settings or operator-supplied callback/return paths.
export function readSlackApproval(runtime: SlackCommandRuntime, env: NodeJS.ProcessEnv) {
  if (env.BPROJECT_SLACK_COMMANDS_ENABLED !== "1" || env.BPROJECT_MANUAL_ONLY !== "1"
    || env.PAPERCLIP_ADAPTERS !== "[]" || runtime.deploymentMode !== "authenticated" || !runtime.authReady
    || !trustedProxySetting(env.TRUST_PROXY)
    || (env.PAPERCLIP_AUTH_BASE_URL_MODE !== undefined && env.PAPERCLIP_AUTH_BASE_URL_MODE !== "explicit")
    || Object.keys(env).some(key => key.startsWith("BPROJECT_SLACK_") && !allowedSettings.has(key))) return null;

  const origin = env.BPROJECT_SLACK_PUBLIC_ORIGIN;
  if (!approvedOrigin(origin) || env.PAPERCLIP_PUBLIC_URL !== origin || runtime.authPublicBaseUrl !== origin
    || [runtime.chatWebhookPublicBaseUrl, env.PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL,
      env.PAPERCLIP_AUTH_PUBLIC_BASE_URL, env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL, env.BETTER_AUTH_URL, env.BETTER_AUTH_BASE_URL]
      .some(url => url !== undefined && url !== origin)) return null;

  const approvalId = env.BPROJECT_SLACK_APPROVAL_ID;
  const companyId = env.BPROJECT_SLACK_COMPANY_ID;
  const apiAppId = env.BPROJECT_SLACK_API_APP_ID;
  const teamId = env.BPROJECT_SLACK_TEAM_ID;
  const enterpriseId = env.BPROJECT_SLACK_ENTERPRISE_ID;
  const secretId = env.BPROJECT_SLACK_SIGNING_SECRET_ID;
  const version = env.BPROJECT_SLACK_SIGNING_SECRET_VERSION;
  const expires = env.BPROJECT_SLACK_EXPIRES_AT;
  if (!canonicalUuid(approvalId) || !canonicalUuid(companyId) || !canonicalUuid(secretId)
    || !apiAppId || !/^A[A-Z0-9]{8,31}$/.test(apiAppId) || !teamId || !/^T[A-Z0-9]{8,31}$/.test(teamId)
    || (enterpriseId !== undefined && !/^E[A-Z0-9]{8,31}$/.test(enterpriseId))
    || !version || !/^[1-9]\d{0,9}$/.test(version) || Number(version) > 2_147_483_647
    || !expires || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(expires)) return null;
  const expiresMs = Date.parse(expires);
  if (!(expiresMs > Date.now()) || new Date(expiresMs).toISOString() !== expires.replace("Z", ".000Z")) return null;
  return {
    approvalId, origin, trustProxy: env.TRUST_PROXY, companyId, apiAppId, teamId, enterpriseId,
    secretId, version: Number(version), expiresMs,
  };
}

export type SlackApproval = NonNullable<ReturnType<typeof readSlackApproval>>;
type Installation = { fingerprint: string; expiresAt: Date };
export type BprojectSlackInstallationReader = (tx: QuoteTx, companyId: string) => Promise<Installation | null>;

class SlackVerificationRejected extends Error {
  constructor(readonly result: false | null) {
    super("Slack verification rejected");
  }
}

async function lockVersion(tx: QuoteTx, approval: SlackApproval) {
  // Lock the parent first, matching native rotation. resolveSecretValue alone
  // would also resolve an old, still-readable version or a remote provider.
  const s = companySecrets, v = companySecretVersions;
  const [secret] = await tx.select({ updatedAt: s.updatedAt }).from(s).where(and(
    eq(s.companyId, approval.companyId), eq(s.id, approval.secretId), eq(s.scope, "company"),
    eq(s.provider, "local_encrypted"), eq(s.managedMode, "paperclip_managed"), eq(s.status, "active"),
    isNull(s.systemPurpose), isNull(s.externalRef), isNull(s.providerConfigId), isNull(s.deletedAt),
    eq(s.latestVersion, approval.version),
  )).for("share");
  if (!secret) return null;
  const [version] = await tx.select({
    id: v.id, valueHash: v.valueSha256,
    // Detect a rewrap or material replacement even under the same version
    // number. Management and revalidation never receive encrypted material.
    materialHash: sql<string>`encode(sha256(convert_to(${v.material}::text, 'UTF8')), 'hex')`,
  }).from(v).where(and(
    eq(v.secretId, approval.secretId), eq(v.version, approval.version), eq(v.status, "current"),
    isNull(v.revokedAt), isNull(v.providerVersionRef), sql`${v.material}->>'scheme' = 'local_encrypted_v1'`,
    sql`clock_timestamp() < to_timestamp(${approval.expiresMs / 1000})`,
  )).for("share");
  if (!version || !/^[0-9a-f]{64}$/.test(version.valueHash) || !/^[0-9a-f]{64}$/.test(version.materialHash)) return null;
  return {
    fingerprint: createHash("sha256").update(JSON.stringify([
      "bproject/slack/v1", approval, secret.updatedAt, version.id, version.valueHash, version.materialHash,
    ])).digest("hex"),
    valueHash: version.valueHash,
  };
}

export function createSlackInstallation(runtime: SlackCommandRuntime) {
  // Ops gives every re-approval (including re-enablement) a fresh approvalId.
  // Never pick up a replacement mid-process or silently resume after drift.
  let pinned = readSlackApproval(runtime, process.env);
  function current() {
    if (pinned && JSON.stringify(pinned) !== JSON.stringify(readSlackApproval(runtime, process.env))) pinned = null;
    return pinned;
  }

  const installation: BprojectSlackInstallationReader = async (tx, companyId) => {
    const approval = current();
    if (!approval || companyId !== approval.companyId) return null;
    const locked = await lockVersion(tx, approval);
    if (!locked || current() !== approval) return null;
    return { fingerprint: locked.fingerprint, expiresAt: new Date(approval.expiresMs) };
  };

  async function verify(tx: QuoteTx, approval: SlackApproval, headers: Headers, body: Buffer): Promise<string | false | null> {
    if (current() !== approval) return null;
    const locked = await lockVersion(tx, approval);
    if (!locked || current() !== approval) return null;
    // Resolution records "Last used" before returning. Keep the version locks
    // outside the savepoint and roll back that event on any rejected check.
    try {
      return await tx.transaction(async savepoint => {
        if (current() !== approval) return null;
        const key = await secretService(savepoint).resolveSecretValue(
          approval.companyId, approval.secretId, approval.version,
          { accessContext: {
            consumerType: "system", consumerId: "bproject-slack-command", configPath: "slack.signingSecret", actorType: "system",
          } },
        );
        if (current() !== approval || !/^[a-zA-Z0-9]{32}$/.test(key)
          || createHash("sha256").update(key).digest("hex") !== locked.valueHash) {
          throw new SlackVerificationRejected(null);
        }
        if (!slackRequestSignatureIsValid({ headers }, body, key)) throw new SlackVerificationRejected(false);
        return locked.fingerprint;
      });
    } catch (error) {
      if (error instanceof SlackVerificationRejected) return error.result;
      // postgres.js rejects the savepoint even for SQL errors caught by the
      // native audit writer. Let those and rollback failures reach the 503 boundary.
      throw error;
    }
  }

  return { current, installation, verify };
}
