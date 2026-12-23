import { sql } from "drizzle-orm";
import { companyMemberships, executionBatches, executionLedger, executionWallets } from "@paperclipai/db";
import {
  executionCandidateSchema, executionLedgerEntrySchema, executionUnitsSchema, executionWalletSchema,
  type ExecutionBoard, type ExecutionCandidate, type ExecutionLedgerEntry, type ExecutionWallet,
} from "@paperclipai/shared";
import { conflict, HttpError } from "../../errors.js";
import { walletQuery, type WalletTx } from "./wallet-query.js";

// Called only inside admission, after the native company and reservation locks
// and the one-shot effect/receipt transition. PG derives the ceiling, budgets
// and risk from that effect. It locks the wallet, scopes, then batches in FEFO
// order and records the allocations and ledger in this same transaction.
export async function holdExecutionCredits(tx: WalletTx, companyId: string, effectId: string, invocationId: string) {
  await walletQuery(tx, sql`select metering.hold(${companyId}::uuid, ${effectId}::uuid, ${invocationId}::uuid)`);
}

// The invocation and native cost receipt have already been written on tx.
// Never accept units or an outcome from a caller. The durable invocation and
// original allocations determine settlement, release or the unresolved hold.
// The boolean reports a change only. Settlement may invalidate a candidate,
// or leave a prior resolution intact. Read the final invocation in this tx.
export async function finishExecutionCredits(
  tx: WalletTx, companyId: string, invocationId: string, candidate: ExecutionCandidate | null,
): Promise<boolean> {
  const validated = executionCandidateSchema.nullable().safeParse(candidate);
  if (!validated.success) throw conflict("建议内容无法核对");
  const payload = validated.data === null ? null : JSON.stringify(validated.data);
  const rows = await walletQuery<{ changed: boolean }>(tx, sql`
    select metering.finish(${companyId}::uuid, ${invocationId}::uuid, ${payload}::jsonb) as changed
  `);
  // An absent or malformed acknowledgement is an accounting fault. Keep it
  // distinct from both a legitimate false result and a business rejection.
  if (rows.length !== 1 || typeof rows[0]?.changed !== "boolean") throw new HttpError(503, "请先核对原结算回执");
  return rows[0].changed;
}

const ledgerLimit = 100;
type WalletView = Pick<ExecutionBoard, "asOf" | "wallet" | "ledger" | "ledgerTruncated" | "blockers">;
type Snapshot = {
  asOf: string;
  owner: boolean;
  opened: boolean;
  batches: ExecutionWallet["batches"];
  entries: ExecutionLedgerEntry[];
};

function exactUnits(value: string) {
  if (!executionUnitsSchema.safeParse(value).success) throw conflict("积分批次金额待核对");
  return BigInt(value);
}

function balance(batches: Snapshot["batches"], asOf: string): ExecutionWallet {
  let issued = 0n, available = 0n, held = 0n, spent = 0n, expired = 0n;
  const at = Date.parse(asOf);
  const rows = batches.map((batch) => {
    const start = new Date(batch.validFrom);
    const end = new Date(batch.expiresAt);
    // An effective cancellation may be backdated to the beginning of a
    // period. Never let a forfeited grant make the rest of the wallet unreadable.
    if (!(start.getTime() <= at && Number.isFinite(end.getTime()))
      || (end <= start && batch.cancellationPolicy !== "forfeit_on_cancel")) {
      throw conflict("积分批次有效期有误");
    }

    // An expiry write may not have run yet. Only unheld units age out.
    // The original allocation remains eligible for settlement across periods.
    const unused = exactUnits(batch.availableUnits);
    const lapse = end.getTime() <= at ? unused : 0n;
    const issuedUnits = exactUnits(batch.issuedUnits);
    const heldUnits = exactUnits(batch.heldUnits);
    const spentUnits = exactUnits(batch.spentUnits);
    const expiredUnits = exactUnits(batch.expiredUnits);
    if (issuedUnits === 0n || issuedUnits !== unused + heldUnits + spentUnits + expiredUnits) {
      throw conflict("积分批次余额待核对");
    }
    issued += issuedUnits;
    available += unused - lapse;
    held += heldUnits;
    spent += spentUnits;
    expired += expiredUnits + lapse;
    return {
      ...batch, validFrom: start.toISOString(), expiresAt: end.toISOString(),
      availableUnits: (unused - lapse).toString(), expiredUnits: (expiredUnits + lapse).toString(),
    };
  });
  const result = executionWalletSchema.safeParse({
    issuedUnits: issued.toString(), availableUnits: available.toString(), heldUnits: held.toString(),
    spentUnits: spent.toString(), expiredUnits: expired.toString(), batches: rows,
  });
  if (!result.success) throw conflict("积分余额待核对");
  return result.data;
}

// withCoordination pins the session and current membership. Use one statement
// snapshot even at READ COMMITTED. No expiry writes, task joins or cost data.
// Cast every bigint before JSON construction to avoid JS number conversion.
export async function readExecutionWallet(tx: WalletTx, companyId: string, userId: string): Promise<WalletView> {
  const [row] = await walletQuery<Snapshot>(tx, sql`
    select statement_timestamp()::text as "asOf", m.company_id is not null as owner,
      w.company_id is not null as opened,
      coalesce((select jsonb_agg(jsonb_build_object(
        'id', b.id, 'source', b.source, 'purpose', b.purpose, 'validFrom', b.valid_from,
        'expiresAt', b.effective_expiry, 'cancellationPolicy', b.cancellation_policy,
        'issuedUnits', b.issued_units::text, 'availableUnits', b.available_units::text,
        'heldUnits', b.held_units::text, 'spentUnits', b.spent_units::text, 'expiredUnits', b.expired_units::text
      ) order by b.effective_expiry, b.id) from (
        select batch.*, metering.batch_expiry(batch) as effective_expiry
        from ${executionBatches} batch where batch.company_id = w.company_id
      ) b), '[]'::jsonb) as batches,
      coalesce((select jsonb_agg(l order by l."createdAt" desc, l.id desc) from (
        select id, batch_id as "batchId", kind, units::text as units, created_at as "createdAt",
          effect_id as "effectId", receipt_id as "receiptId", invocation_id as "invocationId", original_id as "originalId"
        from ${executionLedger} where company_id = w.company_id
        order by created_at desc, id desc limit ${ledgerLimit + 1}
      ) l), '[]'::jsonb) as entries
    from (values (${companyId}::uuid)) as target(id)
    left join ${companyMemberships} m on m.company_id = target.id and m.principal_type = 'user'
      and m.principal_id = ${userId} and m.membership_role = 'owner' and m.status = 'active'
      and current_user = 'bproject_app' and current_setting('bproject.company_id', true) = target.id::text
      and current_setting('bproject.user_id', true) = m.principal_id
      and nullif(current_setting('bproject.session_id', true), '') is not null
    left join ${executionWallets} w on w.company_id = m.company_id
  `);
  if (!row) throw conflict("积分账目待核对");
  const asOf = new Date(row.asOf).toISOString();
  if (row.owner !== true || row.opened !== true) {
    return { asOf, wallet: null, ledger: [], ledgerTruncated: false, blockers: row.owner === true ? ["wallet"] : [] };
  }
  const wallet = balance(row.batches, asOf);
  const ledger = executionLedgerEntrySchema.array().safeParse(row.entries.slice(0, ledgerLimit).map(entry => ({
    ...entry, createdAt: new Date(entry.createdAt).toISOString(),
  })));
  if (!ledger.success) throw conflict("积分流水待核对");
  return {
    asOf, wallet, ledger: ledger.data, ledgerTruncated: row.entries.length > ledgerLimit,
    blockers: wallet.availableUnits === "0" ? ["wallet"] : [],
  };
}
