import { afterEach, describe, expect, it, vi } from "vitest";
import { dedicatedDbConnectionStats, withDedicatedDbConnection, type Db } from "@paperclipai/db";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { BprojectSlackCommand } from "../slack/bproject-command.js";
import { acceptBprojectSlackCommand, withBprojectCommandDeadline } from "./bproject-command.js";

vi.mock("@paperclipai/db", () => ({
  dedicatedDbConnectionStats: vi.fn(),
  withDedicatedDbConnection: vi.fn(),
}));

function setup() {
  vi.useFakeTimers();
  const db = {} as Db;
  const slots = { limit: 1, inUse: 0, waiting: 0, queued: 0, overLimit: 0, nestedOverLimit: 0, peakInUse: 0 };
  vi.mocked(dedicatedDbConnectionStats).mockReturnValue(slots);
  const dialect = new PgDialect();
  const state = { trusted: true, active: true, accepted: true, timely: true };
  const accept = vi.fn((_args: unknown[]) => state.accepted);
  const execute = vi.fn(async (statement: SQL) => {
    const { sql, params } = dialect.sqlToQuery(statement);
    if (sql.includes("pg_roles")) return [{ trusted: state.trusted }];
    if (sql.includes("public.companies")) return state.active ? [{}] : [];
    if (sql.includes("channels.accept_slack")) return [{ accepted: accept(params) }];
    if (sql.includes("clock_timestamp()")) return [{ timely: state.timely }];
    if (sql.includes("set_config")) return [{}];
    throw new Error("Unexpected command");
  });
  const tx = { execute };
  const end = vi.fn(async () => {});
  const commit = vi.fn(async () => {});
  const transaction = vi.fn(async (run: (context: typeof tx) => Promise<unknown>) => {
    const result = await run(tx);
    await commit();
    return result;
  });
  const connection = { transaction, $client: { end } } as unknown as Db;
  vi.mocked(withDedicatedDbConnection).mockImplementation((_db, run) => run(connection));
  const revalidate = vi.fn(async () => true);
  const command = {
    companyId: "00000000-0000-4000-8000-000000000001",
    fingerprint: "a".repeat(64), channelHash: "b".repeat(64), userHash: "c".repeat(64),
    triggerHash: "d".repeat(64), requestHash: "e".repeat(64), kind: "todo",
    signedAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
    deadlineMs: Date.now() + 2500, revalidate,
  } satisfies BprojectSlackCommand;
  const run = (input: BprojectSlackCommand = command) => acceptBprojectSlackCommand(db, input);
  return { db, run, command, state, slots, tx, execute, end, commit, transaction, revalidate, accept, dialect };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("B-Project signed command transaction", () => {
  it("pins the deadline and verifies the installation in the transaction before supplying only scoped hashes", async () => {
    const { run, command, tx, revalidate, accept, execute, dialect, commit } = setup();
    const nonceHash = "f".repeat(64);
    await expect(run({ ...command, kind: "bind", nonceHash })).resolves.toBe("accepted");
    const context = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query))
      .find(query => query.sql.includes("bproject.slack_command_deadline"));
    expect(context?.params).toContain(new Date(command.deadlineMs).toISOString());
    expect(revalidate).toHaveBeenCalledWith(tx);
    expect(revalidate).toHaveBeenCalledBefore(accept);
    expect(accept).toHaveBeenCalledWith([
      command.companyId, command.fingerprint, command.channelHash, command.userHash, command.triggerHash,
      command.requestHash, "bind", nonceHash, command.signedAt.toISOString(), command.expiresAt.toISOString(),
    ]);
    expect(commit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("commits the trigger reservation silently on a refusal or replay", async () => {
    const { run, state, accept, commit } = setup();
    state.accepted = false;
    await expect(run()).resolves.toBe("rejected");
    expect(accept.mock.calls[0]![0].slice(6, 8)).toEqual(["todo", null]);
    expect(commit).toHaveBeenCalledOnce();
  });

  it("denies unsafe roles, inactive companies and replaced signing keys before admission", async () => {
    const { run, state, revalidate, accept } = setup();
    state.trusted = false;
    await expect(run()).resolves.toBe("unavailable");
    state.trusted = true;
    state.active = false;
    await expect(run()).resolves.toBe("rejected");
    expect(revalidate).not.toHaveBeenCalled();
    state.active = true;
    revalidate.mockResolvedValueOnce(false);
    await expect(run()).resolves.toBe("rejected");
    expect(accept).not.toHaveBeenCalled();
  });

  it("rejects stale inputs and fails fast on connection contention", async () => {
    const { run, slots, command, transaction } = setup();
    await expect(run({ ...command, expiresAt: new Date() })).resolves.toBe("rejected");
    await expect(run({ ...command, signedAt: new Date(Date.now() - 300_001) })).resolves.toBe("rejected");
    await expect(run({ ...command, kind: "bind", nonceHash: "" })).resolves.toBe("rejected");
    slots.inUse = slots.limit;
    await expect(run()).resolves.toBe("unavailable");
    expect(transaction).not.toHaveBeenCalled();
  });

  it("bounds BEGIN by the remaining request budget and never starts verification after timeout", async () => {
    const { db, tx, execute, transaction, end } = setup();
    let resume!: () => void;
    transaction.mockImplementationOnce(async run => {
      await new Promise<void>(resolve => { resume = resolve; });
      return run(tx);
    });
    const verify = vi.fn(async () => true);
    const outcome = expect(withBprojectCommandDeadline(db, Date.now() + 40, verify))
      .rejects.toThrow("Command unavailable");
    await vi.advanceTimersByTimeAsync(40);
    await outcome;
    expect(end).toHaveBeenCalledOnce();
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("does not propagate verification or database error details", async () => {
    const { db, command } = setup();
    await expect(withBprojectCommandDeadline(db, command.deadlineMs, async () => {
      throw new Error("driver parameters");
    })).rejects.toThrow(/^Command unavailable$/);
  });

  it("closes only the borrowed connection and fences late work even if a lock wait ignores cancellation", async () => {
    const { run, revalidate, accept, commit, end } = setup();
    let resume!: (valid: boolean) => void;
    revalidate.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    const pending = run();
    await vi.advanceTimersByTimeAsync(2500);
    await expect(pending).resolves.toBe("unavailable");
    expect(end).toHaveBeenCalledWith({ timeout: 0 });
    resume(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(accept).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("rolls back on database expiry and never acknowledges an ambiguous commit", async () => {
    const { run, state, commit, accept } = setup();
    state.timely = false;
    await expect(run()).resolves.toBe("unavailable");
    expect(commit).not.toHaveBeenCalled();
    state.timely = true;
    commit.mockRejectedValueOnce(new Error("driver parameters"));
    await expect(run()).resolves.toBe("unavailable");
    expect(commit).toHaveBeenCalledOnce();
    expect(accept).toHaveBeenCalledTimes(2);
  });

  it("uses the earlier installation cutoff even when the event loop has not fired the timer", async () => {
    const { run, command, accept, commit } = setup();
    const expiresAt = new Date(Date.now() + 50);
    accept.mockImplementationOnce(() => {
      vi.setSystemTime(expiresAt);
      return true;
    });
    await expect(run({ ...command, expiresAt })).resolves.toBe("unavailable");
    expect(accept).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });
});
