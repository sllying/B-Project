import { describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_ARTIFACT_MAX_BYTES, assistantPackageContents, type AssistantHandoffBoard, type AssistantHandoffItem,
  type AssistantSelection,
} from "@paperclipai/shared";
import { canonicalDigest, inspectCandidate, inspectStored } from "@/components/assistant-handoffs/files";
import {
  allows, conflicts, currentAttempts, duplicate, eligible, loginState, type Attempt, type Detail, type Viewer,
} from "@/components/assistant-handoffs/policy";
import { assistantHandoffsApi } from "./assistantHandoffs";
import { requestResponse } from "./client";

vi.mock("./client", () => ({
  requestResponse: vi.fn(),
  ApiError: class extends Error {
    constructor(message: string, public readonly status: number) { super(message); }
  },
}));

const id = () => crypto.randomUUID();
const signal = new AbortController().signal;
const past = new Date(0).toISOString();
const file = (raw: string) => new File([raw], "return.json");

async function context() {
  const scope = { companyId: id(), userId: id(), viewerRevision: "a".repeat(64) };
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const card: Detail = {
    id: id(), issueId: id(), managementOnly: false, executorUserId: scope.userId, claimedAt: past,
    status: "active", actions: ["submit"], finalDeadlineAt: expiresAt, version: 3,
    wait: null, pausedFrom: null, hasPendingConflict: false, accessExpiresAt: null,
  };
  const viewer: Viewer = { ...scope, roles: ["owner", "employee"], accessExpiresAt: null, cards: [card] };
  const selection: AssistantSelection = { template: "csv_import", checks: ["rows", "headers"] };
  const contents = assistantPackageContents({ ...selection, delegationId: id(), expiresAt });
  const pack = { ...contents, packageDigest: await canonicalDigest(contents) };
  const binding = { delegationId: pack.delegationId, packageDigest: pack.packageDigest };
  const item: AssistantHandoffItem = {
    ...binding, id: id(), version: 1, mine: true, expiresAt, issueId: card.issueId, cardVersion: card.version,
    selection, status: "pending", artifact: null, artifactDigest: null,
  };
  const board: AssistantHandoffBoard = {
    ...scope, accessExpiresAt: expiresAt, enabled: true, canManage: true, handoffs: [item],
  };
  const task = { issueId: card.issueId, expectedVersion: card.version };
  const attempt: Attempt = {
    ...scope, input: { ...task, action: "issue", ttlMinutes: 10, selection }, key: id(), until: Date.parse(expiresAt),
  };
  const artifact = {
    ...binding, version: 1 as const, fileName: "candidate.txt" as const, content: "检查表头\n标记空行",
    toolName: "本地工具", toolVersion: "1.2", evidence: ["未测试"], diff: "增加空行检查",
  };
  const raw = JSON.stringify(artifact, null, 2);
  const target = { handoffId: item.id, handoffVersion: item.version };
  const upload = { ...task, ...target, action: "import" as const, raw };
  return { viewer, board, item, card, pack, attempt, selection, artifact, raw, upload, target };
}

describe("manual assistant handoffs", () => {
  it("fences stale, invalidated, locally trusted, refreshing and replaced login sessions", () => {
    const userId = id(), sessionId = id();
    const state = {
      status: "success", fetchStatus: "idle", isInvalidated: false,
      data: { session: { id: sessionId, userId }, user: { id: userId } },
    };
    expect(loginState(state, sessionId, userId)).toBe("current");
    expect(loginState({ ...state, fetchStatus: "fetching" }, sessionId, userId)).toBe("checking");
    expect(loginState({ ...state, isInvalidated: true }, sessionId, userId)).toBe("lost");
    expect(loginState(state, id(), userId)).toBe("lost");
    expect(loginState(state, sessionId, "local-board")).toBe("lost");
    expect(loginState({ ...state, data: { ...state.data, user: { id: id() } } }, sessionId, userId)).toBe("lost");
  });

  it("allows only selected public parameters on either template and never forwards arbitrary fields", async () => {
    const { board, attempt, card } = await context();
    const request = vi.mocked(requestResponse).mockReset();
    const input = {
      action: "issue" as const, expectedVersion: card.version, issueId: card.issueId, ttlMinutes: 60,
      selection: { template: "purchase_arrival" as const, checks: ["inspection"] },
    };
    for (const change of [{ ttlMinutes: 0 }, { ttlMinutes: 61 }, { text: "private" },
      { selection: { ...input.selection, checks: ["headers"] } }, { selection: { ...input.selection, task: "edited" } }]) {
      await expect(assistantHandoffsApi.command({ ...attempt, input: { ...input, ...change } }, signal)).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
    expect(allows(board, card, input)).toBe(true);
    expect(allows({ ...board, enabled: false }, card, input)).toBe(false);
  });

  it("uses the same private headers, raw text and original key only on the receipt endpoint after an uncertain command", async () => {
    const { board, attempt, upload } = await context();
    const original = { ...attempt, input: upload };
    const response = { board, receipt: { id: id(), replayed: true }, package: null };
    const request = vi.mocked(requestResponse).mockReset()
      .mockResolvedValueOnce(Response.json(board))
      .mockRejectedValueOnce(new TypeError(upload.raw))
      .mockResolvedValueOnce(Response.json(response));
    expect(await assistantHandoffsApi.board(original, signal)).toEqual(board);
    await expect(assistantHandoffsApi.command(original, signal)).rejects.toThrow("交接响应不可用");
    expect(request).toHaveBeenCalledTimes(2);
    expect(await assistantHandoffsApi.receipt(original, signal)).toEqual(response);
    const root = "/companies/" + board.companyId + "/assistant-handoffs";
    const headers = { "X-Coordination-User-Id": board.userId, "X-Coordination-Revision": board.viewerRevision };
    const read = { signal, cache: "no-store", mode: "same-origin", redirect: "error", headers };
    const body = request.mock.calls[1][1]?.body;
    expect(JSON.parse(String(body))).toEqual(upload);
    const post = { ...read, headers: { ...headers, "Idempotency-Key": original.key }, method: "POST", body };
    expect(request.mock.calls).toEqual([[root, read], [root + "/commands", post], [root + "/receipt", post]]);
    expect(conflicts([original], upload)).toBe(true);
    expect(conflicts([original], { action: "revoke", handoffId: upload.handoffId, handoffVersion: 1 })).toBe(false);
  });

  it("requires the same scope, current session revision and unexpired projection", async () => {
    const { attempt, board, item } = await context();
    const request = vi.mocked(requestResponse).mockReset();
    for (const change of [{ companyId: id() }, { userId: id() }, { viewerRevision: "b".repeat(64) },
      { accessExpiresAt: past }, { enabled: false }, { handoffs: [{ ...item, mine: false }] }]) {
      request.mockResolvedValueOnce(Response.json({ ...board, ...change }));
      await expect(assistantHandoffsApi.board(attempt, signal)).rejects.toThrow();
    }
  });

  it("accepts only the original pending issue, selection and canonical package digest on recovery", async () => {
    const { board, item, attempt, upload, pack } = await context();
    const response = { board, receipt: { id: id(), replayed: true }, package: pack };
    const request = vi.mocked(requestResponse).mockReset();
    request.mockResolvedValueOnce(Response.json(response));
    expect((await assistantHandoffsApi.receipt(attempt, signal)).package).toEqual(pack);
    const wrong = { packageDigest: "b".repeat(64) };
    for (const change of [
      { board: { ...board, handoffs: [{ ...item, issueId: id() }] } },
      { board: { ...board, handoffs: [{ ...item, cardVersion: 4 }] } },
      { board: { ...board, handoffs: [{ ...item, status: "revoked" }] } },
      { board: { ...board, handoffs: [{ ...item, ...wrong }] }, package: { ...pack, ...wrong } },
      { package: { ...pack, extra: "unapproved" } }, { package: { ...pack, task: "edited" } },
      { receipt: { id: id(), replayed: false } },
    ]) {
      request.mockResolvedValueOnce(Response.json({ ...response, ...change }));
      await expect(assistantHandoffsApi.receipt(attempt, signal)).rejects.toThrow();
    }
    request.mockResolvedValueOnce(Response.json(response));
    await expect(assistantHandoffsApi.receipt({ ...attempt, input: upload }, signal)).rejects.toThrow();
  });

  it("requires current P2 execution authority even for owners and suppresses duplicate unordered checks", async () => {
    const { viewer, board, card, attempt, selection } = await context();
    expect(eligible(viewer, card)).toBe(true);
    expect(eligible({ ...viewer, roles: ["employee"] }, card)).toBe(true);
    expect(eligible({ ...viewer, cards: [{ ...card, version: 4 }] }, card)).toBe(false);
    expect(eligible({ ...viewer, accessExpiresAt: past }, card)).toBe(false);
    const changes: Partial<Detail>[] = [{ executorUserId: id() }, { managementOnly: true }, { actions: [] },
      { status: "waiting" }, { claimedAt: null }, { finalDeadlineAt: past }, { accessExpiresAt: past },
      { hasPendingConflict: true }, { pausedFrom: "waiting" }];
    for (const change of changes) expect(eligible(viewer, { ...card, ...change })).toBe(false);
    expect(duplicate(board, card.issueId, { ...selection, checks: [...selection.checks].reverse() })).toBe(true);
    expect(duplicate(board, card.issueId, { ...selection, checks: ["headers"] })).toBe(false);
    expect(allows(board, card, attempt.input)).toBe(false);
    expect(allows({ ...board, handoffs: [] }, card, attempt.input)).toBe(true);
    expect(conflicts([attempt], attempt.input)).toBe(true);
  });

  it("allows only withdrawal while disabled, after loss of access, or for an owner's redacted row", async () => {
    const { board, item, card, upload, target } = await context();
    const revoke = { ...target, action: "revoke" as const };
    const redacted = { ...item, issueId: null, selection: null, delegationId: null, packageDigest: null, cardVersion: null };
    const other = { ...board, handoffs: [{ ...redacted, mine: false }] };
    expect(allows(other, card, upload)).toBe(false);
    expect(allows(other, null, revoke)).toBe(true);
    expect(allows({ ...other, canManage: false }, null, revoke)).toBe(false);
    const disabled = { ...board, enabled: false, canManage: false, handoffs: [{ ...redacted, status: "invalid" as const }] };
    expect(allows(disabled, null, revoke)).toBe(true);
    expect(allows(disabled, card, upload)).toBe(false);
    expect(allows(board, null, upload)).toBe(false);
    expect(allows(board, card, { ...revoke, handoffVersion: 2 })).toBe(false);
  });

  it("preserves exact UTF-8 bytes and only accepts a candidate for this delegation", async () => {
    const { item, board, card, raw, artifact, upload } = await context();
    const result = await inspectCandidate(file(raw), item);
    expect(result?.raw).toBe(raw);
    expect(result?.bytes).toBe(new TextEncoder().encode(raw).length);
    expect(result?.digest).toBe(await canonicalDigest(artifact));
    const compact = await inspectCandidate(file(JSON.stringify(artifact)), item);
    expect(compact?.digest).toBe(result?.digest);
    expect(compact?.fileDigest).not.toBe(result?.fileDigest);
    expect(allows(board, card, upload)).toBe(true);
    for (const change of [{ delegationId: id() }, { packageDigest: "c".repeat(64) }, { fileName: "../candidate.txt" },
      { content: "<b>html</b>" }, { diff: "https://example.invalid" }, { evidence: ["test\u0000"] },
      { toolName: "password" }, { user: "unknown" }, { passed: true }]) {
      const bad = JSON.stringify({ ...artifact, ...change });
      expect(await inspectCandidate(file(bad), item)).toBeNull();
      expect(allows(board, card, { ...upload, raw: bad })).toBe(false);
    }
    for (const invalid of [file("\uFEFF" + raw), file(raw.replace("{", '{"version":1,')),
      file(raw.replace("{", '{"\\u0076ersion":1,')), new File([new Uint8Array([0xff])], "bad.json"),
      new File([raw], "bad.txt"), file(" ".repeat(ASSISTANT_ARTIFACT_MAX_BYTES) + raw)]) {
      expect(await inspectCandidate(invalid, item)).toBeNull();
    }
  });

  it("does not read oversized files, closed packages or other people's files into memory", async () => {
    const { item, raw } = await context();
    const oversized = file(" ".repeat(ASSISTANT_ARTIFACT_MAX_BYTES + 1));
    const valid = file(raw);
    const readOversized = vi.spyOn(oversized, "arrayBuffer");
    const readValid = vi.spyOn(valid, "arrayBuffer");
    expect(await inspectCandidate(oversized, item)).toBeNull();
    for (const change of [{ mine: false }, { status: "revoked" as const }, { expiresAt: past }]) {
      expect(await inspectCandidate(valid, { ...item, ...change })).toBeNull();
    }
    expect(readValid).not.toHaveBeenCalled();
    expect(readOversized).not.toHaveBeenCalled();
  });

  it("binds both decisions to the imported digest, never allowing a second import", async () => {
    const { board, card, item, artifact, upload } = await context();
    const artifactDigest = await canonicalDigest(artifact);
    const stored = { ...item, version: 2, status: "imported" as const, artifact, artifactDigest };
    board.handoffs = [stored];
    expect((await inspectStored(stored))?.digest).toBe(artifactDigest);
    expect(await inspectStored({ ...stored, artifact: { ...artifact, evidence: ["不同"] } })).toBeNull();
    expect(allows(board, card, { ...upload, handoffVersion: 2 })).toBe(false);
    for (const action of ["confirm", "reject"] as const) {
      const decision = { action, issueId: card.issueId, expectedVersion: card.version,
        handoffId: item.id, handoffVersion: 2, artifactDigest };
      expect(allows(board, card, decision)).toBe(true);
      expect(allows(board, card, { ...decision, artifactDigest: "d".repeat(64) })).toBe(false);
      expect(allows(board, card, { ...decision, expectedVersion: 4 })).toBe(false);
    }
  });

  it("purges raw imports and download keys on identity, revision, card, package or authority changes", async () => {
    const { board, viewer, attempt, item, upload, card, pack } = await context();
    const pending = { ...attempt, input: upload };
    const issued = { ...attempt, issued: { id: item.id, delegationId: pack.delegationId,
      packageDigest: pack.packageDigest, receiptId: id() } };
    const items = [pending, issued];
    expect(currentAttempts(items, viewer, board)).toEqual(items);
    for (const change of [{ userId: id() }, { companyId: id() }, { viewerRevision: "b".repeat(64) }, { roles: [] },
      { cards: [] }, { cards: [{ ...card, version: 4 }] }, { cards: [{ ...card, executorUserId: id() }] }]) {
      expect(currentAttempts(items, { ...viewer, ...change }, board)).toEqual([]);
    }
    expect(currentAttempts(items, viewer, { ...board, enabled: false })).toEqual([]);
    expect(currentAttempts(items, viewer, { ...board, handoffs: [{ ...item, status: "revoked" }] })).toEqual([]);
    expect(currentAttempts([{ ...pending, until: 0 }], viewer)).toEqual([]);
  });

  it("indexes a full page of packages and cards once when pruning requests", async () => {
    const { board, viewer, attempt, item, upload, card } = await context();
    let reads = 0;
    board.handoffs = [];
    viewer.cards = [];
    const items = Array.from({ length: 200 }, () => {
      const issueId = id(), handoffId = id();
      viewer.cards.push({ ...card, get issueId() { reads++; return issueId; } });
      board.handoffs.push({ ...item, issueId, get id() { reads++; return handoffId; } });
      return { ...attempt, key: id(), input: { ...upload, handoffId, issueId } };
    });
    expect(currentAttempts(items, viewer, board)).toHaveLength(200);
    expect(reads).toBeLessThanOrEqual(800);
  });
});
