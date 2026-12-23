import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  authUsers, companyDecisionModels, companyMemberships, companySecrets, companySecretVersions,
  connectionGrants, executionBatches,
  executionLedger, executionRates, executionSubscriptions, projects, toolConnections, type Db,
} from "@paperclipai/db";
import { aiConnectionMetadataSchema, decisionProviderForConnection } from "@paperclipai/shared";
import { receiptFingerprint } from "../receipt-fingerprint.js";
import type { OperatorInput } from "./operator-input.js";
import { grantExecutionCredits, openExecutionWallet, reverseExecutionCredits } from "./wallet-operations.js";

// These are private append operations. The caller has already pinned the
// migrator session, company and native budgets, and written the audit record.
type Subscribe = Extract<OperatorInput, { kind: "subscribe" }>;
type Rate = Extract<OperatorInput, { kind: "rate" }>;

function dates(input: { validFrom: string; expiresAt: string }) {
  return { validFrom: new Date(input.validFrom), expiresAt: new Date(input.expiresAt) };
}

async function departments(tx: Db, c: Subscribe) {
  const mapping = c.subscription.departmentByUserId;
  const rows = await tx.execute<{ principal: string; generation: string }>(sql`
    select m.principal_id as principal, m.quote_access_generation as generation
    from jsonb_each_text(${JSON.stringify(mapping)}::jsonb) d
    join ${companyMemberships} m on m.company_id = ${c.companyId}::uuid and m.principal_type = 'user'
      and m.principal_id = d.key and m.status = 'active' and m.updated_at <= ${c.issuedAt}::timestamptz
    join ${authUsers} u on u.id = m.principal_id and u.id <> 'local-board'
    join ${projects} p on p.company_id = m.company_id and p.id = d.value::uuid
      and p.archived_at is null and p.personal_owner_user_id is null
    order by m.id for share of m, u, p
  `);
  if (rows.length !== Object.keys(mapping).length) throw new Error("department");
  return Object.fromEntries(rows.map(r => [r.principal, r.generation]));
}

// Show the effective balance after a grant, reversal or cancellation. In
// particular, forfeit_on_cancel can end a batch before its printed expiry.
async function balance(tx: Db, companyId: string) {
  const [totals] = await tx.execute<{ availableUnits: string; heldUnits: string; expiredUnits: string }>(sql`
    select coalesce(sum(available_units) filter (where not expired), 0)::text as "availableUnits",
      coalesce(sum(held_units), 0)::text as "heldUnits",
      coalesce(sum(expired_units + case when expired then available_units else 0 end), 0)::text as "expiredUnits"
    from (select b.*, metering.batch_expiry(b) <= statement_timestamp() as expired
      from ${executionBatches} b where b.company_id = ${companyId}::uuid) batches
  `);
  if (!totals) throw new Error("balance");
  return totals;
}

async function subscribe(tx: Db, c: Subscribe) {
  const { companyId, operationId, subscription: s } = c;
  const t = executionSubscriptions;
  const [last] = await tx.select({ version: t.version }).from(t)
    .where(eq(t.companyId, companyId)).orderBy(desc(t.version)).limit(1);
  if (s.version !== (last?.version ?? 0) + 1 || (!s.enabled && !last)) throw new Error("version");

  const departmentGenerationByUserId = await departments(tx, c);
  const mappingRevision = receiptFingerprint(departmentGenerationByUserId);
  const [seats] = await tx.execute<{ member_count: number; agent_count: number }>(sql`
    select member_count, agent_count from metering.seats(${companyId}::uuid)
  `);
  if (!seats || ![seats.member_count, seats.agent_count].every(n => Number.isInteger(n) && n >= 0)) {
    throw new Error("seats");
  }
  // Existing excess seats are never deleted or silently expanded. Native
  // guards stop expansion. A new approved version replaces the old one.
  await tx.insert(t).values({ ...s, ...dates(s), id: operationId, companyId, operationId,
    terms: { ...s.terms, departmentGenerationByUserId } });
  if (s.enabled) await openExecutionWallet(tx, companyId, operationId);
  return { mappingRevision, balance: await balance(tx, companyId),
    memberCount: seats.member_count, agentCount: seats.agent_count,
    overLimit: seats.member_count > s.memberLimit || seats.agent_count > s.agentLimit };
}

async function tariff(tx: Db, c: Rate) {
  const { companyId, operationId, rate: r } = c;
  const t = executionRates;
  const [last] = await tx.select({ version: t.version }).from(t)
    .where(eq(t.companyId, companyId)).orderBy(desc(t.version)).limit(1);
  if (r.version !== (last?.version ?? 0) + 1 || (!r.enabled && !last)) throw new Error("version");

  let routeRevision: string | null = null;
  if (r.enabled) {
    // Match the native decision path without loading any credential, user
    // grant or secret reference. Admission still checks the caller's audience.
    const d = companyDecisionModels, g = connectionGrants, a = toolConnections;
    const s = companySecrets, v = companySecretVersions;
    const [row] = await tx.select({
      metadata: sql<unknown>`${a.config} -> 'ai'`,
      configAt: d.updatedAt, grantAt: g.updatedAt, connectionAt: a.updatedAt, versionAt: v.createdAt,
    }).from(d).innerJoin(g, and(eq(g.companyId, d.companyId), eq(g.id, d.grantId), eq(g.connectionId, d.connectionId)))
      .innerJoin(a, and(eq(a.companyId, d.companyId), eq(a.id, d.connectionId)))
      .innerJoin(s, and(eq(s.companyId, d.companyId), eq(s.status, "active"), eq(s.scope, "company"),
        eq(s.provider, "local_encrypted"), isNull(s.systemPurpose),
        sql`${s.id} = (select (ref ->> 'secretId')::uuid from jsonb_array_elements(${g.credentialSecretRefs}) ref
          where ref ->> 'configPath' = 'ai.credential')`))
      .innerJoin(v, and(eq(v.secretId, s.id), eq(v.version, s.latestVersion), eq(v.status, "current"), isNull(v.revokedAt)))
      .where(and(eq(d.companyId, companyId), eq(d.connectionId, r.connectionId), eq(d.grantId, r.grantId),
        eq(d.enabled, true), eq(d.provider, r.provider), eq(d.model, r.model),
        eq(g.kind, "organization"), eq(g.status, "active"), eq(a.connectionPurpose, "ai"),
        eq(a.enabled, true), eq(a.status, "active"), eq(a.healthStatus, "ok"))).for("share");
    if (!row || decisionProviderForConnection(aiConnectionMetadataSchema.parse(row.metadata)) !== r.provider) {
      throw new Error("route");
    }
    const revisions = [row.configAt, row.grantAt, row.connectionAt, row.versionAt];
    if (revisions.some(at => at > new Date(c.issuedAt))) throw new Error("route changed");
    routeRevision = receiptFingerprint(revisions);
  }
  // Disabling must still be possible after the native connection disappears.
  await tx.insert(t).values({ ...r, ...dates(r), id: operationId, companyId, operationId });
  return { routeRevision };
}

export async function provision(tx: Db, c: OperatorInput) {
  const { companyId, operationId } = c;
  switch (c.kind) {
    case "subscribe": return subscribe(tx, c);
    case "rate": return tariff(tx, c);
    case "grant": {
      await grantExecutionCredits(tx, {
        ...c.grant, ...dates(c.grant), companyId, operationId, purpose: c.purpose, issuedUnits: BigInt(c.grant.issuedUnits),
      });
      return { subscriptionId: c.grant.subscriptionId, balance: await balance(tx, companyId) };
    }
    case "reverse": {
      const { settleLedgerId, units } = c.reverse;
      await reverseExecutionCredits(tx, { companyId, operationId, settleLedgerId, units: BigInt(units) });
      const b = executionBatches, l = executionLedger;
      const [row] = await tx.select({
        batchId: b.id, invocationId: l.invocationId, receiptId: l.receiptId,
        expired: sql<boolean>`exists (select 1 from ${l} expiry where expiry.company_id = ${l.companyId}
          and expiry.original_id = ${l.id} and expiry.kind = 'expire')`,
        spentUnits: sql<string>`${b.spentUnits}::text`,
      }).from(l).innerJoin(b, and(eq(b.companyId, l.companyId), eq(b.id, l.batchId)))
        .where(and(eq(l.companyId, companyId), eq(l.kind, "reverse"), eq(l.operationId, operationId),
          eq(l.originalId, settleLedgerId), eq(l.units, BigInt(units))));
      if (!row) throw new Error("reversal");
      return { ...row, balance: await balance(tx, companyId) };
    }
    case "bill": {
      const { reconcileExecutionBill } = await import("./provider-cost.js");
      const { costEventId } = await reconcileExecutionBill(tx, companyId, operationId, c.bill);
      return { costEventId };
    }
  }
}
