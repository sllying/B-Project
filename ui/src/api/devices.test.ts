import { describe, expect, it, vi } from "vitest";
import {
  DEVICE_CLOCK_SKEW_MS, DEVICE_REGISTRATION_TTL_MS,
  type DeviceBinding, type DeviceBoard, type DeviceCommand, type DeviceJob,
} from "@paperclipai/shared";
import {
  authorizedAttempts, canStopWaiting, canSubmit, deviceFailure, deviceJobs, eligibleCard, pendingActions, retiredGrant,
  lookupEvidence, trackAttempt, type DeviceCard,
} from "@/components/devices/actions";
import { requestResponse } from "./client";
import { devicesApi, type DeviceAttempt } from "./devices";

vi.mock("./client", () => ({
  requestResponse: vi.fn(),
  ApiError: class extends Error {
    constructor(message: string, public readonly status: number) { super(message); }
  },
}));

const id = () => crypto.randomUUID();
const signal = new AbortController().signal;
const future = new Date(Date.now() + 60_000).toISOString();
const past = new Date(0).toISOString();

function context() {
  const viewer = { companyId: id(), userId: id(), viewerRevision: "a".repeat(64), accessExpiresAt: null };
  const card: DeviceCard = {
    issueId: id(), version: 3, managementOnly: false, executorUserId: viewer.userId,
    status: "active", claimedAt: past, actions: ["submit"], finalDeadlineAt: future, accessExpiresAt: null,
  };
  const binding: DeviceBinding = {
    id: id(), generation: 1, deviceFingerprint: "b".repeat(64), mine: true, expiresAt: future,
    issueId: card.issueId, cardVersion: card.version, status: "active",
  };
  const board: DeviceBoard = { ...viewer, enabled: true, canManage: false, bindings: [binding], jobs: [] };
  const start = {
    action: "start" as const, bindingId: binding.id, generation: 1, issueId: card.issueId, expectedVersion: card.version,
  };
  const attempt: DeviceAttempt = { ...viewer, key: id(), input: start };
  const job: DeviceJob = {
    id: id(), bindingId: binding.id, issueId: card.issueId, cardVersion: card.version, version: 1,
    createdAt: past, status: "waiting", leaseExpiresAt: null, result: null,
  };
  return { viewer, board, binding, card, job, start, attempt };
}

describe("device workbench", () => {
  it("uses the current viewer on uncached GET and identical headers and body on explicit receipt checks", async () => {
    const { viewer, board, attempt } = context();
    const response = { board, receipt: { id: id(), replayed: true }, pairing: null };
    const request = vi.mocked(requestResponse).mockReset()
      .mockResolvedValueOnce(Response.json(board))
      .mockRejectedValueOnce(new TypeError())
      .mockResolvedValueOnce(Response.json(response));
    expect(await devicesApi.board(viewer, signal)).toEqual(board);
    await expect(devicesApi.command(attempt, signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
    const stopped = { ...trackAttempt(attempt, board), stopped: true };
    expect((await devicesApi.receipt(stopped, signal)).receipt).toEqual(response.receipt);
    const root = "/companies/" + viewer.companyId + "/devices";
    const headers = { "X-Coordination-User-Id": viewer.userId, "X-Coordination-Revision": viewer.viewerRevision };
    const read = { signal, cache: "no-store", mode: "same-origin", redirect: "error", headers };
    const post = { ...read, headers: { ...headers, "Idempotency-Key": attempt.key },
      method: "POST", body: JSON.stringify(attempt.input) };
    expect(request.mock.calls).toEqual([[root, read], [root + "/commands", post], [root + "/receipt", post]]);
  });

  it("discards foreign, stale, unauthorized and ambiguous projections", async () => {
    const { viewer, board, binding, attempt } = context();
    const request = vi.mocked(requestResponse).mockReset();
    for (const change of [{ companyId: id() }, { userId: id() }, { viewerRevision: "b".repeat(64) },
      { accessExpiresAt: past }, { bindings: [{ ...binding, issueId: null, cardVersion: null, mine: false }] }]) {
      request.mockResolvedValueOnce(Response.json({ ...board, ...change }));
      await expect(devicesApi.board(viewer, signal)).rejects.toThrow();
    }
    const result = JSON.stringify({ board, receipt: { id: id(), replayed: true }, pairing: null });
    request.mockResolvedValueOnce(new Response(result.replace("{", '{"pairing":null,')));
    await expect(devicesApi.receipt(attempt, signal)).rejects.toThrow();
  });

  it("requires the current authorized and claimed executor, including for owners", () => {
    const { viewer, card } = context();
    const employee = { ...viewer, roles: ["employee" as const, "owner" as const] };
    expect(eligibleCard(employee, card)).toBe(true);
    expect(eligibleCard({ ...employee, roles: [] }, card)).toBe(false);
    expect(eligibleCard({ ...employee, accessExpiresAt: past }, card)).toBe(false);
    const changes: Partial<DeviceCard>[] = [{ executorUserId: id() }, { managementOnly: true },
      { claimedAt: null }, { status: "waiting" }, { actions: [] }, { finalDeadlineAt: past }, { accessExpiresAt: past }];
    for (const change of changes) expect(eligibleCard(employee, { ...card, ...change })).toBe(false);
  });

  it("keeps revocation available to the original session or owner when admission is disabled", () => {
    const { board, card, start, binding } = context();
    const revoke: DeviceCommand = { action: "revoke", bindingId: binding.id, generation: 1 };
    expect(canSubmit(board, card, start)).toBe(true);
    expect(canSubmit(board, card, { ...start, expectedVersion: 4 })).toBe(false);
    expect(canSubmit(board, card, { ...start, generation: 2 })).toBe(false);
    expect(canSubmit({ ...board, enabled: false }, card, start)).toBe(false);
    board.enabled = false;
    binding.status = "invalid";
    expect(canSubmit(board, null, revoke)).toBe(true);
    board.bindings = [{ ...binding, issueId: null, cardVersion: null, mine: false }];
    expect(canSubmit(board, null, revoke)).toBe(false);
    board.canManage = true;
    expect(canSubmit(board, null, revoke)).toBe(true);
    expect(canSubmit(board, null, { ...revoke, generation: 2 })).toBe(false);
  });

  it("keeps the original machine reserved until explicit cancellation or an eligible retry", () => {
    const { board, card, job, start, attempt } = context();
    const input = { issueId: job.issueId, expectedVersion: 3, jobId: job.id, jobVersion: job.version };
    const cancel = { ...input, action: "cancel" as const };
    const retry = { ...input, action: "retry" as const };
    for (const status of ["leased", "waiting", "expired", "failed", "succeeded", "declined", "cancelled"] as const) {
      board.jobs = [{ ...job, status }];
      const busy = ["leased", "waiting", "expired"].includes(status);
      expect(canSubmit(board, card, start)).toBe(!busy);
      expect(canSubmit(board, card, cancel)).toBe(busy);
      expect(canSubmit(board, card, retry)).toBe(status === "failed" || status === "expired");
      expect(canSubmit(board, card, { ...retry, jobVersion: 2 })).toBe(false);
    }
    const conflicts = pendingActions([attempt], [job]);
    expect(conflicts(start)).toBe(true);
    expect(conflicts(retry)).toBe(true);
    expect(conflicts(cancel)).toBe(false);
    expect(conflicts({ action: "revoke", bindingId: job.bindingId, generation: 1 })).toBe(false);
  });

  it("forgets pending parameters when membership, executor, company or card access changes", () => {
    const { attempt, viewer, card } = context();
    const current = { ...viewer, roles: ["employee" as const], cards: [card] };
    expect(authorizedAttempts([attempt], current)).toEqual([attempt]);
    expect(authorizedAttempts([{ ...attempt, until: Date.now() }], current)).toEqual([]);
    for (const change of [{ userId: id() }, { companyId: id() }, { roles: [] }, { cards: [] }, { accessExpiresAt: past },
      { cards: [{ ...card, finalDeadlineAt: past }] },
      { viewerRevision: "f".repeat(64) }, { cards: [{ ...card, version: 4 }] }, { cards: [{ ...card, actions: [] }] },
      { cards: [{ ...card, managementOnly: true }] }, { cards: [{ ...card, executorUserId: id() }] }]) {
      expect(authorizedAttempts([attempt], { ...current, ...change })).toEqual([]);
    }
  });

  it("distinguishes receipt access failures from a missing receipt and an uncertain write", () => {
    for (const status of [401, 403, 412]) {
      expect(deviceFailure("lookup", status, false)).toBe("access");
      expect(deviceFailure("write", status, false)).toBe(status === 412 ? "precondition" : "access");
    }
    expect(deviceFailure("lookup", 404, false)).toBe("missing");
    expect(deviceFailure("lookup", 404, true)).toBe("unknown");
    expect(deviceFailure("write", 404, false)).toBe("unknown");
    expect(deviceFailure("lookup", 503, true)).toBe("unknown");
    expect(deviceFailure("write", 422, false)).toBe("rejected");
  });

  it("distinguishes explicit board denial from a transient first read after switching tabs", () => {
    for (const status of [401, 403, 404, 412]) {
      expect(deviceFailure("board", status, false)).toBe("access");
      expect(deviceFailure("board", status, true)).not.toBe("access");
    }
    for (const status of [0, 408, 429, 500, 503]) expect(deviceFailure("board", status, false)).not.toBe("access");
  });

  it.each(["cancel", "retry"] as const)("releases only an obsolete %s after lookup and a matching new job version", action => {
    const { board, job, binding, attempt, start, card } = context();
    job.status = "expired";
    job.version = 2;
    const input = { action, issueId: job.issueId, expectedVersion: job.cardVersion, jobId: job.id, jobVersion: job.version };
    expect(canSubmit({ ...board, jobs: [job] }, card, input)).toBe(true);
    const original = trackAttempt({ ...attempt, input }, { ...board, jobs: [job] });
    const conflict = { ...original, jobPrecondition: true };
    const newer = { ...job, version: 5, status: "failed" as const, result: { status: "failed" as const } };
    const current = { ...board, jobs: [newer] };
    expect(lookupEvidence(original, current)).toBe("pending");
    expect(lookupEvidence(conflict, { ...board, jobs: [job] })).toBe("pending");
    expect(canStopWaiting(conflict, current)).toBe(false);
    const checked = { ...conflict, missing: lookupEvidence(conflict, current) };
    expect(canStopWaiting(checked, current)).toBe(true);
    expect(canStopWaiting({ ...checked, until: Date.now() }, current)).toBe(false);
    for (const change of [{ enabled: false }, { userId: id() }, { companyId: id() }, { viewerRevision: "b".repeat(64) },
      { accessExpiresAt: past }, { jobs: [] }, { bindings: [] }, { bindings: [{ ...binding, generation: 2 }] },
      { bindings: [{ ...binding, mine: false }] }, { bindings: [{ ...binding, status: "invalid" as const }] },
      { jobs: [{ ...newer, bindingId: id() }] }, { jobs: [{ ...newer, issueId: id() }] },
      { jobs: [{ ...newer, cardVersion: 4 }] }, { jobs: [{ ...newer, id: id() }] }, { jobs: [{ ...newer, version: 6 }] },
    ]) expect(canStopWaiting(checked, { ...current, ...change })).toBe(false);
    const next = { ...input, action: "retry" as const, jobVersion: newer.version };
    expect(canSubmit(current, card, next)).toBe(true);
    expect(pendingActions([checked], [newer])(next)).toBe(true);
    const stopped = { ...checked, stopped: true };
    expect(canStopWaiting(stopped, current)).toBe(false);
    const conflicts = pendingActions([stopped], [newer]);
    expect(conflicts(next)).toBe(false);
    expect(conflicts(start)).toBe(false);
    expect(conflicts(input)).toBe(true);
    expect(pendingActions([stopped, attempt], [newer])(next)).toBe(true);
  });

  it("requires the original binding even after the job disappears and never treats lease expiry as retirement", () => {
    const { board, binding, job, start, attempt } = context();
    const retry = { action: "retry" as const, issueId: job.issueId, expectedVersion: job.cardVersion,
      jobId: job.id, jobVersion: job.version };
    const original = trackAttempt({ ...attempt, input: retry }, { ...board, jobs: [{ ...job, status: "failed" }] });
    const revoked = { ...binding, generation: 2, status: "revoked" as const };
    const current = { ...board, bindings: [revoked] };
    expect(retiredGrant(original, board)).toBe(false);
    expect(retiredGrant(original, { ...board, bindings: [] })).toBe(false);
    expect(retiredGrant(original, { ...current, userId: id() })).toBe(false);
    for (const change of [{ id: id() }, { issueId: id() }, { generation: 1 }, { status: "invalid" as const },
      { status: "expired" as const, generation: 1 }, { mine: false }]) {
      expect(retiredGrant(original, { ...board, bindings: [{ ...revoked, ...change }] })).toBe(false);
    }
    for (const status of ["leased", "waiting", "expired"] as const) {
      expect(retiredGrant(original, { ...current, jobs: [{ ...job, bindingId: id(), status }] })).toBe(false);
    }
    expect(canStopWaiting(original, current)).toBe(false);
    expect(canStopWaiting({ ...original, missing: "pending" }, current)).toBe(false);
    const checked = { ...original, missing: "retired" as const };
    expect(canStopWaiting(checked, current)).toBe(true);
    expect(canStopWaiting(checked, board)).toBe(false);
    expect(pendingActions([checked], [])({ ...start, bindingId: id() })).toBe(true);
    const stopped = { ...checked, stopped: true };
    expect(canStopWaiting(stopped, current)).toBe(false);
    const conflicts = pendingActions([stopped], [job]);
    expect(conflicts(start)).toBe(true);
    expect(conflicts(retry)).toBe(true);
    expect(pendingActions([stopped], [])(retry)).toBe(true);
    expect(conflicts({ ...start, bindingId: id() })).toBe(false);
    expect(conflicts({ ...retry, action: "cancel" })).toBe(false);
    expect(conflicts({ action: "revoke", bindingId: binding.id, generation: 1 })).toBe(false);
  });

  it("requires matching server and original expiry before a missing start can be set aside", () => {
    const { board, binding, attempt } = context();
    const original = trackAttempt(attempt, board);
    const expired = { ...binding, status: "expired" as const };
    vi.useFakeTimers();
    try {
      expect(retiredGrant(original, { ...board, bindings: [expired] })).toBe(false);
      vi.setSystemTime(new Date(binding.expiresAt));
      expect(retiredGrant(original, board)).toBe(false);
      expect(retiredGrant(original, { ...board, bindings: [expired] })).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a missing registration blocked through clock changes, new bindings or a capped board", () => {
    const { board, binding, attempt, card } = context();
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      const original = trackAttempt({ ...attempt, input: {
        action: "pair", issueId: card.issueId, expectedVersion: card.version,
        registration: { kind: "register", protocol: "cap/1", capability: "inspect_csv@1", issuedAt: Date.now(),
          devicePublicKey: "A".repeat(86), pairingCode: "A".repeat(43), signature: "A".repeat(86), scope: "A".repeat(43) },
      } }, board);
      vi.setSystemTime(Date.now() + DEVICE_REGISTRATION_TTL_MS);
      expect(retiredGrant(original, board)).toBe(false);
      vi.advanceTimersByTime(DEVICE_REGISTRATION_TTL_MS + DEVICE_CLOCK_SKEW_MS);
      expect(retiredGrant(original, board)).toBe(true);
      const added = { ...binding, id: id(), status: "pending" as const };
      expect(retiredGrant(original, { ...board, bindings: [added] })).toBe(false);
      const revoked = { ...added, generation: 2, status: "revoked" as const };
      expect(retiredGrant(original, { ...board, bindings: [revoked] })).toBe(true);
      const bindings = Array.from({ length: 100 }, () => ({ ...revoked, id: id() }));
      expect(retiredGrant(original, { ...board, bindings })).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows explicit protection after a missing cancellation or revocation but keeps dispatch blocked", () => {
    const { board, job, start, attempt } = context();
    const cancel = { action: "cancel" as const, issueId: job.issueId, expectedVersion: job.cardVersion,
      jobId: job.id, jobVersion: job.version };
    const revoke = { action: "revoke" as const, bindingId: job.bindingId, generation: 1 };
    for (const input of [cancel, revoke]) {
      const request = trackAttempt({ ...attempt, input }, { ...board, jobs: [job] });
      expect(pendingActions([request], [job])(input)).toBe(true);
      const conflicts = pendingActions([{ ...request, missing: "pending" }], [job]);
      expect(conflicts(cancel)).toBe(false);
      expect(conflicts(revoke)).toBe(false);
      expect(conflicts(start)).toBe(true);
    }
  });

  it("groups a full page of jobs by their own bindings in one pass", () => {
    const { job } = context();
    let reads = 0;
    const jobs = Array.from({ length: 100 }, (_, index) => {
      const bindingId = String(index % 10);
      return { ...job, id: id(), get bindingId() { reads++; return bindingId; } };
    });
    const map = deviceJobs(jobs);
    expect(map.size).toBe(10);
    expect(map.get("1")).toHaveLength(10);
    expect(reads).toBeLessThanOrEqual(200);
  });
});
