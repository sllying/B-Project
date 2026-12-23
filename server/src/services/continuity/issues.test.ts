import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONTINUITY_PAGE_SIZE, continuityCatalogItemSchema } from "@paperclipai/shared";
import { canActorReadProjectPrivacy, issueReadSqlCondition } from "../authorization.js";
import { invisible } from "../coordination/context.js";
import { issueAttachments, issueAttachmentVersion } from "./attachments.js";
import type { ContinuityContext } from "./context.js";
import { createVolume } from "./files.js";
import { issueCatalog, issueSnapshot } from "./issues.js";
import { sheetLine } from "./quotes.js";

const decide = vi.hoisted(() => vi.fn(async (_input: { action: string }) => ({ allowed: true })));
vi.mock("../authorization.js", async () => {
  const { sql } = await import("drizzle-orm");
  return {
    authorizationService: () => ({ decide }),
    issuePrivacyMode: () => "enforce",
    issueReadSqlCondition: vi.fn(async () => sql`true`),
    projectReadSqlCondition: vi.fn(async () => sql`true`),
    canActorReadProjectPrivacy: vi.fn(async () => true),
  };
});
vi.mock("./attachments.js", () => ({
  issueAttachmentVersion: vi.fn(async () => "aa"),
  issueAttachments: vi.fn(async () => {}),
}));

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const companyId = id(1), generation = id(2), issueId = id(3), quoteId = id(4), lineId = id(5);
const time = "2030-01-01T00:00:00.000Z";
const row = (key = issueId) => [key, 7, "done", 4, "medium", time, time, null, time, null];
const card = [id(6), 3, "accepted", null, time, time, false, false, null, null, null];
const quote = [quoteId, companyId, issueId, "creator-private", 3, "open", null, time, time];
const line = [lineId, 1, 3, "accepted", "accept", "accept", null, 4, "件"];
const prefix = `issue/${issueId}/`;

// Use Drizzle's actual SQL generation, row decoding and P1 capability check.
// The proxy supplies the results of reads only, without starting a database.
function view(options: {
  tasks?: unknown[][]; projectId?: string; hidden?: boolean; binding?: boolean;
  denyQuote?: boolean; quoteVersion?: number; lines?: unknown[][]; foreignDecision?: boolean;
  batch?: boolean; wrongArrival?: boolean; unbound?: boolean;
} = {}) {
  const statements: { query: string; args: unknown[] }[] = [];
  const tx = drizzle(async (query, args) => {
    statements.push({ query, args });
    if (query.includes('from "issues"')) return { rows: options.tasks ?? [row()] };
    if (query.includes('from "projects"')) return { rows: [[companyId, options.projectId, "private"]] };
    if (query.includes('from "project_access_members"')) return { rows: [[id(22)]] };
    if (query.includes('from "coordination"."cards"')) return { rows: options.hidden || options.unbound ? [] :
      [options.binding ? [...card.slice(0, 6), true, true, id(8), null, null] : card] };
    if (query.includes("coordination.has_card")) return { rows: [{ linked: !options.unbound }] };
    if (query.includes('from "coordination"."bindings"')) {
      return { rows: [[companyId, id(8), time, 1, time, "owner", generation, "岗位", "use", null, issueId, "owner", time, null]] };
    }
    if (query.includes('from "quotes"')) {
      if (options.unbound) return { rows: [] };
      if (query.includes('"quote_grants"')) return { rows: options.denyQuote ? [] : [[null, null, null]] };
      if (query.startsWith('select "issue_id" from')) return { rows: [[issueId]] };
      if (query.startsWith('select "version" from')) return { rows: [[3]] };
      const header = [...quote];
      if (options.quoteVersion) header[4] = options.quoteVersion;
      if (options.batch) { header[5] = "finalized"; header[6] = time; }
      return { rows: [header] };
    }
    if (query.includes('from "industry"."batches"')) return { rows: [[id(11), 4, 3, time]] };
    if (query.includes('from "industry"."lines"')) return { rows: [[id(11), 1, time, lineId, 3, 4, "registered"]] };
    if (query.includes('from "industry"."arrivals"')) return { rows: [[id(11), 2, time, id(12), lineId, 3]] };
    if (query.includes('from "industry"."inspections"')) {
      return { rows: [[id(11), 3, time, id(13), lineId, options.wrongArrival ? id(23) : id(12), 2, 1]] };
    }
    if (query.includes('from "industry"."reports"')) return { rows: [[id(11), 4, time, id(14), time, "submitted"]] };
    if (query.includes('from "activity_log"')) return { rows: [[id(7), "issue.created", time]] };
    if (query.includes('from "status_decisions"')) return { rows: [] };
    if (query.includes('from "coordination"."deliveries"')) return { rows: [[id(9), 3, time, "accept"]] };
    if (query.includes('from "quote_lines"')) return { rows: options.lines ?? [line] };
    if (query.includes('from "quote_line_history"')) {
      return { rows: [[options.foreignDecision ? id(10) : lineId, 3, 3, "accept", time]] };
    }
    throw new Error("Unexpected read");
  });
  const member = { role: "owner", userId: "owner", generation };
  const ctx = {
    ...member, member, tx, companyId, viewerRevision: "a".repeat(64), signal: new AbortController().signal,
    issue: vi.fn(async (key: string) => ({
      id: key, companyId, status: "done", updatedAt: new Date(time), statusVersion: 4, projectId: options.projectId ?? null,
    })),
    fork: () => ({ ...ctx, accept: vi.fn() }), memberFor: async () => member,
    validUntil: vi.fn(), trackVisibleIssue: vi.fn(), now: async () => new Date(time),
  } as unknown as ContinuityContext;
  return { ctx, statements };
}

async function select() {
  const { ctx } = view();
  const { items } = await issueCatalog(ctx, { kind: "issue" });
  return continuityCatalogItemSchema.parse(items[0]);
}

async function snapshot(ctx: ContinuityContext, selection: Awaited<ReturnType<typeof select>>) {
  const volume = createVolume("issue", true);
  await issueSnapshot(ctx, selection, volume.forItem(selection.id));
  return volume.finish();
}

describe("continuity issue projection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(issueAttachmentVersion).mockResolvedValue("aa");
  });

  it("uses the current owner, never the instance administrator, before reading anything", async () => {
    const { ctx, statements } = view();
    await expect(issueCatalog({ ...ctx, role: "admin" }, { kind: "issue" })).rejects.toMatchObject({ status: 404 });
    await expect(issueCatalog({ ...ctx, generation: id(20) }, { kind: "issue" })).rejects.toMatchObject({ status: 404 });
    await expect(issueCatalog(ctx, { kind: "issue", cursor: "bad" })).rejects.toMatchObject({ status: 400 });
    expect(statements).toHaveLength(0);
  });

  it("checks native and business visibility and never probes attachments after a denial", async () => {
    const { ctx } = view();
    vi.mocked(ctx.issue).mockRejectedValueOnce(invisible());
    vi.mocked(canActorReadProjectPrivacy).mockResolvedValueOnce(false);
    for (const candidate of [
      ctx, view({ projectId: id(21) }).ctx, view({ hidden: true }).ctx,
      view({ binding: true }).ctx, view({ denyQuote: true }).ctx,
    ]) {
      expect((await issueCatalog(candidate, { kind: "issue" })).items).toEqual([]);
      expect(candidate.trackVisibleIssue).not.toHaveBeenCalled();
    }
    expect(issueReadSqlCondition).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ignoreInstanceAdmin: true }));
    expect(canActorReadProjectPrivacy).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ userId: "owner", ignoreInstanceAdmin: true }), expect.anything());
    expect(issueAttachmentVersion).not.toHaveBeenCalled();
  });

  it("uses a bounded page and never discloses a rejected ID through the cursor", async () => {
    const tasks = Array.from({ length: CONTINUITY_PAGE_SIZE + 1 }, (_, index) => row(id(index + 30)));
    const { ctx, statements } = view({ tasks });
    vi.mocked(ctx.issue).mockRejectedValue(invisible());
    const page = await issueCatalog(ctx, { kind: "issue" });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeTruthy();
    expect(page.nextCursor).not.toContain(id(30 + CONTINUITY_PAGE_SIZE - 1));
    expect(statements[0].args).toContain(CONTINUITY_PAGE_SIZE + 1);
    expect(ctx.issue).toHaveBeenCalledTimes(CONTINUITY_PAGE_SIZE);
    expect(statements[0].query).toContain("coordination.has_card");
    expect(statements[0].query).toContain('"personal_owner_user_id" is null');
    expect(statements[0].query).toContain('"source_trust" is null');
  });

  it("rechecks the selected issue, quote, viewer and attachment before producing files", async () => {
    const selected = await select();
    await expect(snapshot(view({ tasks: [] }).ctx, selected)).rejects.toMatchObject({ status: 404 });
    await expect(snapshot(view({ denyQuote: true }).ctx, selected)).rejects.toMatchObject({ status: 404 });
    await expect(snapshot(view({ quoteVersion: 4 }).ctx, selected)).rejects.toMatchObject({ status: 412 });
    await expect(snapshot({ ...view().ctx, viewerRevision: "b".repeat(64) }, selected)).rejects.toMatchObject({ status: 412 });
    vi.mocked(issueAttachmentVersion).mockResolvedValueOnce("bb");
    await expect(snapshot(view().ctx, selected)).rejects.toMatchObject({ status: 412 });
    expect(issueAttachments).not.toHaveBeenCalled();
  });

  it("separates native state, events, delivery and quote decisions with deterministic, minimal files", async () => {
    const selected = await select();
    const { ctx, statements } = view();
    const result = await snapshot(ctx, selected);
    expect(result).toEqual(await snapshot(view().ctx, selected));
    const { files } = result;
    expect(JSON.parse(String(files[prefix + "task.json"]))).toMatchObject({
      task: { status: "done" }, card: { status: "accepted" },
    });
    expect(JSON.parse(String(files[prefix + "events.json"]))).toMatchObject({ activity: [{ action: "issue.created" }] });
    expect(JSON.parse(String(files[prefix + "acceptance.json"]))).toMatchObject({
      delivery: [{ cardVersion: 3, action: "accept" }],
      quote: { status: "open", acceptedCount: 1, decisions: [{ lineId, decision: "accept" }] },
    });
    expect(files[prefix + "quotes.csv"]).toContain("直接采用");
    expect(JSON.stringify(files)).not.toContain("creator-private");
    expect(issueAttachments).toHaveBeenCalledWith(ctx, issueId, expect.anything());
    for (const { query } of statements) {
      expect(query).toMatch(/^select /);
      expect(query).not.toMatch(/"(details|decision_json|title|description|quote_terms|request_hash|supplement|reason|customer|pricing_version)"/);
    }
  });

  it("rejects foreign history and oversized sheets without attaching a truncated download", async () => {
    const selected = await select();
    await expect(snapshot(view({ foreignDecision: true }).ctx, selected)).rejects.toMatchObject({ status: 404 });
    const wrongFirst = [...line];
    wrongFirst[4] = "return";
    await expect(snapshot(view({ lines: [wrongFirst] }).ctx, selected)).rejects.toMatchObject({ status: 404 });
    await expect(snapshot(view({ lines: Array(10_001).fill(line) }).ctx, selected)).rejects.toMatchObject({ status: 413 });
    expect(issueAttachments).not.toHaveBeenCalled();
  });

  it("keeps ordinary unbound tasks readable without assuming acceptance or fabricating a sheet", async () => {
    const { ctx } = view({ unbound: true });
    const [item] = (await issueCatalog(ctx, { kind: "issue" })).items;
    const { files } = await snapshot(view({ unbound: true }).ctx, item);
    expect(files[prefix + "quotes.csv"]).toBeUndefined();
    expect(JSON.parse(String(files[prefix + "acceptance.json"]))).toEqual({
      delivery: null, quote: null, industry: null,
    });
  });

  it("pins the project and applies P5.2 participant checks and actual receipt links", async () => {
    const options = { batch: true, projectId: id(21) };
    const { ctx } = view(options);
    const [item] = (await issueCatalog(ctx, { kind: "issue" })).items;
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ action: "project:read" }));
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ action: "issue:mutate" }));
    const result = await snapshot(view(options).ctx, item);
    expect(JSON.parse(String(result.files[prefix + "acceptance.json"]))).toMatchObject({
      industry: {
        lines: [{ lineId, status: "registered" }], received: [{ quantity: 3 }],
        inspected: [{ qualified: 2, rejected: 1 }], reportEvents: [{ status: "submitted" }],
      },
    });
    await expect(snapshot(view({ ...options, wrongArrival: true }).ctx, item)).rejects.toMatchObject({ status: 404 });
    decide.mockResolvedValueOnce({ allowed: false });
    await expect(snapshot(view(options).ctx, item)).rejects.toMatchObject({ status: 404 });
    expect(issueAttachments).toHaveBeenCalledTimes(1);
  });

  it("leaves untrusted free text and unknown units out of the P1 CSV projection", () => {
    const unsafe = "https://external.invalid";
    const source = {
      id: lineId, lineNo: 1, version: 3, quantity: 5, unit: unsafe, status: "accepted" as const,
      firstDecision: "accept" as const, decision: "accept" as const, requirement: null,
      sku: unsafe, reason: unsafe, source: { source: unsafe }, pricing: { baseCents: 500 },
    };
    expect(JSON.stringify(sheetLine(source))).not.toContain(unsafe);
    expect(sheetLine(source)).not.toHaveProperty("pricing");
  });
});
