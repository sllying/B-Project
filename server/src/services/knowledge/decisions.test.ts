import { randomUUID } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import { knowledgeDecisions, knowledgeVersions } from "@paperclipai/db";
import {
  KNOWLEDGE_PREVIEW_MAX_AGE_MS, knowledgeDecisionSchema, knowledgePreviewSchema, type KnowledgePreview,
} from "@paperclipai/shared";
import type { KnowledgeContext } from "./context.js";
import { preview, record } from "./decisions.js";
import { decisionHistory } from "./impact.js";
import { projectResolution, resolvePoint, toRuleVersion } from "./resolve.js";
import { projectSource, signedSource, type SignedSource } from "./sources.js";
import { activeAt } from "./timeline.js";

vi.mock("../quote-access.js", () => ({
  accessFor: async () => ({ capabilities: { finalize: true }, accessExpiresAt: null }),
}));
vi.mock("../industry/access.js", () => ({}));

type Version = typeof knowledgeVersions.$inferSelect;
const companyId = randomUUID();
const quoteId = randomUUID();
const input = { quoteId, lineId: randomUUID(), lineVersion: 4, mode: "current" } as const;
const start = new Date("2026-01-01T00:00:00Z");
const business = new Date("2026-02-15T00:00:00Z");
const later = new Date("2026-03-10T00:00:00Z");
const at = { effectiveAt: business.toISOString(), knownAt: business.toISOString() };
const clock = (ms: number) => new Date(business.getTime() + ms);

function rule(change: Partial<Version> = {}): Version {
  return {
    id: randomUUID(), companyId, ruleType: "purchase_commitment", domain: "procurement", authority: 2,
    product: "Café", unit: "盒", minQuantity: 1, maxQuantity: 100, customerDigest: null,
    effectiveFrom: start, effectiveUntil: null, knownFrom: start, knownUntil: null,
    supersedesVersionId: null, outcome: "allow", revokedByUserId: null, revokedGeneration: null,
    ...change,
  };
}

function confirm(result: KnowledgePreview) {
  return {
    action: "confirm" as const, quoteId, lineId: input.lineId, lineVersion: input.lineVersion,
    previewedAt: result.previewedAt, previewDigest: result.previewDigest!,
  };
}

// Real Drizzle projections, P1 signed-line mapping and shared validators.
// Supply the rows a scoped transaction can read. No PG locks or triggers here.
async function fixture(...rules: Version[]) {
  const member = { userId: randomUUID(), generation: randomUUID(), role: "owner" as const };
  const id = randomUUID();
  const state = {
    rules, now: business, insertedAt: clock(1), used: false, hidden: new Set<string>(),
    quantity: 85, original: [] as string[], versionQueries: [] as { sql: string; args: unknown[] }[],
    inserts: [] as unknown[][],
  };
  let line: SignedSource;
  const tx = drizzle(async (sql, args) => {
    if (sql.includes("knowledge.current_time")) return { rows: [{ ms: String(state.now.getTime()) }] };
    if (sql.includes('from "quotes"')) {
      return { rows: [sql.includes('"customer"') ? ["private customer"] : [quoteId, companyId, member.userId]] };
    }
    if (sql.includes('from "quote_lines"')) {
      const row = [input.lineId, input.lineVersion, { source: "private evidence", version: "original" }];
      return { rows: [[...row, 2, "Cafe\u0301", "盒", state.quantity]] };
    }
    if (sql.includes('from "knowledge"."versions"')) {
      state.versionQueries.push({ sql, args });
      const active = activeAt({ effectiveAt: args[2], knownAt: args[4] });
      const fields = Object.keys(getTableColumns(knowledgeVersions)) as (keyof Version)[];
      return { rows: state.rules.filter((v) => active(toRuleVersion(v))).map((v) => fields.map((key) => v[key])) };
    }
    if (sql.includes('from "knowledge"."candidates"')) {
      return { rows: args.slice(2).filter((key) => !state.hidden.has(key)).map((key) => [
        companyId, key, quoteId, line.lineId, line.lineVersion, line.evidenceVersionDigest, line.evidenceDigest,
        member.userId, member.generation,
      ]) };
    }
    if (sql.startsWith('insert into "knowledge"."decisions"')) {
      state.inserts.push(args);
      return { rows: [[id, state.insertedAt, state.insertedAt]] };
    }
    if (sql.includes('from "knowledge"."decisions"')) {
      if (sql.includes('"preview_digest"')) return { rows: state.used ? [[id]] : [] };
      return { rows: [[id, quoteId, line.lineId, line.lineVersion, line.evidenceVersionDigest, line.evidenceDigest,
        business, business, state.original]] };
    }
    throw new Error("Unexpected query");
  });
  const ctx = {
    ...member, member, tx, companyId, issueId: randomUUID(), quoteId, quoteVersion: 3,
    viewerRevision: "a".repeat(64), accessExpiresAt: null,
  } as unknown as KnowledgeContext;
  line = await signedSource(ctx, input.lineId, input.lineVersion);
  return { ctx, state, line, id };
}

describe("purchase rule resolution", () => {
  it("reads only the complete company/type time slice, and probes the extra row before scope filtering", async () => {
    const { ctx, state } = await fixture(rule());
    await preview(ctx, input);
    const [{ sql, args }] = state.versionQueries;
    expect(args).toEqual([companyId, "purchase_commitment", at.effectiveAt, at.effectiveAt, at.knownAt, at.knownAt, 1025]);
    expect(sql).not.toContain("join");
    const where = sql.split(" where ")[1];
    for (const axis of ["effective", "known"]) {
      expect(where).toContain(`"${axis}_from" <=`);
      expect(where).toContain(`"${axis}_until" >`);
    }
    expect(where).not.toMatch(/customer|product|unit|quantity/);
    state.rules.push(...Array.from({ length: 1024 }, () => rule({ product: "elsewhere" })));
    await expect(preview(ctx, input)).rejects.toMatchObject({ status: 409, details: { code: "knowledge_rule_limit" } });
  });

  it("splits a conflict at a narrower exception, including both quantity edges and the local replacement", async () => {
    const a = rule();
    const b = rule({ outcome: "hold", minQuantity: 80, maxQuantity: 150 });
    const exception = rule({ minQuantity: 90, maxQuantity: 92 });
    const { ctx, state, line } = await fixture(a, b, exception);
    const check = (quantity: number) => resolvePoint(companyId, state.rules, { ...line, quantity }, at);
    expect(check(79).status).toBe("allow");
    for (const n of [80, 89]) expect(check(n).conflict).toEqual({ minQuantity: 80, maxQuantity: 89 });
    expect(check(90).status).toBe("allow");
    expect(check(92).status).toBe("allow");
    for (const n of [93, 100]) expect(check(n).conflict).toEqual({ minQuantity: 93, maxQuantity: 100 });
    expect(check(101).status).toBe("hold");
    const card = knowledgePreviewSchema.parse(await preview(ctx, input));
    expect(card.versionIds).toEqual([a.id, b.id].sort());
    expect(card.conflict?.versions.map((v) => v.id)).toEqual(card.versionIds);
    expect(card.previewDigest).toBeNull();
    state.rules.push(rule({ minQuantity: 80, maxQuantity: 150, supersedesVersionId: b.id }));
    expect(check(85).status).toBe("allow");
    expect(check(151).status).toBe("none");
  });

  it("keeps a dense conflict local in both preview and impact replay across disjoint exceptions", async () => {
    const { ctx, state, line } = await fixture();
    const broad = Array.from({ length: 400 }, (_, i) => rule({
      customerDigest: line.customer, maxQuantity: 1000, outcome: i % 2 ? "hold" : "allow",
      knownFrom: i === 0 ? start : later,
    }));
    const exceptions = Array.from({ length: 15 }, (_, i) => rule({
      customerDigest: line.customer, minQuantity: 10 * (i + 1), maxQuantity: 10 * (i + 1),
      knownFrom: later, outcome: "hold",
    }));
    state.rules = [...broad, ...exceptions];
    state.original = [broad[0].id];
    state.now = later;
    state.quantity = 5;
    const expected = {
      status: "conflict", versionIds: broad.map((row) => row.id).sort(), conflict: { minQuantity: 1, maxQuantity: 9 },
    };
    expect(knowledgePreviewSchema.parse(await preview(ctx, input))).toMatchObject({ ...expected, previewDigest: null });
    const history = await decisionHistory(ctx);
    expect(knowledgeDecisionSchema.parse(history.decisions[0])).toMatchObject({
      impact: "changed", versionIds: state.original, reassessment: expected,
    });
    const check = (quantity: number) => resolvePoint(companyId, state.rules, { ...line, quantity }, {
      ...at, knownAt: later.toISOString(),
    });
    expect(check(10).status).toBe("hold");
    expect(check(15).conflict).toEqual({ minQuantity: 11, maxQuantity: 19 });
    expect(check(151).conflict).toEqual({ minQuantity: 151, maxQuantity: 1000 });
    state.hidden.add(exceptions[14].id);
    expect(await preview(ctx, input)).toMatchObject({ status: "manual", versionIds: [], conflict: null });

    // Fully retired exceptions add evidence, but no longer split the conflict.
    state.rules = [...exceptions, ...broad.map((row, i) => ({
      ...row, knownFrom: later, supersedesVersionId: exceptions[i]?.id ?? null,
    }))];
    const retired = check(5);
    expect(retired.conflict).toEqual({ minQuantity: 1, maxQuantity: 1000 });
    expect(retired.inputs).toEqual(state.rules.map((row) => row.id).sort());
  });

  it("crosses shadowed cuts but stops when a retired intermediary changes the conflict winners", async () => {
    const target = rule({ outcome: "hold" });
    const bridge = rule({ minQuantity: 40, maxQuantity: 60, supersedesVersionId: target.id });
    const successor = rule({ outcome: "hold", supersedesVersionId: bridge.id });
    // At 40 one winner returns while another leaves. The count stays the same.
    const other = rule({ outcome: "hold" });
    const previous = rule({ maxQuantity: 39, supersedesVersionId: other.id });
    const broad = rule({ maxQuantity: 110 });
    const left = rule({ minQuantity: 25, maxQuantity: 25, supersedesVersionId: broad.id });
    const right = rule({ minQuantity: 75, maxQuantity: 75, supersedesVersionId: broad.id });
    const { state, line } = await fixture(target, bridge, successor, other, previous,
      rule({ supersedesVersionId: previous.id }), broad, left, right,
      rule({ supersedesVersionId: left.id }), rule({ supersedesVersionId: right.id }));
    const check = (quantity: number) => resolvePoint(companyId, state.rules, { ...line, quantity }, at);
    expect(check(20).conflict).toEqual({ minQuantity: 1, maxQuantity: 39 });
    expect(check(50).conflict).toEqual({ minQuantity: 40, maxQuantity: 60 });
    expect(check(90).conflict).toEqual({ minQuantity: 61, maxQuantity: 100 });
  });

  it("charges both neighbours against one limit and never returns a partial conflict band", async () => {
    const { line } = await fixture();
    const rows = Array.from({ length: 830 }, (_, i) => rule({ outcome: i % 2 ? "hold" : "allow" }));
    const left = rule({ minQuantity: 10, maxQuantity: 10, supersedesVersionId: rows[0].id });
    const right = rule({ minQuantity: 20, maxQuantity: 20, supersedesVersionId: rows[1].id });
    rows.push(left, right);
    const check = (quantity: number) => resolvePoint(companyId, rows, { ...line, quantity }, at);
    // Visible narrow peers necessarily break the band, without further scans.
    expect(check(15).conflict).toEqual({ minQuantity: 11, maxQuantity: 19 });
    // Once retired, their own edges still require checking the adjacent winners.
    rows[2].supersedesVersionId = left.id;
    rows[3].supersedesVersionId = right.id;
    expect(check(5).conflict).toEqual({ minQuantity: 1, maxQuantity: 9 });
    expect(() => check(15)).toThrow(expect.objectContaining({
      status: 409, details: { code: "knowledge_rule_limit" },
    }));
  });

  it("never drops an inaccessible conflict or leaks hidden predecessor IDs", async () => {
    const a = rule({ supersedesVersionId: randomUUID() });
    const b = rule({ outcome: "hold" });
    const { ctx, state, line } = await fixture(a, b);
    state.hidden.add(b.id);
    const result = await preview(ctx, input);
    expect(result).toMatchObject({ status: "manual", versionIds: [], conflict: null, previewDigest: null });
    expect(JSON.stringify(result)).not.toContain(b.id);
    const full = new Map([a, b].map((r) => [r.id, projectSource(line)]));
    const visible = projectResolution(resolvePoint(companyId, [a, b], line, at), full);
    expect(visible.conflict?.versions.every((v) => v.supersedesVersionId === null)).toBe(true);
    state.rules = [a, { ...b, product: "elsewhere" }];
    expect((await preview(ctx, input)).status).toBe("allow");
  });

  it("does not reveal a hidden exception through a neighbouring conflict edge", async () => {
    const split = rule({ minQuantity: 90, maxQuantity: 95 });
    const { ctx, state } = await fixture(rule(), rule({ outcome: "hold", minQuantity: 80, maxQuantity: 150 }), split);
    state.hidden.add(split.id);
    expect(await preview(ctx, input)).toMatchObject({
      status: "manual", versionIds: [], conflict: null, previewDigest: null,
    });
    state.quantity = 79;
    expect((await preview(ctx, input)).status).toBe("allow");
  });

  it("requires exact selectors, rejects cross-company and malformed graphs even outside the queried scope", async () => {
    const { line } = await fixture();
    const a = rule({ product: "other" });
    const b = rule({ product: "other", supersedesVersionId: a.id });
    for (const rows of [[{ ...a, supersedesVersionId: b.id }, b], [a, a], [rule({ companyId: randomUUID() })]]) {
      expect(() => resolvePoint(companyId, rows, line, at)).toThrow();
    }
    for (const patch of [{ customer: "" }, { product: "" }, { unit: "" }, { quantity: 0 }, { quantity: 2147483648 }]) {
      expect(() => resolvePoint(companyId, [], { ...line, ...patch }, at)).toThrow();
    }
    const scoped = rule({ customerDigest: line.customer, minQuantity: 1, maxQuantity: 2147483647 });
    expect(resolvePoint(companyId, [scoped], { ...line, quantity: 2147483647 }, at).status).toBe("allow");
    expect(resolvePoint(companyId, [scoped], { ...line, customer: "a".repeat(64) }, at).status).toBe("none");
  });
});

describe("internal purchase check", () => {
  it("binds the actor and original line, records the sorted allow manifest once and replays the insert time", async () => {
    const a = rule();
    const b = rule();
    const { ctx, state, line, id } = await fixture(a, b);
    const result = knowledgePreviewSchema.parse(await preview(ctx, input));
    const command = confirm(result);
    expect(result.source).toEqual(projectSource(line));
    expect(JSON.stringify(result)).not.toMatch(/private|Café|盒|customer|product|unit/);
    expect(JSON.stringify(result)).not.toContain(line.customer);
    expect(result.versionIds).toEqual([a.id, b.id].sort());
    state.now = clock(10);
    state.insertedAt = clock(11);
    state.rules.reverse();
    await expect(record(ctx, command)).resolves.toEqual({ targetId: id, version: 1 });
    expect(state.versionQueries.map(({ args }) => args[2])).toEqual([
      business.toISOString(), clock(10).toISOString(), clock(11).toISOString(),
    ]);
    expect(state.inserts[0]).toEqual(expect.arrayContaining([
      companyId, quoteId, line.lineId, line.lineVersion, line.evidenceVersionDigest, line.evidenceDigest,
      ctx.userId, ctx.generation, command.previewDigest, command.previewedAt,
      knowledgeDecisions.versionIds.mapToDriverValue(result.versionIds),
    ]));
    expect(state.inserts[0]).not.toContain(line.customer);
    state.used = true;
    await expect(record(ctx, command)).rejects.toMatchObject({ status: 412 });
    expect(state.inserts).toHaveLength(1);
  });

  it("never attests absence, a hold, a conflict, or a historical preview, including on an exact time boundary", async () => {
    const a = rule({ effectiveUntil: clock(1) });
    const b = rule({ outcome: "hold", effectiveFrom: clock(1), knownUntil: clock(2) });
    const { ctx, state } = await fixture(a, b);
    const first = await preview(ctx, input);
    expect(first.previewDigest).toMatch(/^[a-f0-9]{64}$/);
    // The trigger returned a later instant despite our pre-insert check.
    await expect(record(ctx, confirm(first))).rejects.toMatchObject({ status: 412 });
    expect(state.inserts).toHaveLength(1);
    state.now = clock(1);
    expect(await preview(ctx, input)).toMatchObject({ status: "hold", previewDigest: null });
    await expect(record(ctx, confirm(first))).rejects.toMatchObject({ status: 412 });
    state.now = clock(2);
    expect(await preview(ctx, input)).toMatchObject({ status: "none", previewDigest: null });
    await expect(record(ctx, confirm(first))).rejects.toMatchObject({ status: 412 });
    const old = await preview(ctx, { ...input, mode: "historical", ...at });
    expect(old).toMatchObject({ status: "allow", versionIds: [a.id], previewDigest: null });
    await expect(preview(ctx, { ...input, mode: "historical", ...at, knownAt: later.toISOString() }))
      .rejects.toMatchObject({ status: 422 });
    state.rules = [rule(), rule({ outcome: "hold" })];
    await expect(record(ctx, confirm(first))).rejects.toMatchObject({ status: 412 });
    expect(state.inserts).toHaveLength(1);
  });

  it("cannot reuse a fresh allow after session, authority, input or rule changes", async () => {
    const a = rule({ minQuantity: 80, maxQuantity: 90 });
    const { ctx, state } = await fixture(a);
    const command = confirm(await preview(ctx, input));
    await expect(record({ ...ctx, role: "operator" }, command)).rejects.toMatchObject({ status: 404 });
    await expect(preview({ ...ctx, role: "operator" }, input)).rejects.toMatchObject({ status: 404 });
    await expect(record({ ...ctx, viewerRevision: "b".repeat(64) }, command)).rejects.toMatchObject({ status: 412 });
    await expect(record({ ...ctx, quoteVersion: ctx.quoteVersion + 1 }, command)).rejects.toMatchObject({ status: 412 });
    await expect(record(ctx, { ...command, lineVersion: 3 })).rejects.toMatchObject({ status: 412 });
    state.quantity++;
    await expect(record(ctx, command)).rejects.toMatchObject({ status: 412 });
    state.quantity--;
    state.hidden.add(a.id);
    await expect(record(ctx, command)).rejects.toMatchObject({ status: 412 });
    state.hidden.clear();
    state.rules.push(rule());
    expect((await preview(ctx, input)).versionIds).toEqual([a.id]); // Same winner, new overlapping rule.
    await expect(record(ctx, command)).rejects.toMatchObject({ status: 412 });
    state.rules.pop();
    for (const ms of [-1, KNOWLEDGE_PREVIEW_MAX_AGE_MS]) {
      state.now = clock(ms);
      await expect(record(ctx, command)).rejects.toMatchObject({ status: 412 });
    }
    expect(state.inserts).toHaveLength(0);
  });

  it("keeps the original decision and identifies a late replacement at the original business instant", async () => {
    const a = rule();
    const replacement = rule({
      knownFrom: later, effectiveFrom: business, effectiveUntil: clock(1), supersedesVersionId: a.id,
    });
    const { ctx, state, line } = await fixture(a, replacement);
    state.original = [a.id];
    const history = async () => knowledgeDecisionSchema.parse((await decisionHistory(ctx, [line])).decisions[0]);
    expect(await history()).toMatchObject({ impact: "unchanged", versionIds: [a.id] });
    state.now = later;
    expect((await preview(ctx, input)).versionIds).toEqual([a.id]);
    expect(await history()).toMatchObject({
      ...at, impact: "changed", versionIds: [a.id],
      reassessment: { status: "allow", effectiveAt: at.effectiveAt, knownAt: later.toISOString(), versionIds: [replacement.id] },
    });
    state.rules = [a, rule({ ...replacement, id: randomUUID(), outcome: "hold" })];
    expect((await history()).reassessment.status).toBe("hold");
    state.rules = [a, replacement];
    state.hidden.add(replacement.id);
    expect(await history()).toMatchObject({
      versionIds: [a.id], impact: "manual", reassessment: { status: "manual", versionIds: [] },
    });
    state.hidden.clear();
    state.hidden.add(a.id);
    const hidden = await history();
    expect(hidden).toMatchObject({ impact: "manual", versionIds: [], reassessment: { status: "manual", versionIds: [] } });
    expect(JSON.stringify(hidden)).not.toContain(a.id);
    expect(state.original).toEqual([a.id]);
    expect(state.inserts).toHaveLength(0);
  });

  it("preserves a withdrawn version at its old recognition time and rechecks access even when no rule remains", async () => {
    const a = rule({ knownUntil: later });
    const { ctx, state, line } = await fixture(a);
    state.now = later;
    state.original = [a.id];
    expect(await preview(ctx, { ...input, mode: "historical", ...at })).toMatchObject({
      status: "allow", versionIds: [a.id], previewDigest: null,
    });
    const history = async () => knowledgeDecisionSchema.parse((await decisionHistory(ctx, [line])).decisions[0]);
    expect(await history()).toMatchObject({
      versionIds: [a.id], impact: "changed", reassessment: { status: "none", versionIds: [] },
    });
    state.hidden.add(a.id);
    expect(await history()).toMatchObject({
      versionIds: [], impact: "manual", reassessment: { status: "manual", versionIds: [] },
    });
    await expect(decisionHistory(ctx, [{ ...line, evidenceDigest: "0".repeat(64) }]))
      .rejects.toMatchObject({ status: 404 });
  });
});
