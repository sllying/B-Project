import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { executionBatches, executionLedger, executionWallets } from "@paperclipai/db";
import {
  CONTINUITY_PAGE_SIZE, EXECUTION_UNITS_PER_POINT, continuityLedgerSummarySchema,
  executionLedgerEntrySchema, executionUnitsSchema, executionWalletSchema,
  type ContinuityCatalog, type ContinuityCatalogInput, type ContinuityLedgerSummary, type ContinuitySelection,
  type ExecutionLedgerKind,
} from "@paperclipai/shared";
import { badRequest, conflict, HttpError } from "../../errors.js";
import { invisible } from "../coordination/context.js";
import { walletQuery } from "../execution/wallet-query.js";
import { receiptFingerprint } from "../receipt-fingerprint.js";
import { utc, type ContinuityContext } from "./context.js";
import type { ContinuityFiles } from "./files.js";

// withCoordination pins the human session and membership. Keep the same
// transaction, require its exact owner generation and retain P3's RLS checks.
function owner(ctx: ContinuityContext) {
  ctx.signal.throwIfAborted();
  if (ctx.role !== "owner") throw invisible();
  return sql`
    select ${ctx.companyId}::uuid as company_id
    where current_user = 'bproject_app' and current_setting('bproject.user_id', true) = ${ctx.userId}
      and current_setting('bproject.session_id', true) = ${ctx.sessionId}
      and coordination.generation(${ctx.companyId}::uuid, array['owner']) = ${ctx.generation}::uuid
  `;
}

// Like metering.return_units, never revive a batch with posted expiry,
// even if the clock moves backwards. Age only the remaining free units.
function expired(deadline: SQL, asOf: string) {
  return sql`(b.expired_units > 0 or ${deadline} <= ${asOf}::timestamptz)`;
}

function mismatch() {
  return conflict("积分流水与批次余额待核对");
}

export async function ledgerSummary(ctx: ContinuityContext): Promise<ContinuityLedgerSummary | null> {
  if (ctx.role !== "owner") return null;
  // The execution dashboard's recent movements are a preview. Count all
  // entries, grouping a multi-batch hold once. A reversal changes net spend
  // only, and an unposted expiry ages free units without closing a hold.
  // Compare PG deadlines with this pass's admission time, as in the file.
  // Expiry changes totals and versions (412 on recheck), never viewer access.
  const [row] = await walletQuery<{ summary: unknown; reconciled: boolean }>(ctx.tx, sql`
    with viewer as materialized (${owner(ctx)}),
    balances as materialized (
      select b.issued_units, b.available_units, b.held_units, b.spent_units, b.expired_units,
        ${expired(sql`metering.batch_expiry(b)`, ctx.asOf)} as expired
      from ${executionBatches} b join viewer v on b.company_id = v.company_id
      where b.company_id = ${ctx.companyId}::uuid
    ), totals as (
      select coalesce(sum(issued_units), 0) as issued,
        coalesce(sum(available_units) filter (where not expired), 0) as available,
        coalesce(sum(held_units), 0) as held, coalesce(sum(spent_units), 0) as spent,
        coalesce(sum(expired_units), 0) as posted_expiry,
        coalesce(sum(available_units) filter (where expired), 0) as unposted_expiry
      from balances
    ), actions as (
      select count(*) as entries,
        sum(l.units) filter (where l.kind = 'grant') as issued,
        sum(l.units) filter (where l.kind = 'expire') as expired,
        sum(case when l.kind = 'settle' then l.units when l.kind = 'reverse' then -l.units else 0 end) as spent,
        sum(case when l.kind = 'hold' then l.units when l.kind in ('settle','release') then -l.units else 0 end) as pending
      from ${executionLedger} l join viewer v on l.company_id = v.company_id
      where l.company_id = ${ctx.companyId}::uuid
      group by l.effect_id
    ), history as (
      select coalesce(sum(entries), 0) as entries, count(*) filter (where pending > 0) as pending_count,
        coalesce(sum(issued), 0) as issued, coalesce(sum(expired), 0) as expired,
        coalesce(sum(spent), 0) as spent, coalesce(sum(pending), 0) as held from actions
    )
    select jsonb_build_object(
      'opened', w.company_id is not null, 'entryCount', h.entries::text, 'pendingCount', h.pending_count::text,
      'issuedUnits', t.issued::text, 'availableUnits', t.available::text, 'heldUnits', t.held::text,
      'spentUnits', t.spent::text, 'expiredUnits', (t.posted_expiry + t.unposted_expiry)::text
    ) as summary,
      (t.issued, t.spent, t.held, t.posted_expiry) = (h.issued, h.spent, h.held, h.expired) as reconciled
    from viewer v left join ${executionWallets} w on w.company_id = v.company_id
    cross join totals t cross join history h
  `);
  if (!row) throw invisible();
  const parsed = continuityLedgerSummarySchema.safeParse(row.summary);
  if (!parsed.success) throw mismatch();
  const s = parsed.data;
  if (row.reconciled !== true || (s.pendingCount === "0") !== (s.heldUnits === "0")
    || (!s.opened && s.entryCount !== "0") || (s.entryCount === "0") !== (s.issuedUnits === "0")
    || BigInt(s.issuedUnits) !== BigInt(s.availableUnits) + BigInt(s.heldUnits) + BigInt(s.spentUnits) + BigInt(s.expiredUnits)) {
    throw mismatch();
  }
  return s;
}

const uuid = z.uuid().lowercase();
const movement = executionLedgerEntrySchema.pick({ id: true, kind: true, units: true, createdAt: true, originalId: true });
const batch = executionWalletSchema.shape.batches.element.extend({
  source: z.enum(["purchase", "subscription", "compensation"]),
  cancellationPolicy: z.enum(["expire_at_end", "forfeit_on_cancel"]),
  grantedExpiresAt: z.iso.datetime(), expired: z.boolean(),
});
const allocation = z.strictObject({
  holdId: uuid, settleId: uuid.nullable(), releaseId: uuid.nullable(),
  reservedUnits: executionUnitsSchema, settledUnits: executionUnitsSchema, releasedUnits: executionUnitsSchema,
  reversedUnits: executionUnitsSchema, expiredOnReturnUnits: executionUnitsSchema,
});
const projection = z.object({ movement, batch, effectId: uuid.nullable(), allocation: allocation.nullable() });

function project(ctx: ContinuityContext, row: unknown) {
  const parsed = projection.safeParse(row);
  if (!parsed.success) throw mismatch();
  const { movement: entry, batch: b, effectId, allocation: a } = parsed.data;
  const free = BigInt(b.availableUnits), posted = BigInt(b.expiredUnits);
  if (BigInt(b.issuedUnits) !== free + BigInt(b.heldUnits) + BigInt(b.spentUnits) + posted
    || (posted > 0n && !b.expired)
    || (entry.kind === "grant") !== (entry.originalId === null)
    || (entry.kind === "grant" && entry.units !== b.issuedUnits)
    || (entry.kind === "expire" && BigInt(entry.units) > posted)
    || (a === null) !== (effectId === null) || (entry.kind !== "expire" && (entry.kind === "grant") !== (a === null))) {
    throw mismatch();
  }
  // Keep PG's exact expiry and decision in the version, even at zero
  // available units. Only access grants can shorten the viewer's deadline.
  const unposted = b.expired ? free : 0n;
  const balance = {
    ...b, availableUnits: String(free - unposted), expiredUnits: String(posted + unposted),
    unpostedExpiredUnits: String(unposted),
  };
  let share = null;
  if (a && effectId) {
    const reserved = BigInt(a.reservedUnits), settled = BigInt(a.settledUnits), released = BigInt(a.releasedUnits);
    const reversed = BigInt(a.reversedUnits), pending = reserved - settled - released;
    if (!reserved || (pending !== 0n && pending !== reserved) || reversed > settled
      || (a.settleId === null) !== (settled === 0n) || (a.releaseId === null) !== (released === 0n)
      || BigInt(a.expiredOnReturnUnits) > released + reversed) throw mismatch();
    const { kind, id, units, originalId } = entry;
    if ((kind === "hold" && (id !== a.holdId || units !== a.reservedUnits))
      || (kind === "settle" && (originalId !== a.holdId || id !== a.settleId || units !== a.settledUnits))
      || (kind === "release" && (originalId !== a.holdId || id !== a.releaseId || units !== a.releasedUnits))
      || (kind === "reverse" && (originalId !== a.settleId || BigInt(units) > reversed))
      || (kind === "expire" && BigInt(units) > BigInt(a.expiredOnReturnUnits))) throw mismatch();
    // Same action across different batches, without exposing a task, actor,
    // approval, provider invocation, private operation or its business key.
    share = {
      actionRef: receiptFingerprint(["ledger", ctx.companyId, effectId]), ...a,
      pendingUnits: String(pending), spentUnits: String(settled - reversed),
    };
  }
  const file = { unitsPerPoint: String(EXECUTION_UNITS_PER_POINT), movement: entry, batch: balance, allocation: share };
  return { file, version: receiptFingerprint([ctx.companyId, ctx.viewerRevision, file]) };
}

// P3 keeps allocations private. Reconstruct only the selected (action, batch)
// shares from immutable postings, never from effects, receipts or operator
// details. Group the page's unique pairs together so repeated keys cannot
// multiply totals. Free expiry references the grant, returned expiry references
// its release/reversal, and neither movement is itself a debit.
async function read(ctx: ContinuityContext, filter: SQL, limit: number) {
  const rows = await walletQuery(ctx.tx, sql`
    with viewer as materialized (${owner(ctx)}), page as materialized (
      select l.company_id, l.id, l.batch_id, l.effect_id, l.original_id, l.created_at, l.units, l.kind
      from ${executionLedger} l join viewer v on l.company_id = v.company_id
      where l.company_id = ${ctx.companyId}::uuid ${filter}
      order by l.created_at desc, l.id desc limit ${limit}
    ), shares as (
      select x.company_id, x.batch_id, x.effect_id, jsonb_build_object(
        'holdId', min(x.id::text) filter (where x.kind = 'hold'),
        'settleId', min(x.id::text) filter (where x.kind = 'settle'),
        'releaseId', min(x.id::text) filter (where x.kind = 'release'),
        'reservedUnits', (sum(x.units) filter (where x.kind = 'hold'))::text,
        'settledUnits', coalesce(sum(x.units) filter (where x.kind = 'settle'), 0)::text,
        'releasedUnits', coalesce(sum(x.units) filter (where x.kind = 'release'), 0)::text,
        'reversedUnits', coalesce(sum(x.units) filter (where x.kind = 'reverse'), 0)::text,
        'expiredOnReturnUnits', coalesce(sum(x.units) filter (where x.kind = 'expire'), 0)::text
      ) as allocation
      from ${executionLedger} x join (
        select distinct company_id, batch_id, effect_id from page where effect_id is not null
      ) selected using (company_id, batch_id, effect_id)
      where x.company_id = ${ctx.companyId}::uuid and x.effect_id is not null
      group by x.company_id, x.batch_id, x.effect_id
    ), lots as materialized (
      select b.company_id, b.id, b.source, b.purpose, b.cancellation_policy, b.valid_from,
        b.expires_at, metering.batch_expiry(b) as deadline,
        b.issued_units, b.available_units, b.held_units, b.spent_units, b.expired_units
      from ${executionBatches} b join (select distinct company_id, batch_id from page) p
        on b.company_id = p.company_id and b.id = p.batch_id
    )
    select jsonb_build_object(
        'id', l.id, 'kind', l.kind, 'units', l.units::text,
        'createdAt', ${utc(sql`l.created_at`)}, 'originalId', l.original_id
      ) as movement, l.effect_id as "effectId", s.allocation,
      jsonb_build_object(
        'id', b.id, 'source', b.source, 'purpose', b.purpose, 'cancellationPolicy', b.cancellation_policy,
        'validFrom', ${utc(sql`b.valid_from`)}, 'grantedExpiresAt', ${utc(sql`b.expires_at`)},
        'expiresAt', ${utc(sql`b.deadline`)}, 'expired', ${expired(sql`b.deadline`, ctx.asOf)},
        'issuedUnits', b.issued_units::text, 'availableUnits', b.available_units::text,
        'heldUnits', b.held_units::text, 'spentUnits', b.spent_units::text, 'expiredUnits', b.expired_units::text
      ) as batch
    from page l left join lots b on b.company_id = l.company_id and b.id = l.batch_id
    left join shares s on s.company_id = l.company_id and s.batch_id = l.batch_id and s.effect_id = l.effect_id
    order by l.created_at desc, l.id desc
  `);
  ctx.signal.throwIfAborted();
  return rows;
}

const labels: Record<ExecutionLedgerKind, string> = {
  grant: "发放", hold: "冻结", settle: "消费", release: "释放", reverse: "冲正", expire: "到期",
};

function points(units: string) {
  const places = String(EXECUTION_UNITS_PER_POINT).length - 1;
  const digits = units.padStart(places + 1, "0");
  const fraction = digits.slice(-places).replace(/0+$/, "");
  return digits.slice(0, -places) + (fraction ? "." + fraction : "");
}

export async function ledgerCatalog(
  ctx: ContinuityContext, input: ContinuityCatalogInput,
): Promise<Pick<ContinuityCatalog, "items" | "nextCursor">> {
  if (ctx.role !== "owner" || input.kind !== "ledger") throw invisible();
  let filter = sql``;
  if (input.cursor !== undefined) {
    const cursor = uuid.safeParse(input.cursor);
    if (!cursor.success) throw badRequest("积分流水游标无效，请刷新");
    filter = sql`and (l.created_at, l.id) < (
      select c.created_at, c.id from ${executionLedger} c
      where c.company_id = ${ctx.companyId}::uuid and c.id = ${cursor.data}::uuid
    )`;
  }
  const rows = await read(ctx, filter, CONTINUITY_PAGE_SIZE + 1);
  // A server cursor is issued only when an older immutable entry exists.
  if (input.cursor !== undefined && rows.length === 0) throw badRequest("积分流水游标无效，请刷新");
  const items = rows.slice(0, CONTINUITY_PAGE_SIZE).map(row => {
    const { file, version } = project(ctx, row);
    const { id, kind, createdAt, units } = file.movement;
    const pending = kind === "hold" && file.allocation?.pendingUnits !== "0" ? "（未决）" : "";
    return { id, version, label: `${createdAt} ${labels[kind]}${pending} ${points(units)} 点 · ${id}` };
  });
  return { items, nextCursor: rows.length > CONTINUITY_PAGE_SIZE ? items.at(-1)!.id : null };
}

export async function ledgerSnapshot(ctx: ContinuityContext, selection: ContinuitySelection, files: ContinuityFiles) {
  const rows = await read(ctx, sql`and l.id = ${selection.id}::uuid`, 1);
  if (rows.length !== 1) throw invisible();
  const { file, version } = project(ctx, rows[0]);
  if (file.movement.id !== selection.id || version !== selection.version) {
    throw new HttpError(412, "积分流水或批次余额已变化，请刷新后重新选择");
  }
  files.json(`ledger/${file.movement.id}/ledger.json`, file);
}
