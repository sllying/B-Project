import { randomBytes } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import {
  authUsers, budgetPolicies, companies, companyMemberships, executionOperations, instanceUserRoles, type Db,
} from "@paperclipai/db";
import { receiptFingerprint } from "../receipt-fingerprint.js";
import { parseOperatorLine, previewOperation, type OperatorInput } from "./operator-input.js";
import { provision } from "./provision.js";

type RecordInput = ReturnType<typeof parseOperatorLine>;
type Result = "committed" | "missing" | "replayed";

// Identity is the original PG login, never a caller-provided capability, a
// SET ROLE target or a user GUC. Migration credentials stay out of the app.
async function enter(tx: Db, companyId: string) {
  await tx.execute(sql`set local search_path = pg_catalog, public, pg_temp`);
  await tx.execute(sql`set local lock_timeout = '5s'`);
  const [session] = await tx.execute<{ authorized: boolean }>(sql`
    select session_user = current_user and session_user = 'bproject_migrator'
      and current_database() = 'bproject' and current_setting('session_replication_role') = 'origin'
      and current_setting('row_security') = 'on' and r.rolcanlogin
      and not (r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb or r.rolreplication)
      and t.relowner = r.oid and t.relrowsecurity and t.relforcerowsecurity
      and not exists (
        select 1 from pg_roles a where a.rolname in ('bproject_app','bproject_pricing')
          and (has_table_privilege(a.oid, t.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')
            or has_any_column_privilege(a.oid, t.oid, 'INSERT,UPDATE'))
      ) as authorized
    from pg_roles r join pg_class t on t.oid = 'metering.operations'::regclass
    where r.rolname = session_user
  `);
  if (session?.authorized !== true) throw new Error("session");
  await tx.execute(sql`select set_config('bproject.company_id', ${companyId}, true)`);
  // Check mode waits for any uncertain in-flight commit on this company.
  // READ COMMITTED takes a fresh snapshot in the following statement.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('metering.operator:' || ${companyId}, 0))`);
}

async function authority(tx: Db, c: OperatorInput, readOnly: boolean) {
  // Same company fence and budget row order as native accounting. The
  // separate check path must never request row locks or touch balances.
  const [company] = await tx.execute<{ status: string }>(sql`
    select status from ${companies} where id = ${c.companyId}::uuid
    ${readOnly ? sql.empty() : sql`for no key update`}
  `);
  if (!company) throw new Error("company");
  if (!readOnly) {
    await tx.select({ id: budgetPolicies.id }).from(budgetPolicies)
      .where(eq(budgetPolicies.companyId, c.companyId)).orderBy(budgetPolicies.id).for("update");
  }
  const [row] = await tx.execute<{ role: string; generation: string; current: boolean }>(sql`
    select r.id as role, m.quote_access_generation as generation,
      greatest(m.created_at, m.updated_at, r.created_at, r.updated_at, issuer.created_at, principal.created_at)
        <= ${c.issuedAt}::timestamptz as current
    from ${instanceUserRoles} r join ${authUsers} issuer on issuer.id = r.user_id
    join ${companyMemberships} m on m.company_id = ${c.companyId}::uuid
      and m.principal_type = 'user' and m.status = 'active' and m.membership_role = 'owner'
    join ${authUsers} principal on principal.id = m.principal_id
    where r.role = 'instance_admin' and r.user_id = ${c.issuerUserId} and m.principal_id = ${c.ownerUserId}
      and issuer.id <> principal.id and issuer.id <> 'local-board' and principal.id <> 'local-board'
      and not exists (select 1 from ${companyMemberships} x where x.company_id = m.company_id
        and x.principal_type = 'user' and x.principal_id = issuer.id and x.status = 'active')
    ${readOnly ? sql.empty() : sql`for share of r, issuer, m, principal`}
  `);
  if (!row?.current) throw new Error("authority");
  return { status: company.status, identity: receiptFingerprint([row.role, row.generation]) };
}

async function recorded(tx: Db, { input: c, payloadHash }: RecordInput) {
  const op = executionOperations;
  const [prior, duplicate] = await tx.select({ hash: op.payloadHash, kind: op.kind, evidence: op.evidenceHash })
    .from(op).where(and(eq(op.companyId, c.companyId), or(eq(op.id, c.operationId),
      eq(op.evidenceHash, c.evidenceHash), sql`${op.details} ->> 'ownerApprovalHash' = ${c.ownerApprovalHash}`))).limit(2);
  if (!prior) return false;
  if (duplicate || prior.hash !== payloadHash || prior.evidence !== c.evidenceHash || prior.kind !== c.kind) {
    throw new Error("conflict");
  }
  return true;
}

async function checkWindow(tx: Db, c: OperatorInput) {
  const deadline = c.kind === "subscribe" ? c.subscription.expiresAt : c.kind === "rate" ? c.rate.expiresAt
    : c.kind === "grant" ? c.grant.expiresAt : c.expiresAt;
  const [row] = await tx.execute<{ valid: boolean }>(sql`
    select ${c.issuedAt}::timestamptz <= clock_timestamp()
      and clock_timestamp() < least(${c.expiresAt}::timestamptz, ${deadline}::timestamptz) as valid
  `);
  if (row?.valid !== true) throw new Error("expired");
}

async function append(tx: Db, record: RecordInput, line: string) {
  const { input, payloadHash, approvedHash } = record;
  const { companyId, operationId, issuerUserId, ownerUserId, kind, evidenceHash, ...details } = input;
  const [proof] = await tx.execute<{ valid: boolean }>(sql`
    select encode(sha256(convert_to(${line}::text, 'UTF8')), 'hex') = ${approvedHash}
      and current_setting('bproject.company_id', true) = ${companyId} as valid
  `);
  if (proof?.valid !== true) throw new Error("proof");
  const [row] = await tx.insert(executionOperations).values({
    id: operationId, companyId, issuerUserId, ownerUserId, kind, evidenceHash, payloadHash,
    details: { ...details, approvedHash },
  }).returning({ id: executionOperations.id });
  if (!row) throw new Error("audit");
}

class PreviewRollback extends Error {
  constructor(readonly digest: string, readonly summary: string) { super("preview"); }
}

async function attempt(db: Db, line: string, record: RecordInput, confirmed?: PreviewRollback): Promise<Result> {
  const { input: c } = record;
  return db.transaction<Result>(async transaction => {
    const tx = transaction as unknown as Db;
    await enter(tx, c.companyId);
    const actor = await authority(tx, c, false);
    if (await recorded(tx, record)) return "replayed";
    if (actor.status !== "active" && (c.kind === "grant" || (c.kind === "rate" && c.rate.enabled)
      || (c.kind === "subscribe" && c.subscription.enabled))) throw new Error("company");
    await checkWindow(tx, c);
    await append(tx, record, line);
    const effect = await provision(tx, c);
    // Exercise deferred invariants on the rollback pass too. No interactive
    // input, external call or post-commit publication while locks are held.
    await tx.execute(sql`set constraints all immediate`);
    const digest = receiptFingerprint({ payload: record.payloadHash, actor, effect });
    if (!confirmed) throw new PreviewRollback(digest, JSON.stringify({ ...previewOperation(c), effect }));
    if (digest !== confirmed.digest) throw new Error("changed");
    await checkWindow(tx, c);
    return "committed";
  }, { isolationLevel: "read committed" });
}

// Only the private terminal imports this entry. On a lost response check the
// original record. Never retry a write, switch keys or infer non-execution.
export async function operate(
  db: Db, line: string, confirm?: (summary: string, challenge: string) => Promise<string>,
): Promise<Result> {
  const record = parseOperatorLine(line);
  if (!confirm) {
    return db.transaction<Result>(async transaction => {
      const tx = transaction as unknown as Db;
      await enter(tx, record.input.companyId);
      await authority(tx, record.input, true);
      return (await recorded(tx, record)) ? "replayed" : "missing";
    }, { isolationLevel: "read committed", accessMode: "read only" });
  }
  try {
    return await attempt(db, line, record);
  } catch (error) {
    if (!(error instanceof PreviewRollback)) throw error;
    const challenge = randomBytes(8).toString("hex");
    const answer = await confirm(error.summary, challenge);
    if (answer !== `APPLY ${challenge} ${record.approvedHash}`) throw new Error("confirmation");
    return attempt(db, line, record, error);
  }
}
