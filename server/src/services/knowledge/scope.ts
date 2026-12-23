import { activeAt, intersectTimelines, type KnowledgeAsOf, type KnowledgeTimeline } from "./timeline.js";

const selectors = ["customer", "product", "region", "unit"] as const;
type Selector = (typeof selectors)[number];

/**
 * Inclusive per-call limits. Lengths use UTF-16 code units, JSON depth starts
 * at zero. Work counts input rows before filtering, JSON values and key/string
 * lengths, candidates per quantity scan and partition node, the square of the
 * remaining peer count per cell and the canonical answer lengths of winners.
 * Exceeding any limit throws RangeError and invalidates the entire evaluation.
 */
export const KNOWLEDGE_RULE_LIMITS = Object.freeze({
  versions: 1024,
  labelLength: 256,
  conclusionDepth: 32,
  work: 2_000_000,
  cells: 4096,
});

class RuleBudget {
  private work = 0;

  charge(units: number) {
    this.work += units;
    if (this.work > KNOWLEDGE_RULE_LIMITS.work) throw new RangeError("Knowledge rule work limit exceeded");
  }
}

export type KnowledgeRuleScope = Readonly<{
  domain: string;
  customer?: string | null;
  product?: string | null;
  region?: string | null;
  unit?: string | null;
  minQuantity: number;
  maxQuantity: number;
}>;

type Scope = Required<KnowledgeRuleScope>;
type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

// One ruleType and domain decide one question. Only the normalized, mutually
// exclusive answer belongs in conclusion, never evidence, wording or metadata.
export type KnowledgeRuleVersion = KnowledgeTimeline & Readonly<{
  companyId: string;
  versionId: string;
  ruleType: string;
  scope: KnowledgeRuleScope;
  authority: 1 | 2 | 3;
  supersedesVersionId?: string | null;
  conclusion: Readonly<Record<string, JsonValue>>;
}>;

export type KnowledgeRuleQuery = KnowledgeAsOf & Readonly<{
  companyId: string;
  ruleType: string;
  scope: KnowledgeRuleScope;
}>;

type Version = Pick<KnowledgeRuleVersion, "versionId" | "authority" | "supersedesVersionId"> & {
  readonly scope: Scope;
  readonly answer: string;
};
type Exclusions = Partial<Record<Selector, readonly string[]>>;

export type KnowledgeRuleDecision = Readonly<{
  status: "applicable" | "conflict";
  versionIds: readonly string[];
  scope: Scope;
  // A wildcard minus the listed values on that axis. Never discard this
  // field when applying a decision to a range containing specific exceptions.
  exclude: Readonly<Exclusions>;
}>;

function label(value: string, normalize?: (text: string) => string) {
  if (typeof value !== "string") throw new RangeError("Invalid knowledge rule label");
  if (value.length > KNOWLEDGE_RULE_LIMITS.labelLength) throw new RangeError("Knowledge rule label limit exceeded");
  const result = normalize ? normalize(value.trim()) : value.trim();
  if (!result) throw new RangeError("Invalid knowledge rule label");
  if (result.length > KNOWLEDGE_RULE_LIMITS.labelLength) throw new RangeError("Knowledge rule label limit exceeded");
  return result;
}

function identifier(value: string) {
  if (label(value) !== value) throw new RangeError("Invalid knowledge rule identifier");
}

function selector(value?: string | null) {
  // Identifiers and units may be case sensitive. Only null/omitted means any.
  return value == null ? null : label(value, (text) => text.normalize("NFC"));
}

export function normalizeKnowledgeScope(scope: KnowledgeRuleScope): Scope {
  const { minQuantity, maxQuantity } = scope;
  if (!Number.isSafeInteger(minQuantity) || !Number.isSafeInteger(maxQuantity) ||
    minQuantity < 0 || minQuantity > maxQuantity) {
    throw new RangeError("Invalid knowledge rule quantity range");
  }
  return {
    domain: label(scope.domain, (text) => text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()),
    customer: selector(scope.customer),
    product: selector(scope.product),
    region: selector(scope.region),
    unit: selector(scope.unit),
    minQuantity: Math.max(0, minQuantity),
    maxQuantity: Math.max(0, maxQuantity),
  };
}

function intersection(a: Scope, b: Scope): Scope | null {
  const minQuantity = Math.max(a.minQuantity, b.minQuantity);
  const maxQuantity = Math.min(a.maxQuantity, b.maxQuantity);
  if (a.domain !== b.domain || minQuantity > maxQuantity ||
    selectors.some((key) => a[key] !== null && b[key] !== null && a[key] !== b[key])) return null;
  return {
    domain: a.domain,
    customer: a.customer ?? b.customer,
    product: a.product ?? b.product,
    region: a.region ?? b.region,
    unit: a.unit ?? b.unit,
    minQuantity,
    maxQuantity,
  };
}

export function intersectKnowledgeScopes(a: KnowledgeRuleScope, b: KnowledgeRuleScope): Scope | null {
  return intersection(normalizeKnowledgeScope(a), normalizeKnowledgeScope(b));
}

// Compare the original scopes. Clipping both to a point or to their common
// interval first would lose containment and can even reverse precedence.
function containsSelectors(outer: Scope, inner: Scope) {
  return outer.domain === inner.domain &&
    selectors.every((key) => outer[key] === null || outer[key] === inner[key]);
}

function contains(outer: Scope, inner: Scope) {
  return outer.minQuantity <= inner.minQuantity && outer.maxQuantity >= inner.maxQuantity &&
    containsSelectors(outer, inner);
}

// Compare JSON values once per version. JSONB can reorder object keys and
// normalize -0 to 0. Array order and scalar types must still be preserved.
function conclusionKey(value: JsonValue, budget: RuleBudget, depth = 0): string {
  if (depth > KNOWLEDGE_RULE_LIMITS.conclusionDepth) {
    throw new RangeError("Knowledge rule conclusion depth limit exceeded");
  }
  budget.charge(1 + (typeof value === "string" ? value.length : 0));
  if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  const child = (item: JsonValue) => conclusionKey(item, budget, depth + 1);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) items.push(child(item));
    return "[" + items.join(",") + "]";
  }
  if (typeof value !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new RangeError("Invalid knowledge rule conclusion");
  }
  const fields = value as Readonly<Record<string, JsonValue>>;
  const keys = Object.keys(fields);
  for (const key of keys) budget.charge(key.length);
  const entries = keys.sort().map((key) => JSON.stringify(key) + ":" + child(fields[key]));
  return "{" + entries.join(",") + "}";
}

function prepare(rule: KnowledgeRuleVersion, budget: RuleBudget): Version {
  if (![1, 2, 3].includes(rule.authority) || rule.supersedesVersionId === rule.versionId ||
    !rule.conclusion || typeof rule.conclusion !== "object" || Array.isArray(rule.conclusion) ||
    !Object.keys(rule.conclusion).length) throw new RangeError("Invalid knowledge rule version");
  return {
    versionId: rule.versionId,
    authority: rule.authority,
    supersedesVersionId: rule.supersedesVersionId,
    scope: normalizeKnowledgeScope(rule.scope),
    answer: conclusionKey(rule.conclusion, budget),
  };
}

function checkReplacements(versions: readonly Version[]) {
  const links = new Map(versions.map((v) => [v.versionId, v.supersedesVersionId]));
  if (links.size !== versions.length) throw new RangeError("Duplicate knowledge rule version");
  // A reference outside this authorized slice confers no precedence.
  for (const id of links.keys()) {
    const path = new Set<string>();
    let current: string | null | undefined = id;
    while (current && links.has(current)) {
      if (path.has(current)) throw new RangeError("Cyclic knowledge rule replacement");
      path.add(current);
      current = links.get(current);
    }
    for (const visited of path) links.delete(visited);
  }
}

// A rule covering the entire remaining scope sets a lower bound on authority.
// Discard weaker rules before their selectors can multiply into unrelated cells.
function contenders(versions: readonly Version[], scope: Scope) {
  let minimum = 1;
  for (const rule of versions) {
    if (rule.authority > minimum && contains(rule.scope, scope)) minimum = rule.authority;
  }
  return minimum === 1 ? versions : versions.filter((rule) => rule.authority >= minimum);
}

// Named exceptions cannot exhaust a wildcard. Among direct replacements
// covering every selector, adjacent closed bands can jointly retire a rule.
function fullyReplaced(target: Scope, replacements: Version[]) {
  let next = target.minQuantity;
  for (const { scope } of replacements.sort((a, b) => a.scope.minQuantity - b.scope.minQuantity)) {
    if (scope.minQuantity > next) break;
    if (scope.maxQuantity < next || !containsSelectors(scope, target)) continue;
    if (scope.maxQuantity >= target.maxQuantity) return true;
    next = scope.maxQuantity + 1;
  }
  return false;
}

function pruneReplacements(versions: readonly Version[], scope: Scope) {
  if (!versions.some((v) => v.supersedesVersionId)) return versions;
  const byId = new Map(versions.map((v) => [v.versionId, v]));
  const successors = new Map<Version, Version[]>();
  for (const rule of versions) {
    if (!rule.supersedesVersionId) continue;
    const old = byId.get(rule.supersedesVersionId);
    if (!old || old.authority !== rule.authority || !intersection(rule.scope, old.scope)) continue;
    const group = successors.get(old) ?? [];
    group.push(rule);
    successors.set(old, group);
  }
  const needed = new Set(versions.filter((rule) => {
    const newer = successors.get(rule);
    return !newer || !fullyReplaced(intersection(rule.scope, scope)!, newer);
  }));
  // B can still suppress A on a slice even if C fully retires B. Keep the
  // direct edges of every survivor, including those added during traversal.
  for (const rule of needed) {
    for (const next of successors.get(rule) ?? []) needed.add(next);
  }
  return [...needed];
}

// All versions here apply throughout the same cell, at the same two clocks.
// Remove replaced predecessors in one pass so A <- B <- C retires A and B.
function decide(
  versions: readonly Version[], scope: Scope, exclude: Exclusions, budget: RuleBudget,
): KnowledgeRuleDecision {
  const peers = contenders(versions, scope);
  const replaced = new Set(peers.map((rule) => rule.supersedesVersionId));
  const current = peers.filter((rule) => !replaced.has(rule.versionId));
  budget.charge(current.length ** 2);
  const winners = current.filter((a) => !current.some((b) =>
    contains(a.scope, b.scope) && !contains(b.scope, a.scope)));
  for (const winner of winners) budget.charge(winner.answer.length);
  const agree = winners.every((v) => v.answer === winners[0].answer);
  return {
    status: agree ? "applicable" : "conflict",
    versionIds: winners.map((v) => v.versionId).sort(),
    scope,
    exclude,
  };
}

function checkIdentity(companyId: string, version: KnowledgeRuleVersion) {
  if (version.companyId !== companyId) throw new RangeError("Invalid knowledge rule company");
  identifier(version.ruleType);
  identifier(version.versionId);
  if (version.supersedesVersionId != null) identifier(version.supersedesVersionId);
}

/** Pairwise preflight for a proposal. A third, stronger rule can still mask
 * part of this overlap. Use resolveKnowledgeRules for the actual decision. */
export function knowledgeRuleConflict(left: KnowledgeRuleVersion, right: KnowledgeRuleVersion) {
  identifier(left.companyId);
  checkIdentity(left.companyId, left);
  checkIdentity(left.companyId, right);
  if (left.ruleType !== right.ruleType) return null;
  const budget = new RuleBudget();
  budget.charge(2);
  const a = prepare(left, budget);
  const b = prepare(right, budget);
  const timeline = intersectTimelines(left, right);
  if (!timeline) return null;
  checkReplacements([a, b]);
  const scope = intersection(a.scope, b.scope);
  if (!scope) return null;
  const decision = decide([a, b], scope, {}, budget);
  return decision.status === "conflict" ? { ...decision, status: "conflict" as const, ...timeline } : null;
}

// Partition an unrestricted dimension into each named value and a disjoint
// remainder. Only descend into branches with matching rules.
function partition(
  versions: readonly Version[], scope: Scope, exclude: Exclusions, axis: number,
  output: KnowledgeRuleDecision[], budget: RuleBudget,
): void {
  if (!versions.length) return;
  budget.charge(versions.length);
  if (axis === selectors.length) {
    if (output.length >= KNOWLEDGE_RULE_LIMITS.cells) throw new RangeError("Knowledge rule cell limit exceeded");
    output.push(decide(versions, scope, exclude, budget));
    return;
  }
  const key = selectors[axis];
  if (scope[key] !== null) return partition(versions, scope, exclude, axis + 1, output, budget);

  const any: Version[] = [];
  const groups = new Map<string, Version[]>();
  for (const rule of pruneReplacements(contenders(versions, scope), scope)) {
    const value = rule.scope[key];
    if (value === null) any.push(rule);
    else {
      const group = groups.get(value) ?? [];
      group.push(rule);
      groups.set(value, group);
    }
  }
  const values = [...groups.keys()].sort();
  for (const value of values) {
    partition([...any, ...groups.get(value)!], { ...scope, [key]: value }, exclude, axis + 1, output, budget);
  }
  const remainder = values.length ? { ...exclude, [key]: values } : exclude;
  partition(any, scope, remainder, axis + 1, output, budget);
}

/**
 * Pass only currently authorized, approved immutable versions for this company.
 * Supply the complete type and time slice, including nonmatching scopes, so
 * duplicate IDs and cycles remain visible. Fetch up to the version limit + 1
 * to detect overflow. Never page, truncate or treat RangeError as clearance.
 * No clock, approval or permission is inferred here. For a point, supply exact
 * selectors and minQuantity = maxQuantity. Missing coverage returns no cell.
 * On success, only conflict cells block commitments or funds.
 */
export function resolveKnowledgeRules(
  versions: readonly KnowledgeRuleVersion[], query: KnowledgeRuleQuery,
): KnowledgeRuleDecision[] {
  if (!Array.isArray(versions)) throw new RangeError("Invalid knowledge rule versions");
  if (versions.length > KNOWLEDGE_RULE_LIMITS.versions) throw new RangeError("Knowledge rule version limit exceeded");
  const budget = new RuleBudget();
  budget.charge(versions.length);
  identifier(query.companyId);
  identifier(query.ruleType);
  const scope = normalizeKnowledgeScope(query.scope);
  const active = activeAt(query);
  const slice: Version[] = [];
  for (const rule of versions) {
    checkIdentity(query.companyId, rule);
    if (rule.ruleType !== query.ruleType || !active(rule)) continue;
    slice.push(prepare(rule, budget));
  }
  checkReplacements(slice);

  const matches = slice.filter((rule) => intersection(scope, rule.scope));
  const candidates = pruneReplacements(contenders(matches, scope), scope);
  const starts = new Set<number>();
  for (const rule of candidates) {
    starts.add(Math.max(rule.scope.minQuantity, scope.minQuantity));
    if (rule.scope.maxQuantity < scope.maxQuantity) starts.add(rule.scope.maxQuantity + 1);
  }
  const output: KnowledgeRuleDecision[] = [];
  const cuts = [...starts].sort((a, b) => a - b);
  for (let i = 0; i < cuts.length; i++) {
    const minQuantity = cuts[i];
    const maxQuantity = i + 1 < cuts.length ? cuts[i + 1] - 1 : scope.maxQuantity;
    budget.charge(candidates.length);
    const covering = candidates.filter((v) => v.scope.minQuantity <= minQuantity && v.scope.maxQuantity >= maxQuantity);
    partition(covering, { ...scope, minQuantity, maxQuantity }, {}, 0, output, budget);
  }
  return output;
}
