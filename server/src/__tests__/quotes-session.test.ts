import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterEach, describe, it, vi } from "vitest";
import { quoteCommandReceipts, type Db } from "@paperclipai/db";
import { quoteIdempotencyKeySchema } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { subscribeAllCompanyLiveEvents, subscribeBoardSessionUpdates, subscribeCompanyLiveEvents } from "../services/live-events.js";
import { accessFor, activeMember, type Header, type QuoteTx } from "../services/quote-access.js";
import { needsPricing, withQuoteSession } from "../services/quote-session.js";
import { projectQuote, writeExportReceipt } from "../services/quote-storage.js";
import { commandDigest, quoteAccess } from "../services/quote-workflow.js";
import { quoteService } from "../services/quotes.js";

const actor = { companyId: "company", userId: "user", sessionId: "session-id" };

const header: Header = {
  id: "quote", companyId: actor.companyId, issueId: "issue", customer: "private-customer",
  status: "open", version: 3, createdByUserId: actor.userId, creatorGeneration: "private-generation",
  createdAt: new Date(), updatedAt: new Date(), finalizedAt: null, finalizedByUserId: null,
};

function readTransaction(rows: unknown[][], inspect: (query: string, params: unknown[]) => void) {
  const db = drizzle.mock();
  Object.assign(db.$client as unknown as object, {
    unsafe(query: string, params: unknown[]) {
      inspect(query, params);
      return { values: async () => rows };
    },
  });
  return db as unknown as QuoteTx;
}

describe("quote membership and private receipts", () => {
  it("only maps the legacy human member role to operator and rejects unknown roles", async () => {
    const tx = (role: string | null) => readTransaction([[role]], (query, params) => {
      assert.match(query, /inner join "user"/);
      assert.match(query, /for share/);
      assert.deepEqual(params, [actor.companyId, "user", actor.userId, "active"]);
    });
    assert.deepEqual(await activeMember(tx("member"), actor), { userId: actor.userId, role: "operator" });
    assert.equal((await activeMember(tx("viewer"), actor)).role, "viewer");
    for (const role of ["unrecognized", null]) {
      await assert.rejects(activeMember(tx(role), actor), { status: 404 });
    }
  });

  it("joins all grants before checking current creator or grant generation", async () => {
    const tx = readTransaction([[null, null, null]], (query) => {
      const join = query.slice(0, query.indexOf(" where "));
      assert.match(join, /left join "quote_grants"/);
      assert.doesNotMatch(join, /generation|clock_timestamp/);
      assert.match(query, /"quote_grants"\."user_id" is null/);
      assert.match(query, /"quotes"\."creator_generation" = "company_memberships"\."quote_access_generation"/);
      assert.match(query, /"quote_grants"\."membership_generation" = "company_memberships"\."quote_access_generation"/);
      assert.match(query, /"expires_at" > clock_timestamp\(\)/);
      assert.doesNotMatch(query, /updated_at|created_at/);
    });
    const access = await accessFor(tx, header, { userId: actor.userId, role: "operator" });
    assert.equal(access.capabilities.read, true);
    assert.equal(access.capabilities.price, false);
  });

  it("projects only current unexpired read grants without returning internal generations", async () => {
    const expiresAt = "2099-01-01T00:00:00.000Z";
    const tx = readTransaction([[actor.userId, ["read"], expiresAt]], (query) => {
      assert.match(query, /"membership_generation" = "company_memberships"\."quote_access_generation"/);
      assert.match(query, /"expires_at" > clock_timestamp\(\)/);
      assert.match(query, /'read' = any\(/);
    });
    const owner = quoteAccess({ userId: "owner", role: "owner" }, actor.userId, undefined, new Date());
    const projected = await projectQuote(tx, header, owner, [], false);
    assert.deepEqual(projected.grants, [{ userId: actor.userId, permissions: ["read"], expiresAt }]);
    assert.doesNotMatch(JSON.stringify(projected), /generation/i);
  });

  it("records every download under a private key at the unchanged quote version", async () => {
    type Receipt = typeof quoteCommandReceipts.$inferInsert;
    const rows: Receipt[] = [];
    const tx = {
      insert(table: unknown) {
        assert.equal(table, quoteCommandReceipts);
        return { values: (row: Receipt) => rows.push(row) };
      },
    } as unknown as QuoteTx;
    await writeExportReceipt(tx, header, actor.userId);
    await writeExportReceipt(tx, header, actor.userId);
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].idempotencyKey, rows[1].idempotencyKey);
    for (const row of rows) {
      assert.equal(row.action, "export");
      assert.equal(row.actorUserId, actor.userId);
      assert.equal(row.quoteVersion, 3);
      assert.match(row.idempotencyKey, /^export\/[0-9a-f-]{36}$/);
      assert.equal(quoteIdempotencyKeySchema.safeParse(row.idempotencyKey).success, false);
      assert.equal(row.requestHash, commandDigest(header.id, 3, { action: "export" }));
      assert.doesNotMatch(JSON.stringify(row), /private-|pricing|customer/);
    }
  });

  it("only queues private refresh checks after commit, once per mutation", async () => {
    const companyId = "10000000-0000-4000-8000-000000000001";
    const principal = { ...actor, companyId };
    const quote = { id: "20000000-0000-4000-8000-000000000002" };
    const receipt = { replayed: false };
    const events: string[] = [];
    const stop = [
      subscribeBoardSessionUpdates(companyId, {
        ...principal, type: "board", source: "session", companyIds: [companyId],
      }, () => events.push("private")),
      subscribeCompanyLiveEvents(companyId, () => events.push("company")),
      subscribeAllCompanyLiveEvents(() => events.push("global")),
    ];
    // Control the transaction result independently of the SQL and session tests.
    let commit!: (value: unknown) => void;
    let result = new Promise<unknown>((resolve) => { commit = resolve; });
    const service = quoteService({ transaction: () => result } as unknown as Db);
    try {
      const creating = service.create(principal, {});
      assert.deepEqual(events, []);
      commit({ quote, receipt, action: "create" });
      assert.deepEqual(await creating, { quote, receipt });
      assert.deepEqual(events, ["private"]);
      result = Promise.resolve({ quote, receipt, action: "grant", targetUserId: "reader" });
      assert.deepEqual(await service.command(principal, quote.id, {}), { quote, receipt });
      result = Promise.resolve({ quote, receipt: { replayed: true }, action: "grant" });
      await service.command(principal, quote.id, {});
      result = Promise.resolve("csv");
      await service.export(principal, quote.id);
      result = Promise.reject(new Error("rollback"));
      await assert.rejects(service.command(principal, quote.id, {}), /rollback/);
      assert.deepEqual(events, ["private", "private"]);
    } finally {
      stop.forEach((unsubscribe) => unsubscribe?.());
      await service.close();
    }
  });
});

// Let Drizzle generate the SQL and choose BEGIN vs SAVEPOINT. Record the
// driver calls in order, without opening either database connection.
function fixture(manual = false) {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", manual ? "1" : "0");
  const events: string[] = [];
  const state: { valid: boolean; failure?: Error } = { valid: true };
  function pool(role: "app" | "pricing") {
    const db = drizzle.mock();
    const client = db.$client as unknown as object;
    async function scope(name: string, callback: (client: object) => Promise<unknown>) {
      events.push(name + ".begin");
      try {
        const value = await callback(client);
        events.push(name + ".commit");
        return value;
      } catch (error) {
        events.push(name + ".rollback");
        throw error;
      }
    }
    Object.assign(client, {
      begin: (cb: (client: object) => Promise<unknown>) => scope(role, cb),
      savepoint: (cb: (client: object) => Promise<unknown>) => scope("savepoint", cb),
      unsafe(query: string, params: unknown[]) {
        if (query.includes("set_config")) {
          const session = manual && role === "app" ? [actor.sessionId] : [];
          assert.deepEqual(params, [actor.companyId, actor.userId, ...session]);
          return Promise.resolve([{ role: "bproject_" + role, safe: true }]);
        }
        assert.equal(role, "app");
        assert.match(query, /from "session"/);
        assert.match(query, manual
          ? /"id" = \$2 and "session"\."user_id" = \$3/
          : /"id" = \$1 and "session"\."user_id" = \$2/);
        assert.match(query, /"expires_at" > clock_timestamp\(\)/);
        assert.equal(query.includes("continuity.status"), manual);
        assert.deepEqual(params, [...(manual ? [actor.companyId] : []), actor.sessionId, actor.userId]);
        events.push(query.includes("for share") ? "lock" : "check");
        return { values: async () => {
          if (state.failure) throw state.failure;
          if (!state.valid) return [];
          return [manual ? [actor.sessionId, "active"] : [actor.sessionId]];
        } };
      },
    });
    return db as unknown as Db;
  }
  const run = (operation: (pricing: boolean) => Promise<string>) =>
    withQuoteSession(pool("app"), () => pool("pricing"), actor, (_tx, pricing) => operation(pricing));
  return { events, state, run };
}

describe("quote session lifetime", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["42501", 404], ["CONNECTION_CLOSED", 503], ["57014", 503], ["XX000", 503],
  ])("classifies wrapped manual session failures without exposing driver details (%s)", async (code, status) => {
    const { run, state, events } = fixture(true);
    state.failure = Object.assign(new Error("private driver detail"), { code });
    await assert.rejects(run(async () => assert.fail("unexpected lookup")), (error) => {
      assert.ok(error instanceof HttpError);
      assert.doesNotMatch(error.message, /private driver detail|session-id/);
      assert.equal(error.cause, undefined);
      assert.equal(error.details, undefined);
      return error.status === status;
    });
    assert.deepEqual(events, ["app.begin", "lock", "app.rollback"]);
  });

  it("rolls back both transactions on an unknown manual session failure after pricing", async () => {
    const { run, state, events } = fixture(true);
    await assert.rejects(run(async (pricing) => {
      if (!pricing) throw needsPricing;
      state.failure = new Error("private driver detail");
      return "priced";
    }), { status: 503 });
    assert.deepEqual(events.slice(-3), ["check", "pricing.rollback", "app.rollback"]);
  });

  it.each<[boolean, string]>([
    [true, "55P03"], [true, "40P01"], [true, "40001"], [false, "42501"], [false, "57014"],
  ])("preserves native session errors (manual=%s, code=%s)", async (manual, code) => {
    const { run, state } = fixture(manual);
    state.failure = Object.assign(new Error("driver failure"), { code });
    await assert.rejects(run(async () => assert.fail("unexpected lookup")),
      (error) => error instanceof Error && error.cause === state.failure);
  });

  it("retries inside one session lock and commits pricing before releasing it", async () => {
    const { run, events } = fixture();
    const result = await run(async (pricing) => {
      events.push(pricing ? "pricing.authorize" : "app.authorize");
      if (!pricing) throw needsPricing;
      return "priced";
    });
    assert.equal(result, "priced");
    assert.deepEqual(events, [
      "app.begin", "lock", "savepoint.begin", "app.authorize", "savepoint.rollback",
      "pricing.begin", "check", "pricing.authorize", "check", "pricing.commit", "app.commit",
    ]);
  });

  it.each([false, true])("rejects a missing or expired session before any business lookup (manual=%s)", async (manual) => {
    const { run, state, events } = fixture(manual);
    state.valid = false;
    await assert.rejects(run(async () => assert.fail("unexpected lookup")), { status: 404 });
    assert.deepEqual(events, ["app.begin", "lock", "app.rollback"]);
  });

  it("checks expiry after waiting for the pricing pool and before reauthorization", async () => {
    const { run, state, events } = fixture();
    await assert.rejects(run(async (pricing) => {
      assert.equal(pricing, false);
      state.valid = false;
      throw needsPricing;
    }), { status: 404 });
    assert.deepEqual(events.slice(-4), ["pricing.begin", "check", "pricing.rollback", "app.rollback"]);
  });

  it("aborts both transactions if the session expires during pricing", async () => {
    const { run, state, events } = fixture();
    await assert.rejects(run(async (pricing) => {
      if (!pricing) throw needsPricing;
      state.valid = false;
      return "priced";
    }), { status: 404 });
    assert.deepEqual(events.slice(-3), ["check", "pricing.rollback", "app.rollback"]);
  });

  it("also rolls back ordinary writes on expiry without opening the pricing pool", async () => {
    const { run, state, events } = fixture();
    await assert.rejects(run(async () => {
      state.valid = false;
      return "updated";
    }), { status: 404 });
    assert.deepEqual(events, [
      "app.begin", "lock", "savepoint.begin", "savepoint.commit", "check", "app.rollback",
    ]);
  });

  it("never promotes ordinary failures", async () => {
    const { run, events } = fixture();
    const denied = new Error("denied");
    await assert.rejects(run(async () => { throw denied; }), (error) => error === denied);
    assert.equal(events.includes("pricing.begin"), false);
    assert.equal(events.at(-1), "app.rollback");
  });

  it("propagates revoked authorization on the second attempt without a fallback", async () => {
    const { run, events } = fixture();
    const revoked = new Error("revoked");
    await assert.rejects(run(async (pricing) => {
      if (!pricing) throw needsPricing;
      throw revoked;
    }), (error) => error === revoked);
    assert.deepEqual(events.slice(-2), ["pricing.rollback", "app.rollback"]);
  });
});
