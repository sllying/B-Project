import { describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import {
  KNOWLEDGE_PREVIEW_MAX_AGE_MS, knowledgeBoardSchema, knowledgePreviewSchema,
  type KnowledgeCandidate, type KnowledgeLine, type KnowledgeVersion,
} from "@paperclipai/shared";
import { ApiError, apiErrorFromResponse, requestResponse } from "@/api/client";
import { knowledgeApi, type KnowledgeAttempt, type KnowledgeTarget } from "@/api/knowledge";
import { queryKeys } from "@/lib/queryKeys";
import { confirmKnowledgeCompanySwitch, syncKnowledgeLocation } from "./exit";
import { canAct, confirmation, indexBoard, localRow, possibleReplacement, proposal, utcInput } from "./model";
import { canLookup, currentQuote, knowledgeRequests, receiptState, reconcileKnowledgeBoard } from "./recovery";

vi.mock("@/api/errors", async importOriginal => ({
  ...await importOriginal<typeof import("@/api/errors")>(), apiErrorMessage: () => "private", parseRetryAfter: () => null,
}));
vi.mock("@/api/client", async () => ({
  ...await import("@/api/api-error"),
  requestResponse: vi.fn(),
}));

const id = () => crypto.randomUUID();
const signal = new AbortController().signal;
const read = vi.mocked(requestResponse);

function context() {
  const quoteId = id();
  const line: KnowledgeLine = {
    quoteId, lineId: id(), lineNo: 1, lineVersion: 4, quantity: 90,
    evidenceDigest: "b".repeat(64), evidenceVersionDigest: "a".repeat(64),
  };
  const { lineNo, quantity, ...source } = line;
  const target: KnowledgeTarget = {
    companyId: id(), userId: id(), quoteId, issueId: id(), quoteVersion: 7, owner: true,
    lines: new Map([[line.lineId, { lineNo, quantity, version: 4, sku: "A", unit: "m" }]]),
  };
  const board = knowledgeBoardSchema.parse({
    companyId: target.companyId, viewerRevision: "c".repeat(64), accessExpiresAt: null, canManage: true,
    quoteId, issueId: target.issueId, quoteVersion: 7, lines: [line], candidates: [], versions: [], decisions: [],
    moreVersions: false, moreDecisions: false, moreCandidates: false,
  });
  const now = new Date().toISOString();
  const version: KnowledgeVersion = {
    id: id(), source, customerScope: "source", minQuantity: 1, maxQuantity: 100, outcome: "allow",
    supersedesVersionId: null, effectiveFrom: now, effectiveUntil: null, knownFrom: now, knownUntil: null, canRevoke: true,
  };
  const preview = knowledgePreviewSchema.parse({
    companyId: target.companyId, viewerRevision: board.viewerRevision, accessExpiresAt: null, source,
    effectiveAt: now, knownAt: now, status: "allow", versionIds: [version.id], conflict: null,
    mode: "current", previewedAt: now, previewDigest: "d".repeat(64),
  });
  return { target, board, version, line, source, preview };
}

describe("signed quote and rule review", () => {
  it("only sends signed line references, explicit verification and half-open UTC terms", () => {
    const { line } = context();
    const form = new FormData();
    for (const [key, value] of Object.entries({
      min: "1", max: "2147483647", from: "2026-03-01T10:15", until: "2026-03-01T10:15:00.001",
      customerScope: "source", outcome: "hold", evidence: "on", note: "ignored", customer: "ignored",
    })) form.set(key, value);
    expect(proposal(line, form)).toBeUndefined();
    form.set("boundary", "on");
    expect(proposal(line, form)).toEqual({
      action: "propose", quoteId: line.quoteId, lineId: line.lineId, lineVersion: 4, customerScope: "source",
      minQuantity: 1, maxQuantity: 2147483647, effectiveFrom: "2026-03-01T10:15:00.000Z",
      effectiveUntil: "2026-03-01T10:15:00.001Z", outcome: "hold", supersedesVersionId: null,
      evidenceVerified: true, boundaryVerified: true,
    });
    for (const value of ["0", "1.5", "1e2", "2147483648", "-5"]) {
      form.set("max", value);
      expect(proposal(line, form)).toBeUndefined();
    }
    form.set("max", "2");
    form.set("until", "2026-03-01T10:15");
    expect(proposal(line, form)).toBeUndefined();
    expect(utcInput("2026-02-29T10:00")).toBeNull();
  });

  it("requires another owner and the exact local evidence, even when action flags are stale", () => {
    const { board, target, version, source } = context();
    const candidate: KnowledgeCandidate = {
      id: id(), source, mine: false, canReview: true, canWithdraw: false, version: 1,
      createdAt: version.knownFrom, decidedAt: null, status: "pending", customerScope: "all",
      minQuantity: 1, maxQuantity: 10, effectiveFrom: version.effectiveFrom, effectiveUntil: null,
      outcome: "hold", supersedesVersionId: null,
    };
    const approve = { action: "approve", quoteId: board.quoteId, candidateId: candidate.id, expectedVersion: 1,
      evidenceVerified: true, boundaryVerified: true } as const;
    for (const [item, manage, ok] of [
      [candidate, true, true], [{ ...candidate, mine: true }, true, false], [candidate, false, false],
      [{ ...candidate, source: { ...source, evidenceDigest: "0".repeat(64) } }, true, false],
      [{ ...candidate, source: { ...source, quoteId: id() } }, true, false],
    ] as const) {
      expect(canAct(indexBoard({ ...board, canManage: manage, candidates: [item] }, target), approve)).toBe(ok);
    }
    const index = indexBoard({ ...board, versions: [version] }, target);
    const local = localRow(index, source)!;
    expect(possibleReplacement(index, local, version)).toBe(true);
    expect(possibleReplacement(index, local, { ...version, knownUntil: version.knownFrom })).toBe(false);
  });

  it("guards current-only confirmations against conflict, expiry, hidden sources and changed identity", () => {
    const { target, board, line, preview } = context();
    const command = confirmation(board, line, preview)!;
    expect(command).toEqual({
      action: "confirm", quoteId: line.quoteId, lineId: line.lineId, lineVersion: 4,
      previewDigest: preview.previewDigest, previewedAt: preview.previewedAt,
    });
    const index = indexBoard(board, target);
    expect(canAct(index, command)).toBe(false);
    expect(canAct(index, command, preview)).toBe(true);
    expect(canAct(index, command, { ...preview, previewDigest: "e".repeat(64) })).toBe(false);
    for (const status of ["hold", "none", "manual", "conflict"] as const) {
      expect(confirmation(board, line, { ...preview, status })).toBeNull();
    }
    expect(confirmation(board, line, { ...preview, mode: "historical" })).toBeNull();
    expect(confirmation(board, line, { ...preview, versionIds: [] })).toBeNull();
    expect(confirmation(board, line, { ...preview, previewDigest: null })).toBeNull();
    expect(confirmation(board, line, { ...preview, viewerRevision: "e".repeat(64) })).toBeNull();
    expect(confirmation(board, { ...line, lineVersion: 5 }, preview)).toBeNull();
    expect(confirmation({ ...board, canManage: false }, line, preview)).toBeNull();
    expect(confirmation({ ...board, accessExpiresAt: new Date().toISOString() }, line, preview)).toBeNull();
    expect(confirmation(board, line, {
      ...preview, previewedAt: new Date(Date.now() - KNOWLEDGE_PREVIEW_MAX_AGE_MS).toISOString(),
    })).toBeNull();
  });

  it("indexes large signed collections once and looks up evidence by stable identity", () => {
    const { board, line, target } = context();
    const lines = Array.from({ length: 1024 }, (_, i) => ({ ...line, lineNo: i + 1, lineId: id() }));
    const signed = target.lines.get(line.lineId)!;
    const source = new Map(lines.map(row => [row.lineId, signed]));
    const get = vi.spyOn(source, "get");
    const index = indexBoard({ ...board, lines }, { ...target, lines: source });
    for (const item of lines) expect(localRow(index, item)?.lineId).toBe(item.lineId);
    expect(get).toHaveBeenCalledTimes(lines.length);
  });
});

function pendingCommand(isCurrentScope = () => true) {
  const { target, board, line, preview } = context();
  const { userId, companyId, quoteId, issueId, quoteVersion } = target;
  const sessionId = id();
  const detail = queryKeys.quotes.detail(companyId, userId, quoteId);
  const session = { user: { id: userId }, session: { id: sessionId, userId } };
  const quote = { companyId, issueId, id: quoteId, version: quoteVersion, status: "finalized",
    capabilities: { read: true, grant: true, finalize: true }, accessExpiresAt: null };
  const success = { status: "success", fetchStatus: "idle" };
  const states = new Map<string, unknown>();
  type Event = { type: string; query: { queryKey: readonly string[] } };
  const listeners = new Set<(event: Event) => void>();
  function update(queryKey: readonly string[], state: unknown) {
    states.set(JSON.stringify(queryKey), state);
    for (const listener of listeners) listener({ type: "updated", query: { queryKey } });
  }
  const detailQuery = { queryKey: detail };
  const resetQueries = vi.fn();
  const client = {
    resetQueries,
    invalidateQueries: vi.fn(),
    getQueryState: (key: readonly string[]) => states.get(JSON.stringify(key)),
    getQueryCache: () => ({ find: () => detailQuery, subscribe(listener: (event: Event) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } }),
  } as unknown as QueryClient;
  update(detail, { ...success, data: quote });
  update(queryKeys.auth.session, { ...success, data: session });
  const input = confirmation(board, line, preview)!;
  const requests = knowledgeRequests(client);
  const original = requests.begin(target, sessionId, board, input, isCurrentScope)!;
  return { client, target, original, requests, board, sessionId, update, detail, session, quote, success, listeners, resetQueries };
}

describe("unconfirmed knowledge commands", () => {
  it("preserves the original request on cancelled company selection and never blocks sign-out", () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const tab = Object.assign(new EventTarget(), { location: new URL("https://example.test/A/quotes"), history: {}, confirm });
    const unload = () => tab.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    vi.stubGlobal("window", tab);
    try {
      const { client, target, original, requests, listeners } = pendingCommand();
      const next = id();
      expect(confirmKnowledgeCompanySwitch(client, target.companyId)).toBe(true);
      expect(confirmKnowledgeCompanySwitch({} as QueryClient, next)).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
      expect(confirmKnowledgeCompanySwitch(client, next)).toBe(false);
      expect(requests.get(target)).toBe(original);
      expect(unload()).toBe(false);
      expect(confirmKnowledgeCompanySwitch(client, next)).toBe(true);
      expect(requests.get(target)).toBeNull();
      expect(listeners.size).toBe(0);
      expect(unload()).toBe(true);

      const forced = pendingCommand();
      syncKnowledgeLocation(forced.client, next);
      expect(forced.requests.get(forced.target)).toBeNull();
      expect(unload()).toBe(true);

      let current = true;
      const other = pendingCommand(() => current);
      current = false;
      expect(unload()).toBe(true);
      other.update(queryKeys.auth.session, { status: "pending" });
      expect(other.requests.get(other.target)).toBeNull();
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps the same key through a failed session read but clears it on a definitive denial or removal", () => {
    for (const cause of ["session", "company", "unauthorized", "logout"]) {
      const { target, original, requests, session, update, success, listeners } = pendingCommand();
      const companies = queryKeys.companies.list(target.userId);
      read.mockClear();
      update(queryKeys.auth.session, { status: "error", data: session, error: { status: 503 } });
      expect(requests.get(target)).toBe(original);
      expect(requests.canStop(original)).toBe(false);
      update(queryKeys.auth.session, { ...success, data: session });
      update(companies, { status: "error", error: { status: 503 } });
      expect(requests.get(target)).toBe(original);
      expect(requests.canStop(original)).toBe(true);
      expect(read).not.toHaveBeenCalled();
      if (cause === "session") update(queryKeys.auth.session, { status: "error", data: session, error: { status: 403 } });
      else if (cause === "logout") update(queryKeys.auth.session, { ...success, data: null });
      else update(companies, { ...success, data: { companies: [], unauthorized: cause === "unauthorized" } });
      expect(requests.get(target)).toBeNull();
      expect(listeners.size).toBe(0);
    }
  });

  it.each([
    "/org/dashboard", "/ORG/plugins/x", "/OrG/runs", "/ORG/custom/path", "/u/plugins/x", "/ORG",
    "/CLO/coordination", "/CLO/companies", "/U/coordination", "/u/companies",
  ])("keeps the original key on cancelled history navigation to %s until the switch commits", path => {
    const history = { state: { idx: 3 }, go: vi.fn() };
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const location = new URL("https://example.test/AAA/companies");
    const tab = Object.assign(new EventTarget(), { location, history, confirm });
    vi.stubGlobal("window", tab);
    try {
      const { client, target, original, requests, update, success, session, listeners } = pendingCommand();
      read.mockClear();
      const companies = [
        { id: target.companyId, issuePrefix: "AAA", status: "active" },
        { id: id(), issuePrefix: "ORG", status: "active" },
        { id: id(), issuePrefix: "U", status: "archived", continuityReadOnlyUntil: new Date(Date.now() + 60_000).toISOString() },
        { id: id(), issuePrefix: "CLO", status: "archived", continuityReadOnlyUntil: new Date(Date.now() + 60_000).toISOString() },
      ];
      update(queryKeys.companies.list(target.userId), { ...success, data: { companies, unauthorized: false } });
      function pop(pathname: string, idx: number) {
        location.pathname = pathname;
        history.state = { idx };
        tab.dispatchEvent(Object.assign(new Event("popstate"), { state: history.state }));
      }
      pop(path, 2);
      expect(confirm).toHaveBeenCalledOnce();
      expect(history.go).toHaveBeenCalledExactlyOnceWith(1);
      update(queryKeys.auth.session, { ...success, data: session });
      expect(requests.get(target)).toBe(original);
      pop("/AAA/companies", 3);
      syncKnowledgeLocation(client, target.companyId);
      pop(path, 2);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(requests.get(target)).toBe(original);
      syncKnowledgeLocation(client, target.companyId);
      expect(requests.get(target)).toBeNull();
      expect(listeners.size).toBe(0);
      expect(read).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps pending receipts through global, profile, same-company and archived-company redirects", () => {
    const location = new URL("https://example.test/AAA/companies");
    const tab = Object.assign(new EventTarget(), { location, history: {}, confirm: vi.fn(() => true) });
    vi.stubGlobal("window", tab);
    try {
      const { client, target, original, requests, update, success } = pendingCommand();
      const companies = [
        { id: target.companyId, issuePrefix: "AAA", status: "active" },
        { id: id(), issuePrefix: "OLD", status: "archived" },
        { id: id(), issuePrefix: "ORG", status: "archived" },
        { id: id(), issuePrefix: "U", status: "active" },
      ];
      update(queryKeys.companies.list(target.userId), { ...success, data: { companies, unauthorized: false } });
      for (const path of [
        "/aaa/plugins/x", "/AAA/ORG/runs", "/companies", "/missing/dashboard", "/auth", "/instance/settings",
        "/OLD/dashboard", "/org/plugins/x", "/ORG/runs", "/AAA/dashboard",
        "/u/name", "/U/dashboard/", "/u/issues", "/AAA/u/issues",
      ]) {
        location.pathname = path;
        tab.dispatchEvent(new Event("popstate"));
        syncKnowledgeLocation(client, target.companyId);
        expect(tab.confirm, path).not.toHaveBeenCalled();
        expect(requests.get(target), path).toBe(original);
      }
      requests.clear(original);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps a neutral wait after a lost response and repeated board conflicts, then reads only the original receipt", async () => {
    const { client, target, original, requests, board, sessionId, update, detail, quote, success, resetQueries } = pendingCommand();
    const newer = { ...board, quoteVersion: quote.version + 1 };
    read.mockReset().mockRejectedValueOnce(new ApiError("private", 503, null))
      .mockResolvedValueOnce(Response.json(newer));
    await expect(knowledgeApi.submit(target, original, "commands", signal)).rejects.toMatchObject({ status: 503 });
    const conflict = await knowledgeApi.board(target, signal).catch(error => error);
    expect(conflict).toMatchObject({ status: 409 });
    reconcileKnowledgeBoard(client, target, undefined, conflict);
    expect(resetQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: detail, exact: true });
    update(detail, { status: "pending", fetchStatus: "fetching" });
    update(detail, { ...success, data: quote });
    reconcileKnowledgeBoard(client, target, undefined, new ApiError("again", 409, null));
    expect(resetQueries).toHaveBeenCalledOnce();
    expect(receiptState(requests.get(target), sessionId, undefined)).toEqual({ unresolved: true, attempt: null });
    expect(receiptState(requests.get(target), id(), board).attempt).toBeNull();

    const fresh = { ...target, quoteVersion: newer.quoteVersion };
    update(detail, { ...success, data: { ...quote, version: fresh.quoteVersion } });
    read.mockResolvedValueOnce(Response.json(newer));
    const current = await knowledgeApi.board(fresh, signal);
    reconcileKnowledgeBoard(client, fresh, current, null);
    const { attempt } = receiptState(requests.get(fresh), sessionId, current);
    expect(attempt).toBe(original);
    read.mockResolvedValueOnce(Response.json({ id: id(), targetId: id(), version: 1, replayed: true }));
    await knowledgeApi.submit(fresh, attempt!, "receipt", signal);
    expect(read.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["commands", target.quoteId, target.quoteId, "receipt"]);
    expect(read.mock.calls[0][1]).toEqual(read.mock.calls[3][1]);
    requests.clear(original);
    reconcileKnowledgeBoard(client, fresh, undefined, conflict);
    expect(client.invalidateQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: detail, exact: true });
  });

  it("never loops on a rule limit or loses the request without the original user's confirmation", () => {
    const { client, target, original, requests, sessionId, resetQueries, listeners, update, success, session } = pendingCommand();
    const limit = new ApiError("private", 409, null, { code: "knowledge_rule_limit" });
    reconcileKnowledgeBoard(client, target, undefined, limit);
    expect(resetQueries).not.toHaveBeenCalled();
    expect(receiptState(requests.get(target), sessionId, undefined)).toEqual({ unresolved: true, attempt: null });
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("window", { confirm });
    try {
      update(queryKeys.auth.session, { ...success, data: session, isInvalidated: true });
      requests.stop(original);
      expect(confirm).not.toHaveBeenCalled();
      update(queryKeys.auth.session, { ...success, data: session });
      requests.stop(original);
      expect(requests.get(target)).toBe(original);
      requests.stop(original);
      expect(requests.get(target)).toBeNull();
      expect(listeners.size).toBe(0);
      requests.stop(original);
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("retains a single lookup through a quote reset, offline check and remount with fresh access", async () => {
    const { client, target, original, board, sessionId, update, detail, session, quote, success } = pendingCommand();
    read.mockReset().mockRejectedValueOnce(new ApiError("private", 503, null));
    await expect(knowledgeApi.submit(target, original, "commands", signal)).rejects.toMatchObject({ status: 503 });
    update(detail, { status: "pending", fetchStatus: "fetching" });
    expect(currentQuote(client, target)).toBeFalsy();
    update(detail, { status: "error", error: new ApiError("private", 503, null) });
    update(queryKeys.auth.session, { ...success, data: session, isInvalidated: true });
    expect(currentQuote(client, target)).toBeFalsy();
    update(queryKeys.auth.session, { ...success, data: session });
    update(detail, { ...success, data: quote });
    const reopened = knowledgeRequests(client);
    reopened.enter(target);
    const recovered = reopened.get(target)!;
    expect(recovered).toBe(original);
    expect(reopened.begin(target, sessionId, board, original.input, () => true)).toBeNull();
    expect(canLookup(recovered, id(), board)).toBe(false);
    expect(canLookup(recovered, sessionId, { ...board, canManage: false })).toBe(false);
    expect(canLookup(recovered, sessionId, { ...board, viewerRevision: "f".repeat(64) })).toBe(false);
    expect(canLookup(recovered, sessionId, board)).toBe(true);
    read.mockResolvedValueOnce(Response.json({ id: id(), targetId: id(), version: 1, replayed: true }));
    await knowledgeApi.submit(target, recovered, "receipt", signal);
    expect(read.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["commands", "receipt"]);
    expect(read.mock.calls[0][1]).toEqual(read.mock.calls[1][1]);
    reopened.clear(recovered);
    expect(reopened.get(target)).toBeNull();
  });

  it("clears even without a mounted panel on denial, loss of owner or finalize, or session change", () => {
    for (const cause of ["denied", "grant", "finalize", "session", "user", "company"] as const) {
      const { requests, target, original, update, detail, session, quote, success, listeners } = pendingCommand();
      if (cause === "denied") update(detail, { status: "error", error: new ApiError("private", 404, null) });
      else if (cause === "company") requests.enter({ ...target, companyId: id() });
      else if (cause === "session" || cause === "user") {
        update(queryKeys.auth.session, { ...success, data: cause === "session"
          ? { ...session, session: { ...session.session, id: id() } } : { ...session, user: { id: id() } } });
      } else update(detail, { ...success, data: { ...quote, capabilities: { ...quote.capabilities, [cause]: false } } });
      requests.checked(original);
      expect(requests.get(target)).toBeNull();
      expect(listeners.size).toBe(0);
    }
  });

  it("expires at the earlier grant deadline even if the quote is no longer mounted", () => {
    vi.useFakeTimers();
    try {
      const { requests, target, original, update, detail, success, quote } = pendingCommand();
      requests.limit(original, new Date(Date.now() + 1000).toISOString());
      update(detail, { ...success, data: { ...quote, accessExpiresAt: new Date(Date.now() + 500).toISOString() } });
      update(detail, { status: "pending" });
      vi.advanceTimersByTime(499);
      expect(requests.get(target)?.key).toBe(original.key);
      vi.advanceTimersByTime(1);
      expect(requests.get(target)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("ignores delayed completion and lookup callbacks after checking and starting another operation", () => {
    const { requests, target, original, sessionId, board } = pendingCommand();
    requests.checked(original);
    const checked = requests.get(target)!;
    expect(checked).toMatchObject({ checked: true, key: original.key, input: original.input });
    requests.clear(checked);
    const next = requests.begin(target, sessionId, board, {
      action: "withdraw", quoteId: target.quoteId, candidateId: id(), expectedVersion: 1,
    }, () => true)!;
    requests.checked(original);
    requests.clear(original);
    expect(requests.get(target)).toBe(next);
    expect(next.checked).toBeUndefined();
    requests.clear(next);
  });

  it("rejects a stale quote join without erasing a still-authorized lookup or accepting the old owner flag", async () => {
    const { client, target, original, requests, board, sessionId, update, detail, quote, success } = pendingCommand();
    const version = quote.version + 1;
    const refreshed = { ...board, quoteVersion: version };
    read.mockReset().mockResolvedValueOnce(Response.json(refreshed));
    await expect(knowledgeApi.board(target, signal)).rejects.toMatchObject({ status: 409, code: null });
    update(detail, { ...success, data: { ...quote, version } });
    expect(currentQuote(client, target)).toBe(false);
    expect(currentQuote(client, { ...target, quoteVersion: version, owner: false })).toBe(false);
    expect(currentQuote(client, { ...target, quoteVersion: version })).toBe(true);
    expect(requests.get(target)).toBe(original);
    expect(canLookup(original, sessionId, refreshed)).toBe(true);
    requests.clear(original);
  });
});

describe("knowledge HTTP scope", () => {
  it("recognizes only the rule limit on a conflict and drops the server error body and message", async () => {
    const { target } = context();
    for (const [status, code, kept] of [
      [409, "knowledge_rule_limit", "knowledge_rule_limit"], [409, "private", null],
      [409, { code: "knowledge_rule_limit" }, null], [503, "knowledge_rule_limit", null],
    ] as const) {
      const body = { error: "private details", code, detail: "private" };
      read.mockReset().mockRejectedValueOnce(apiErrorFromResponse(Response.json(body, { status }), body));
      await expect(knowledgeApi.board(target, signal)).rejects.toMatchObject({
        status, code: kept, body: null, message: expect.not.stringContaining("private"),
      });
    }
  });

  it("keeps the original allow separate from a late overlapping hold and rejects a partial conflict", async () => {
    const { board, target, version, source } = context();
    const late = { ...version, id: id(), outcome: "hold", minQuantity: 80, maxQuantity: 150 };
    const original = {
      id: id(), source, effectiveAt: "2026-02-15T00:00:00Z", knownAt: "2026-02-15T00:00:00Z",
      versionIds: [version.id], impact: "changed",
    };
    const reassessment = {
      effectiveAt: original.effectiveAt, knownAt: "2026-03-10T00:00:00Z", status: "conflict",
      versionIds: [version.id, late.id], conflict: { minQuantity: 80, maxQuantity: 100, versions: [version, late] },
    };
    const result = { ...board, decisions: [{ ...original, reassessment }] };
    read.mockReset().mockResolvedValueOnce(Response.json(result));
    const response = await knowledgeApi.board(target, signal);
    expect(response.decisions[0].versionIds).toEqual([version.id]);
    expect(response.decisions[0].reassessment.conflict).toEqual(reassessment.conflict);
    read.mockResolvedValueOnce(Response.json({ ...board, decisions: [{
      ...original, reassessment: { ...reassessment, versionIds: original.versionIds },
    }] }));
    await expect(knowledgeApi.board(target, signal)).rejects.toThrow();
  });

  it("allows only same-quote personal versions to a non-owner and makes no preview call", async () => {
    const { target, board, version, line } = context();
    const actor = { ...target, owner: false };
    const mine = { ...version, canRevoke: false };
    const limited = { ...board, canManage: false, versions: [mine] };
    read.mockReset().mockResolvedValueOnce(Response.json(limited));
    expect(await knowledgeApi.board(actor, signal)).toEqual(limited);
    await expect(knowledgeApi.preview(actor, limited, line, {
      mode: "current", quoteId: line.quoteId, lineId: line.lineId, lineVersion: line.lineVersion,
    }, signal)).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(1);
    for (const extra of [version, { ...mine, source: { ...mine.source, quoteId: id() } }]) {
      read.mockResolvedValueOnce(Response.json({ ...limited, versions: [extra] }));
      await expect(knowledgeApi.board(actor, signal)).rejects.toThrow();
    }
  });

  it("rejects foreign, expired, widened or mismatched projections", async () => {
    const { target, board, line } = context();
    read.mockReset();
    for (const change of [
      { companyId: id() }, { issueId: id() }, { quoteId: id() }, { quoteVersion: 8 }, { canManage: false },
      { accessExpiresAt: new Date().toISOString() }, { lines: [line, line] },
      { lines: [{ ...line, lineVersion: 5 }] }, { lines: [{ ...line, quantity: 91 }] }, { customer: "unexpected" },
    ]) {
      read.mockResolvedValueOnce(Response.json({ ...board, ...change }));
      await expect(knowledgeApi.board(target, signal)).rejects.toThrow();
    }
    expect(read).toHaveBeenCalledWith("/companies/" + target.companyId + "/knowledge/quotes/" + target.quoteId, {
      headers: { "X-Coordination-User-Id": target.userId }, signal, cache: "no-store", mode: "same-origin", redirect: "error",
    });
  });

  it("never swaps current and historical coordinates or misbinds evidence", async () => {
    const { target, board, preview, source, line } = context();
    const input = {
      mode: "historical" as const, quoteId: source.quoteId, lineId: source.lineId, lineVersion: source.lineVersion,
      effectiveAt: "2026-01-02T10:00:00.000Z", knownAt: "2026-02-01T10:00:00.000Z",
    };
    const past = { ...preview, mode: input.mode, effectiveAt: input.effectiveAt, knownAt: input.knownAt, previewDigest: null };
    read.mockReset().mockResolvedValueOnce(Response.json(past));
    expect(await knowledgeApi.preview(target, board, line, input, signal)).toEqual(past);
    expect(read.mock.calls[0][1]?.headers).toEqual({
      "X-Coordination-User-Id": target.userId, "X-Coordination-Revision": board.viewerRevision,
    });
    for (const response of [preview, { ...past, knownAt: input.effectiveAt },
      { ...past, source: { ...source, evidenceVersionDigest: "0".repeat(64) } }]) {
      read.mockResolvedValueOnce(Response.json(response));
      await expect(knowledgeApi.preview(target, board, line, input, signal)).rejects.toThrow();
    }
  });

  it("looks up an interrupted write only at /receipt with the original viewer, key and body", async () => {
    const { target, board } = context();
    const candidateId = id();
    const attempt: KnowledgeAttempt = { key: id(), viewerRevision: board.viewerRevision,
      input: { action: "withdraw", quoteId: target.quoteId, candidateId, expectedVersion: 1 } };
    const hit = { id: id(), targetId: candidateId, version: 2, replayed: true };
    read.mockReset().mockRejectedValueOnce(new ApiError("private", 503, null)).mockResolvedValueOnce(Response.json(hit));
    await expect(knowledgeApi.submit(target, attempt, "commands", signal)).rejects.toMatchObject({ status: 503 });
    expect(await knowledgeApi.submit(target, attempt, "receipt", signal)).toEqual(hit);
    expect(read.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual(["commands", "receipt"]);
    expect(read.mock.calls[0][1]).toEqual(read.mock.calls[1][1]);
    expect(read.mock.calls[1][1]).toMatchObject({
      headers: { "Idempotency-Key": attempt.key, "X-Coordination-Revision": board.viewerRevision,
        "X-Coordination-User-Id": target.userId }, method: "POST", body: JSON.stringify(attempt.input),
    });
    for (const change of [{ replayed: false }, { targetId: id() }, { version: 1 }]) {
      read.mockResolvedValueOnce(Response.json({ ...hit, ...change }));
      await expect(knowledgeApi.submit(target, attempt, "receipt", signal)).rejects.toThrow();
    }
  });
});
