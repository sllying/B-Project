import { randomUUID } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { companySkills, companySkillVersions, type Db } from "@paperclipai/db";
import { companySkillService } from "../services/company-skills.js";
import * as timing from "../services/execution-preparation-timing.js";

const companyId = randomUUID();
const key = (slug: string) => `company/${companyId}/${slug}`;
const files = { "skills/incoming/SKILL.md": "---\nname: incoming\n---\n# Incoming" };
const blocked = { status: 409, message: "Unable to complete skill import.", details: undefined };

// Exercise the real queries without connecting to a database. The shared
// library never returns an inaccessible row, even to its private owner.
function fixture(options: { unavailable?: string; shared?: string; raced?: boolean } = {}) {
  const statements: string[] = [];
  const sharedId = randomUUID();
  const commits: number[] = [];
  let depth = 0;
  const row = (slug: string, id: string): Record<string, unknown> => ({
    id, company_id: companyId, key: key(slug), slug, name: "Shared", sharing_scope: "company", source_type: "managed", categories: [],
  });
  const savedRow = (values: Record<string, unknown>) =>
    Object.values(getTableColumns(companySkills)).map(column => values[column.name] ?? null);
  let saved: Record<string, unknown>;
  const proxy = drizzle(async (query, params) => {
    statements.push(query);
    if (query.includes('from "companies"')) return { rows: [[companyId]] };
    if (query.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (query.includes('from "company_skills"')) {
      expect(params).toContain(companyId);
      if (query.startsWith("select 1 ")) {
        expect(query).toContain('"key" in (');
        expect(query).toContain('"access_source_id"');
        expect(query).toContain('"sharing_scope"');
        expect(query).toContain("is not true");
        expect(params).toContain("company");
        return { rows: options.unavailable && params.includes(options.unavailable) ? [[1]] : [] };
      }
      if (query.startsWith('select "id" from "company_skills"') && !query.includes('"sharing_scope"')) {
        // The native ordinary-mode check sees an existing key.
        return { rows: options.raced || params.includes(options.unavailable) ? [[randomUUID()]] : [] };
      }
      if (options.shared && (query.includes("order by") || params.includes(key(options.shared)) || params.includes(sharedId))) {
        if (!query.endsWith("for update")) expect(params).toContain("company");
        saved = row(options.shared, sharedId);
        return { rows: [Array.from(query.split(" from ")[0]!.matchAll(/"([^"]+)"/g),
          ([, column]) => saved[column!] ?? null)] };
      }
      return { rows: [] };
    }
    if (query.startsWith('insert into "company_skills"')) {
      if (!query.includes("do nothing")) throw new Error("Unprotected skill write");
      if (options.raced && params.includes(key("incoming"))) return { rows: [] };
      const keyIndex = params.findIndex(value => typeof value === "string" && value.startsWith(`company/${companyId}/`));
      expect(keyIndex).toBeGreaterThan(-1);
      saved = { ...row(params[keyIndex + 1], randomUUID()), key: params[keyIndex] };
      return { rows: [savedRow(saved)] };
    }
    if (query.includes('from "company_skill_versions"')) return { rows: [[1]] };
    if (query.startsWith('insert into "company_skill_versions"')) {
      return { rows: [Object.keys(getTableColumns(companySkillVersions)).map(field => field === "id" ? randomUUID() : null)] };
    }
    if (query.startsWith('update "company_skills"')) return { rows: [savedRow(saved)] };
    throw new Error(`Unexpected SQL: ${query}`);
  });
  const db = Object.assign(proxy, {
    transaction: async (work: (tx: typeof proxy) => Promise<unknown>) => {
      depth++;
      try {
        const result = await work(proxy);
        if (depth === 1) commits.push(statements.length);
        return result;
      } finally {
        depth--;
      }
    },
  }) as unknown as Db;
  return { service: companySkillService(db), statements, sharedId, commits };
}

describe("skill import identity boundaries", () => {
  beforeEach(() => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.stubEnv("PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", "false");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("checks a source's explicit key independently of its supplied name", async () => {
    // Omit unrelated lazy inventory maintenance and supply all source bytes in memory.
    vi.spyOn(timing, "measureRunPhase").mockResolvedValue(undefined);
    vi.stubGlobal("fetch", async () => new Response(`---\nname: unrelated\nkey: ${key("incoming")}\n---\n# Source`));
    const { service, statements } = fixture({ unavailable: key("incoming") });
    await expect(service.importFromSource(companyId, "https://example.invalid/SKILL.md")).rejects.toMatchObject(blocked);
    expect(statements.every(query => query.startsWith("select ") && !query.includes("pg_advisory"))).toBe(true);
  });

  it.each(["skip", "replace", "rename"] as const)("rejects an unavailable key before %s or any batch write", async onConflict => {
    const { service, statements } = fixture({ unavailable: key("incoming") });
    await expect(service.importPackageFiles(companyId, {
      "skills/first/SKILL.md": "# First", ...files,
    }, { skipInventoryRefresh: true, onConflict })).rejects.toMatchObject(blocked);
    expect(statements.every(query => query.startsWith("select ") && !query.includes("pg_advisory"))).toBe(true);
  });

  it("does not map an unavailable explicit key to a visible slug match", async () => {
    const { service } = fixture({ unavailable: key("other"), shared: "incoming" });
    await expect(service.importPackageFiles(companyId, {
      "SKILL.md": `---\nname: incoming\nkey: ${key("other")}\n---\n# Imported`,
    }, { skipInventoryRefresh: true })).rejects.toMatchObject(blocked);
  });

  it("allows the same slug under a distinct key without renaming it", async () => {
    const { service } = fixture({ unavailable: key("incoming") });
    await expect(service.importPackageFiles(companyId, {
      "SKILL.md": `---\nname: incoming\nkey: ${key("distinct")}\n---\n# Imported`,
    }, { skipInventoryRefresh: true, onConflict: "rename" }))
      .resolves.toMatchObject([{ action: "created", skill: { key: key("distinct"), slug: "incoming" } }]);
  });

  it("does not probe further suffixes when a planned rename cannot be stored", async () => {
    const { service, statements } = fixture({ unavailable: key("incoming-2"), shared: "incoming" });
    await expect(service.importPackageFiles(companyId, files, {
      skipInventoryRefresh: true, onConflict: "rename",
    })).rejects.toMatchObject(blocked);
    expect(statements.some(query => query.startsWith("insert"))).toBe(false);
  });

  it("returns a legitimate shared match on skip", async () => {
    const { service, sharedId } = fixture({ shared: "incoming" });
    await expect(service.importPackageFiles(companyId, files, { skipInventoryRefresh: true }))
      .resolves.toMatchObject([{ action: "skipped", skill: { id: sharedId, key: key("incoming") } }]);
  });

  it.each(["rename", "replace"] as const)("preserves %s for a shared match", async onConflict => {
    const { service, sharedId } = fixture({ shared: "incoming" });
    const [result] = await service.importPackageFiles(companyId, files, { skipInventoryRefresh: true, onConflict });
    expect(result).toMatchObject(onConflict === "rename"
      ? { action: "renamed", skill: { key: key("incoming-2") } }
      : { action: "replaced", skill: { key: key("incoming"), id: sharedId } });
  });

  it("accepts only shared assignments for agents imported without skill files", async () => {
    const { service, statements } = fixture({ shared: "allowed" });
    const assign = (ref: string) => service.importPackageFiles(companyId, {}, {
      skipInventoryRefresh: true, requiredRefs: [ref],
    });
    await expect(assign(key("allowed"))).resolves.toEqual([]);
    await expect(assign(key("unknown"))).rejects.toMatchObject(blocked);
    expect(statements.every(query => !query.includes('"markdown"') && query.includes('"key" in ('))).toBe(true);
  });

  it("validates the incoming package before checking identities", async () => {
    const { service, statements } = fixture({});
    await expect(service.importPackageFiles(companyId, {
      "SKILL.md": "---\nname: incoming\nkey: paperclipai/paperclip/reserved\n---\n# Incoming",
    }, { skipInventoryRefresh: true })).rejects.toMatchObject({ status: 422 });
    expect(statements).toEqual([]);
  });

  it("handles a concurrent insert through only the company/key constraint", async () => {
    const { service, statements } = fixture({ raced: true });
    await expect(service.importPackageFiles(companyId, files, { skipInventoryRefresh: true }))
      .rejects.toMatchObject(blocked);
    expect(statements.filter(query => query.startsWith("insert"))).toEqual([
      expect.stringMatching(/on conflict \("company_id","key"\) do nothing returning/),
    ]);
  });

  it("does not commit an earlier skill and version when a later insert races", async () => {
    const { service, statements, commits } = fixture({ raced: true });
    await expect(service.importPackageFiles(companyId, {
      "skills/first/SKILL.md": "# First", ...files,
    }, { skipInventoryRefresh: true })).rejects.toMatchObject(blocked);
    expect(statements.filter(query => query.startsWith('insert into "company_skill_versions"'))).toHaveLength(1);
    expect(commits).toHaveLength(0);
  });

  it("keeps the ordinary-mode duplicate error", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    const { service } = fixture({ raced: true });
    await expect(service.importPackageFiles(companyId, files, { skipInventoryRefresh: true }))
      .rejects.toMatchObject({ status: 409, message: 'A company skill with slug "incoming" already exists.' });
  });
});
