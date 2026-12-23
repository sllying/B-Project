import { randomUUID, type UUID } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { Db } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCostAccountingWork } from "../services/budget-enforcement-worker.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../services/delivery-work-notifications.js";

const native = vi.hoisted(() => ({ read: vi.fn(), policies: vi.fn() }));
vi.mock("../services/run-cost-accounting.js", () => ({ readCostAccountingWork: native.read }));
vi.mock("../services/execution/decision-admission.js", () => ({ lockExecutionPolicies: native.policies }));
vi.mock("../services/activity-log.js", () => ({ publishActivity: vi.fn() }));
vi.mock("../middleware/logger.js", () => ({ logger: {} }));
vi.mock("../services/budgets.js", () => ({}));
vi.mock("../services/budget-evaluation-work.js", () => ({}));
vi.mock("../services/budget-resume-continuation.js", () => ({}));

const stops: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  native.read.mockResolvedValue({ pending: false, nextRunAt: null });
});
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.useRealTimers();
});

// Keep the real worker, scheduler, work signals, accounting transaction and
// Drizzle query construction. Stub only the database replies and other queues.
function setup() {
  const hold = { companyId: randomUUID(), invocationId: randomUUID(), effectId: randomUUID() };
  const projectId = randomUUID();
  const events: string[] = [];
  const state = {
    installed: true, due: [] as typeof hold[], deadline: null as number | null,
    projectWhenLocked: projectId, reservation: true, drain: false,
  };
  const recover = vi.fn(async (..._ids: unknown[]) => false);
  native.policies.mockImplementation(async () => { events.push("policies"); });
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes("to_regclass")) return { rows: [{ ready: state.installed }] };
    if (sql.includes("pg_current_xact_id")) return { rows: [{ xid: "1" }] };
    if (sql.includes("metering.recovery_due")) return { rows: state.due.slice(0, Number(params[0] ?? 25)) };
    if (sql.includes("metering.next_recovery")) {
      return { rows: [{ delayMs: state.deadline === null ? null : state.deadline - Date.now() }] };
    }
    if (sql.includes("set_config('lock_timeout'")) {
      events.push("timeout");
      return { rows: [] };
    }
    if (sql.includes("for no key update")) {
      events.push("company");
      return { rows: [[hold.companyId]] };
    }
    if (sql.includes('"companies"')) return { rows: [[hold.companyId]] };
    if (sql.includes('"decision_invocations"')) {
      if (!sql.includes("for update")) return { rows: [[projectId]] };
      events.push("invocation");
      return { rows: [[state.projectWhenLocked]] };
    }
    if (sql.includes('"budget_reservations"') && sql.includes("for update")) {
      events.push("reservation");
      return { rows: state.reservation ? [[randomUUID()]] : [] };
    }
    if (sql.includes("metering.recover(")) {
      events.push("recover");
      return { rows: [{ changed: await recover(...params) }] };
    }
    throw new Error("Unexpected operation");
  });
  const db = installDatabaseWorkSignals(Object.assign(drizzle(query), {
    transaction: (run: (tx: object) => Promise<unknown>) => run(drizzle(query)),
  })) as unknown as Db;
  const onError = vi.fn();
  const coordinator = createDeliveryWorkCoordinator({
    owner: db, canRun: () => !state.drain, canReconcile: () => true, onError,
  });
  const reconcile = vi.fn(async () => { events.push("native"); });
  const worker = registerCostAccountingWork(db, coordinator, reconcile);
  stops.push(async () => { worker.stop(); await coordinator.stop(); });
  return { hold, projectId, state, db, events, ready: worker.ready, recover, reconcile, query, onError,
    wake: worker.wake, next: coordinator.nextWakeAt };
}

function dueHolds(companyId: UUID, count: number) {
  return Array.from({ length: count }, () => ({ companyId, invocationId: randomUUID(), effectId: randomUUID() }));
}

describe("execution holds on native cost accounting delivery", () => {
  it("leaves a pre-metering database quiet, including after unrelated native wakes", async () => {
    const s = setup();
    s.state.installed = false;
    await s.ready;
    s.wake();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.reconcile).toHaveBeenCalledTimes(2);
    expect(s.query).toHaveBeenCalledOnce();
    expect(s.next()).toBeNull();
    expect(s.onError).not.toHaveBeenCalled();
  });

  it("recovers a due hold on restart, even in drain, using only the locked original identity", async () => {
    const s = setup();
    s.state.drain = true;
    s.state.due = [s.hold];
    await s.ready;
    expect(s.events).toEqual(["native", "timeout", "company", "policies", "invocation", "reservation", "recover"]);
    expect(native.policies).toHaveBeenCalledWith(expect.anything(), s.hold.companyId, s.projectId);
    expect(s.recover).toHaveBeenCalledWith(s.hold.companyId, s.hold.effectId, s.hold.invocationId);
    expect(s.onError).not.toHaveBeenCalled();
    expect(s.next()).toBeNull();
  });

  it("keeps the unknown hold deadline after native interruption and stops once the hold closes", async () => {
    const s = setup();
    await s.ready;
    expect(s.next()).toBeNull();
    const interruptedAt = Date.now() + 120_001;
    const expires = interruptedAt + 60_000;
    await s.db.transaction(async tx => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.accounting, s.hold.companyId);
      s.state.deadline = expires;
      native.read.mockResolvedValueOnce({ pending: false, nextRunAt: interruptedAt });
      expect(s.reconcile).toHaveBeenCalledOnce();
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(s.next()).toBe(interruptedAt);
    await vi.advanceTimersByTimeAsync(interruptedAt - Date.now());
    expect(s.next()).toBe(expires);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(s.recover).not.toHaveBeenCalled();
    s.state.due = [s.hold];
    s.state.deadline = null;
    await vi.advanceTimersByTimeAsync(1);
    await vi.dynamicImportSettled();
    expect(s.recover).toHaveBeenCalledOnce();
    expect(s.next()).toBeNull();
    const queries = s.query.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.query).toHaveBeenCalledTimes(queries);
  });

  it("uses an earlier hold deadline without losing the native wake after the hold closes", async () => {
    const s = setup();
    const nativeAt = Date.now() + 120_001;
    native.read.mockResolvedValue({ pending: false, nextRunAt: nativeAt });
    s.state.deadline = Date.now() + 60_000;
    await s.ready;
    expect(s.next()).toBe(s.state.deadline);
    s.state.deadline = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.next()).toBe(nativeAt);
  });

  it.each(["stale row", "lock timeout"])("continues early recovery at the native retry cadence despite a %s", async obstacle => {
    const s = setup();
    const due = dueHolds(s.hold.companyId, 27);
    s.state.due = due;
    s.state.deadline = Date.now() + 60_000;
    s.recover.mockImplementation(async (_company, effect) => {
      // Only a committed change advances the scan. One stale row remains.
      if (effect === due[0].effectId) return false;
      s.state.due = s.state.due.filter(row => row.effectId !== effect);
      return true;
    });
    if (obstacle === "lock timeout") {
      s.recover.mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }));
    }
    await s.ready;
    expect(s.recover).toHaveBeenCalledTimes(25);
    expect(s.next()).toBe(Date.now() + 5_000);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(s.reconcile).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await vi.dynamicImportSettled();
    expect(s.recover.mock.calls.slice(25).map(args => args[1])).toEqual([
      due[0].effectId, due[25].effectId, due[26].effectId,
    ]);
    expect(s.next()).toBe(s.state.deadline);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.reconcile).toHaveBeenCalledTimes(2);
    expect(s.onError).toHaveBeenCalledTimes(obstacle === "lock timeout" ? 1 : 0);
  });

  it("keeps an earlier hold deadline and stops continuing when a full page makes no progress", async () => {
    const s = setup();
    s.state.due = dueHolds(s.hold.companyId, 26);
    s.state.deadline = Date.now() + 1_000;
    s.recover.mockResolvedValueOnce(true);
    await s.ready;
    expect(s.next()).toBe(s.state.deadline);
    s.state.due.shift();
    s.state.deadline = Date.now() + 60_000;
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.dynamicImportSettled();
    expect(s.recover).toHaveBeenCalledTimes(50);
    expect(s.next()).toBe(s.state.deadline);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.reconcile).toHaveBeenCalledTimes(2);
    expect(s.onError).not.toHaveBeenCalled();
  });

  it("retains due customer recovery when an unrelated native receipt fails", async () => {
    const s = setup();
    s.state.due = [s.hold];
    const fault = new Error("Unrelated native receipt");
    s.reconcile.mockRejectedValueOnce(fault);
    await s.ready;
    expect(s.recover).toHaveBeenCalledOnce();
    expect(s.onError).toHaveBeenCalledWith(fault, DELIVERY_QUEUES.accounting);
    expect(s.next()).toBe(Date.now() + 5_000);
  });

  it("backs off a past deadline and refuses a changed project or missing native reservation", async () => {
    const s = setup();
    s.state.due = [s.hold];
    s.state.deadline = Date.now() - 1;
    s.state.projectWhenLocked = randomUUID();
    await s.ready;
    expect(s.next()).toBe(Date.now() + 5_000);
    s.state.projectWhenLocked = s.projectId;
    s.state.reservation = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.dynamicImportSettled();
    expect(s.reconcile).toHaveBeenCalledTimes(2);
    expect(s.recover).not.toHaveBeenCalled();
    expect(s.next()).toBe(Date.now() + 5_000);
  });

  it("continues after an uncertain commit, redacts the failure and only rescans durable work", async () => {
    const s = setup();
    s.state.due = [s.hold, { ...s.hold, invocationId: randomUUID(), effectId: randomUUID() }];
    s.recover.mockRejectedValueOnce(new Error(s.hold.effectId));
    await s.ready;
    expect(s.recover).toHaveBeenCalledTimes(2);
    expect(s.onError).toHaveBeenCalledOnce();
    expect(String(s.onError.mock.calls[0][0])).not.toContain(s.hold.effectId);
    s.state.due = [];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.recover).toHaveBeenCalledTimes(2);
    expect(s.next()).toBeNull();
  });
});
