import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { deviceReceipts } from "@paperclipai/db";
import {
  DEVICE_BINDING_TTL_MS, DEVICE_CLOCK_SKEW_MS, DEVICE_REGISTRATION_TTL_MS,
  deviceBindingSchema, deviceBoardSchema, deviceJobSchema,
} from "@paperclipai/shared";
import { deviceOrigin } from "../../routes/devices.js";
import type { CoordinationContext } from "../coordination/context.js";
import { currentScope } from "./access.js";
import { deviceBoard, projectBinding, projectJob } from "./board.js";
import { nextJobState, registrationWindow } from "./commands.js";
import { acceptOnce, lookupReceipt, requestIdentity } from "./receipts.js";

const origin = "http://127.0.0.1:17127";
const runtime = {
  deploymentMode: "authenticated", authReady: true, deploymentExposure: "private", authPublicBaseUrl: origin,
};
const enabled = {
  BPROJECT_DEVICES_ENABLED: "1", BPROJECT_MANUAL_ONLY: "1", PAPERCLIP_ADAPTERS: "[]", PAPERCLIP_PUBLIC_URL: origin,
};
const now = new Date(1_900_000_000_000);
const at = (delta: number) => new Date(now.getTime() + delta);
const companyId = randomUUID();
const bindingId = randomUUID();
const issueId = randomUUID();
const sessionId = randomUUID();
const generation = randomUUID();
const actor = { companyId, userId: randomUUID(), generation };
const card = { issueId, version: 3, expiresAt: at(60_000), grantChangedAt: at(-3) };
const binding = {
  id: bindingId, generation: 1, deviceFingerprint: "a".repeat(64), origin, issueId, cardVersion: card.version,
  createdAt: at(-2), expiresAt: card.expiresAt, confirmedAt: at(-1), revokedAt: null,
};
const lease = { status: "leased", leaseExpiresAt: now, fencingToken: 1 } as const;

describe("device workbench scope", () => {
  it("uses only the explicitly enabled deployment and exact trusted root", () => {
    assert.equal(deviceOrigin(runtime, enabled), origin);
    const https = "https://work.example.org";
    assert.equal(deviceOrigin({ ...runtime, authPublicBaseUrl: https }, { ...enabled, PAPERCLIP_PUBLIC_URL: https }), https);
    for (const root of ["http://localhost:17127", "http://127.0.0.1:17128", https + "/", https + "/path"]) {
      assert.equal(deviceOrigin({ ...runtime, authPublicBaseUrl: root }, { ...enabled, PAPERCLIP_PUBLIC_URL: root }), null);
    }
    for (const override of [{ BPROJECT_DEVICES_ENABLED: "0" }, { BPROJECT_MANUAL_ONLY: "0" },
      { TRUST_PROXY: "loopback" }, { PAPERCLIP_PUBLIC_URL: https }, { PAPERCLIP_ADAPTERS: "" }]) {
      assert.equal(deviceOrigin(runtime, { ...enabled, ...override }), null);
    }
    for (const override of [{ deploymentMode: "local_trusted" }, { deploymentExposure: "public" }, { authReady: false }]) {
      assert.equal(deviceOrigin({ ...runtime, ...override }, enabled), null);
    }
  });

  it("checks registration freshness against DB time and caps the original session grant", () => {
    const window = (delta: number, until = card.expiresAt) => registrationWindow(at(delta).getTime(), now, until);
    assert.throws(() => window(-DEVICE_REGISTRATION_TTL_MS), { status: 409 });
    assert.throws(() => window(DEVICE_CLOCK_SKEW_MS + 1), { status: 409 });
    assert.throws(() => window(0, now), { status: 404 });
    assert.deepEqual(window(-DEVICE_REGISTRATION_TTL_MS + 1), { cutoff: at(1), expiresAt: card.expiresAt });
    assert.deepEqual(window(0, at(DEVICE_BINDING_TTL_MS * 2)).expiresAt, at(DEVICE_BINDING_TTL_MS));
  });

  it("does not revive an old scope on regrant, card change or a different root", () => {
    const row = binding;
    assert.equal(currentScope(row, card, origin), true);
    for (const changes of [{ issueId: randomUUID() }, { version: 4 }, { expiresAt: now }, { grantChangedAt: now }]) {
      assert.equal(currentScope(row, { ...card, ...changes }, origin), false);
    }
    assert.equal(currentScope(row, card, "https://work.example.org"), false);
    assert.equal(currentScope(row, card, null), false);
  });

  it("exposes only the revocation projection to an owner of a foreign session", () => {
    const foreign = deviceBindingSchema.parse(projectBinding(binding, now, true));
    assert.deepEqual(foreign, {
      id: bindingId, generation: 1, deviceFingerprint: binding.deviceFingerprint, expiresAt: card.expiresAt.toISOString(),
      mine: false, issueId: null, cardVersion: null, status: "active",
    });
    assert.equal(projectBinding(binding, now, false, binding).status, "invalid");
    assert.equal(projectBinding(binding, card.expiresAt, true, binding).status, "expired");
    assert.equal(projectBinding({ ...binding, revokedAt: now }, card.expiresAt, false).status, "revoked");
    assert.equal(projectBinding({ ...binding, confirmedAt: null }, now, true, binding).status, "pending");
  });

  it.each([origin, null])("keeps other sessions revocable ahead of 100 invalid own bindings at %s", async (root) => {
    const ids = Array.from({ length: 100 }, () => randomUUID());
    const focus = ids.at(-1)!;
    const foreign = {
      id: randomUUID(), generation: 1, device_fingerprint: binding.deviceFingerprint,
      expires: String(card.expiresAt.getTime()), confirmed: String(now.getTime()), revoked: null,
    };
    const pending = { ...foreign, id: randomUUID(), confirmed: null };
    const tx = drizzle(async (sql, params) => {
      if (sql.includes("devices.owner_bindings")) {
        assert.deepEqual(params, [companyId]);
        return { rows: [
          foreign, pending,
          { ...foreign, id: randomUUID(), expires: String(now.getTime()) },
          { ...foreign, id: randomUUID(), revoked: String(now.getTime()) },
        ] };
      }
      assert.match(sql, /from "devices"\."bindings"/);
      return { rows: ids.map((id) => [
        id, 1, binding.deviceFingerprint, issueId, card.version, "https://previous.example.org",
        card.expiresAt, binding.createdAt, binding.confirmedAt, null,
      ]) };
    });
    const ctx = {
      ...actor, tx, role: "owner", viewerRevision: "b".repeat(64), accessExpiresAt: null, now: async () => now,
    } as unknown as CoordinationContext;
    const { board } = await deviceBoard(ctx, sessionId, root, card.expiresAt, focus);
    const result = deviceBoardSchema.parse(board);
    assert.equal(result.enabled, !!root);
    assert.equal(result.bindings.length, 100);
    assert.equal(result.bindings[0].id, focus);
    assert.deepEqual(result.bindings.filter((row) => !row.mine).map((row) => [row.id, row.status]), [
      [foreign.id, root ? "active" : "invalid"], [pending.id, root ? "pending" : "invalid"],
    ]);
    assert.deepEqual(result.jobs, []);
  });

  it("projects expiry without changing the fence or version and requires explicit retry", () => {
    const row = { ...lease, id: randomUUID(), issueId, cardVersion: 3, bindingId, generation: 1,
      version: 6, createdAt: at(-1), result: null };
    const expired = deviceJobSchema.parse(projectJob(row, now));
    assert.equal(expired.status, "expired");
    assert.equal(expired.version, row.version);
    assert.equal(expired.leaseExpiresAt, null);
    assert.equal(projectJob(row, at(-1)).leaseExpiresAt, now.toISOString());
    assert.equal(nextJobState("retry", row, now), "waiting");
    assert.equal(nextJobState("cancel", row, now), "cancelled");
    assert.throws(() => nextJobState("retry", row, at(-1)), { status: 409 });
    assert.throws(() => nextJobState("retry", { ...row, fencingToken: 2147483647 }, now), { status: 409 });
    assert.equal(row.status, "leased");
    for (const status of ["waiting", "declined", "succeeded", "cancelled", "expired", "failed"] as const) {
      const job = { ...lease, status, leaseExpiresAt: null };
      if (status === "failed" || status === "expired") assert.equal(nextJobState("retry", job, now), "waiting");
      else assert.throws(() => nextJobState("retry", job, now), { status: 409 });
      if (status === "waiting") assert.equal(nextJobState("cancel", job, now), "cancelled");
      else assert.throws(() => nextJobState("cancel", job, now), { status: 409 });
    }
  });
});

describe("private device receipts", () => {
  const request = { key: randomUUID(), command: { action: "revoke", bindingId, generation: 1 } } as const;
  const id = randomUUID();
  const identity = requestIdentity(actor, request);
  // Inspect SQL and bound fields without starting a server, opening a PG
  // connection, authenticating, or resolving any signing material.
  function capture(prior?: Partial<typeof deviceReceipts.$inferSelect>) {
    const calls: { sql: string; params: unknown[] }[] = [];
    const tx = drizzle(async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("devices.revoke_binding")) return { rows: [{ version: 2 }] };
      if (sql.startsWith('insert into "devices"."receipts"')) return { rows: [[id]] };
      if (!prior || !sql.includes('from "devices"."receipts"')) return { rows: [] };
      const columns = Object.keys(getTableColumns(deviceReceipts)) as Array<keyof typeof prior>;
      return { rows: [columns.map((key) => prior[key] ?? null)] };
    });
    return { calls, ctx: { ...actor, tx } as unknown as CoordinationContext };
  }

  it("never executes or enqueues a missing receipt request", async () => {
    const { ctx, calls } = capture();
    await assert.rejects(lookupReceipt(ctx, sessionId, origin, card.expiresAt, request), { status: 404 });
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /^select .*from "devices"."receipts"/);
    assert.deepEqual(calls[0].params, [companyId, actor.userId, sessionId, generation, "board", identity.idempotencyKey]);
    assert.ok(!JSON.stringify(calls).includes(request.key));
  });

  it("allows only guarded revocation while switched off and appends its new generation", async () => {
    const { ctx, calls } = capture();
    const start = { action: "start", bindingId, generation: 1, issueId, expectedVersion: card.version } as const;
    await assert.rejects(acceptOnce(ctx, sessionId, null, { ...request, command: start }), { status: 409 });
    assert.ok(calls.every(({ sql }) => !/revoke_binding|insert|update|delete/i.test(sql)));
    assert.deepEqual(await acceptOnce(ctx, sessionId, null, request), { id, replayed: false });
    const guard = calls.at(-2)!;
    assert.match(guard.sql, /devices\.revoke_binding/);
    assert.deepEqual(guard.params, [companyId, bindingId, 1]);
    const receipt = calls.at(-1)!;
    assert.match(receipt.sql, /insert into "devices"."receipts"/);
    for (const field of [actor.userId, generation, sessionId, "board", "revoke", bindingId, 2, identity.requestHash]) {
      assert.ok(receipt.params.includes(field));
    }
    assert.ok(!JSON.stringify(calls).includes(request.key));
  });

  it("serializes repeated commands and refuses a reused key with changed scope", async () => {
    const { ctx, calls } = capture({
      ...identity, id, action: "revoke", membershipGeneration: generation, bindingId, targetId: bindingId, version: 2,
    });
    assert.deepEqual(await acceptOnce(ctx, sessionId, origin, request), { id, replayed: true });
    assert.match(calls[0].sql, /pg_advisory_xact_lock/);
    const changed = { ...request, command: { ...request.command, bindingId: randomUUID() } };
    await assert.rejects(acceptOnce(ctx, sessionId, origin, changed), { status: 409 });
    assert.ok(calls.every(({ sql }) => !/revoke_binding|signing_material|insert|update|delete/i.test(sql)));
    assert.notEqual(requestIdentity({ ...actor, companyId: randomUUID() }, request).idempotencyKey, identity.idempotencyKey);
    assert.notEqual(requestIdentity({ ...actor, userId: randomUUID() }, request).idempotencyKey, identity.idempotencyKey);
  });
});
