import type { CoordinationBoard, CoordinationCommand } from "@paperclipai/shared";
import { expect, it, vi } from "vitest";
import { BoardAttempts } from "./BoardAttempts";

function notebook() {
  const viewer: CoordinationBoard = {
    companyId: crypto.randomUUID(), userId: crypto.randomUUID(), viewerRevision: "a".repeat(64),
    roles: ["employee"], accessExpiresAt: null, canBind: false, canPropose: false, bindings: [],
    members: [], agents: [], issues: [], bindingIssues: [], goals: [], cards: [], proposals: [], todo: [], waiting: [],
  };
  const note: CoordinationCommand = {
    action: "addNote", expectedVersion: 0, agentId: null, bindingId: null,
    conversationId: crypto.randomUUID(), content: "仅本人可见", remindAt: null,
  };
  return { viewer, note };
}

it("keeps a dispatched POST for review even if suspension precedes its response", async () => {
  const { viewer, note } = notebook();
  const app = {};
  const attempts = new BoardAttempts(app);
  const confirmed = vi.fn();
  const { attempt } = await attempts.prepare(viewer, note, confirmed);
  expect(attempts.list()).toEqual([]);
  expect(attempts.start(attempt, false)).toBe(true);
  attempts.prune(viewer);
  expect(attempts.list()).toEqual([attempt]);
  expect(new BoardAttempts(app).list()).toEqual([]);
  attempts.checked(attempts.list()[0]);
  const retry = attempts.list()[0];
  expect(retry.checked).toBe(true);
  expect(attempts.start(retry, true)).toBe(true);
  expect(attempts.list()).toEqual([{ ...retry, checked: false }]);
  attempts.clear();
  attempts.uncertain(retry);
  attempts.settle(retry, "confirmed");
  expect(attempts.list()).toEqual([]);
  expect(attempts.start(retry, true)).toBe(false);
  expect(confirmed).not.toHaveBeenCalled();
  const reopened = await new BoardAttempts(app).prepare(viewer, note);
  expect(reopened.needsConfirmation).toBe(true);
  expect(reopened.attempt.key).toBe(attempt.key);
  expect(reopened.attempt.onConfirmed).toBeUndefined();
});

it("cannot restore a cleared body from a fingerprint still being calculated", async () => {
  const { viewer, note } = notebook();
  const attempts = new BoardAttempts({});
  const { attempt } = await attempts.prepare(viewer, note);
  attempts.start(attempt, false);
  const controller = new AbortController();
  const preparing = attempts.prepare(viewer, note, undefined, controller.signal);
  controller.abort();
  attempts.clear();
  await expect(preparing).rejects.toMatchObject({ name: "AbortError" });
  expect(attempts.list()).toEqual([]);
});

it.each(["binding", "agent", "expired", "board deadline"])("prunes an interrupted private POST on loss of %s", async change => {
  const { viewer, note } = notebook();
  const agentId = crypto.randomUUID();
  const bindingId = crypto.randomUUID();
  viewer.agents = [{ id: agentId, name: "岗位" }];
  viewer.bindings = [{
    id: bindingId, userId: viewer.userId, agentId, issueId: null, version: 1, position: "岗位", role: "use",
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revokedAt: null, grantedByUserId: "owner", canRevoke: false,
  }];
  const input = { ...note, agentId, bindingId };
  const attempts = new BoardAttempts({});
  const { attempt } = await attempts.prepare(viewer, input);
  attempts.start(attempt, false);
  attempts.prune(viewer);
  expect(attempts.list()).toHaveLength(1);
  const now = new Date().toISOString();
  if (change === "binding") viewer.bindings[0].revokedAt = now;
  if (change === "agent") viewer.agents = [];
  if (change === "expired") viewer.bindings[0].expiresAt = now;
  if (change === "board deadline") viewer.accessExpiresAt = now;
  attempts.prune(viewer);
  expect(attempts.list()).toEqual([]);
  expect(attempts.start(attempt, true)).toBe(false);
  expect((await attempts.prepare(viewer, input)).attempt.key).toBe(attempt.key);
});
