import { EventEmitter } from "node:events";
import type { Db } from "@paperclipai/db";
import type { LiveEvent, LiveEventType } from "@paperclipai/shared";
import type { AuthorizationActor } from "./authorization.js";

type LiveEventPayload = Record<string, unknown>;
type LiveEventListener = (event: LiveEvent) => void;

const emitter = new EventEmitter();
emitter.setMaxListeners(0);
const allCompanyEvents = Symbol("all-company-live-events");
const boardSessionTopics = new Map<string, symbol>();

let nextEventId = 0;

function toLiveEvent(input: {
  companyId: string;
  type: LiveEventType;
  payload?: LiveEventPayload;
}): LiveEvent {
  nextEventId += 1;
  return {
    id: nextEventId,
    companyId: input.companyId,
    type: input.type,
    createdAt: new Date().toISOString(),
    payload: input.payload ?? {},
  };
}

export function publishLiveEvent(input: {
  companyId: string;
  type: LiveEventType;
  payload?: LiveEventPayload;
}) {
  const event = toLiveEvent(input);
  emitter.emit(input.companyId, event);
  emitter.emit(allCompanyEvents, event);
  return event;
}

export function publishGlobalLiveEvent(input: {
  type: LiveEventType;
  payload?: LiveEventPayload;
}) {
  const event = toLiveEvent({ companyId: "*", type: input.type, payload: input.payload });
  emitter.emit("*", event);
  return event;
}

export function subscribeCompanyLiveEvents(companyId: string, listener: LiveEventListener) {
  emitter.on(companyId, listener);
  return () => emitter.off(companyId, listener);
}

export function subscribeGlobalLiveEvents(listener: LiveEventListener) {
  emitter.on("*", listener);
  return () => emitter.off("*", listener);
}

/**
 * Internal process-wide observation of company-scoped events. This is kept
 * distinct from the public/global `*` stream so company subscriptions and
 * global instance events retain their existing routing semantics.
 */
export function subscribeAllCompanyLiveEvents(listener: LiveEventListener) {
  emitter.on(allCompanyEvents, listener);
  return () => emitter.off(allCompanyEvents, listener);
}

type BoardSession = { companyId: string; userId: string; sessionId: string };
type BoardUpdate = (db: Db, viewer: BoardSession) => Promise<LiveEventPayload | null>;
export type ResolveBoardUpdate = (db: Db) => Promise<LiveEventPayload | null>;

// Only a deferred authorization check crosses this private topic. Never fan it
// out through the company, process-wide or global event streams.
export function publishBoardSessionUpdate(companyId: string, resolve: BoardUpdate) {
  const topic = boardSessionTopics.get(companyId);
  if (topic) emitter.emit(topic, resolve);
}

export function subscribeBoardSessionUpdates(
  companyId: string, actor: AuthorizationActor, enqueue: (resolve: ResolveBoardUpdate) => void,
) {
  if (actor.type !== "board" || actor.source !== "session" || !actor.sessionId ||
    !actor.userId || actor.userId === "local-board" || !actor.companyIds?.includes(companyId) ||
    actor.onBehalfOfUserId || actor.agentId || actor.keyId || actor.authorizingUserId) return;
  const viewer = { companyId, userId: actor.userId, sessionId: actor.sessionId };
  const topic = boardSessionTopics.get(companyId) ?? Symbol("board-session-updates");
  boardSessionTopics.set(companyId, topic);
  const listener = (resolve: BoardUpdate) => {
    try { enqueue(db => resolve(db, viewer)); }
    catch { /* A failed socket must not interrupt a committed write or another viewer. */ }
  };
  emitter.on(topic, listener);
  return () => {
    emitter.off(topic, listener);
    if (!emitter.listenerCount(topic) && boardSessionTopics.get(companyId) === topic) boardSessionTopics.delete(companyId);
  };
}
