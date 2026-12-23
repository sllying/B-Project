export type KnowledgeTimeline = Readonly<{
  effectiveFrom: string;
  effectiveUntil: string | null;
  knownFrom: string;
  knownUntil: string | null;
}>;

export type KnowledgeAsOf = Readonly<{ effectiveAt: string; knownAt: string }>;

// Fixed precision for comparison only. Date.parse would silently discard
// PostgreSQL's sub-millisecond digits and can roll invalid dates into next month.
function instant(value: string) {
  if (typeof value !== "string") throw new RangeError("Invalid knowledge rule UTC instant");
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(value);
  if (!match) throw new RangeError("Invalid knowledge rule UTC instant");
  const seconds = match[1] + ".000Z";
  const date = new Date(seconds);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== seconds) {
    throw new RangeError("Invalid knowledge rule UTC instant");
  }
  return match[1] + "." + (match[2] ?? "").padEnd(9, "0") + "Z";
}

function window(from: string, until: string | null) {
  const start = instant(from);
  const end = until === null ? null : instant(until);
  if (end !== null && start >= end) throw new RangeError("Empty knowledge rule time range");
  return { start, end };
}

function contains(range: ReturnType<typeof window>, at: string) {
  return range.start <= at && (range.end === null || at < range.end);
}

/** Both clocks are supplied by the caller, including for a historical replay. */
export function activeAt(query: KnowledgeAsOf) {
  const effective = instant(query.effectiveAt);
  const known = instant(query.knownAt);
  return (rule: KnowledgeTimeline) => {
    const business = window(rule.effectiveFrom, rule.effectiveUntil);
    const knowledge = window(rule.knownFrom, rule.knownUntil);
    return contains(business, effective) && contains(knowledge, known);
  };
}

function iso(key: string) {
  return key.replace(/(\.\d{3}\d*?)0+Z$/, "$1Z");
}

function overlap(left: ReturnType<typeof window>, right: ReturnType<typeof window>) {
  const start = left.start > right.start ? left.start : right.start;
  const end = left.end === null || (right.end !== null && right.end < left.end) ? right.end : left.end;
  if (end !== null && start >= end) return null;
  return { start: iso(start), end: end === null ? null : iso(end) };
}

export function intersectTimelines(a: KnowledgeTimeline, b: KnowledgeTimeline): KnowledgeTimeline | null {
  const business = overlap(window(a.effectiveFrom, a.effectiveUntil), window(b.effectiveFrom, b.effectiveUntil));
  const knowledge = overlap(window(a.knownFrom, a.knownUntil), window(b.knownFrom, b.knownUntil));
  if (!business || !knowledge) return null;
  return {
    effectiveFrom: business.start,
    effectiveUntil: business.end,
    knownFrom: knowledge.start,
    knownUntil: knowledge.end,
  };
}
