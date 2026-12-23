import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { coordinationReceipts } from "@paperclipai/db";
import { coordinationCommandSchema } from "@paperclipai/shared";
import { privateCompanyRoute, secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";
import {
  assertVersion, invisible, viewerRevision, type CoordinationContext,
} from "../services/coordination/context.js";
import { executeOnce, requestHash } from "../services/coordination/receipts.js";

const companyId = "10000000-0000-4000-8000-000000000001";
const issueId = "20000000-0000-4000-8000-000000000002";
const actor = { companyId, userId: "member", sessionId: "session" };
const generation = "30000000-0000-4000-8000-000000000003";
const command = coordinationCommandSchema.parse({ action: "claim", expectedVersion: 1, issueId });
const key = "test-key";

function transaction(existing?: Partial<typeof coordinationReceipts.$inferSelect>) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const tx = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    if (sql.startsWith("insert")) return { rows: [["receipt"]] };
    if (!sql.includes('from "coordination"."receipts"') || !existing) return { rows: [] };
    const columns = Object.keys(getTableColumns(coordinationReceipts)) as Array<keyof typeof existing>;
    return { rows: [columns.map((column) => existing[column] ?? null)] };
  });
  const ctx = { tx, companyId, userId: actor.userId, generation } as unknown as CoordinationContext;
  return { ctx, calls };
}

describe("coordination authorization and receipts", () => {
  it("binds the revision to session, company, user and membership generation", () => {
    const current = viewerRevision(actor, generation);
    assert.match(current, /^[0-9a-f]{64}$/);
    for (const field of ["companyId", "userId", "sessionId"] as const) {
      assert.notEqual(current, viewerRevision({ ...actor, [field]: "changed" }, generation));
    }
    assert.notEqual(current, viewerRevision(actor, "rejoined"));
    assert.throws(() => assertVersion(2, 1), { status: 412 });
  });

  it("serializes first use by actor and stores a body-free audit row", async () => {
    const note = coordinationCommandSchema.parse({
      action: "addNote", expectedVersion: 0, agentId: null, bindingId: null, conversationId: issueId,
      content: "private-canary", remindAt: null,
    });
    const { ctx, calls } = transaction();
    assert.deepEqual(await executeOnce(ctx, note, key, async (replay) => {
      assert.equal(replay, undefined);
      return { targetId: issueId, version: 1 };
    }), { id: "receipt", replayed: false });
    assert.match(calls[0].sql, /pg_advisory_xact_lock/);
    assert.deepEqual(calls[1].params.slice(0, 2), [companyId, actor.userId]);
    assert.match(calls[2].sql, /insert into "coordination"."receipts"/);
    assert.ok(calls[2].params.includes(generation) && calls[2].params.includes(requestHash(note)));
    assert.doesNotMatch(JSON.stringify(calls), /private-canary|test-key/);
  });

  it("rechecks live authority on replay, rejects old memberships and conflicting keys without writing", async () => {
    const row = {
      id: "receipt", requestHash: requestHash(command), targetId: issueId, version: 2, membershipGeneration: generation,
    };
    const { ctx, calls } = transaction(row);
    await assert.rejects(executeOnce(ctx, command, key, async (replay) => {
      assert.deepEqual(replay, { targetId: issueId, version: 2 });
      throw invisible();
    }), { status: 404 });
    assert.deepEqual(await executeOnce(ctx, command, key, async (replay) => {
      assert.ok(replay);
      return replay;
    }), { id: row.id, replayed: true });
    const never = async () => assert.fail("must not execute");
    await assert.rejects(executeOnce({ ...ctx, generation: "rejoined" }, command, key, never), { status: 404 });
    const changed = coordinationCommandSchema.parse({ ...command, expectedVersion: 2 });
    await assert.rejects(executeOnce(ctx, changed, key, never), { status: 409 });
    assert.ok(calls.every(({ sql }) => !/insert|update|delete/i.test(sql)));
  });

  it("classifies both private namespaces before parsing, including malformed paths", () => {
    for (const family of ["coordination", "industry", "quotes"]) {
      const encoded = "%25" + family.charCodeAt(0).toString(16) + family.slice(1);
      const path = "https://host.invalid/API/COMPANIES/%ZZ/" + encoded + "%2F%XX?secret";
      assert.equal(privateCompanyRoute(path), family);
      assert.equal(secretSensitiveRouteFamily("DELETE", path), family);
      assert.equal(privateCompanyRoute("/api/companies/c/" + family + "-other"), null);
      assert.equal(privateCompanyRoute("/api/companies/c/issues?q=/" + family), null);
    }
  });
});
