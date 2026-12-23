import {
  createLiveEventDelivery, LIVE_DELIVERY_MAX_BYTES, LIVE_DELIVERY_MAX_ITEMS, sharedDeliveryRead, type LiveDeliveryReads,
} from "./live-event-delivery.js";
import { localAgentProcessBoundary } from "../middleware/local-agent-process-boundary.js";
import { companyIsOpen, openCompanyCondition } from "../middleware/continuity-guard.js";
import { skillAccessService } from "../services/skill-access.js";
import { isManualOnly } from "../services/agent-invokability.js";
import { withFreshAuthorizationReads } from "../services/authorization-read-scope.js";
import { createHash } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, authSessions, companyMemberships, instanceUserRoles, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { issueActivityChangesTaskIdentity, type DeploymentMode, type LiveEvent } from "@paperclipai/shared";
import type { BetterAuthSessionResult } from "../auth/better-auth.js";
import { logger } from "../middleware/logger.js";
import { createActivityToastIdentity } from "./activity-toast-identity.js";
import { recentSubtaskParents } from "./recent-subtask-parents.js";
import { taskToastEligible } from "./task-toast-eligibility.js";
import {
  subscribeBoardSessionUpdates, subscribeCompanyLiveEvents, type ResolveBoardUpdate,
} from "../services/live-events.js";
import { trackIdleWork } from "../services/task-admission.js";
import { createLiveRunEventRedactor } from "../services/live-run-event-redaction.js";

interface WsSocket {
  readyState: number;
  ping(): void;
  bufferedAmount?: number;
  send(data: string, callback?: (error?: Error) => void): void;
  on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): void;
  terminate(): void;
  close(code?: number, reason?: string): void;
  on(event: "pong", listener: () => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

interface WsServer {
  clients: Set<WsSocket>;
  close(): void;
  on(event: "connection", listener: (socket: WsSocket, req: IncomingMessage) => void): void;
  on(event: "close", listener: () => void): void;
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (ws: WsSocket) => void,
  ): void;
  emit(event: "connection", ws: WsSocket, req: IncomingMessage): boolean;
}

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require("ws") as {
  WebSocket: { OPEN: number };
  WebSocketServer: new (opts: { noServer: boolean; maxPayload: number }) => WsServer;
};

import { authorizationService, type AuthorizationActor } from "../services/authorization.js";
import { getHeartbeatRunReadDecisions } from "../services/heartbeat-run-privacy.js";
import { canActorReadCase } from "../services/case-access.js";

interface UpgradeContext {
  actor: AuthorizationActor;
  membershipGeneration?: string;
  apiKeyId?: string;
  companyId: string;
  actorType: "board" | "agent";
  actorId: string;
}

const skillChildren = new Set([
  "company_skill_version", "company_skill_comment", "company_skill_test_input", "company_skill_test_run",
]);
const protectedActivity = new Set([...skillChildren, "company_skill", "company_skill_source", "folder", "project"]);

// Publications have no activity_log id. Evaluate the native directory
// predicate against this one envelope, never a search through past events.
async function readableFolderEvent(db: Db, actor: AuthorizationActor, event: LiveEvent) {
  const { entityId, action, details } = event.payload;
  const routine = (details as { kind?: unknown } | null)?.kind === "routine";
  // Routine notices need only the live kind check (including deleted
  // routines). They must not enumerate the viewer's skill library.
  const condition = await skillAccessService(db, routine ? { type: "none" } : actor).activityCondition(event.companyId);
  const [allowed] = await db.select({ ok: sql`1` }).from(sql`(
    select 'folder' as entity_type, ${entityId}::text as entity_id, ${action}::text as action,
      ${details == null ? null : JSON.stringify(details)}::jsonb as details
  ) as activity_log`).where(condition).limit(1);
  return !!allowed;
}

/** Cloud-proxied browser identity resolved from trusted x-paperclip-cloud-* headers. */
export interface CloudUpgradeActor {
  userId: string;
  /** Companies this actor may subscribe to (primary stack company + real memberships). */
  companyIds: string[];
}

interface IncomingMessageWithContext extends IncomingMessage {
  paperclipWebSocketHandled?: boolean;
  paperclipUpgradeContext?: UpgradeContext;
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function isWritableUpgradeSocket(socket: Duplex) {
  const maybeWritableState = socket as Duplex & { writable?: boolean; writableEnded?: boolean; writableDestroyed?: boolean };
  return !socket.destroyed && maybeWritableState.writable !== false && !maybeWritableState.writableEnded && !maybeWritableState.writableDestroyed;
}

function closeUpgradeSocket(socket: Duplex) {
  if (!socket.destroyed) {
    socket.destroy();
  }
}

function rejectUpgrade(socket: Duplex, statusLine: string, message: string) {
  const safe = message.replace(/[\r\n]+/g, " ").trim();
  if (!isWritableUpgradeSocket(socket)) {
    closeUpgradeSocket(socket);
    return;
  }

  try {
    socket.once("finish", () => closeUpgradeSocket(socket));
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${safe}`);
  } catch (err) {
    logger.warn({ err }, "failed to reject live websocket upgrade");
    closeUpgradeSocket(socket);
  }
}

function parseCompanyId(pathname: string) {
  const match = pathname.match(/^\/api\/companies\/([^/]+)\/events\/ws$/);
  if (!match) return null;

  try {
    return decodeURIComponent(match[1] ?? "");
  } catch {
    return null;
  }
}

function parseBearerToken(rawAuth: string | string[] | undefined) {
  const auth = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (!auth) return null;
  if (!auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice("bearer ".length).trim();
  return token.length > 0 ? token : null;
}

function headersFromIncomingMessage(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, raw] of Object.entries(req.headers)) {
    if (!raw) continue;
    if (Array.isArray(raw)) {
      for (const value of raw) headers.append(key, value);
      continue;
    }
    headers.set(key, raw);
  }
  return headers;
}

async function authorizeUpgrade(
  db: Db,
  req: IncomingMessage,
  companyId: string,
  url: URL,
  opts: {
    deploymentMode: DeploymentMode;
    resolveSessionFromHeaders?: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
    resolveCloudActor?: (req: IncomingMessage) => Promise<CloudUpgradeActor | null>;
  },
): Promise<UpgradeContext | null> {
  if (isManualOnly() && !await companyIsOpen(db, companyId).catch(() => false)) return null;
  const queryToken = url.searchParams.get("token")?.trim() ?? "";
  const authToken = parseBearerToken(req.headers.authorization);
  const token = authToken ?? (queryToken.length > 0 ? queryToken : null);

  // Browser board context has no bearer token in local_trusted and authenticated modes.
  if (!token) {
    if (opts.deploymentMode === "local_trusted") {
      if (!(await localAgentProcessBoundary().grantsImplicitBoard(req.socket))) return null;
      return {
        companyId,
        actorType: "board",
        actorId: "board",
        actor: { type: "board", userId: "local-board", source: "local_implicit" },
      };
    }

    // Cloud-managed deployments authenticate proxied browsers with trusted
    // x-paperclip-cloud-* headers, never a local Better Auth session — the
    // session fallback below can only 403 them, which left the live-events
    // socket permanently unreachable behind the Cloud front door. A resolved
    // cloud actor is authoritative: authorize against its membership scope.
    // Absent/invalid cloud headers fall through to the session path, so
    // self-hosted behavior is unchanged.
    if (opts.resolveCloudActor) {
      const cloudActor = await opts.resolveCloudActor(req);
      if (cloudActor) {
        if (!cloudActor.companyIds.includes(companyId)) return null;
        return {
          companyId,
          actorType: "board",
          actorId: cloudActor.userId,
          actor: { type: "board", userId: cloudActor.userId, source: "cloud_tenant", companyIds: cloudActor.companyIds },
        };
      }
    }

    if (opts.deploymentMode !== "authenticated" || !opts.resolveSessionFromHeaders) {
      return null;
    }

    const session = await opts.resolveSessionFromHeaders(headersFromIncomingMessage(req));
    const userId = session?.user?.id;
    if (!userId) return null;

    const [roleRow, memberships] = await Promise.all([
      db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
        .then((rows) => rows[0] ?? null),
      db
        .select({ companyId: companyMemberships.companyId, generation: companyMemberships.quoteAccessGeneration })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, userId),
            eq(companyMemberships.status, "active"),
          ),
        ),
    ]);

    const membership = memberships.find((row) => row.companyId === companyId);
    if (!roleRow && !membership) return null;
    if (isManualOnly() && (!membership?.generation || !session?.session?.id || session.session.userId !== userId)) {
      return null;
    }

    return {
      companyId,
      actorType: "board",
      actorId: userId,
      membershipGeneration: membership?.generation,
      actor: {
        type: "board", userId, source: "session", companyIds: memberships.map(m => m.companyId),
        sessionId: session?.session?.userId === userId ? session.session.id : undefined,
      },
    };
  }

  const tokenHash = hashToken(token);
  const key = await db
    .select()
    .from(agentApiKeys)
    .where(and(eq(agentApiKeys.keyHash, tokenHash), isNull(agentApiKeys.revokedAt)))
    .then((rows) => rows[0] ?? null);

  if (!key || key.companyId !== companyId || key.scopeConfig) {
    return null;
  }

  await db
    .update(agentApiKeys)
    .set({ lastUsedAt: new Date() })
    .where(eq(agentApiKeys.id, key.id));

  return {
    companyId,
    actorType: "agent",
    actorId: key.agentId,
    apiKeyId: key.id,
    actor: { type: "agent", agentId: key.agentId, companyId, source: "agent_key", onBehalfOfUserId: key.responsibleUserId },
  };
}

// Never share this last check with a previous event, even within a burst.
// Both private refresh callbacks and transcript frames pass this boundary.
async function mayDeliver(db: Db, context: UpgradeContext) {
  const { actor, companyId, membershipGeneration } = context;
  if (actor.source !== "session") return companyIsOpen(db, companyId);
  if (!actor.sessionId || !actor.userId || !membershipGeneration) return false;
  const [active] = await db.select({ id: companyMemberships.id }).from(companyMemberships)
    .innerJoin(authSessions, eq(authSessions.userId, companyMemberships.principalId))
    .where(and(
      eq(companyMemberships.companyId, companyId), openCompanyCondition(companyMemberships.companyId),
      eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, actor.userId),
      eq(companyMemberships.status, "active"), eq(companyMemberships.quoteAccessGeneration, membershipGeneration),
      eq(authSessions.id, actor.sessionId), sql`${authSessions.expiresAt} > clock_timestamp()`,
    )).limit(1);
  return Boolean(active);
}

export function setupLiveEventsWebSocketServer(
  server: HttpServer,
  db: Db,
  opts: {
    deploymentMode: DeploymentMode;
    subscribeInvalidation?: (companyId: string, resync: () => void) => () => void;
    resolveSessionFromHeaders?: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
    /**
     * Resolves a Cloud-proxied browser's identity from the trusted
     * x-paperclip-cloud-* headers on the upgrade request. Wired by managed
     * deployments; self-hosted instances leave it unset.
     */
    resolveCloudActor?: (req: IncomingMessage) => Promise<CloudUpgradeActor | null>;
  },
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const redactRunEvent = createLiveRunEventRedactor(db);
  const readActivityIdentity = createActivityToastIdentity(db);
  const cleanupByClient = new Map<WsSocket, () => void>();
  const aliveByClient = new Map<WsSocket, boolean>();

  const pingInterval = setInterval(() => {
    for (const socket of wss.clients) {
      if (!aliveByClient.get(socket)) {
        socket.terminate();
        continue;
      }
      aliveByClient.set(socket, false);
      socket.ping();
    }
  }, 30000);

  wss.on("connection", (socket: WsSocket, req: IncomingMessage) => {
    const context = (req as IncomingMessageWithContext).paperclipUpgradeContext;
    if (!context) {
      socket.close(1008, "missing context");
      return;
    }

    const access = authorizationService(db);
    async function visibleEvent(event: LiveEvent, reads: LiveDeliveryReads, manualActivity = false): Promise<LiveEvent | null> {
      if (event.companyId !== context!.companyId) return null;
      if (manualActivity && (!context!.actorId || context!.actor.type !== context!.actorType
        || !context!.actor.source || context!.actor.source === "none"
        || typeof event.payload.entityType !== "string" || typeof event.payload.entityId !== "string" || !event.payload.entityId.trim()
        || typeof event.payload.action !== "string" || !event.payload.action.trim())) return null;
      if (event.payload.entityType === "case" && (typeof event.payload.entityId !== "string"
        || !(await canActorReadCase(db, context!.actor, { id: event.payload.entityId, companyId: event.companyId })))) return null;
      if (event.type === "activity.logged" && String(event.payload.action ?? "").startsWith("recent_tasks.")) {
        if (manualActivity) return null;
        // Recents receipts are personal: only the owner's connections receive
        // them, with no details, so the owner's other clients refetch the list.
        const details = event.payload.details && typeof event.payload.details === "object" && !Array.isArray(event.payload.details)
          ? event.payload.details as Record<string, unknown> : {};
        const viewerId = context!.actor.type === "board" ? context!.actor.userId : null;
        if (!viewerId || details.userId !== viewerId) return null;
        return { ...event, payload: {
          action: event.payload.action, entityType: event.payload.entityType, entityId: event.payload.entityId,
        } };
      }
      if (!manualActivity && context!.actor.source === "local_implicit") {
        if (event.type === "activity.logged" && event.payload.entityType === "issue") {
          const identity = await readActivityIdentity(event);
          const details = event.payload.details && typeof event.payload.details === "object" && !Array.isArray(event.payload.details)
            ? event.payload.details as Record<string, unknown> : {};
          return { ...event, payload: { ...event.payload,
            ...(event.payload.action === "issue.comment_added" ? { details: { ...details,
              changes: undefined,
              issueTitle: "issueTitle" in identity ? identity.issueTitle : undefined,
              bodySnippet: "notificationDetails" in identity ? identity.notificationDetails?.bodySnippet : undefined } } : {}),
            taskIdentityChanged: issueActivityChangesTaskIdentity(event.payload.action, event.payload.details),
            ...identity,
            ...await recentSubtaskParents(db, context!.actor, event.companyId, event.payload, reads) } };
        }
        if (event.type === "heartbeat.run.status" || event.type === "heartbeat.run.queued") {
          return { ...event, payload: { ...event.payload,
            ...await recentSubtaskParents(db, context!.actor, event.companyId, event.payload, reads) } };
        }
        return event;
      }
      const principalActive = context!.actor.source === "local_implicit" || await sharedDeliveryRead(reads, "principal", async () => {
        if (context!.apiKeyId) {
          const active = await db.select({ id: agentApiKeys.id }).from(agentApiKeys)
            .where(and(eq(agentApiKeys.id, context!.apiKeyId), isNull(agentApiKeys.revokedAt))).limit(1);
          return active.length > 0;
        }
        if (manualActivity && context!.actor.source === "session") {
          const { userId, sessionId, companyIds } = context!.actor;
          if (!sessionId || !userId || userId !== context!.actorId || !companyIds?.includes(event.companyId)) return false;
          const [active] = await db.select({ id: authSessions.id }).from(authSessions)
            .innerJoin(companyMemberships, eq(companyMemberships.principalId, authSessions.userId))
            .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId),
              sql`${authSessions.expiresAt} > clock_timestamp()`, eq(companyMemberships.companyId, event.companyId),
              eq(companyMemberships.principalType, "user"), eq(companyMemberships.status, "active"))).limit(1);
          return !!active;
        }
        const membership = await db.select({ id: companyMemberships.id }).from(companyMemberships)
          .where(and(eq(companyMemberships.companyId, context!.companyId), eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, context!.actorId), eq(companyMemberships.status, "active"))).limit(1);
        const admin = context!.actor.source !== "cloud_tenant" && await db.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
          .where(and(eq(instanceUserRoles.userId, context!.actorId), eq(instanceUserRoles.role, "instance_admin"))).limit(1).then(rows => rows.length > 0);
        return membership.length > 0 || admin;
      });
      if (!principalActive) return null;
      const payload = event.payload;
      const details = payload.details && typeof payload.details === "object" && !Array.isArray(payload.details)
        ? payload.details as Record<string, unknown> : {};
      if (manualActivity && details.sourceIssueId != null && (typeof details.sourceIssueId !== "string"
        || !details.sourceIssueId.trim() || details.sourceIssueId !== payload.issueId)) return null;
      const issueId = typeof payload.issueId === "string" ? payload.issueId
        : payload.entityType === "issue" && typeof payload.entityId === "string" ? payload.entityId : null;
      const runId = typeof payload.runId === "string" ? payload.runId
        : payload.entityType === "heartbeat_run" && typeof payload.entityId === "string" ? payload.entityId : null;
      if (event.type === "heartbeat.run.event" || event.type === "heartbeat.run.log" || event.type === "heartbeat.run.tool_progress") {
        const allowed = await sharedDeliveryRead(reads, "transcript-scope", async () => (await access.decide({
          actor: context!.actor, action: "company_scope:read",
          resource: { type: "company", companyId: event.companyId } })).allowed);
        if (!allowed) return null;
      }
      const readBindings: Parameters<typeof getHeartbeatRunReadDecisions>[3][number][] = [];
      let navigationTask: { id: string; parentId: string | null } | undefined;
      if (issueId) {
        readBindings.push({ companyId: event.companyId, scopeKind: "issue", issueId });
      }
      if (runId) {
        const run = await sharedDeliveryRead(reads, `run:${runId}`, async () => (await db.select({
          companyId: heartbeatRuns.companyId,
          scopeKind: heartbeatRuns.scopeKind,
          issueId: heartbeatRuns.issueId,
          // Reuse this narrow binding for navigation hints after authorization.
          parentId: issues.parentId,
        }).from(heartbeatRuns).leftJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, heartbeatRuns.companyId)))
          .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, event.companyId))))[0]);
        if (!run) return null;
        readBindings.push(run);
        if (run.issueId) navigationTask = { id: run.issueId, parentId: run.parentId };
      }
      if (!(await sharedDeliveryRead(reads, `read:${issueId ?? ""}:${runId ?? ""}`, async () =>
        (await getHeartbeatRunReadDecisions(db, access, context!.actor, readBindings)).every(Boolean)))) return null;
      if (manualActivity && payload.entityType === "folder" && !await readableFolderEvent(db, context!.actor, event)) return null;
      const child = manualActivity && skillChildren.has(String(payload.entityType));
      if ((child || payload.entityType === "company_skill" || payload.entityType === "company_skill_source")
        && typeof payload.entityId === "string") {
        try {
          const skills = skillAccessService(db, context!.actor);
          if (payload.entityType === "company_skill_source") await skills.assertSource(event.companyId, payload.entityId);
          else {
            if (manualActivity && payload.action === "folder.item_moved" && details.folderId != null) return null;
            const skillId = child ? details.skillId : payload.entityId;
            if (typeof skillId !== "string" || !skillId.trim()) return null;
            await skills.assertSkill(event.companyId, skillId);
          }
        } catch { return null; }
      }
      if (payload.entityType === "project" && typeof payload.entityId === "string") {
        const [project] = await db.select({ id: projects.id }).from(projects)
          .where(and(eq(projects.id, payload.entityId), eq(projects.companyId, event.companyId))).limit(1);
        if (!project || !(await access.decide({ actor: context!.actor, action: "project:read",
          resource: { type: "project", companyId: event.companyId, projectId: project.id } })).allowed) return null;
      }
      if (event.type.startsWith("heartbeat.run.")) {
        if (!runId) return null;
        return event.type === "heartbeat.run.status" || event.type === "heartbeat.run.queued"
          ? { ...event, payload: { ...event.payload, ...await recentSubtaskParents(db, context!.actor, event.companyId, payload, reads, navigationTask) } }
          : event;
      }
      if (event.type === "agent.session.goal.changed") return issueId ? event : null;
      if (event.type === "activity.logged") return { ...event, payload: {
        action: payload.action, entityType: payload.entityType, entityId: payload.entityId,
        // A handoff can attach the first case to a task. Its already-authorized
        // task identity lets an empty cases panel refresh without exposing content.
        ...(payload.entityType === "case" && String(payload.action).startsWith("case.handoff_") && issueId ? { issueId } : {}),
        // A closed boolean derived from details, so task pickers can tell a
        // created, deleted, hidden or renamed task from routine progress.
        ...(payload.entityType === "issue"
          ? { taskIdentityChanged: issueActivityChangesTaskIdentity(payload.action, payload.details) }
          : {}),
        ...(issueId ? await readActivityIdentity(event) : {}),
        ...await recentSubtaskParents(db, context!.actor, event.companyId, payload, reads),
      } };
      if (event.type === "agent.status") return { ...event, payload: { agentId: payload.agentId, status: payload.status } };
      if (event.type === "agent.runtime_state.updated") return { ...event, payload: { agentId: payload.agentId } };
      if (event.type === "external_object.updated") return { ...event, payload: { externalObjectId: payload.externalObjectId } };
      // Only the id: reading the checklist itself goes through the board-only API.
      if (event.type === "agent_setup_progress.updated") return { ...event, payload: { progressId: payload.progressId } };
      // Safe, content-free gate status notification (no private issue titles/ids);
      // the browser refetches `/api/companies/:companyId/cloud-inference/status`.
      if (event.type === "cloud_trial.status.updated") {
        return {
          ...event,
          payload: {
            ...(typeof payload.status === "string" ? { status: payload.status } : {}),
            ...(payload.gateReason === null || typeof payload.gateReason === "string"
              ? { gateReason: payload.gateReason }
              : {}),
            ...(typeof payload.llmBlocked === "boolean" ? { llmBlocked: payload.llmBlocked } : {}),
            ...(typeof payload.heldIssueCount === "number" ? { heldIssueCount: payload.heldIssueCount } : {}),
            ...(typeof payload.migratedCount === "number" ? { migratedCount: payload.migratedCount } : {}),
          },
        };
      }
      if (event.type.startsWith("plugin.")) return event;
      return null;
    }
    // Keep authorization callbacks off the wire. The existing bounded queue
    // retains only an empty envelope until this connection reaches its turn.
    const pendingUpdates = new WeakMap<LiveEvent, ResolveBoardUpdate>();
    let sessionEventId = 0;
    const delivery = createLiveEventDelivery({ socket, authorize: async (event, reads) => {
      const resolve = pendingUpdates.get(event);
      if (resolve) {
        try {
          const payload = await resolve(db);
          // A per-socket sequence avoids gaps in public IDs and in other
          // readers' streams. Never reuse a previous delivery's access checks.
          if (!payload) return null;
          event.id = --sessionEventId;
          event.payload = payload;
          return event;
        } catch {
          // A denial or failed lookup must not log private query parameters,
          // trigger a company resync or discard unrelated queued events.
          return null;
        }
      }
      if (event.type === "activity.logged" && isManualOnly() && protectedActivity.has(String(event.payload.entityType))) {
        // Never inherit the publisher's authorization cache or another event's
        // principal check. A failed private lookup must not trigger a resync.
        try { return await withFreshAuthorizationReads(() => visibleEvent(event, new Map(), true)); }
        catch { return null; }
      }
      const visible = await visibleEvent(event, reads);
      if (!visible || visible.type !== "heartbeat.run.event") return visible;
      const payload = visible.payload.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("prpEvent" in payload)) return visible;
      return redactRunEvent(visible, reads);
    },
      beforeSend: isManualOnly() ? () => mayDeliver(db, context) : undefined,
      decorate: async visible => {
        if (pendingUpdates.has(visible)) return visible;
        let toastEligible = false;
        try {
          toastEligible = await taskToastEligible(db, visible,
            context.actor.type === "board" ? context.actor.userId ?? null : null);
        } catch (err) { logger.warn({ err, companyId: context.companyId }, "task toast eligibility failed"); }
        return { ...visible, toastEligible };
      },
      onError: err => logger.warn({ err, companyId: context.companyId }, "live event authorization failed"),
    });
    const unsubscribe = subscribeCompanyLiveEvents(context.companyId, event => delivery.enqueue(event));
    const unsubscribeBoard = subscribeBoardSessionUpdates(context.companyId, context.actor, resolve => {
      const { needsResync, retainedItems, retainedBytes } = delivery.metrics();
      // Leave at least half the queue for ordinary events. A private refresh
      // must not force a backlog resync before the viewer is authorized.
      if (socket.readyState !== WebSocket.OPEN || needsResync || retainedItems >= LIVE_DELIVERY_MAX_ITEMS / 2 ||
        retainedBytes + (socket.bufferedAmount ?? 0) >= LIVE_DELIVERY_MAX_BYTES / 2) return;
      const event: LiveEvent = {
        id: 0, companyId: context.companyId, type: "activity.logged", createdAt: new Date().toISOString(), payload: {},
      };
      pendingUpdates.set(event, resolve);
      delivery.enqueue(event);
    });
    const unsubscribeInvalidation = opts.subscribeInvalidation?.(context.companyId, delivery.requestResync);
    socket.on("message", (data, isBinary) => {
      if (isBinary) { socket.close(1003, "text messages required"); return; }
      delivery.receive(data.toString());
    });
    cleanupByClient.set(socket, () => {
      unsubscribeBoard?.();
      unsubscribe();
      unsubscribeInvalidation?.();
      delivery.dispose();
    });
    aliveByClient.set(socket, true);

    socket.on("pong", () => {
      aliveByClient.set(socket, true);
    });

    socket.on("close", () => {
      const cleanup = cleanupByClient.get(socket);
      if (cleanup) cleanup();
      cleanupByClient.delete(socket);
      aliveByClient.delete(socket);
    });

    socket.on("error", (err: Error) => {
      logger.warn({ err, companyId: context.companyId }, "live websocket client error");
    });
  });

  wss.on("close", () => {
    clearInterval(pingInterval);
  });

  server.on("upgrade", (req, socket, head) => {
    if ((req as IncomingMessageWithContext).paperclipWebSocketHandled) {
      return;
    }

    const onRawSocketError = (err: Error) => {
      logger.warn({ err, path: req.url }, "live websocket upgrade socket error");
    };
    const cleanupRawSocketListeners = () => {
      socket.off("error", onRawSocketError);
      socket.off("close", cleanupRawSocketListeners);
    };

    socket.on("error", onRawSocketError);
    socket.once("close", cleanupRawSocketListeners);

    if (!req.url) {
      rejectUpgrade(socket, "400 Bad Request", "missing url");
      return;
    }

    const url = new URL(req.url, "http://localhost");
    const companyId = parseCompanyId(url.pathname);
    if (!companyId) {
      closeUpgradeSocket(socket);
      return;
    }

    // Upgrade admission precedes this async authentication. An idle hold or
    // socket close must not make its accepted database writes disappear.
    void trackIdleWork(authorizeUpgrade(db, req, companyId, url, {
      deploymentMode: opts.deploymentMode,
      resolveSessionFromHeaders: opts.resolveSessionFromHeaders,
      resolveCloudActor: opts.resolveCloudActor,
    })
      .then((context) => {
        if (!context) {
          rejectUpgrade(socket, "403 Forbidden", "forbidden");
          return;
        }

        if (!isWritableUpgradeSocket(socket)) {
          cleanupRawSocketListeners();
          return;
        }

        const reqWithContext = req as IncomingMessageWithContext;
        reqWithContext.paperclipUpgradeContext = context;

        cleanupRawSocketListeners();
        wss.handleUpgrade(req, socket, head, (ws: WsSocket) => {
          wss.emit("connection", ws, reqWithContext);
        });
      })
      .catch((err) => {
        logger.error({ err, path: req.url }, "failed websocket upgrade authorization");
        rejectUpgrade(socket, "500 Internal Server Error", "upgrade failed");
      }));
  });

  return wss;
}
