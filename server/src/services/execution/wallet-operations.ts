import { sql } from "drizzle-orm";
import {
  companyMemberships, executionBatches, executionEffects, executionLedger, executionOperations, executionSubscriptions,
  executionWallets, instanceUserRoles,
} from "@paperclipai/db";
import { executionUnitsSchema } from "@paperclipai/shared";
import { conflict, forbidden, unprocessable } from "../../errors.js";
import { walletQuery, type WalletTx } from "./wallet-query.js";

type Operation = { companyId: string; operationId: string };
type Grant = Operation & {
  subscriptionId: string;
  periodKey: string;
  entitlementKey: string;
  source: string;
  purpose: "card_risk";
  cancellationPolicy: string;
  validFrom: Date;
  expiresAt: Date;
  issuedUnits: bigint;
};
type Reversal = Operation & { settleLedgerId: string; units: bigint };

function units(value: bigint) {
  if (typeof value !== "bigint" || value <= 0n || !executionUnitsSchema.safeParse(value.toString()).success) {
    throw unprocessable("积分须为正整数最小单位");
  }
  return value.toString();
}

// Only the private operator command records these verified operations. Never
// trust a privilege flag, user-supplied actor or an operation id by itself.
// The command owns the outer transaction, signer checks and native locks.
async function authorize(
  tx: WalletTx, { companyId, operationId }: Operation, kind: "subscribe" | "grant" | "reverse", details: object,
) {
  const [authority] = await walletQuery<{ authorized: boolean }>(tx, sql`
    select true as authorized from ${executionOperations} op
    join ${instanceUserRoles} issuer on issuer.user_id = op.issuer_user_id and issuer.role = 'instance_admin'
    join ${companyMemberships} principal on principal.company_id = op.company_id
      and principal.principal_type = 'user' and principal.principal_id = op.owner_user_id
      and principal.membership_role = 'owner' and principal.status = 'active'
    where session_user = 'bproject_migrator' and current_user = session_user
      and current_setting('bproject.company_id', true) = op.company_id::text
      and op.company_id = ${companyId}::uuid and op.id = ${operationId}::uuid
      and op.kind = ${kind} and op.details @> ${JSON.stringify(details)}::jsonb
      and op.issuer_user_id <> op.owner_user_id and not exists (
        select 1 from ${companyMemberships} member where member.company_id = op.company_id
          and member.principal_type = 'user' and member.principal_id = op.issuer_user_id and member.status = 'active'
      )
  `);
  if (authority?.authorized !== true) throw forbidden("无有效运营依据");
}

// An explicitly enabled (possibly scheduled) subscription may open the wallet.
// Opening alone never creates a grant, entitlement or invoice.
export async function openExecutionWallet(tx: WalletTx, companyId: string, operationId: string) {
  await authorize(tx, { companyId, operationId }, "subscribe", {});
  const [subscription] = await walletQuery<{ enabled: boolean }>(tx, sql`
    select enabled from ${executionSubscriptions}
    where company_id = ${companyId}::uuid and operation_id = ${operationId}::uuid and expires_at > clock_timestamp()
  `);
  if (subscription?.enabled !== true) throw conflict("缺少有效的订阅开立依据");
  await walletQuery(tx, sql`
    insert into ${executionWallets} (company_id) values (${companyId}::uuid) on conflict (company_id) do nothing
  `);
}

async function lockWallet(tx: WalletTx, companyId: string) {
  const [wallet] = await walletQuery<{ opened: boolean }>(tx, sql`
    select true as opened from ${executionWallets} where company_id = ${companyId}::uuid for update
  `);
  if (wallet?.opened !== true) throw conflict("企业钱包尚未开立");
}

const key = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export async function grantExecutionCredits(tx: WalletTx, input: Grant): Promise<{ batchId: string }> {
  const { companyId, subscriptionId, operationId, entitlementKey, periodKey, source, purpose, cancellationPolicy } = input;
  if (purpose !== "card_risk" || !key.test(entitlementKey) || !key.test(periodKey)
    || !["subscription", "purchase", "compensation"].includes(source)
    || !["expire_at_end", "forfeit_on_cancel"].includes(cancellationPolicy)
    || !(input.validFrom instanceof Date && input.expiresAt instanceof Date && input.validFrom < input.expiresAt)) {
    throw unprocessable("积分权益或有效期无效");
  }
  const issuedUnits = units(input.issuedUnits);
  const validFrom = input.validFrom.toISOString();
  const expiresAt = input.expiresAt.toISOString();
  const grant = { entitlementKey, source, cancellationPolicy, validFrom, expiresAt, issuedUnits };
  await authorize(tx, input, "grant", { purpose, grant: { ...grant, subscriptionId, periodKey } });
  await lockWallet(tx, companyId);

  // Replays compare immutable terms only. Spending, expiry and subscription
  // changes since issuance must not turn a retry into a fresh allocation.
  const [prior] = await walletQuery<{ id: string; matches: boolean }>(tx, sql`
    select id, (operation_id = ${operationId}::uuid and subscription_id = ${subscriptionId}::uuid
      and entitlement_key = ${entitlementKey} and period_key = ${periodKey}
      and source = ${source} and purpose = ${purpose} and cancellation_policy = ${cancellationPolicy}
      and valid_from = ${validFrom}::timestamptz and expires_at = ${expiresAt}::timestamptz
      and issued_units = ${issuedUnits}::bigint) as matches
    from ${executionBatches} where company_id = ${companyId}::uuid
      and (operation_id = ${operationId}::uuid or (entitlement_key = ${entitlementKey} and period_key = ${periodKey}))
  `);
  if (prior) {
    if (!prior.matches) throw conflict("该运营记录或权益周期已发放");
    return { batchId: prior.id };
  }

  // Expiry only moves free units. The DB insertion trigger appends the single
  // grant movement, including for compensation, which always gets a new batch.
  await walletQuery(tx, sql`select metering.expire(${companyId}::uuid)`);
  const [batch] = await walletQuery<{ id: string }>(tx, sql`
    insert into ${executionBatches} (company_id, subscription_id, operation_id, entitlement_key, period_key,
      source, purpose, cancellation_policy, valid_from, expires_at, issued_units, available_units)
    select company_id, id, ${operationId}::uuid, ${entitlementKey}, period_key,
      ${source}, ${purpose}, ${cancellationPolicy}, ${validFrom}::timestamptz, ${expiresAt}::timestamptz,
      ${issuedUnits}::bigint, ${issuedUnits}::bigint
    from metering.current_term(${companyId}::uuid)
    where id = ${subscriptionId}::uuid and enabled and period_key = ${periodKey}
      and expires_at > statement_timestamp() and terms -> 'grants' @> ${JSON.stringify([grant])}::jsonb
      and ${validFrom}::timestamptz <= statement_timestamp() and ${expiresAt}::timestamptz > statement_timestamp()
      and (select coalesce(sum(issued_units), 0) from ${executionBatches} where company_id = ${companyId}::uuid)
        + ${issuedUnits}::bigint <= 9223372036854775807
    returning id
  `);
  if (!batch?.id) throw conflict("当前订阅、周期、额度或有效期与发放依据不符");
  return { batchId: batch.id };
}

export async function reverseExecutionCredits(tx: WalletTx, input: Reversal): Promise<void> {
  const { companyId, operationId, settleLedgerId } = input;
  const amount = units(input.units);
  await authorize(tx, input, "reverse", { reverse: { settleLedgerId, units: amount } });

  // The operator owns the company and native policy locks. Match hold/finish:
  // lock the effect first, then let metering.reverse lock funds in scope and
  // batch order. The following READ COMMITTED statement sees a racing replay.
  const [effect] = await walletQuery<{ id: string }>(tx, sql`
    select e.id from ${executionEffects} e
    join ${executionLedger} s on s.company_id = e.company_id and s.effect_id = e.id and s.invocation_id = e.invocation_id
    where s.company_id = ${companyId}::uuid and s.id = ${settleLedgerId}::uuid and s.kind = 'settle'
      and e.settlement in ('settled', 'reversed')
    for update of e
  `);
  if (!effect?.id) throw conflict("未找到可冲正的原结算");

  // One evidence hash per company maps to one operation, which can record
  // only one ledger movement. A replay after a full reversal is still valid.
  const [prior] = await walletQuery<{ matches: boolean }>(tx, sql`
    select (kind = 'reverse' and effect_id = ${effect.id}::uuid
      and original_id = ${settleLedgerId}::uuid and units = ${amount}::bigint) as matches
    from ${executionLedger} where company_id = ${companyId}::uuid and operation_id = ${operationId}::uuid
  `);
  if (prior) {
    if (prior.matches !== true) throw conflict("冲正依据与原记录不符");
    return;
  }
  // The PG function caps cumulative reversals at the original net debit,
  // restores its scopes, and expires any return to an already expired batch.
  await walletQuery(tx, sql`
    select metering.reverse(${companyId}::uuid, ${operationId}::uuid, ${settleLedgerId}::uuid, ${amount}::bigint)
  `);
}
