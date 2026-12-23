import { describe, expect, it } from "vitest";
import {
  ASSISTANT_FILE_NAME, assistantHandoffCommandSchema, parseAssistantArtifact, type AssistantHandoffBoard, type AssistantHandoffItem,
} from "@paperclipai/shared";
import { inspectCandidate, originalImport } from "./files";
import {
  afterBoardError, allows, attemptFailure, conflicts, currentAttempts, isBoardDenial, isWaiting, loginState, reviewAttempt, withoutImportText,
  type Attempt, type Viewer,
} from "./policy";

const id = () => crypto.randomUUID();

it("keeps a failed session read separate from a changed login and an explicit denial", () => {
  const userId = id(), sessionId = id();
  const state = {
    status: "error", fetchStatus: "idle", isInvalidated: false,
    data: { session: { id: sessionId, userId }, user: { id: userId } },
  };
  for (const error of [{ status: 500 }, { status: 503 }, new TypeError("Failed to fetch")]) {
    expect(loginState({ ...state, error }, sessionId, userId)).toBe("checking");
    expect(loginState({ ...state, error }, id(), userId)).toBe("lost");
    expect(loginState({ ...state, error, data: null }, sessionId, userId)).toBe("lost");
  }
  for (const status of [401, 403]) expect(loginState({ ...state, error: { status } }, sessionId, userId)).toBe("lost");
});

function context() {
  const scope = { companyId: id(), userId: id(), viewerRevision: "a".repeat(64) };
  const viewer: Viewer = { ...scope, roles: ["owner"], accessExpiresAt: null, cards: [] };
  const row: AssistantHandoffItem = {
    id: id(), version: 1, mine: false, status: "pending", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    issueId: null, cardVersion: null, selection: null, delegationId: null, packageDigest: null,
    artifact: null, artifactDigest: null,
  };
  const board: AssistantHandoffBoard = {
    ...scope, accessExpiresAt: null, canManage: true, enabled: false, handoffs: [row],
  };
  const input = { action: "revoke" as const, handoffId: row.id, handoffVersion: row.version };
  const attempt = { ...scope, key: id(), input, until: Infinity };
  return { viewer, board, row, input, attempt };
}

describe("uncertain assistant withdrawals without an access deadline", () => {
  it("only releases a same-version withdrawal after a human stops waiting, retaining the exact lookup", () => {
    const { viewer, board, input, attempt } = context();
    expect(conflicts([attempt], input)).toBe(true);
    const stopped = { ...attempt, stopped: true };
    expect(conflicts([stopped], input)).toBe(false);
    expect(isWaiting(attempt)).toBe(true);
    expect(isWaiting(stopped)).toBe(false);
    expect(currentAttempts([stopped], viewer, board)).toEqual([stopped]);
    expect(reviewAttempt([stopped], viewer, board, attempt.key)).toBeUndefined();
    expect(reviewAttempt([attempt], viewer, board, attempt.key)).toEqual({ attempt, row: board.handoffs[0] });
    expect(allows(board, null, input)).toBe(true);
    expect(conflicts([stopped, { ...attempt, key: id() }], input)).toBe(true);
  });

  it.each(["imported", "revoked", "rejected"] as const)("separates the %s projection from the receipt", status => {
    const { viewer, board, row, attempt, input } = context();
    const newer = { ...row, version: 2, status };
    board.handoffs = [newer];
    const next = { ...input, handoffVersion: 2 };
    expect(currentAttempts([attempt], viewer, board)).toEqual([attempt]);
    expect(reviewAttempt([attempt], viewer, board, attempt.key)).toEqual({ attempt, row: newer });
    expect(conflicts([attempt], next)).toBe(false);
    expect(allows(board, null, next)).toBe(status === "imported");
    expect(allows(board, null, input)).toBe(false);
  });

  it("never treats a truncated or empty list as proof of withdrawal or permission to write", () => {
    const { viewer, board, row, attempt, input } = context();
    for (const size of [0, 100, 200]) {
      board.handoffs = Array.from({ length: size }, () => ({ ...row, id: id() }));
      expect(currentAttempts([attempt], viewer, board)).toEqual([attempt]);
      expect(reviewAttempt([attempt], viewer, board, attempt.key)).toEqual({ attempt, row: undefined });
      expect(isWaiting(attempt)).toBe(true);
      expect(allows(board, null, input)).toBe(false);
    }
  });

  it("requires a matching lookup and a live, authorized board before offering to stop", () => {
    const { viewer, board, attempt } = context();
    const past = new Date(0).toISOString();
    for (const key of [undefined, id()]) expect(reviewAttempt([attempt], viewer, board, key)).toBeUndefined();
    expect(reviewAttempt([attempt], viewer, undefined, attempt.key)).toBeUndefined();
    for (const change of [{ userId: id() }, { companyId: id() }, { viewerRevision: "b".repeat(64) }, { accessExpiresAt: past }]) {
      expect(reviewAttempt([attempt], viewer, { ...board, ...change }, attempt.key)).toBeUndefined();
      expect(reviewAttempt([attempt], { ...viewer, ...change }, board, attempt.key)).toBeUndefined();
    }
    expect(reviewAttempt([attempt], viewer, { ...board, canManage: false }, attempt.key)).toBeUndefined();
    expect(reviewAttempt([{ ...attempt, until: 0 }], viewer, board, attempt.key)).toBeUndefined();
  });

  it("keeps issue and import guards independent of protective withdrawals", () => {
    const { viewer, board, attempt, input } = context();
    const task = { issueId: id(), expectedVersion: 1 };
    const issue: Attempt = { ...attempt, input: { ...task, action: "issue", ttlMinutes: 10,
      selection: { template: "csv_import", checks: ["headers"] } } };
    const upload: Attempt = { ...attempt, input: { ...input, ...task, action: "import", raw: "" } };
    for (const item of [issue, upload]) {
      expect(reviewAttempt([item], viewer, board, item.key)).toBeUndefined();
      expect(conflicts([item], item.input)).toBe(true);
      expect(conflicts([item], input)).toBe(false);
      expect(isWaiting(item)).toBe(true);
    }
    expect(conflicts([{ ...attempt, stopped: true }], upload.input)).toBe(true);
  });

  it("releases only the obsolete version after stopping, leaving other unknown requests intact", () => {
    const { attempt, input } = context();
    const decision = { action: "confirm" as const, handoffId: input.handoffId, handoffVersion: 2,
      issueId: id(), expectedVersion: 1, artifactDigest: "b".repeat(64) };
    const stopped = { ...attempt, stopped: true };
    expect(conflicts([attempt], decision)).toBe(true);
    expect(conflicts([stopped], decision)).toBe(false);
    expect(conflicts([stopped, { ...attempt, key: id(), input: decision }], decision)).toBe(true);
  });
});

function candidateAttempt(action: "import" | "confirm" | "reject") {
  const { viewer, board, row, attempt, input } = context();
  const issueId = id(), expectedVersion = 4;
  const version = action === "import" ? 1 : 2;
  const delegationId = id(), packageDigest = "d".repeat(64), artifactDigest = "e".repeat(64);
  const artifact: NonNullable<AssistantHandoffItem["artifact"]> = {
    version: 1, fileName: ASSISTANT_FILE_NAME, delegationId, packageDigest,
    content: "核对表头", toolName: "工具", toolVersion: "1", evidence: ["未测试"] };
  viewer.roles.push("employee");
  viewer.cards.push({ id: id(), issueId, version: expectedVersion, managementOnly: false, executorUserId: viewer.userId,
    claimedAt: new Date(0).toISOString(), status: "active", actions: ["submit"], finalDeadlineAt: row.expiresAt });
  board.enabled = true;
  board.accessExpiresAt = row.expiresAt;
  const target = { issueId, expectedVersion, handoffId: input.handoffId, handoffVersion: version };
  const request: Attempt = { ...attempt, key: id(), until: Date.parse(row.expiresAt), input: action === "import"
    ? { action, ...target, raw: JSON.stringify(artifact, null, 2) } : { action, ...target, artifactDigest } };
  const active = { ...row, mine: true, issueId, cardVersion: expectedVersion, delegationId, packageDigest,
    selection: { template: "csv_import" as const, checks: ["headers"] } };
  const imported = { ...active, status: "imported" as const, version: 2, artifact, artifactDigest };
  board.handoffs = [action === "import" ? active : imported];
  const newer = action === "import" ? imported : { ...imported, status: "confirmed" as const, version: 3 };
  return { viewer, board, request, newer, withdrawal: attempt };
}

describe("concurrent candidate decisions", () => {
  it.each(["import", "confirm", "reject"] as const)("fences only a superseded %s", action => {
    const { viewer, board, request, newer, withdrawal } = candidateAttempt(action);
    for (const status of [404, 412]) {
      expect(attemptFailure(request, true, status, false)).toBe("unknown");
      expect(attemptFailure(request, false, status, false)).toBe("review");
    }
    expect(attemptFailure(request, false, 503, true)).toBe("unknown");
    expect(attemptFailure(request, true, 422, false)).toBe("rejected");
    expect(attemptFailure(request, false, 422, false)).toBe("unknown");
    expect(currentAttempts([request], viewer, board)).toEqual([request]);
    expect(reviewAttempt([request], viewer, board, request.key)).toBeUndefined();
    board.handoffs = [newer];
    const [prior] = currentAttempts([request], viewer, board);
    expect(prior.key).toBe(request.key);
    expect(isWaiting(prior)).toBe(true);
    if (prior.input.action === "import") expect(prior.input.raw).toBe("");
    for (const key of [undefined, id()]) expect(reviewAttempt([prior], viewer, board, key)).toBeUndefined();
    expect(reviewAttempt([prior], viewer, { ...board, handoffs: [] }, prior.key)).toBeUndefined();
    expect(reviewAttempt([prior], viewer, { ...board, enabled: false }, prior.key)).toBeUndefined();
    for (const change of [{ mine: false }, { id: id() }, { issueId: id() }, { cardVersion: 5 }, { version: 1 }]) {
      expect(reviewAttempt([prior], viewer, { ...board, handoffs: [{ ...newer, ...change }] }, prior.key)).toBeUndefined();
    }
    expect(reviewAttempt([prior], viewer, board, prior.key)).toEqual({ attempt: prior, row: newer });
    const next = { ...withdrawal.input, handoffVersion: newer.version, action: "confirm" as const,
      issueId: newer.issueId, expectedVersion: newer.cardVersion, artifactDigest: newer.artifactDigest };
    const stopped = { ...prior, stopped: true };
    expect(isWaiting(stopped)).toBe(false);
    expect(conflicts([stopped], request.input)).toBe(true);
    expect(conflicts([stopped], next)).toBe(false);
    expect(conflicts([stopped, withdrawal], next)).toBe(true);
    expect(conflicts([stopped, { ...request, key: id(), input: next }], next)).toBe(true);
    expect(reviewAttempt([stopped], viewer, board, prior.key)).toBeUndefined();
  });

  it("can check either old decision after a competing rejection redacts the candidate", () => {
    for (const action of ["confirm", "reject"] as const) {
      const { viewer, board, request } = candidateAttempt(action);
      const closed = { ...context().row, id: board.handoffs[0].id, mine: true, version: 3, status: "rejected" as const };
      board.handoffs = [closed];
      expect(reviewAttempt([request], viewer, board, request.key)).toEqual({ attempt: request, row: closed });
      expect(allows(board, null, request.input)).toBe(false);
    }
  });

  it("recovers only the original bytes for lookup after pruning an obsolete import", async () => {
    const { board, request, viewer, newer } = candidateAttempt("import");
    if (request.input.action !== "import") throw new Error();
    const file = (text: string) => new File([text], "candidate.json");
    const raw = request.input.raw;
    const preview = await inspectCandidate(file(raw), board.handoffs[0]);
    const fileDigest = preview!.fileDigest;
    const suspended = withoutImportText({ ...request, fileDigest });
    expect(suspended.input).toEqual({ ...request.input, raw: "" });
    expect(suspended.fileDigest).toBe(fileDigest);
    expect(withoutImportText(suspended)).toBe(suspended);
    expect(assistantHandoffCommandSchema.safeParse(suspended.input).success).toBe(false);
    expect(assistantHandoffCommandSchema.safeParse(request.input).success).toBe(true);
    expect(currentAttempts([suspended], viewer, board)[0]).toBe(suspended);
    expect(currentAttempts([suspended], viewer, board)).toEqual([suspended]);
    expect(await originalImport(file(raw), board.handoffs[0], fileDigest)).toBe(raw);
    expect(await originalImport(file(raw + " "), board.handoffs[0], fileDigest)).toBeNull();
    board.handoffs = [newer];
    const [prior] = currentAttempts([{ ...request, fileDigest }], viewer, board);
    expect(currentAttempts([prior], viewer, board)[0]).toBe(prior);
    expect(prior.input).toEqual({ ...request.input, raw: "" });
    expect(await originalImport(file(raw), newer, prior.fileDigest!)).toBe(raw);
    expect(await originalImport(file(raw + " "), newer, fileDigest)).toBeNull();
    expect(await inspectCandidate(file(raw), newer)).toBeNull();
    for (const change of [{ mine: false }, { delegationId: id() }, { status: "revoked" as const },
      { expiresAt: new Date(0).toISOString() }]) {
      expect(await originalImport(file(raw), { ...newer, ...change }, fileDigest)).toBeNull();
    }
  });

  it("preserves other pending requests and authorized downloads across transient board failures", () => {
    const { board, viewer, request, newer, withdrawal } = candidateAttempt("import");
    const other = { ...board.handoffs[0], id: id(), delegationId: id() };
    const issued: Attempt = { ...request, key: id(), input: { action: "issue", issueId: newer.issueId,
      expectedVersion: newer.cardVersion, selection: newer.selection, ttlMinutes: 10 },
      issued: { id: other.id, delegationId: other.delegationId, packageDigest: newer.packageDigest, receiptId: id() } };
    const items = [request, issued, withdrawal];
    expect(attemptFailure(issued, false, 404, false)).toBe("download");
    expect(attemptFailure(withdrawal, false, 412, false)).toBe("unknown");
    expect(attemptFailure(withdrawal, false, 404, false)).toBe("review");
    for (const status of [0, 408, 429, 500, 503]) {
      expect(isBoardDenial(status)).toBe(false);
      expect(afterBoardError(items, status)).toBe(items);
    }
    for (const status of [401, 403, 404, 412]) expect(isBoardDenial(status)).toBe(true);
    const kept = afterBoardError(items, 404);
    expect(kept).toEqual([withdrawal]);
    expect(kept.some(isWaiting)).toBe(true);
    expect(kept.map(item => ({ ...item, stopped: true })).some(isWaiting)).toBe(false);
    for (const status of [401, 403, 412]) expect(afterBoardError(items, status)).toEqual([]);
    board.handoffs = [newer, other];
    const current = currentAttempts(items, viewer, board);
    expect(current[1]).toBe(issued);
    expect(current[2]).toBe(withdrawal);
    expect(reviewAttempt(current, viewer, board, issued.key)).toBeUndefined();
  });
});

it("keeps the fixed candidate file name separate from the screened text fields", () => {
  const candidate = { version: 1, delegationId: id(), packageDigest: "b".repeat(64), fileName: ASSISTANT_FILE_NAME,
    content: "核对 CSV 文件", toolName: "工具", toolVersion: "1", evidence: ["未测试"] };
  expect(parseAssistantArtifact(JSON.stringify(candidate))).toEqual(candidate);
  for (const content of ["检查 candidate.txt", "检查表格.csv", "数量=1"]) {
    expect(parseAssistantArtifact(JSON.stringify({ ...candidate, content }))).toBeNull();
  }
});
