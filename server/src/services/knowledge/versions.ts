import { conflict } from "../../errors.js";
import { ruleLimit } from "./context.js";
import {
  intersectKnowledgeScopes, KNOWLEDGE_RULE_LIMITS, resolveKnowledgeRules, type KnowledgeRuleVersion,
} from "./scope.js";
import { intersectTimelines } from "./timeline.js";

export function checkReplacement(next: Omit<KnowledgeRuleVersion, "versionId">, prior: KnowledgeRuleVersion) {
  if (next.supersedesVersionId !== prior.versionId || prior.companyId !== next.companyId ||
      prior.ruleType !== next.ruleType || prior.authority !== next.authority ||
      prior.knownUntil !== null || prior.knownFrom > next.knownFrom ||
      !intersectTimelines(next, prior) || !intersectKnowledgeScopes(next.scope, prior.scope)) {
    throw conflict("请重新选择仍在用且适用范围和生效时间有交集的版本");
  }
}

type Changes = { start: KnowledgeRuleVersion[]; end: KnowledgeRuleVersion[] };

// A business window can span many mutually exclusive versions. Read the
// unrevoked graph ordered by start, cutting only at a *time*, never through
// one active graph. The next read includes all versions spanning that cut.
// All timestamps here are canonical UTC milliseconds from database Dates.
export async function replayPublication(
  next: KnowledgeRuleVersion,
  readWindow: (from: string, limit: number) => Promise<KnowledgeRuleVersion[]>,
) {
  const { companyId, ruleType, knownFrom: knownAt } = next;
  const { minQuantity, maxQuantity } = next.scope;
  const scope = {
    ...next.scope,
    minQuantity: Math.max(1, minQuantity - 1),
    maxQuantity: Math.min(2147483647, maxQuantity + 1),
  };
  const limit = KNOWLEDGE_RULE_LIMITS.versions + 1;
  let from = next.effectiveFrom;
  let remaining = KNOWLEDGE_RULE_LIMITS.work;
  for (;;) {
    const rows = await readWindow(from, limit);
    const until = rows.length === limit ? rows[limit - 1].effectiveFrom : next.effectiveUntil;
    if (rows.length > limit || (until !== null && until <= from)) throw ruleLimit();

    const events = new Map<string, Changes>();
    function at(instant: string) {
      let event = events.get(instant);
      if (!event) {
        event = { start: [], end: [] };
        events.set(instant, event);
      }
      return event;
    }
    at(from);
    for (const rule of rows) {
      if (rule.knownUntil !== null || rule.knownFrom > knownAt || rule.ruleType !== ruleType ||
          rule.companyId !== companyId) throw conflict("规则状态已变化，请刷新后重试");
      if (until !== null && rule.effectiveFrom >= until) continue;
      at(rule.effectiveFrom < from ? from : rule.effectiveFrom).start.push(rule);
      if (rule.effectiveUntil !== null && (until === null || rule.effectiveUntil < until)) {
        at(rule.effectiveUntil).end.push(rule);
      }
    }

    const active = new Map([[next.versionId, next]]);
    for (const effectiveAt of [...events.keys()].sort()) {
      const changes = events.get(effectiveAt)!;
      for (const rule of changes.end) active.delete(rule.versionId);
      for (const rule of changes.start) {
        if (active.has(rule.versionId)) throw conflict("规则版本重复，请核对后重试");
        active.set(rule.versionId, rule);
      }
      if (active.size >= limit) throw ruleLimit();

      // Include both quantity edges and the adjacent counterexamples. A
      // genuine conflict is publishable: point checks will hold just that
      // intersection. An incomplete or unevaluable partition must abort.
      const cells = resolveKnowledgeRules([...active.values()], { companyId, ruleType, scope, effectiveAt, knownAt });
      if (cells.some((cell) => (cell.scope.minQuantity < minQuantity || cell.scope.maxQuantity > maxQuantity) &&
          cell.versionIds.includes(next.versionId))) {
        throw conflict("规则超出提案的数量边界");
      }
      for (const edge of [minQuantity, maxQuantity]) {
        if (!cells.some((cell) => cell.scope.minQuantity <= edge && cell.scope.maxQuantity >= edge)) {
          throw conflict("无法核实提案的数量边界");
        }
      }
      // Bound repeated work across time slices as well as each resolver call.
      remaining -= active.size * (1 + cells.length) + cells.reduce((sum, cell) => sum + cell.versionIds.length ** 2, 0);
      if (remaining < 0) throw ruleLimit();
    }
    if (rows.length < limit) return;
    from = rows[limit - 1].effectiveFrom;
  }
}
