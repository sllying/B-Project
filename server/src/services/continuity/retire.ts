import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import type { OperatorInput, OperatorRecord } from "./operator-input.js";
import { assertNoObligations } from "./obligations.js";

export type Authority = {
  status: string;
  revision: string;
  role: string;
  generation: string;
};

// Validate against the database clock after waiting for locks and again at
// commit. A receipt lookup can outlive the approval and returns no business data.
export async function checkWindow(tx: Db, c: OperatorInput) {
  const available = c.kind === "close"
    ? sql`${c.effectiveAt}::timestamptz <= clock_timestamp()
        and clock_timestamp() < ${c.readOnlyUntil}::timestamptz`
    : sql`exists (select from continuity.closures where company_id = ${c.companyId}::uuid
        and created_at <= ${c.issuedAt}::timestamptz and clock_timestamp() < read_only_until)`;
  const [row] = await tx.execute<{ valid: boolean }>(sql`
    select ${c.issuedAt}::timestamptz <= clock_timestamp()
      and clock_timestamp() < ${c.expiresAt}::timestamptz and ${available} as valid
  `);
  if (row?.valid !== true) throw new Error("expired");
}

// A scheduled successor blocks retirement even if it has not started yet.
// Neither a suspended subscription nor a native archive constitutes consent.
// The signed termination evidence must independently cover this exact version.
async function contract(tx: Db, c: Extract<OperatorInput, { kind: "close" }>) {
  const [row] = await tx.execute<{ version: number; enabled: boolean }>(sql`
    select s.version, s.enabled from metering.subscriptions s join metering.operations o
      on o.company_id = s.company_id and o.id = s.operation_id and o.kind = 'subscribe'
    where s.company_id = ${c.companyId}::uuid and s.id = ${c.subscriptionId}::uuid and s.operation_id = s.id
      and greatest(o.created_at,s.created_at) <= ${c.issuedAt}::timestamptz
      and (case when s.enabled then s.expires_at else s.valid_from end) <= ${c.effectiveAt}::timestamptz
      and not exists (select from metering.subscriptions later
        where later.company_id = s.company_id and later.version > s.version)
      and not exists (select from continuity.closures where company_id = s.company_id)
    for share of s, o
  `);
  if (!row) throw new Error("contract");
  return { subscriptionVersion: row.version, terminationBasis: row.enabled ? "term_end" : "disabled_term" };
}

export async function retire(tx: Db, record: OperatorRecord, actor: Authority) {
  const { input: c, approvedHash, payloadHash } = record;
  const columns = sql`company_id, operation_id, issuer_user_id, issuer_role_id, owner_user_id, owner_generation,
    evidence_hash, owner_approval_hash, approved_hash, payload_hash, issued_at, expires_at`;
  const proof = sql`${c.companyId}, ${c.operationId}, ${c.issuerUserId}, ${actor.role}, ${c.ownerUserId}, ${actor.generation},
    ${c.evidenceHash}, ${c.ownerApprovalHash}, ${approvedHash}, ${payloadHash}, ${c.issuedAt}, ${c.expiresAt}`;
  if (c.kind === "close") {
    const term = await contract(tx, c);
    await assertNoObligations(tx, c.companyId);
    // Always write the company fence, even for an ordinary prior archive.
    // 0529 freezes the company after the append. Do not consume, expire or
    // reverse even one credit, or remove any source, session or receipt.
    const [company] = await tx.execute<{ archived: boolean }>(sql`
      update public.companies set status = 'archived', updated_at = clock_timestamp()
      where id = ${c.companyId}::uuid and status = ${actor.status} returning status = 'archived' as archived
    `);
    if (company?.archived !== true) throw new Error("archive");
    const [closure] = await tx.execute<{ id: string }>(sql`
      insert into continuity.closures (${columns}, subscription_id, effective_at, read_only_until,
        retain_until, backup_rotate_at, points_policy)
      values (${proof}, ${c.subscriptionId}, ${c.effectiveAt}, ${c.readOnlyUntil},
        ${c.retainUntil}, ${c.backupRotateAt}, ${c.pointsPolicy}) returning operation_id as id
    `);
    if (closure?.id !== c.operationId) throw new Error("receipt");
    return term;
  }

  if (actor.status !== "archived") throw new Error("company");
  const [target] = await tx.execute<{ id: string }>(sql`
    select m.id from public.company_memberships m join public."user" u on u.id = m.principal_id
    where m.company_id = ${c.companyId}::uuid and m.principal_type = 'user' and m.status = 'active'
      and m.principal_id = ${c.targetUserId} and m.quote_access_generation = ${c.targetGeneration}::uuid
      and greatest(m.created_at,m.updated_at,u.created_at) <= ${c.issuedAt}::timestamptz
    for update of m for share of u
  `);
  if (!target) throw new Error("target");
  // Only 0529's audited trigger can suspend the member. 0521 rotates the
  // generation. Check both effects without updating the membership ourselves.
  const [receipt] = await tx.execute<{ id: string }>(sql`
    insert into continuity.suspensions (${columns}, target_user_id, target_generation)
    values (${proof}, ${c.targetUserId}, ${c.targetGeneration}) returning operation_id as id
  `);
  if (receipt?.id !== c.operationId) throw new Error("receipt");
  const [result] = await tx.execute<{ suspended: boolean }>(sql`
    select status = 'suspended' and quote_access_generation <> ${c.targetGeneration}::uuid as suspended
    from public.company_memberships where company_id = ${c.companyId}::uuid and id = ${target.id}::uuid
      and principal_type = 'user' and principal_id = ${c.targetUserId}
  `);
  if (result?.suspended !== true) throw new Error("target");
  return { suspended: true };
}
