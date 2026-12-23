import type { Db } from "@paperclipai/db";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerScopedDeadlineWork } from "../../scoped-deadline-work.js";
import { registerGitHubTerminalResponseWork } from "./terminal-response-work.js";

vi.mock("../../scoped-deadline-work.js", () => ({ registerScopedDeadlineWork: vi.fn() }));
vi.mock("../../chat-run-publications.js", () => ({}));
vi.mock("../../continuation-cause.js", () => ({ continuesAutomaticallySql: () => false }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("GitHub terminal response recovery", () => {
  it.each(["1", "0"])("guards rebuilds, targeted reads and park writes with manual-only = %s", async mode => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", mode);
    const queries: string[] = [];
    let issueStatus = "done";
    let result: Record<string, unknown> = { code: "fast_response_superseded" };
    const db = drizzle(async statement => {
      // The latest run did not wake for this request. No earlier run did either.
      if (statement.includes('"github_response_request"')) return { rows: [[
        1, "another-run", "company", "agent", null, null, "issue", "issue", "cancelled",
        new Date(0).toISOString(), false, false, false, false, {}, false, null,
      ]] };
      queries.push(statement.replace(/\s+/g, " "));
      if (statement.startsWith("update")) return { rows: [] };
      return { rows: [[
        "action", "company", "endpoint", "delivery", "conversation", "issue", "agent", issueStatus,
        new Date(0).toISOString(), null, null, "github:org/repo:42",
        result, "version", "key", "source", null,
      ]] };
    });
    const acknowledge = vi.fn();
    registerGitHubTerminalResponseWork(db as unknown as Db, {} as Parameters<typeof registerGitHubTerminalResponseWork>[1],
      acknowledge, () => true);
    const [, work] = vi.mocked(registerScopedDeadlineWork).mock.calls[0]!;
    expect(await work.load()).toEqual([]);
    result = { id: "42", url: "https://github.com/org/repo/issues/42", final: false, versionAt: new Date(0).toISOString() };
    expect(await work.load({ companyId: "company", deliveryId: "delivery" })).toEqual([]);
    expect(await work.check({ id: "action", companyId: "company", dueAt: 0 })).toBeNull();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(queries.map(q => q.split(" ")[0])).toEqual(["select", "update", "select", "update", "select", "update"]);
    expect(queries[0]).toContain("->>'terminalWaitKey' is distinct from");
    for (const q of [queries[2], queries[4]]) expect(q).not.toContain("->>'terminalWaitKey' is distinct from");
    // A blocked task can still owe a pause notice, despite the same missing owner.
    issueStatus = "blocked";
    expect(await work.load({ companyId: "company", deliveryId: "delivery" })).toMatchObject([{ id: "action" }]);
    for (const query of queries) {
      if (mode === "1") expect(query).toContain('continuity.is_closed("chat_actions"."company_id") is false');
      else expect(query).not.toContain("continuity.");
    }
  });
});
