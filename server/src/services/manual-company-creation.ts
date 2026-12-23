import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { activityLog, authSessions, companies, instanceUserRoles, type Db } from "@paperclipai/db";
import type { CreateCompany } from "@paperclipai/shared";
import { conflict, forbidden, HttpError, unauthorized } from "../errors.js";
import { companyIsOpen } from "../middleware/continuity-guard.js";
import { accessService } from "./access.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import type { companyService } from "./companies.js";
import { assertOwnerGrant } from "./owner-authorization.js";
import { isPuqiWorkspace, type PuqiDeployment } from "./puqi-workspace.js";
import { manualSessionProjection } from "./session-projection.js";

type Session = { userId: string; sessionId: string };
type CreationAuthority =
  | { kind: "instance_admin"; key?: string; login?: string }
  | { kind: "puqi"; key: string; login: string };
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// As in routineScopedRunId, use UUIDv5 for identity only. Native company
// routes (including quotes) expect a UUID version in the range 1–5.
const namespace = Buffer.from("a1c07e5fc1c9478181e1c751b0c56c89", "hex");
function creationId(...parts: string[]) {
  const bytes = createHash("sha1").update(namespace).update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function assertLiveSession(tx: Tx, { userId, sessionId }: Session) {
  const [login] = await tx.select({ id: authSessions.userId }).from(authSessions).where(and(
    eq(authSessions.id, sessionId), eq(authSessions.userId, userId),
    sql`${authSessions.expiresAt} > clock_timestamp()`,
  )).for("share");
  if (!login) throw unauthorized();
}

async function lockCreation(tx: Tx, id: string) {
  // Serialize even the first use. Take the company lock before the authority
  // rows, then check 0529 on a fresh snapshot after any wait for closure.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
  const [existing] = await tx.select({ id: companies.id }).from(companies)
    .where(eq(companies.id, id)).for("key share");
  if (existing && !await companyIsOpen(tx, id)) throw forbidden();
  return existing;
}

export async function createManualCompany(
  db: Db, companyServiceFor: typeof companyService, session: Session, body: CreateCompany, authority: CreationAuthority,
  deployment?: Partial<PuqiDeployment>,
) {
  const { userId, sessionId } = session;
  const { key, login } = authority;
  if (key && login !== manualSessionProjection(userId, sessionId)) {
    throw new HttpError(412, "Company creation requires the original login");
  }
  // The key stays spent across logins and renames. Only the original login
  // and exact input can corroborate the independent company.created receipt.
  const id = key ? creationId("company", userId, key) : undefined;
  const receipt = key ? { id: creationId("company.created", userId, key, sessionId, body.name) } : undefined;
  try {
    const result = await db.transaction(async tx => {
      const existing = id ? await lockCreation(tx, id) : undefined;
      await assertLiveSession(tx, session);
      if (authority.kind !== "puqi" || !key || !isPuqiWorkspace(deployment)) {
        const [admin] = await tx.select({ id: instanceUserRoles.id }).from(instanceUserRoles).where(and(
          eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin"),
        )).for("share");
        if (!admin) throw forbidden("Instance admin required");
      }

      const database = tx as unknown as Db;
      const writer = companyServiceFor(database);
      if (existing && receipt) {
        await assertOwnerGrant(tx, existing.id, session, "manage");
        const [audit] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.companyId, existing.id), eq(activityLog.id, receipt.id),
          eq(activityLog.actorType, "user"), eq(activityLog.actorId, userId),
          eq(activityLog.action, "company.created"), eq(activityLog.entityType, "company"),
          eq(activityLog.entityId, existing.id),
        )).for("share");
        if (!audit) throw conflict("Company creation receipt could not be verified");
        const company = await writer.getById(existing.id);
        if (!company) throw forbidden();
        await assertLiveSession(tx, session);
        return { company, publication: null };
      }

      const company = await writer.create(id
        ? { id, name: body.name, defaultResponsibleUserId: userId }
        : { ...body, defaultResponsibleUserId: body.defaultResponsibleUserId ?? userId });
      // ensureMembership uses a native savepoint on this same connection.
      const access = accessService(database);
      await access.ensureMembership(company.id, "user", userId, "owner", "active");
      await access.ensureRoleDefaultGrants(company.id, userId, "owner", userId);
      await assertOwnerGrant(tx, company.id, session, "manage");
      const { activity, publication } = await persistActivity(database, {
        companyId: company.id, actorType: "user", actorId: userId, action: "company.created",
        entityType: "company", entityId: company.id, details: { name: company.name },
      }, receipt);
      if (!activity) throw new Error("Missing company activity");
      await assertLiveSession(tx, session);
      return { company, publication };
    }, { isolationLevel: "read committed" });
    if (result.publication) publishActivity(result.publication);
    return { company: result.company, replayed: !result.publication };
  } catch (error) {
    if (error instanceof HttpError && error.status >= 400 && error.status < 500) throw error;
    // Neither driver parameters nor the original error may reach HTTP
    // diagnostics. The connection can fail after COMMIT. Never auto-replay.
    throw new HttpError(503, "暂时无法确认企业创建结果，请先核对企业列表");
  }
}
