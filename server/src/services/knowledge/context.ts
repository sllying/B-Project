import type { knowledgeVersions } from "@paperclipai/db";
import type { KnowledgeSource, KnowledgeVersion } from "@paperclipai/shared";
import { conflict } from "../../errors.js";
import type { CoordinationContext } from "../coordination/context.js";

// A single P2 transaction owns the request key (if present), company rule
// graph, Issue and finalized quote, in that order. No pricing connection.
export type KnowledgeContext = CoordinationContext & {
  issueId: string;
  quoteId: string;
  quoteVersion: number;
};

export function ruleLimit() {
  return conflict("规则数量或计算量超限，请由企业所有者核对规则", { code: "knowledge_rule_limit" });
}

type Rule = Pick<typeof knowledgeVersions.$inferSelect,
  "id" | "customerDigest" | "minQuantity" | "maxQuantity" | "outcome" |
  "effectiveFrom" | "effectiveUntil" | "supersedesVersionId">;

// Only the source reference and public terms travel to the board or a
// conflict card. Never spread a DB row or the signed P1 line into a result.
export function projectRule(row: Rule, source: KnowledgeSource) {
  return {
    id: row.id, source, customerScope: row.customerDigest === null ? "all" as const : "source" as const,
    minQuantity: row.minQuantity, maxQuantity: row.maxQuantity, outcome: row.outcome,
    effectiveFrom: row.effectiveFrom.toISOString(), effectiveUntil: row.effectiveUntil?.toISOString() ?? null,
    supersedesVersionId: row.supersedesVersionId,
  };
}

export function projectVersion(
  row: Rule & { knownFrom: Date; knownUntil: Date | null }, source: KnowledgeSource, canRevoke: boolean,
): KnowledgeVersion {
  return {
    ...projectRule(row, source),
    knownFrom: row.knownFrom.toISOString(), knownUntil: row.knownUntil?.toISOString() ?? null,
    canRevoke: canRevoke && row.knownUntil === null,
  };
}
