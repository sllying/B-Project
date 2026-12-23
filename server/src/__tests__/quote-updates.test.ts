import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { LiveEvent } from "@paperclipai/shared";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { subscribeAllCompanyLiveEvents, subscribeCompanyLiveEvents } from "../services/live-events.js";
import { publishQuoteChange } from "../services/quote-updates.js";

const companyId = "00000000-0000-4000-8000-000000000001";
const quoteId = "00000000-0000-4000-8000-000000000002";
const change = { companyId, quoteId, actorId: "reader" };

vi.mock("../services/quote-session.js", () => ({
  withQuoteSession: async (db: unknown, _pricing: unknown, actor: { sessionId: string }, run: (tx: unknown) => unknown) => {
    if (actor.sessionId === "expired") throw new Error("expired");
    return run(db);
  },
}));
vi.mock("../services/quote-access.js", () => ({
  activeMember: async (_tx: unknown, actor: { userId: string }) => actor,
  currentAuthority: () => undefined,
  grantForUser: () => undefined,
  lockIssue: async (_tx: unknown, _company: string, member: { userId: string }) => {
    if (member.userId === "hidden") throw new Error("private issue");
  },
  accessFor: async () => ({ capabilities: { read: true } }),
  assertAccessCurrent: () => {},
}));

it("keeps refreshes off public channels and checks each board session at delivery", async () => {
  let revoked = false;
  const db = { select: (fields: Record<string, unknown>) => {
    const query = {
      from: () => query, leftJoin: () => query,
      where: async () => {
        if ("companyId" in fields) return [{ companyId }];
        if ("issueId" in fields) return revoked ? [] : [{ issueId: "task", createdByUserId: "reader" }];
        return revoked ? [{ id: quoteId }] : [];
      },
    };
    return query;
  } };
  const server = new EventEmitter();
  const wss = setupLiveEventsWebSocketServer(server as never, db as never, {
    deploymentMode: "authenticated",
    resolveSessionFromHeaders: async headers => {
      const id = headers.get("session")!, userId = headers.get("user")!;
      return { user: { id: userId }, session: { id, userId: id === "mismatch" ? "other" : userId } };
    },
  });
  // Exercise the real upgrade handler and queue without opening a listening port.
  wss.handleUpgrade = (_req, socket, _head, done) => done(socket as never);
  const observed = vi.fn();
  const stop: Array<() => void> = [subscribeCompanyLiveEvents(companyId, observed), subscribeAllCompanyLiveEvents(observed)];
  function connect(user: string, session: string) {
    const messages: LiveEvent[] = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1, send: (data: string) => messages.push(JSON.parse(data)),
    });
    server.emit("upgrade", { url: `/api/companies/${companyId}/events/ws`, headers: { user, session } }, socket, Buffer.alloc(0));
    stop.push(() => socket.emit("close"));
    return messages;
  }
  try {
    const first = connect("reader", "one"), second = connect("reader", "two");
    const hidden = connect("hidden", "three"), expired = connect("reader", "expired");
    const mismatch = connect("reader", "mismatch"), noSession = connect("reader", "");
    await setImmediate();
    const grant = { ...change, action: "grant" as const, targetUserId: "reader" };
    publishQuoteChange({ ...change, action: "price" });
    publishQuoteChange(grant);
    await setImmediate();
    revoked = true;
    publishQuoteChange({ ...change, action: "quantity" });
    publishQuoteChange(grant);
    await setImmediate();
    for (const messages of [first, second]) {
      expect(messages.map(event => event.payload)).toEqual([
        { entityType: "quote", entityId: quoteId, action: "quote.changed" },
        { entityType: "quote", entityId: quoteId, action: "quote.grant" },
        { entityType: "company_membership", action: "access.changed" },
      ]);
    }
    expect([...hidden, ...expired, ...mismatch, ...noSession]).toEqual([]);
    expect(observed).not.toHaveBeenCalled();
  } finally {
    stop.forEach(dispose => dispose());
    wss.close();
  }
});
