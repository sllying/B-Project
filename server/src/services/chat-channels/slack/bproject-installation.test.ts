import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QuoteTx } from "../../quote-access.js";
import { createSlackInstallation } from "./bproject-installation.js";

const secretService = vi.hoisted(() => vi.fn());
vi.mock("../../secrets.js", () => ({ secretService }));

function setup() {
  vi.useFakeTimers();
  const origin = "https://work.example.org";
  const env = {
    BPROJECT_SLACK_COMMANDS_ENABLED: "1", BPROJECT_MANUAL_ONLY: "1", PAPERCLIP_ADAPTERS: "[]",
    BPROJECT_SLACK_PUBLIC_ORIGIN: origin, PAPERCLIP_PUBLIC_URL: origin,
    BPROJECT_SLACK_APPROVAL_ID: randomUUID(), BPROJECT_SLACK_COMPANY_ID: randomUUID(),
    BPROJECT_SLACK_API_APP_ID: "A12345678", BPROJECT_SLACK_TEAM_ID: "T12345678",
    BPROJECT_SLACK_SIGNING_SECRET_ID: randomUUID(), BPROJECT_SLACK_SIGNING_SECRET_VERSION: "3",
    BPROJECT_SLACK_EXPIRES_AT: "2099-12-01T12:00:00Z",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  for (const name of ["TRUST_PROXY", "BETTER_AUTH_URL", "BETTER_AUTH_BASE_URL", "PAPERCLIP_AUTH_PUBLIC_BASE_URL",
    "PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL", "PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL", "PAPERCLIP_AUTH_BASE_URL_MODE",
    "BPROJECT_SLACK_ENTERPRISE_ID"]) vi.stubEnv(name, undefined);
  const service = createSlackInstallation({ deploymentMode: "authenticated", authReady: true, authPublicBaseUrl: origin });
  const approval = service.current()!;
  const key = randomBytes(16).toString("hex");
  const body = Buffer.from("text=todo");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = new Headers({
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": "v0=" + createHmac("sha256", key).update(`v0:${timestamp}:`).update(body).digest("hex"),
  });
  const version = { id: randomUUID(), valueHash: createHash("sha256").update(key).digest("hex"), active: true };
  const tx = drizzle(async query => {
    if (query.includes("company_secret_versions")) {
      return { rows: version.active ? [[version.id, version.valueHash, "a".repeat(64)]] : [] };
    }
    return { rows: [["2026-01-01T00:00:00Z"]] };
  }) as unknown as QuoteTx;

  const events: string[] = [];
  const savepoint = {} as QuoteTx;
  const state: { key: string; onResolve?: () => void; auditError?: Error; rollbackError?: Error } = { key };
  const resolve = vi.fn(async () => {
    // Native resolution writes the usage event before it returns the value.
    if (!state.auditError) events.push("success");
    state.onResolve?.();
    return state.key;
  });
  secretService.mockReturnValue({ resolveSecretValue: resolve });
  tx.transaction = async run => {
    const before = events.length;
    try {
      const result = await run(savepoint);
      // postgres.js also rejects the savepoint for a failed SQL statement
      // caught inside the resolver, even if the callback returned a value.
      if (state.auditError) throw state.auditError;
      return result;
    } catch (error) {
      events.length = before;
      throw state.rollbackError ?? error;
    }
  };
  const verify = (raw = body) => service.verify(tx, approval, headers, raw);
  return { service, approval, tx, savepoint, resolve, events, verify, state, version };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("Slack signing secret usage", () => {
  it("rolls back only the rejected signature's usage and keeps the 401 result", async () => {
    const { verify, events, resolve } = setup();
    expect(await verify()).toMatch(/^[a-f0-9]{64}$/);
    expect(await verify(Buffer.from("text=changed"))).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(events).toEqual(["success"]);
  });

  it("audits the pinned native version once for a verified installation", async () => {
    const { service, approval, tx, savepoint, resolve, events, verify } = setup();
    const installation = await service.installation(tx, approval.companyId);
    expect(events).toEqual([]);
    expect(await verify()).toBe(installation!.fingerprint);
    expect(secretService).toHaveBeenCalledWith(savepoint);
    expect(resolve).toHaveBeenCalledWith(approval.companyId, approval.secretId, 3, {
      accessContext: { consumerType: "system", consumerId: "bproject-slack-command",
        configPath: "slack.signingSecret", actorType: "system" },
    });
    expect(events).toEqual(["success"]);
  });

  it.each(["wrong hash", "malformed value", "revoked approval", "expired approval"])(
    "discards usage and reports the installation unavailable on %s", async change => {
      const { verify, events, state, approval, resolve, version } = setup();
      if (change === "wrong hash") version.valueHash = "0".repeat(64);
      if (change === "malformed value") state.key = "short";
      if (change === "revoked approval") state.onResolve = () => vi.stubEnv("BPROJECT_SLACK_COMMANDS_ENABLED", "0");
      if (change === "expired approval") state.onResolve = () => vi.setSystemTime(approval.expiresMs);
      expect(await verify()).toBeNull();
      expect(resolve).toHaveBeenCalledOnce();
      expect(events).toEqual([]);
    },
  );

  it("does not resolve a missing locked version or disabled installation", async () => {
    const { verify, version } = setup();
    version.active = false;
    expect(await verify()).toBeNull();
    version.active = true;
    vi.stubEnv("BPROJECT_SLACK_COMMANDS_ENABLED", "0");
    expect(await verify()).toBeNull();
    expect(secretService).not.toHaveBeenCalled();
  });

  it("rechecks the approval before resolving if it changed while opening the savepoint", async () => {
    const { verify, tx, savepoint } = setup();
    tx.transaction = async run => {
      vi.stubEnv("BPROJECT_SLACK_APPROVAL_ID", randomUUID());
      return run(savepoint);
    };
    expect(await verify()).toBeNull();
    expect(secretService).not.toHaveBeenCalled();
  });

  it("propagates resolution, audit and rollback errors to the 503 boundary", async () => {
    const { verify, events, state, resolve } = setup();
    const failure = new Error("unavailable");
    resolve.mockRejectedValueOnce(failure);
    await expect(verify()).rejects.toBe(failure);
    state.auditError = failure;
    await expect(verify()).rejects.toBe(failure);
    delete state.auditError;
    state.rollbackError = failure;
    await expect(verify(Buffer.from("text=changed"))).rejects.toBe(failure);
    expect(events).toEqual([]);
  });
});
