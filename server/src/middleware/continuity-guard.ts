import type { Request, RequestHandler } from "express";
import { sql, type SQLWrapper } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { Company, DeploymentMode } from "@paperclipai/shared";
import { forbidden, HttpError, notFound } from "../errors.js";
import { isManualOnly } from "../services/agent-invokability.js";
import { withQuoteSession } from "../services/quote-session.js";

// Only the approved termination record closes a company. Archive, pause,
// wallet balance and the availability of integrations are independent.
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const unavailable = () => new HttpError(503, "暂时无法核对企业访问权限");

// PostgreSQL accepts compact, braced and alternatively hyphenated UUIDs.
// Normalize only for the restriction. Route validators still see the input.
function tenantId(value: unknown) {
  if (typeof value !== "string") return;
  const raw = value.trim().toLowerCase();
  if (uuid.test(raw)) return raw;
  const hex = raw.replace(/^\{(.*)\}$/, "$1").replaceAll("-", "");
  if (/^[\da-f]{32}$/.test(hex)) {
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  }
}

/** One indexed check per distinct tenant in one round trip. No cross-request cache. */
export async function closedCompanies(db: Pick<Db, "execute">, ids: readonly string[]) {
  const closed = new Set<string>();
  if (!isManualOnly() || !ids.length) return closed;
  const pending = new Set(ids.map(id => id.toLowerCase()));
  if ([...pending].some(id => !uuid.test(id))) throw forbidden();
  const rows = await db.execute<{ id: string; closed: boolean }>(sql`
    select id, continuity.is_closed(id::uuid) as closed
    from jsonb_array_elements_text(${JSON.stringify([...pending])}::jsonb) as candidate(id)
  `).catch(() => { throw unavailable(); });
  for (const row of rows) {
    if (!pending.delete(row.id) || typeof row.closed !== "boolean") throw unavailable();
    if (row.closed) closed.add(row.id);
  }
  if (pending.size) throw unavailable();
  return closed;
}

export async function companyIsOpen(db: Pick<Db, "execute">, companyId: string) {
  return !(await closedCompanies(db, [companyId])).size;
}

export function openCompanyCondition(companyId: SQLWrapper) {
  // NULL denotes instance records, including the first administrator claim.
  return isManualOnly() ? sql`(${companyId} is null or continuity.is_closed(${companyId}) is false)` : undefined;
}

function personalSession(req: Request, companyId: string) {
  const a = req.actor;
  if (a.type !== "board" || a.source !== "session" || !a.sessionId || !a.userId || a.userId === "local-board"
      || a.agentId || a.keyId || a.runId || a.identityContextId || a.authorizingUserId || a.onBehalfOfUserId
      || a.onBehalfOfMemberships || a.keyScope || a.keyCompanyId || a.keyScopes || a.keyLockedProfile
      || !a.companyIds?.includes(companyId)
      || !a.memberships?.some(m => m.companyId === companyId && m.status === "active")) return null;
  return { companyId, userId: a.userId, sessionId: a.sessionId };
}

// Each of these handlers runs withCoordination(..., false), including the
// original session, membership and expiry checks. Never infer safety from a
// verb alone: e.g. GET quotes/:id/export writes a private download receipt.
function personalRead(method: string, suffix: string) {
  if (method === "POST") {
    return /^(?:continuity\/(?:catalog|snapshot)|execution\/receipt|knowledge\/(?:preview|receipt))$/.test(suffix);
  }
  return method === "GET" && /^(?:continuity|coordination(?:\/notes|\/cards\/[\da-f-]{36})?|execution(?:\/cards\/[\da-f-]{36})?|industry(?:\/quotes\/[\da-f-]{36})?|knowledge\/quotes\/[\da-f-]{36})$/.test(suffix);
}

// A route may discover its company only after loading a resource. Keep a
// request-local copy of the restriction for both synchronous authz helpers.
const scopes = new WeakMap<Request, { closed: Set<string>; read?: string }>();

export function continuityAllows(req: Request, companyId: string) {
  const scope = scopes.get(req);
  if (!scope) return true;
  return scope.read ? scope.read === companyId : !scope.closed.has(tenantId(companyId) ?? companyId);
}

export function personalReadPost(req: Request, companyId: string) {
  return req.method === "POST" && scopes.get(req)?.read === companyId;
}

export function continuityGuard(db: Db, deploymentMode: DeploymentMode): RequestHandler {
  return async (req, res, next) => {
    if (!isManualOnly() || !/^\/api\//i.test(req.path) || req.actor.type === "none") return next();
    const actor = req.actor;
    // Keep login, logout and the zero-company claim independent of continuity.
    // Bootstrap and navigation filter their multi-company projections at source.
    if (/^\/api\/(?:auth\/|bootstrap\/claim\/?$|board-claim\/|health\/?$)/i.test(req.path)) return next();
    if (/^\/api\/companies\/?$/i.test(req.path) && req.method === "GET" && req.query.scope === "accessible"
      && deploymentMode === "authenticated" && actor.source === "session") return next();
    const route = /^\/api\/companies\/([^/]+)(?:\/(.*?))?\/?$/i.exec(req.path);
    let segment = "";
    try { if (route) segment = decodeURIComponent(route[1]!); }
    catch { throw notFound(); }
    const target = tenantId(segment);
    const suffix = route?.[2]?.toLowerCase() ?? "";
    const ids = [...(actor.companyIds ?? [])];
    const indirect = [req.query.companyId, req.query.company, req.body?.companyId, req.body?.requestedCompanyId,
      req.body?.target?.companyId].map(tenantId).filter((id): id is string => !!id);
    ids.push(...indirect);
    if (target) ids.push(target);
    if (actor.companyId) ids.push(actor.companyId);
    if (actor.keyCompanyId) ids.push(actor.keyCompanyId);
    const closed = await closedCompanies(db, ids);
    if ((actor.companyId && closed.has(actor.companyId)) || (actor.keyCompanyId && closed.has(actor.keyCompanyId))
      || indirect.some(id => closed.has(id))) {
      throw forbidden();
    }

    const read = target && (closed.has(target) || suffix.startsWith("continuity/"))
      && deploymentMode === "authenticated" && personalRead(req.method, suffix)
      && personalSession(req, target) ? target : undefined;
    if (target && closed.has(target) && !read) {
      res.set("Cache-Control", "private, no-store");
      throw notFound();
    }
    if (closed.size || read) scopes.set(req, { closed, read });
    if (closed.size) {
      const keep = (id: string) => !closed.has(id) || id === read;
      actor.companyIds = actor.companyIds?.filter(keep);
      actor.memberships = actor.memberships?.filter(m => keep(m.companyId));
    }
    next();
  };
}

/** Navigation is the only aggregate that needs a closed tenant. Recheck
 * under its own session before returning just the fields needed to route.
 * The ordinary directory, stats and API keys get no closed-company rows. */
export async function navigationCompanies(db: Db, req: Request, companies: Company[]) {
  const closed = await closedCompanies(db, companies.map(c => c.id));
  if (!closed.size) return companies;
  const visible: Array<Pick<Company, "id" | "name" | "status" | "issuePrefix" | "continuityReadOnlyUntil">> = [];
  const deadlines = new Map<string, number>();
  for (const company of companies) {
    if (!closed.has(company.id)) {
      visible.push(company);
      continue;
    }
    const actor = personalSession(req, company.id);
    if (!actor) continue;
    const deadline = await withQuoteSession(db, () => { throw forbidden(); }, actor,
      async (_tx, _pricing, until) => until, true).catch(() => null);
    if (deadline) {
      const { id, name, status, issuePrefix } = company;
      deadlines.set(id, deadline.getTime());
      visible.push({ id, name, status, issuePrefix, continuityReadOnlyUntil: deadline.toISOString() });
    }
  }
  // An earlier tenant can expire while waiting on the next session check.
  if (closed.size < 2 || !deadlines.size) return visible;
  const [clock] = await db.execute<{ ms: string }>(sql`select extract(epoch from clock_timestamp()) * 1000 as ms`);
  return visible.filter(c => !closed.has(c.id) || (deadlines.get(c.id) ?? 0) > Number(clock?.ms ?? Infinity));
}
