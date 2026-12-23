import {
  industryCommandSchema,
  industryDocumentIdentity,
  industryDocumentSchema,
  type IndustryBatch,
  type IndustryCommand,
  type IndustryDocument,
  type IndustryLine,
} from "@paperclipai/shared";
import { substantive } from "@/components/coordination/assistance-rules";
import { industryEvidenceKey } from "./batch-evidence";

export type ReconciliationDraft = {
  version: number;
  document: IndustryDocument;
  quantity: string;
  qualified: string;
  rejected: string;
};

export type ReconciliationRow = {
  line: IndustryLine;
  problem: string | null;
};

type Documents = Record<"receive" | "inspect", Map<string, ReconciliationRow>>;
type Registration = Extract<IndustryCommand, { action: "receive" | "inspect" }>;

function trackDocument(index: Map<string, ReconciliationRow>, document: IndustryDocument, row: ReconciliationRow) {
  const identity = industryDocumentIdentity(document);
  const previous = index.get(identity);
  if (previous) {
    previous.problem = row.problem = "同类凭证的单号和行位重复，请核对原单。";
  } else {
    index.set(identity, row);
  }
}

// Index only the records already visible in this batch. The service enforces
// uniqueness across the company, including batches the viewer cannot read.
function checkLine(row: ReconciliationRow, documents: Documents) {
  const { line } = row;
  const values = line.reconciliation;
  if (!values) {
    row.problem = "缺少数量和凭证记录，请刷新后核对。";
    return;
  }
  if (line.outcome === "unknown" && !line.evidence) row.problem = "该采购行缺少外部结果核实依据。";

  let received = 0;
  let qualified = 0;
  let rejected = 0;
  for (const arrival of values.arrivals) {
    trackDocument(documents.receive, arrival.document, row);
    received += arrival.quantity;
    let pending = arrival.quantity;
    for (const inspection of arrival.inspections) {
      trackDocument(documents.inspect, inspection.document, row);
      qualified += inspection.qualified;
      rejected += inspection.rejected;
      pending -= inspection.qualified + inspection.rejected;
    }
    if (pending < 0 || pending !== arrival.pending) row.problem = "单次到货的实收、检验和待检数量不符。";
  }
  if (received > line.quantity || received !== values.received || line.quantity - received !== values.outstanding) {
    row.problem = "采购数量与到货凭证、未交数量不符。";
  } else if (qualified !== values.qualified || rejected !== values.rejected || received - qualified - rejected !== values.pending) {
    row.problem = "到货数量与合格、不合格、待检数量不符。";
  }
}

export function reconciliationIndex(lines: IndustryLine[]) {
  const documents: Documents = { receive: new Map(), inspect: new Map() };
  const rows: ReconciliationRow[] = [];
  for (const line of lines) {
    if (line.status !== "registered") continue;
    const row = { line, problem: null };
    checkLine(row, documents);
    rows.push(row);
  }
  return { rows, documents };
}

type Roster = Pick<IndustryBatch, "roles" | "assignments">;
type DutyRole = "follow" | "receive" | "inspect";

// A null directory means the viewer can only see their own assignments.
// For owners, even an empty directory is authoritative.
function duty(
  batch: Roster, userId: string, role: DutyRole, candidates: ReadonlyMap<string, string> | null, now: number,
) {
  const holder = batch.assignments.find(item => item.role === role);
  if (candidates === null && holder?.userId !== userId) return null;
  if (!holder) return { status: "vacant" } as const;
  const { expiresAt } = holder;
  if (!(Date.parse(expiresAt) > now)) return { status: "expired", expiresAt } as const;
  const mine = holder.userId === userId;
  if (holder.inactive || (candidates && !candidates.has(holder.userId)) || (mine && !batch.roles.includes(role))) {
    return { status: "unavailable", expiresAt } as const;
  }
  const name = mine ? "本人" : candidates?.get(holder.userId)?.trim() || "未命名成员";
  return { status: "active", name, mine, expiresAt } as const;
}

export function assigned(batch: Roster, userId: string, role: DutyRole) {
  return duty(batch, userId, role, null, Date.now())?.status === "active";
}

export function reconciliationDuties(
  batch: Roster, userId: string, candidates: ReadonlyMap<string, string> | null, now = Date.now(),
) {
  const resolve = (role: DutyRole) => duty(batch, userId, role, candidates, now);
  return { follow: resolve("follow"), receive: resolve("receive"), inspect: resolve("inspect") };
}

function quantity(text: string) {
  return /^\d{1,10}$/.test(text.trim()) ? Number(text) : NaN;
}

export function reconciliationCommand(
  userId: string,
  batch: Pick<IndustryBatch, "id" | "quoteId" | "version" | "roles" | "assignments" | "lines">,
  { line, problem }: ReconciliationRow,
  arrivalId: string | null,
  documents: Documents,
  draft: ReconciliationDraft,
): Registration | string {
  const action = arrivalId === null ? "receive" : "inspect";
  if (!assigned(batch, userId, action)) return "当前批次职责已变化，请刷新后核对。";
  if (draft.version !== batch.version) return "批次版本已变化，请先核对新版本。";
  const values = line.reconciliation;
  if (problem || !batch.lines.includes(line) || line.status !== "registered" || !values) {
    return "该行暂不能登记，请重新核对采购和到货记录。";
  }

  const parsed = industryDocumentSchema.safeParse(draft.document);
  if (!parsed.success) return "单据和凭证各项限 120 位，以字母或数字开头，仅可用英文字母、数字和 . - _ /。";
  const document = parsed.data;
  const evidence = document.evidence;
  if (![document.system, document.number, document.position, evidence.source, evidence.version].every(substantive)) {
    return "请按已有单据填写真实编号和版本，不能使用占位内容。";
  }
  if (documents[action].has(industryDocumentIdentity(document))) {
    return "本批次已登记过同类单据的这个行位。请查看原记录，更换凭证版本不能重复登记。";
  }
  const key = industryEvidenceKey(evidence);
  if (key === industryEvidenceKey(line.source) || key === industryEvidenceKey(line.document.evidence) ||
      (line.evidence && key === industryEvidenceKey(line.evidence))) {
    return "请提供本次独立凭证，不能沿用询价原件、采购凭证或采购核实依据。";
  }
  const common = {
    quoteId: batch.quoteId, batchId: batch.id, lineId: line.lineId, expectedVersion: draft.version, document,
  };
  let input: Registration;
  if (arrivalId === null) {
    const received = quantity(draft.quantity);
    if (!(received > 0 && received <= values.outstanding)) return "实收量须为正整数，且不能超过本行未交量。";
    input = { ...common, action: "receive", quantity: received };
  } else {
    const arrival = values.arrivals.find(item => item.id === arrivalId);
    if (!arrival || arrival.pending <= 0) return "这笔到货已无可登记的待检量，请核对到货凭证。";
    if (key === industryEvidenceKey(arrival.document.evidence)) return "请提供独立的检验凭证，不能沿用到货凭证。";
    const qualified = quantity(draft.qualified);
    const rejected = quantity(draft.rejected);
    const inspected = qualified + rejected;
    if (!(inspected > 0 && inspected <= arrival.pending)) {
      return "合格与不合格须分别填写非负整数，合计须大于零且不能超过这笔到货的待检量。";
    }
    input = { ...common, action: "inspect", arrivalId, qualified, rejected };
  }
  return industryCommandSchema.safeParse(input).success ? input : "登记内容未通过校验，请核对数量、单据代号及版本。";
}
