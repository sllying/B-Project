// @vitest-environment jsdom

import { createHash, webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { AssistantHandoffBoard, CoordinationBoard, DeviceBoard } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistantHandoffsApi } from "@/api/assistantHandoffs";
import { ApiError } from "@/api/client";
import { devicesApi } from "@/api/devices";
import { AssistantSession, useAssistantAccess, useAssistantSession } from "@/components/assistant-handoffs/AssistantSession";
import type { Attempt, Detail } from "@/components/assistant-handoffs/policy";
import { loginState, watchReceiptLogin } from "@/components/coordination/receiptLogin";
import { DeviceSession, useDeviceAccess } from "@/components/devices/DeviceSession";
import { queryKeys } from "@/lib/queryKeys";
import { useAssistantHandoffs } from "./useAssistantHandoffs";
import { useDevices } from "./useDevices";

const id = () => crypto.randomUUID();
const stale = new ApiError("Changed", 412, null);
const missing = new ApiError("Not found", 404, null);
const unavailable = new ApiError("Unavailable", 503, null);

it.each([503, 401, 403])("distinguishes a retry failure (%i) from the previous session 503", async status => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const queryKey = queryKeys.auth.session;
  const data = { session: { id: "S1", userId: "user" }, user: { id: "user" } };
  client.setQueryData(queryKey, data);
  const observed: string[] = [];
  const unsubscribe = watchReceiptLogin(client, removed => {
    const state = client.getQueryState<typeof data>(queryKey);
    observed.push(removed ? "lost" : loginState(state, "S1", "user"));
  });
  onTestFinished(() => { unsubscribe(); client.clear(); });
  await expect(client.fetchQuery({ queryKey, queryFn: async () => { throw unavailable; } })).rejects.toBe(unavailable);
  const read = vi.fn(async () => data).mockRejectedValueOnce(new ApiError("Retry failed", status, null));
  await client.fetchQuery({ queryKey, queryFn: read, retry: 1, retryDelay: 0 });
  // The cache reports fetch, error, fetch, failed (before retry), success.
  expect(observed).toEqual(["checking", "checking", "checking", status === 503 ? "checking" : "lost", "current"]);
  await client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
  expect(observed.at(-1)).toBe("lost");
});

async function mount() {
  const root = createRoot(document.createElement("div"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => {
    act(() => root.unmount());
    client.clear();
    vi.restoreAllMocks();
  });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const scope = { companyId: id(), userId: id(), viewerRevision: "a".repeat(64), accessExpiresAt: null };
  const login = (sessionId: string) => ({ session: { id: sessionId, userId: scope.userId }, user: { id: scope.userId } });
  const readSession = vi.fn(async () => login("S1"));
  const recheck = vi.fn();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const card: Detail = {
    id: id(), issueId: id(), version: 1, managementOnly: false, executorUserId: scope.userId, status: "active",
    claimedAt: new Date(0).toISOString(), actions: ["submit"], finalDeadlineAt: expiresAt, accessExpiresAt: null,
    wait: null, pausedFrom: null, hasPendingConflict: false,
  };
  let viewer: CoordinationBoard = {
    ...scope, roles: ["employee"], canBind: false, canPropose: false, members: [], agents: [], goals: [],
    bindingIssues: [], issues: [], bindings: [], proposals: [], todo: [], waiting: [],
    cards: [{ ...card, createdAt: card.claimedAt!, goalId: id(), ownerUserId: id(), reviewerUserId: id(),
      lastProgressAt: null, nextCheckinAt: expiresAt }],
  };
  const common = { ...scope, canManage: false, enabled: true, accessExpiresAt: expiresAt };
  const target = { issueId: card.issueId, cardVersion: card.version };
  const binding = { ...target, id: id(), generation: 1, mine: true, expiresAt, status: "active" as const, deviceFingerprint: "b".repeat(64) };
  const job = { ...target, id: id(), version: 2, bindingId: binding.id, createdAt: card.claimedAt!,
    status: "expired" as const, leaseExpiresAt: null, result: null };
  const devices: DeviceBoard = { ...common, bindings: [binding], jobs: [job] };
  const delegationId = id(), packageDigest = "c".repeat(64);
  const row = { ...target, id: id(), version: 2, mine: true, expiresAt, status: "imported" as const,
    selection: { template: "csv_import" as const, checks: ["headers"] }, delegationId, packageDigest,
    artifactDigest: "d".repeat(64), artifact: { version: 1 as const, fileName: "candidate.txt" as const,
      delegationId, packageDigest, content: "核对表头", toolName: "工具", toolVersion: "1", evidence: ["未测试"] } };
  const assistant: AssistantHandoffBoard = { ...common, handoffs: [row] };
  const task = { issueId: card.issueId, expectedVersion: card.version };
  const retry = { ...task, action: "retry" as const, jobId: job.id, jobVersion: job.version };
  const confirm = { ...task, action: "confirm" as const, handoffId: row.id, handoffVersion: row.version, artifactDigest: row.artifactDigest };
  const pending = { ...row, version: 1, status: "pending" as const, artifact: null, artifactDigest: null };
  const upload = { ...task, action: "import" as const, handoffId: row.id, handoffVersion: 1, raw: JSON.stringify(row.artifact) };
  const deviceBoard = vi.spyOn(devicesApi, "board").mockResolvedValue(devices);
  const assistantBoard = vi.spyOn(assistantHandoffsApi, "board").mockResolvedValue(assistant);
  const deviceWrite = vi.spyOn(devicesApi, "command").mockRejectedValue(stale);
  const assistantWrite = vi.spyOn(assistantHandoffsApi, "command").mockRejectedValue(stale);
  const deviceLookup = vi.spyOn(devicesApi, "receipt").mockRejectedValue(missing);
  const assistantLookup = vi.spyOn(assistantHandoffsApi, "receipt").mockRejectedValue(stale);
  let device: ReturnType<typeof useDevices>;
  let handoff: ReturnType<typeof useAssistantHandoffs>;
  let attempts: Attempt[];
  let toolsVisible = true;
  function Tools() {
    device = useDevices(viewer, card, true, false);
    handoff = useAssistantHandoffs(viewer, card, true, false);
    return null;
  }
  function Panels() {
    useDeviceAccess(viewer, false, recheck);
    useAssistantAccess(viewer, false, recheck);
    attempts = useAssistantSession()!.attempts;
    return toolsVisible ? <Tools key={viewer.viewerRevision} /> : null;
  }
  function Workspace() {
    const { data } = useQuery({ queryKey: queryKeys.auth.session, queryFn: readSession, initialData: login("S1"), staleTime: Infinity });
    const sessionId = data.session.id;
    return <DeviceSession key={sessionId} sessionId={sessionId}>
      <AssistantSession sessionId={sessionId}><Panels /></AssistantSession>
    </DeviceSession>;
  }
  const render = () => act(async () => { root.render(<QueryClientProvider client={client}><Workspace /></QueryClientProvider>); });
  await render();
  return {
    get device() { return device; }, get handoff() { return handoff; },
    get attempts() { return attempts; },
    retry, confirm, upload, assistant, readSession, recheck, deviceWrite, assistantWrite, deviceLookup, assistantLookup,
    assistantBoard, deviceBoard, render,
    showTools: async (visible: boolean) => { toolsVisible = visible; await render(); },
    verify: () => act(async () => { await client.refetchQueries({ queryKey: queryKeys.auth.session, exact: true }); }),
    changeMembership: () => {
      viewer = { ...viewer, viewerRevision: "e".repeat(64) };
      assistantBoard.mockResolvedValue({ ...assistant, viewerRevision: viewer.viewerRevision, handoffs: [] });
    },
    rotate: () => readSession.mockResolvedValue(login("S2")),
    newerJob: (version = 4) => deviceBoard.mockResolvedValue({ ...devices, jobs: [{ ...job, version }] }),
    pendingPackage: () => assistantBoard.mockResolvedValueOnce({ ...assistant, handoffs: [pending] }),
    newerPackage: () => assistantBoard.mockResolvedValue({ ...assistant, handoffs: [{ ...row, version: 3, status: "confirmed" }] }),
    failBoard: () => deviceBoard.mockRejectedValueOnce(missing),
  };
}

it.each(["write", "receipt", "device", "device-receipt"] as const)("suspends %s after 412 and a session 503 until the same login returns", async path => {
  const h = await mount();
  if (path === "receipt") {
    h.assistantWrite.mockRejectedValueOnce(unavailable);
    await act(async () => h.handoff.run(h.confirm));
  } else if (path === "device-receipt") {
    h.deviceWrite.mockRejectedValueOnce(unavailable);
    h.deviceLookup.mockRejectedValueOnce(stale);
    await act(async () => h.device.run(h.retry));
  }
  h.readSession.mockRejectedValueOnce(unavailable);
  await act(async () => path === "device" ? h.device.run(h.retry)
    : path === "device-receipt" ? h.device.lookup(h.device.waiting[0])
    : path === "write" ? h.handoff.run(h.confirm) : h.handoff.lookup(h.handoff.waiting[0]));
  await h.render();
  expect(h.readSession).toHaveBeenCalledTimes(1);
  expect(h.recheck).not.toHaveBeenCalled();
  expect(h.handoff.board).toBeUndefined();
  expect(h.device.board).toBeUndefined();
  expect(h.handoff.waiting).toEqual([]);
  expect(h.device.waiting).toEqual([]);
  expect(h.device.blocked && h.handoff.blocked).toBe(true);
  const reads = [h.assistantBoard.mock.calls.length, h.deviceBoard.mock.calls.length];
  await act(async () => { await h.handoff.run(h.confirm); await h.device.run(h.retry); });
  expect([h.assistantBoard.mock.calls.length, h.deviceBoard.mock.calls.length]).toEqual(reads);
  await h.verify();
  await h.render();
  expect(h.deviceLookup).toHaveBeenCalledTimes(path === "device-receipt" ? 1 : 0);
  expect(h.assistantLookup).toHaveBeenCalledTimes(path === "receipt" ? 1 : 0);
  if (path === "device" || path === "device-receipt") {
    if (path === "device-receipt") await act(async () => h.device.refresh());
    const [original] = h.deviceWrite.mock.calls[0];
    expect(h.device.waiting[0]).toMatchObject({ key: original.key, input: h.retry });
    await act(async () => h.device.lookup(h.device.waiting[0]));
    expect(h.deviceLookup).toHaveBeenCalledTimes(path === "device-receipt" ? 2 : 1);
    expect(h.deviceLookup.mock.calls.at(-1)?.[0]).toMatchObject({ key: original.key, input: h.retry });
  } else {
    const [original] = h.assistantWrite.mock.calls[0];
    expect(h.handoff.waiting[0]).toMatchObject({ key: original.key, input: h.confirm });
    await act(async () => h.handoff.lookup(h.handoff.waiting[0]));
    expect(h.assistantLookup).toHaveBeenCalledTimes(path === "receipt" ? 2 : 1);
    expect(h.assistantLookup.mock.calls.at(-1)?.[0]).toMatchObject({ key: original.key, input: h.confirm });
  }
  expect(h.assistantWrite.mock.calls.length + h.deviceWrite.mock.calls.length).toBe(1);
});

it("keeps the import key and digest without the original text during a login outage", async () => {
  const h = await mount();
  h.pendingPackage();
  await act(async () => h.handoff.refresh());
  h.readSession.mockRejectedValueOnce(unavailable);
  await act(async () => h.handoff.run(h.upload, "f".repeat(64)));
  expect(h.attempts).toHaveLength(1);
  expect(h.attempts[0]).toMatchObject({
    key: h.assistantWrite.mock.calls[0][0].key, input: { ...h.upload, raw: "" }, fileDigest: "f".repeat(64),
  });
  expect(h.assistantLookup).not.toHaveBeenCalled();
});

it("queues only import coordinates and digest while writing and settles that same entry on success", async () => {
  const h = await mount();
  h.pendingPackage();
  await act(async () => h.handoff.refresh());
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  h.assistantWrite.mockImplementationOnce(async () => {
    await wait;
    return { board: h.assistant, receipt: { id: id(), replayed: false }, package: null };
  });
  let sent!: Promise<void>;
  const fileDigest = createHash("sha256").update(h.upload.raw).digest("hex");
  act(() => { sent = h.handoff.run(h.upload, fileDigest); });
  const [request] = h.assistantWrite.mock.calls[0];
  expect(request.input).toEqual(h.upload);
  expect(h.attempts[0]).toMatchObject({ key: request.key, fileDigest, input: { ...h.upload, raw: "" } });
  expect(h.handoff.waiting[0]).toBe(h.attempts[0]);
  await act(async () => { finish(); await sent; });
  expect(h.attempts).toEqual([]);
  expect(h.assistantWrite).toHaveBeenCalledTimes(1);
  expect(h.assistantLookup).not.toHaveBeenCalled();
});

it.each([404, 412])("keeps a private import lookup across pagehide and tab changes after POST %i", async status => {
  vi.stubGlobal("crypto", webcrypto);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const h = await mount();
  const failure = new ApiError("Unresolved", status, null);
  const file = (text: string) => {
    const original = new File([text], "candidate.json");
    Object.defineProperty(original, "arrayBuffer", { value: async () => new TextEncoder().encode(text).buffer });
    return original;
  };
  const fileDigest = createHash("sha256").update(h.upload.raw).digest("hex");
  h.pendingPackage();
  await act(async () => h.handoff.refresh());
  h.assistantWrite.mockRejectedValueOnce(failure);
  h.pendingPackage();
  await act(async () => h.handoff.run(h.upload, fileDigest));
  const { key } = h.assistantWrite.mock.calls[0][0];
  const [queued] = h.attempts;
  expect(queued).toMatchObject({ key, fileDigest, input: { ...h.upload, raw: "" } });
  expect(h.handoff.review).toBeUndefined();
  expect(h.assistantLookup).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new Event("pagehide")); });
  expect(h.handoff.board).toBeUndefined();
  expect(h.attempts[0]).toBe(queued);
  await h.showTools(false);
  expect(h.attempts[0]).toBe(queued);
  await h.showTools(true);
  expect(h.handoff.waiting[0]).toBe(queued);
  await act(async () => h.handoff.lookup(queued, file(h.upload.raw + " ")));
  expect(h.assistantLookup).not.toHaveBeenCalled();
  expect(h.handoff.review).toBeUndefined();
  h.assistantLookup.mockRejectedValueOnce(failure);
  await act(async () => h.handoff.lookup(queued, file(h.upload.raw)));
  expect(h.assistantLookup.mock.calls[0][0]).toMatchObject({ key, input: h.upload });
  expect(h.handoff.review?.attempt).toBe(queued);
  expect(h.attempts[0]).toBe(queued);
  expect(h.recheck).toHaveBeenCalledTimes(status === 412 ? 2 : 0);
  await act(async () => h.handoff.stop(queued));
  const [stopped] = h.handoff.waiting;
  expect(stopped).toMatchObject({ key, stopped: true, fileDigest, input: { ...h.upload, raw: "" } });
  h.assistantLookup.mockResolvedValueOnce({ board: h.assistant, receipt: { id: id(), replayed: true }, package: null });
  await act(async () => h.handoff.lookup(stopped, file(h.upload.raw)));
  expect(h.assistantLookup.mock.calls[1][0]).toMatchObject({ key, input: h.upload });
  expect(h.attempts).toEqual([]);
  expect(h.assistantWrite).toHaveBeenCalledTimes(1);
});

it("requires a fresh higher version and a personal stop if the original import is missing", async () => {
  const h = await mount();
  h.pendingPackage();
  await act(async () => h.handoff.refresh());
  h.assistantWrite.mockRejectedValueOnce(unavailable);
  await act(async () => h.handoff.run(h.upload, "f".repeat(64)));
  const [queued] = h.handoff.waiting;
  h.pendingPackage();
  await act(async () => h.handoff.lostFile(queued));
  expect(h.handoff.review).toBeUndefined();
  await act(async () => h.handoff.stop(queued));
  expect(h.attempts[0]).toBe(queued);
  await act(async () => h.handoff.refresh());
  expect(h.handoff.review).toBeUndefined();
  await act(async () => h.handoff.lostFile(queued));
  expect(h.handoff.review?.attempt).toBe(queued);
  await act(async () => h.handoff.stop(queued));
  expect(h.attempts[0]).toMatchObject({ key: queued.key, stopped: true, input: { ...h.upload, raw: "" } });
  expect(h.assistantLookup).not.toHaveBeenCalled();
  expect(h.assistantWrite).toHaveBeenCalledTimes(1);
});

it.each(["login", "membership"] as const)("drops both queues after 412, session 503 and changed %s", async change => {
  const h = await mount();
  h.deviceWrite.mockRejectedValueOnce(unavailable);
  await act(async () => h.device.run(h.retry));
  h.readSession.mockRejectedValueOnce(unavailable);
  await act(async () => h.handoff.run(h.confirm));
  expect(h.attempts).toHaveLength(1);
  if (change === "login") h.rotate();
  else h.changeMembership();
  await h.verify();
  await h.render();
  expect(h.device.waiting).toEqual([]);
  expect(h.handoff.waiting).toEqual([]);
  expect(h.deviceLookup).not.toHaveBeenCalled();
  expect(h.assistantLookup).not.toHaveBeenCalled();
});

it("keeps a stale device command across a board 404 and requires the original lookup against the newer job", async () => {
  const h = await mount();
  h.failBoard();
  await act(async () => h.device.run(h.retry));
  expect(h.readSession).toHaveBeenCalledTimes(1);
  expect(h.recheck).toHaveBeenCalled();
  expect(h.device.blocked).toBe(true);
  h.newerJob();
  await act(async () => h.device.refresh());
  const [attempt] = h.device.waiting;
  expect(attempt).toMatchObject({ key: h.deviceWrite.mock.calls[0][0].key, input: h.retry, jobPrecondition: true });
  expect(h.deviceLookup).not.toHaveBeenCalled();
  expect(h.device.canStop(attempt)).toBe(false);
  await act(async () => h.device.lookup(attempt));
  expect(h.deviceLookup.mock.calls[0][0]).toMatchObject({ key: attempt.key, input: h.retry });
  expect(h.device.canStop(h.device.waiting[0])).toBe(true);
  h.failBoard();
  await act(async () => h.device.stop(h.device.waiting[0]));
  await act(async () => h.device.refresh());
  expect(h.device.waiting[0].stopped).toBeFalsy();
  expect(h.device.canStop(h.device.waiting[0])).toBe(false);
  expect(h.deviceWrite).toHaveBeenCalledTimes(1);
});

it.each(["cancel", "retry"] as const)("requires a stable newer job and explicit review after %s returns 503", async action => {
  const h = await mount();
  const command = { ...h.retry, action };
  h.deviceWrite.mockRejectedValueOnce(unavailable);
  await act(async () => h.device.run(command));
  const { key } = h.deviceWrite.mock.calls[0][0];
  await act(async () => h.device.lookup(h.device.waiting[0]));
  expect(h.device.canStop(h.device.waiting[0])).toBe(false);
  expect(h.device.conflicts(h.retry)).toBe(true);

  h.newerJob();
  await act(async () => h.device.refresh());
  expect(h.device.canStop(h.device.waiting[0])).toBe(false);
  await act(async () => h.device.lookup(h.device.waiting[0]));
  expect(h.device.canStop(h.device.waiting[0])).toBe(true);
  expect(h.device.conflicts({ ...h.retry, jobVersion: 4 })).toBe(true);
  h.newerJob(6);
  await act(async () => h.device.stop(h.device.waiting[0]));
  expect(h.device.canStop(h.device.waiting[0])).toBe(false);
  expect(h.device.conflicts({ ...h.retry, jobVersion: 6 })).toBe(true);
  await act(async () => h.device.lookup(h.device.waiting[0]));
  await act(async () => h.device.stop(h.device.waiting[0]));
  expect(h.device.waiting[0]).toMatchObject({ key, input: command, stopped: true });
  expect(h.device.conflicts(h.retry)).toBe(true);
  expect(h.device.conflicts({ ...h.retry, jobVersion: 6 })).toBe(false);
  expect(h.deviceLookup).toHaveBeenCalledTimes(3);
  for (const [attempt] of h.deviceLookup.mock.calls) expect(attempt).toMatchObject({ key, input: command });
  expect(h.deviceWrite).toHaveBeenCalledTimes(1);
});

it("rechecks the same login on assistant write and receipt 412 without losing the explicit review", async () => {
  const h = await mount();
  h.newerPackage();
  await act(async () => h.handoff.run(h.confirm));
  expect(h.readSession).toHaveBeenCalledTimes(1);
  expect(h.recheck).toHaveBeenCalledTimes(1);
  expect(h.assistantLookup).not.toHaveBeenCalled();
  expect(h.handoff.review).toBeUndefined();
  await act(async () => h.handoff.lookup(h.handoff.waiting[0]));
  expect(h.readSession).toHaveBeenCalledTimes(2);
  expect(h.recheck).toHaveBeenCalledTimes(2);
  const { key } = h.assistantWrite.mock.calls[0][0];
  expect(h.assistantLookup.mock.calls[0][0]).toMatchObject({ key, input: h.confirm });
  expect(h.handoff.review?.attempt).toMatchObject({ key, input: h.confirm });
  expect(h.assistantWrite).toHaveBeenCalledTimes(1);
});

it.each([401, 403, 404, 412])("bounds login and membership checks after assistant board GET %i", async status => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const h = await mount();
  const denial = new ApiError("Denied", status, null);
  h.assistantBoard.mockRejectedValueOnce(denial).mockRejectedValueOnce(denial);
  await act(async () => h.handoff.refresh());
  expect(h.readSession).toHaveBeenCalledTimes(1);
  expect(h.recheck).toHaveBeenCalledTimes(1);
  expect(h.handoff.blocked).toBe(true);
  expect(h.handoff.error).toBeTruthy();
  const beforeFocus = h.assistantBoard.mock.calls.length;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
  expect(h.assistantBoard).toHaveBeenCalledTimes(beforeFocus);
  await h.showTools(false);
  h.assistantBoard.mockRejectedValueOnce(denial);
  await h.showTools(true);
  expect(h.readSession).toHaveBeenCalledTimes(1);
  expect(h.recheck).toHaveBeenCalledTimes(1);
  expect(h.handoff.board).toBeUndefined();
  const reads = h.assistantBoard.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
  expect(h.assistantBoard).toHaveBeenCalledTimes(reads);
  await act(async () => h.handoff.refresh());
  expect(h.readSession).toHaveBeenCalledTimes(2);
  expect(h.recheck).toHaveBeenCalledTimes(2);
  expect(h.handoff.board).toBeDefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
  expect(h.assistantBoard.mock.calls.length).toBeGreaterThan(reads + 1);
  h.assistantBoard.mockRejectedValueOnce(denial).mockRejectedValueOnce(denial);
  await act(async () => h.handoff.refresh());
  expect(h.readSession).toHaveBeenCalledTimes(3);
  expect(h.recheck).toHaveBeenCalledTimes(3);
});

it.each([401, 403, 404])("prunes only the appropriate queued requests on board GET %i, even during a session 503", async status => {
  const h = await mount();
  h.assistantWrite.mockRejectedValue(missing);
  await act(async () => h.handoff.run(h.confirm));
  const { handoffId, handoffVersion } = h.confirm;
  await act(async () => h.handoff.run({ action: "revoke", handoffId, handoffVersion }));
  expect(h.attempts).toHaveLength(2);
  const withdrawal = h.attempts[1];
  h.readSession.mockRejectedValueOnce(unavailable);
  h.assistantBoard.mockRejectedValue(new ApiError("Denied", status, null));
  await act(async () => h.handoff.refresh());
  expect(h.readSession).toHaveBeenCalledTimes(1);
  expect(h.recheck).not.toHaveBeenCalled();
  expect(h.handoff.board).toBeUndefined();
  expect(h.handoff.hiddenWithdrawals).toEqual([]);
  expect(h.attempts).toEqual(status === 404 ? [withdrawal] : []);
  await h.verify();
  await h.render();
  expect(h.handoff.hiddenWithdrawals).toEqual(status === 404 ? [withdrawal] : []);
  if (status === 404) {
    await act(async () => h.handoff.stop(withdrawal));
    expect(h.attempts[0]).toMatchObject({ key: withdrawal.key, stopped: true });
  }
  expect(h.assistantWrite).toHaveBeenCalledTimes(2);
  expect(h.assistantLookup).not.toHaveBeenCalled();
});

it("refreshes membership without a live event and drops the former revision's original import and key", async () => {
  const h = await mount();
  h.pendingPackage();
  await act(async () => h.handoff.refresh());
  h.recheck.mockImplementationOnce(h.changeMembership);
  await act(async () => h.handoff.run(h.upload, "f".repeat(64)));
  await h.render();
  expect(h.assistantWrite).toHaveBeenCalledTimes(1);
  expect(h.readSession).toHaveBeenCalledTimes(1);
  expect(h.recheck).toHaveBeenCalledTimes(1);
  expect(h.assistantBoard.mock.calls.at(-1)?.[0].viewerRevision).toBe("e".repeat(64));
  expect(h.handoff.board?.handoffs).toEqual([]);
  expect(h.attempts).toEqual([]);
  expect(h.assistantLookup).not.toHaveBeenCalled();
});

it.each(["changed", "denied", "stale"])("checks access before reading an original import file (%s)", async reason => {
  const h = await mount();
  h.pendingPackage();
  await act(async () => h.handoff.refresh());
  h.assistantWrite.mockRejectedValueOnce(unavailable);
  await act(async () => h.handoff.run(h.upload, "f".repeat(64)));
  expect(h.handoff.waiting[0].input).toMatchObject({ action: "import", raw: "" });
  const file = new File([h.upload.raw], "candidate.json");
  const read = vi.fn();
  Object.defineProperty(file, "arrayBuffer", { value: read });
  if (reason === "changed") h.newerPackage();
  else h.assistantBoard.mockRejectedValueOnce(reason === "stale" ? stale : new ApiError("Denied", 403, null));
  await act(async () => h.handoff.lookup(h.handoff.waiting[0], file));
  expect(read).not.toHaveBeenCalled();
  expect(h.handoff.notice?.message).toContain("权限");
  expect(h.handoff.notice?.message).not.toContain("JSON");
  expect(h.attempts).toHaveLength(reason === "changed" ? 1 : 0);
  expect(h.readSession).toHaveBeenCalledTimes(reason === "changed" ? 0 : 1);
  expect(h.recheck).toHaveBeenCalledTimes(reason === "changed" ? 0 : 1);
  expect(h.assistantLookup).not.toHaveBeenCalled();
  expect(h.assistantWrite).toHaveBeenCalledTimes(1);
});

it.each(["device", "assistant"])("discards the previous login's %s request when the same user signs in again", async (panel) => {
  const h = await mount();
  h.rotate();
  await act(async () => panel === "device" ? h.device.run(h.retry) : h.handoff.run(h.confirm));
  expect(h.readSession).toHaveBeenCalledTimes(1);
  await h.render();
  expect(h.device.waiting).toEqual([]);
  expect(h.handoff.waiting).toEqual([]);
  expect(h.deviceLookup).not.toHaveBeenCalled();
  expect(h.assistantLookup).not.toHaveBeenCalled();
});
