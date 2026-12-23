import type { ExecutionBoard, ExecutionLedgerEntry, ExecutionLedgerKind, ExecutionWallet } from "@paperclipai/shared";

export type Batch = ExecutionWallet["batches"][number];
export type LedgerFilter = "all" | "reverse";
export const movements: Record<ExecutionLedgerKind, string> = {
  grant: "发放", hold: "预留", settle: "实结", release: "释放", expire: "到期", reverse: "冲正",
};

export function batchSourceLabel(source: Batch["source"]) {
  switch (source) {
    case "subscription": return "订阅积分";
    case "purchase": return "增购积分";
    case "compensation": return "补偿积分";
    default: return "来源待核对";
  }
}

export function cancellationPolicyLabel(policy: Batch["cancellationPolicy"]) {
  switch (policy) {
    case "expire_at_end": return "退订不改变本批次的到期时间";
    case "forfeit_on_cancel": return "退订生效时，未使用且未预留的积分失效";
    default: return "规则待核对";
  }
}

export function canReadWallet(board: Pick<ExecutionBoard, "canManage" | "accessExpiresAt" | "asOf">, now: number) {
  return board.canManage && (board.accessExpiresAt === null
    || Math.max(now, Date.parse(board.asOf)) < Date.parse(board.accessExpiresAt));
}

export function batchPhase(batch: Pick<Batch, "validFrom" | "expiresAt">, asOf: string) {
  const at = Date.parse(asOf);
  if (at < Date.parse(batch.validFrom)) return "待生效";
  return at < Date.parse(batch.expiresAt) ? "有效期内" : "已到期";
}

// An action may span batches. Only attribute the official held balance to actions
// when every debit has its original hold, even if the latest entries come first.
export function pendingByAction(
  ledger: readonly ExecutionLedgerEntry[],
  truncated: boolean,
  heldUnits: string,
) {
  if (truncated) return null;
  const holds = new Map<string, { row: ExecutionLedgerEntry; action: string; settled: bigint; released: bigint }>();
  const ids = new Set<string>();
  const allocations = new Set<string>();
  for (const row of ledger) {
    const id = row.id;
    if (ids.has(id)) return null;
    ids.add(id);
    if (row.kind !== "hold") continue;
    const key = JSON.stringify([row.effectId, row.batchId]);
    if (!row.effectId || !row.invocationId || !row.receiptId || allocations.has(key)) return null;
    allocations.add(key);
    holds.set(id, { row, action: row.effectId, settled: 0n, released: 0n });
  }
  for (const row of ledger) {
    if (row.kind !== "settle" && row.kind !== "release") continue;
    const hold = row.originalId && holds.get(row.originalId);
    if (!hold || !matchesOriginal(row, hold.row)) return null;
    const field = row.kind === "settle" ? "settled" : "released";
    if (hold[field] !== 0n) return null;
    hold[field] = BigInt(row.units);
  }
  const pending = new Map<string, bigint>();
  const closed = new Set<string>();
  let total = 0n;
  for (const { row, action, settled, released } of holds.values()) {
    // Each allocation settles and releases its remainder in one transaction.
    const units = BigInt(row.units);
    if (settled + released === units) {
      if (pending.has(action)) return null;
      closed.add(action);
      continue;
    }
    if (settled + released !== 0n || closed.has(action)) return null;
    pending.set(action, (pending.get(action) ?? 0n) + units);
    total += units;
  }
  return total === BigInt(heldUnits) ? pending : null;
}

// Totals are gross movements within the visible filter, never a reconstructed
// balance or a decision about whether an invocation succeeded.
export function ledgerView(
  ledger: readonly ExecutionLedgerEntry[],
  query: string,
  filter: LedgerFilter,
) {
  const ref = query.trim().toLowerCase();
  const entries: ExecutionLedgerEntry[] = [];
  const totals = new Map<ExecutionLedgerKind, bigint>();
  for (const row of ledger) {
    if (filter === "reverse" && row.kind !== "reverse") continue;
    if (ref && ![row.id, row.originalId, row.effectId, row.receiptId, row.invocationId, row.batchId]
      .some(id => id?.includes(ref))) continue;
    entries.push(row);
    totals.set(row.kind, (totals.get(row.kind) ?? 0n) + BigInt(row.units));
  }
  return { entries, totals };
}

// Keep ambiguous IDs out of lookups, including when a duplicate sits outside
// the selected action or the current search results.
function uniqueIndex<T extends { id: string }>(rows: readonly T[]) {
  const result = new Map<string, T | undefined>();
  for (const row of rows) {
    const id = row.id;
    result.set(id, result.has(id) ? undefined : row);
  }
  return result;
}

function matchesOriginal(row: ExecutionLedgerEntry, original: ExecutionLedgerEntry) {
  const units = BigInt(row.units);
  if (row.batchId !== original.batchId || units <= 0n || units > BigInt(original.units)) return false;
  const freeExpiry = row.kind === "expire" && row.effectId === null
    && row.invocationId === null && row.receiptId === null;
  if (!freeExpiry && (!row.effectId || !row.invocationId || !row.receiptId)) return false;
  if (row.kind === "hold" || freeExpiry) {
    return original.kind === "grant" && original.originalId === null && original.effectId === null
      && original.invocationId === null && original.receiptId === null;
  }
  if (row.effectId !== original.effectId || row.invocationId !== original.invocationId
    || row.receiptId !== original.receiptId) return false;
  switch (row.kind) {
    case "settle":
    case "release": return original.kind === "hold";
    case "reverse": return original.kind === "settle";
    case "expire": return (original.kind === "release" || original.kind === "reverse") && row.units === original.units;
    default: return false;
  }
}

// Build from the unfiltered board, never ledgerView(). The API has already
// validated positive integer units and normalized IDs, but links are nullable.
export function indexLedger(
  ledger: readonly ExecutionLedgerEntry[],
  wallet: Pick<ExecutionWallet, "batches" | "heldUnits">,
  truncated: boolean,
) {
  const byId = uniqueIndex(ledger);
  const batches = uniqueIndex(wallet.batches);
  const originals = new Map<ExecutionLedgerEntry, ExecutionLedgerEntry>();
  let pending = pendingByAction(ledger, truncated, wallet.heldUnits);
  for (const row of ledger) {
    const original = row.originalId && byId.get(row.originalId);
    if (original && byId.get(row.id) && matchesOriginal(row, original)) originals.set(row, original);
    if (row.kind === "hold" && (!originals.has(row) || !batches.get(row.batchId))) pending = null;
  }
  return { ledger, truncated, byId, originals, batches, pending };
}

export type LedgerIndex = ReturnType<typeof indexLedger>;

type Share = {
  batchId: string;
  batch?: Batch;
  rows: ExecutionLedgerEntry[];
  reserved: bigint;
  settled: bigint;
  released: bigint;
  reversed: bigint;
  expiredOnReturn: bigint;
};

const stage: Record<ExecutionLedgerKind, number> = { grant: 0, hold: 1, settle: 2, release: 3, reverse: 4, expire: 5 };

// Only compare the participating batches with their snapshot. Other actions
// sharing a batch can change its held/spent totals, never this action's share.
function checkBatches(index: LedgerIndex, shares: Map<string, Share>, action: ExecutionLedgerEntry) {
  const checks = new Map<string, { grantId: string | null; held: bigint; spent: bigint; expired: bigint }>();
  const expiredOriginals = new Set<string>();
  for (const row of index.ledger) {
    if (row.effectId !== action.effectId && (row.invocationId === action.invocationId || row.receiptId === action.receiptId
      || (row.originalId && index.byId.get(row.originalId)?.effectId === action.effectId))) {
      return "有其他动作或缺少动作编号的流水指向本次记录。";
    }
    const batch = shares.get(row.batchId)?.batch;
    if (!batch) continue;
    const check = checks.get(batch.id) ?? { grantId: null, held: 0n, spent: 0n, expired: 0n };
    const units = BigInt(row.units);
    switch (row.kind) {
      case "grant":
        if (row.units !== batch.issuedUnits || check.grantId) return "批次发放记录重复或与发放额度不符。";
        check.grantId = row.id;
        break;
      case "hold": check.held += units; break;
      case "settle": check.held -= units; check.spent += units; break;
      case "release": check.held -= units; break;
      case "reverse": check.spent -= units; break;
      case "expire": {
        const original = index.originals.get(row);
        if (!original || expiredOriginals.has(original.id)) return "到期流水重复或与原流水不符。";
        expiredOriginals.add(original.id);
        check.expired += units;
        break;
      }
    }
    checks.set(batch.id, check);
  }
  for (const { batch, batchId } of shares.values()) {
    const check = checks.get(batchId);
    if (!batch || !check?.grantId) return "未找到本批次的发放流水。";
    const available = BigInt(batch.availableUnits);
    const expired = BigInt(batch.expiredUnits);
    // readExecutionWallet ages all free units at once. After expire_free posts
    // against the grant, later returns expire individually and never refill it.
    const unposted = expired - check.expired;
    if (unposted < 0n || (unposted > 0n && available > 0n)
      || (expiredOriginals.has(check.grantId) && (unposted > 0n || available > 0n))) {
      return "到期流水与本批次的过期或可用积分不符。";
    }
    if (check.held !== BigInt(batch.heldUnits) || check.spent !== BigInt(batch.spentUnits)
      || BigInt(batch.issuedUnits) !== check.held + check.spent + available + expired) {
      return "分摊流水与批次快照不符，可能缺少实结、释放或冲正记录。";
    }
  }
  return null;
}

export function reconcileEffect(index: LedgerIndex, effectId: string) {
  const shares = new Map<string, Share>();
  const expiredReturns = new Set<string>();
  let issue = index.truncated ? "快照只包含最近的流水，可能缺少其他批次或原流水。" : null;
  let first: ExecutionLedgerEntry | undefined;
  for (const row of index.ledger) {
    if (!effectId || row.effectId !== effectId) continue;
    first ??= row;
    const { batchId, kind } = row;
    const share: Share = shares.get(batchId) ?? {
      batchId, batch: index.batches.get(batchId), rows: [],
      reserved: 0n, settled: 0n, released: 0n, reversed: 0n, expiredOnReturn: 0n,
    };
    shares.set(batchId, share);
    share.rows.push(row);
    const original = index.originals.get(row);
    if (!original || !share.batch || row.receiptId !== first.receiptId || row.invocationId !== first.invocationId) {
      issue ??= "流水编号重复，或原流水、批次、调用与回执缺失或不一致。";
      continue;
    }
    const units = BigInt(row.units);
    // Each batch has one hold and at most one settlement and release.
    // Different operator reversals can refer to the same original settlement.
    if ((kind === "hold" && share.reserved) || (kind === "settle" && share.settled)
      || (kind === "release" && share.released) || (kind === "expire" && expiredReturns.has(original.id))) {
      issue ??= "同一批次存在重复的分摊或到期记录。";
      continue;
    }
    switch (kind) {
      case "hold": share.reserved = units; break;
      case "settle": share.settled = units; break;
      case "release": share.released = units; break;
      case "reverse": share.reversed += units; break;
      case "expire": expiredReturns.add(original.id); share.expiredOnReturn += units; break;
    }
  }
  const groups = Array.from(shares.values());
  if (!groups.length) issue = "本次动作已不在当前快照中。";
  let reserved = 0n, settled = 0n, released = 0n, reversed = 0n, expiredOnReturn = 0n;
  for (const share of groups) {
    share.rows.sort((a, b) => stage[a.kind] - stage[b.kind]);
    const cleared = share.settled + share.released;
    if (!share.reserved || (cleared !== 0n && cleared !== share.reserved) || share.reversed > share.settled) {
      issue ??= "预留与实结、释放未能对应，或冲正超过原实结。";
    }
    // batch_expiry may reflect a cancellation backdated after a return.
    // Only a fixed grant deadline is immutable and issued at exact millisecond
    // precision. A transaction starting at that boundary is already late.
    if (share.batch?.cancellationPolicy === "expire_at_end") {
      const deadline = Date.parse(share.batch.expiresAt);
      if (share.rows.some(row => (row.kind === "release" || row.kind === "reverse")
        && Date.parse(row.createdAt) >= deadline && !expiredReturns.has(row.id))) {
        issue ??= "退回时间已到批次期限，尚未找到对应的到期流水。";
      }
    }
    reserved += share.reserved;
    settled += share.settled;
    released += share.released;
    reversed += share.reversed;
    expiredOnReturn += share.expiredOnReturn;
  }
  // close_hold clears all of an action's allocations in one transaction.
  const pending = reserved - settled - released;
  if (pending !== 0n && pending !== reserved) issue ??= "同一动作只有部分预留得到核销。";
  if (first) issue ??= checkBatches(index, shares, first);
  if (!index.pending || (index.pending.get(effectId) ?? 0n) !== pending) issue ??= "预留记录与积分钱包不符。";
  const summary = issue ? null : {
    reserved, settled, released, reversed, expiredOnReturn, pending, net: pending ? null : settled - reversed,
  };
  return { groups, summary, issue };
}
