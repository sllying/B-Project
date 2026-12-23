import {
  KNOWLEDGE_PREVIEW_MAX_AGE_MS, knowledgeCommandSchema,
  type KnowledgeBoard, type KnowledgeCommand, type KnowledgeDecision, type KnowledgeLine, type KnowledgePreview,
  type KnowledgeResolution, type KnowledgeSource, type KnowledgeVersion,
} from "@paperclipai/shared";
import { currentAccess, sameSource, type KnowledgeTarget } from "@/api/knowledge";

export const actions = {
  propose: "提交提案", approve: "核实并发布", reject: "退回提案", withdraw: "撤回提案",
  revoke: "撤销版本", confirm: "内部留档",
} satisfies Record<KnowledgeCommand["action"], string>;

export const outcomes = {
  allow: "按现有权限可继续核对", hold: "暂停，转人工核实", conflict: "规则冲突",
  none: "没有适用规则", manual: "依据不可完整核实，转人工",
} satisfies Record<KnowledgeResolution["status"], string>;

export function rowLabel(line: KnowledgeLine) {
  return "R" + String(line.lineNo).padStart(2, "0");
}

export function indexBoard(board: KnowledgeBoard, target: KnowledgeTarget) {
  const lines = new Map(board.lines.map(line => {
    const signed = target.lines.get(line.lineId)!;
    return [line.lineId, { ...line, sku: signed.sku.trim().normalize("NFC"), unit: signed.unit.trim().normalize("NFC") }];
  }));
  const versions = new Map(board.versions.map(v => [v.id, v]));
  return { lines, versions, board };
}
export type Index = ReturnType<typeof indexBoard>;
export type Row = KnowledgeLine & { sku: string; unit: string };
export type Controls = {
  index: Index;
  disabled: boolean;
  run: (command: KnowledgeCommand) => void;
};

export function localRow(index: Index, source: KnowledgeSource) {
  const row = index.lines.get(source.lineId);
  return sameSource(row, source) ? row : undefined;
}

export const reviewStates = {
  changed: "需复查", visible: "当前可见留档", missing: "未见留档", incomplete: "依据不完整",
};

function reviewState(row: Row, latest?: KnowledgeDecision): { state: keyof typeof reviewStates; reason?: string } {
  if (!latest) return { state: "missing" };
  if (!sameSource(row, latest.source)) {
    return { state: "incomplete", reason: "签验行版本或证据与留档不符。" };
  }
  // The version list has its own display limit. Only the server can say
  // whether the evidence behind this decision is still fully visible.
  if (latest.impact === "manual" || !latest.versionIds.length) {
    return { state: "incomplete", reason: "留档依据需人工核实。" };
  }
  return latest.impact === "changed"
    ? { state: "changed", reason: "原业务时点的结论或命中版本已变化。" }
    : { state: "visible", reason: "原业务时点的依据一致。" };
}

// Match the history window's knownAt / id ordering, independently of the
// reassessment clock. Never fall back to an older allow on a source mismatch.
export function reviewRows({ board, lines }: Index) {
  if (!currentAccess(board)) return [];
  const latest = new Map<string, KnowledgeDecision>();
  if (board.canManage) {
    for (const decision of board.decisions) {
      const { quoteId, lineId } = decision.source;
      if (quoteId !== board.quoteId || !lines.has(lineId)) continue;
      const prior = latest.get(lineId);
      const delta = prior ? Date.parse(decision.knownAt) - Date.parse(prior.knownAt) : 0;
      if (!prior || delta > 0 || (delta === 0 && decision.id > prior.id)) latest.set(lineId, decision);
    }
  }
  return Array.from(lines.values(), (row, position) => ({
    row, position, sku: row.sku.toLowerCase(),
    ...(board.canManage ? reviewState(row, latest.get(row.lineId)) : { state: null, reason: undefined }),
  }));
}

export function utcInput(value: string) {
  // datetime-local components represent the labelled UTC clock, independent
  // of the browser offset. Do not silently roll an invalid calendar date.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?$/.test(value)) return null;
  const seconds = value.length === 16 ? value + ":00" : value;
  const ms = Date.parse(seconds + "Z");
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19) === seconds.slice(0, 19) ? iso : null;
}

function quantity(value: string) {
  return /^[1-9]\d{0,9}$/.test(value) ? Number(value) : NaN;
}

export function proposal(line: KnowledgeLine, form: FormData) {
  const until = String(form.get("until") ?? "");
  const end = until ? utcInput(until) : null;
  if (until && !end) return undefined;
  return knowledgeCommandSchema.safeParse({
    action: "propose", quoteId: line.quoteId, lineId: line.lineId, lineVersion: line.lineVersion,
    customerScope: form.get("customerScope"), minQuantity: quantity(String(form.get("min"))),
    maxQuantity: quantity(String(form.get("max"))), outcome: form.get("outcome"),
    effectiveFrom: utcInput(String(form.get("from"))), effectiveUntil: end,
    supersedesVersionId: form.get("supersedes") || null,
    evidenceVerified: form.get("evidence") === "on", boundaryVerified: form.get("boundary") === "on",
  }).data;
}

// A shortlist of explicit replacement targets, never used to resolve rules.
// Customer identity and intersections across quotes are server-only checks.
export function possibleReplacement(index: Index, line: Row, value: KnowledgeVersion) {
  if (value.knownUntil !== null) return false;
  if (value.source.quoteId !== line.quoteId) return index.board.canManage;
  const other = localRow(index, value.source);
  return other?.sku === line.sku && other.unit === line.unit;
}

export function canAct(index: Index, command: KnowledgeCommand, preview?: KnowledgePreview | null) {
  const { board, versions } = index;
  if (!currentAccess(board) || board.quoteId !== command.quoteId) return false;
  if ("candidateId" in command) {
    const item = board.candidates.find(c => c.id === command.candidateId);
    if (!item || !localRow(index, item.source) || item.status !== "pending" || item.version !== command.expectedVersion) return false;
    return command.action === "withdraw" ? item.mine && item.canWithdraw : board.canManage && !item.mine && item.canReview;
  }
  if (command.action === "revoke") {
    const v = versions.get(command.versionId);
    return board.canManage && !!v?.canRevoke && !v.knownUntil && !!localRow(index, v.source);
  }
  const row = index.lines.get(command.lineId);
  if (!row || row.lineVersion !== command.lineVersion) return false;
  if (command.action === "confirm") {
    const checked = preview && confirmation(board, row, preview);
    return checked?.action === "confirm" && checked.previewedAt === command.previewedAt
      && checked.previewDigest === command.previewDigest;
  }
  if (!command.supersedesVersionId) return true;
  const version = versions.get(command.supersedesVersionId);
  return !!version && possibleReplacement(index, row, version);
}

export function previewDeadline(value: KnowledgePreview) {
  return Math.min(Date.parse(value.previewedAt) + KNOWLEDGE_PREVIEW_MAX_AGE_MS,
    value.accessExpiresAt ? Date.parse(value.accessExpiresAt) : Infinity);
}

export function confirmation(board: KnowledgeBoard, row: KnowledgeLine, value: KnowledgePreview): KnowledgeCommand | null {
  if (!board.canManage || !currentAccess(board) || value.companyId !== board.companyId
    || value.viewerRevision !== board.viewerRevision || board.quoteId !== row.quoteId || !sameSource(row, value.source)
    || value.mode !== "current" || value.status !== "allow" || value.conflict || !value.versionIds.length
    || !value.previewDigest || !(previewDeadline(value) > Date.now())) return null;
  return {
    action: "confirm", quoteId: row.quoteId, lineId: row.lineId, lineVersion: row.lineVersion,
    previewedAt: value.previewedAt, previewDigest: value.previewDigest,
  };
}
