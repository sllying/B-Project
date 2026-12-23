import { randomBytes } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { receiptFingerprint } from "../receipt-fingerprint.js";
import { parseOperatorLine, previewOperation, type OperatorInput, type OperatorRecord } from "./operator-input.js";
import { checkWindow, retire, type Authority } from "./retire.js";

type Result = "committed" | "missing" | "replayed";
type Terminal = {
  assertLive: () => void;
  confirm?: (summary: string, challenge: string) => Promise<string>;
};

// P3 private operator protocol. Use the actual migration login, no SET ROLE,
// no inherited board identity and no app/pricing connections left after drain.
async function enter(tx: Db, companyId: string) {
  await tx.execute(sql`set local search_path = pg_catalog, public, pg_temp`);
  await tx.execute(sql`set local lock_timeout = '5s'`);
  const [session] = await tx.execute<{ authorized: boolean }>(sql`
    select session_user = current_user and session_user = 'bproject_migrator'
      and current_database() = 'bproject' and current_setting('session_replication_role') = 'origin'
      and current_setting('row_security') = 'on' and current_setting('transaction_isolation') = 'read committed'
      and nullif(current_setting('bproject.user_id', true), '') is null
      and nullif(current_setting('bproject.session_id', true), '') is null
      and nullif(current_setting('bproject.company_id', true), '') is null
      and r.rolcanlogin and not (r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb or r.rolreplication)
      and not exists (select from pg_stat_activity where datname = current_database()
        and usename in ('bproject_app','bproject_pricing'))
      and not exists (select from pg_prepared_xacts where database = current_database())
      and (select count(*) = 4 from pg_class t cross join pg_roles a
        where t.oid in ('continuity.closures'::regclass, 'continuity.suspensions'::regclass)
          and t.relowner = r.oid and t.relrowsecurity and t.relforcerowsecurity and row_security_active(t.oid)
          and a.rolname in ('bproject_app','bproject_pricing')
          and not has_table_privilege(a.oid, t.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
          and not has_any_column_privilege(a.oid, t.oid, 'SELECT,INSERT,UPDATE')) as authorized
    from pg_roles r where r.rolname = session_user
  `);
  if (session?.authorized !== true) throw new Error("session");
  await tx.execute(sql`select set_config('bproject.company_id', ${companyId}, true)`);
  // Same operator mutex as P3. A receipt lookup waits for an uncertain commit,
  // then reads a fresh statement snapshot without taking a row lock.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('metering.operator:' || ${companyId}, 0))`);
}

async function authority(tx: Db, c: OperatorInput, readOnly: boolean): Promise<Authority> {
  const [company] = await tx.execute<{ status: string; revision: string }>(sql`
    select status, updated_at::text as revision from public.companies where id = ${c.companyId}::uuid
    ${readOnly ? sql.empty() : sql`for update`}
  `);
  if (!company || !["active", "paused", "archived"].includes(company.status)) throw new Error("company");
  if (!readOnly) {
    await tx.execute(sql`select 1 from public.budget_policies where company_id = ${c.companyId}::uuid order by id for update`);
    // Keep 0529's company fence first, then follow P3's funds order.
    // lock_wallet needs an owner session and lock_funds requires a wallet.
    // A disabled term may never have opened one. Closure never writes funds.
    await tx.execute(sql`select 1 from metering.wallets where company_id = ${c.companyId}::uuid for update`);
    await tx.execute(sql`select 1 from metering.budgets where company_id = ${c.companyId}::uuid
      order by scope collate "C", scope_id collate "C", id for update`);
    await tx.execute(sql`select 1 from public.company_memberships where company_id = ${c.companyId}::uuid
      and principal_type = 'user' and principal_id in (${c.ownerUserId}, ${c.issuerUserId},
        ${c.kind === "suspend" ? c.targetUserId : c.ownerUserId}) order by id for update`);
  }
  const [row] = await tx.execute<{ role: string; generation: string }>(sql`
    select r.id as role, m.quote_access_generation as generation
    from public.instance_user_roles r join public."user" issuer on issuer.id = r.user_id
    join public.company_memberships m on m.company_id = ${c.companyId}::uuid
      and m.principal_type = 'user' and m.status = 'active' and m.membership_role = 'owner'
    join public."user" principal on principal.id = m.principal_id
    where r.role = 'instance_admin' and r.user_id = ${c.issuerUserId} and m.principal_id = ${c.ownerUserId}
      and issuer.id <> principal.id and issuer.id <> 'local-board' and principal.id <> 'local-board'
      and greatest(m.created_at,m.updated_at,r.created_at,r.updated_at,issuer.created_at,principal.created_at)
        <= ${c.issuedAt}::timestamptz
      and not exists (select from public.company_memberships x where x.company_id = m.company_id
        and x.principal_type = 'user' and x.principal_id = issuer.id and x.status = 'active')
    ${readOnly ? sql.empty() : sql`for share of r, issuer, m, principal`}
  `);
  if (!row?.role || !row.generation) throw new Error("authority");
  return { ...company, ...row };
}

async function recorded(tx: Db, { input: c, payloadHash, approvedHash }: OperatorRecord, actor: Authority) {
  const match = sql`company_id = ${c.companyId}::uuid and (operation_id = ${c.operationId}::uuid
    or evidence_hash in (${c.evidenceHash}, ${c.ownerApprovalHash})
    or owner_approval_hash in (${c.evidenceHash}, ${c.ownerApprovalHash}))`;
  const exact = sql`operation_id = ${c.operationId}::uuid and payload_hash = ${payloadHash} and approved_hash = ${approvedHash}
    and issuer_role_id = ${actor.role}::uuid and owner_generation = ${actor.generation}::uuid`;
  const [row, duplicate] = await tx.execute<{ kind: string; exact: boolean }>(sql`
    select 'close' as kind, ${exact} as exact from continuity.closures where ${match}
    union all select 'suspend', ${exact} from continuity.suspensions where ${match}
    union all select 'commercial', false from metering.operations where company_id = ${c.companyId}::uuid
      and (id = ${c.operationId}::uuid or evidence_hash in (${c.evidenceHash}, ${c.ownerApprovalHash})
        or details->>'ownerApprovalHash' in (${c.evidenceHash}, ${c.ownerApprovalHash}))
    limit 2
  `);
  if (!row) return false;
  if (duplicate || row.kind !== c.kind || row.exact !== true || actor.status !== "archived") throw new Error("conflict");
  return true;
}

class PreviewRollback extends Error {
  constructor(readonly digest: string, readonly summary: string) { super("preview"); }
}

async function attempt(db: Db, record: OperatorRecord, terminal: Terminal, confirmed?: PreviewRollback): Promise<Result> {
  const c = record.input;
  terminal.assertLive();
  return db.transaction<Result>(async transaction => {
    const tx = transaction as unknown as Db;
    await enter(tx, c.companyId);
    const actor = await authority(tx, c, false);
    if (await recorded(tx, record, actor)) {
      terminal.assertLive();
      return "replayed";
    }
    await checkWindow(tx, c);
    terminal.assertLive();
    const effect = await retire(tx, record, actor);
    await tx.execute(sql`set constraints all immediate`);
    const digest = receiptFingerprint({ payload: record.payloadHash, actor, effect });
    if (!confirmed) throw new PreviewRollback(digest, JSON.stringify({ ...previewOperation(c), ...effect }));
    if (digest !== confirmed.digest) throw new Error("changed");
    await checkWindow(tx, c);
    terminal.assertLive();
    return "committed";
  }, { isolationLevel: "read committed" });
}

// Imported only by the one-shot private terminal. No interactive input while
// locks are held. No retry on failure or disconnect, only exact receipt lookup.
export async function operate(db: Db, line: string, terminal: Terminal): Promise<Result> {
  const record = parseOperatorLine(line);
  if (!terminal.confirm) {
    terminal.assertLive();
    return db.transaction<Result>(async transaction => {
      const tx = transaction as unknown as Db;
      await enter(tx, record.input.companyId);
      const actor = await authority(tx, record.input, true);
      const exists = await recorded(tx, record, actor);
      terminal.assertLive();
      return exists ? "replayed" : "missing";
    }, { isolationLevel: "read committed", accessMode: "read only" });
  }
  try {
    return await attempt(db, record, terminal);
  } catch (error) {
    if (!(error instanceof PreviewRollback)) throw error;
    terminal.assertLive();
    const challenge = randomBytes(8).toString("hex");
    const answer = await terminal.confirm(error.summary, challenge);
    if (answer !== `APPLY ${challenge} ${record.approvedHash}`) throw new Error("confirmation");
    return attempt(db, record, terminal, error);
  }
}
