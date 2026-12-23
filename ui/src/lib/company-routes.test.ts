import { describe, expect, it } from "vitest";
import {
  applyCompanyPrefix,
  extractCompanyPrefixFromPath,
  isBoardPathWithoutPrefix,
  isPuqiBusinessPath,
  isPuqiUCompanyPath,
  toCompanyRelativePath,
} from "./company-routes";

describe("company routes", () => {
  it.each(["PAP", "ORG", "U"])("keeps the addressed company %s on doubles links", (prefix) => {
    const path = "/doubles?view=mine#roles";
    expect(isBoardPathWithoutPrefix("/doubles")).toBe(true);
    expect(extractCompanyPrefixFromPath("/doubles")).toBeNull();
    expect(applyCompanyPrefix(path, prefix)).toBe(`/${prefix}${path}`);
    expect(applyCompanyPrefix(`/${prefix}${path}`, "OTHER")).toBe(`/${prefix}${path}`);
    expect(toCompanyRelativePath(`/${prefix}${path}`)).toBe(path);
  });

  it.each(["PAP", "ORG", "U"])("keeps the addressed company %s on a sign-in return or a workspace switch", prefix => {
    for (const path of ["/coordination?section=plans&issueId=123#card", "/quotes", "/quotes/new?issueId=123", "/quotes/123"]) {
      const target = `/${prefix}${path}`;
      expect(isPuqiBusinessPath(target.split("?")[0]!)).toBe(true);
      expect(applyCompanyPrefix(path, prefix.toLowerCase())).toBe(target);
      expect(applyCompanyPrefix(target, "OTHER")).toBe(target);
      expect(toCompanyRelativePath(target)).toBe(path);
    }
    expect(applyCompanyPrefix("/u/someone", prefix)).toBe(`/${prefix}/u/someone`);
  });

  it("keeps unrelated and unknown routes behind the native shell configuration", () => {
    for (const path of ["/agents/quotes", "/projects/coordination", "/U/quotes/123/unknown", "/PAP/u/quotes"]) {
      expect(isPuqiBusinessPath(path)).toBe(false);
    }
  });

  it.each(["quotes", "coordination", "companies", "issues", "doubles"])(
    "keeps the profile slug %s separate from a Puqi or explicitly addressed U destination", slug => {
      const suffix = `/${slug}/?section=plans&issueId=123#card`;
      const profile = `/u${suffix}`;
      const company = `/U${suffix}`;
      expect(isPuqiUCompanyPath(profile)).toBe(true);
      expect(extractCompanyPrefixFromPath(profile)).toBeNull();
      expect(isBoardPathWithoutPrefix(profile)).toBe(true);
      expect(toCompanyRelativePath(profile)).toBe(profile);
      expect(extractCompanyPrefixFromPath(profile, { puqi: true })).toBe("U");
      expect(extractCompanyPrefixFromPath(company)).toBe("U");
      expect(isBoardPathWithoutPrefix(company)).toBe(false);
      expect(applyCompanyPrefix(company, "PAP")).toBe(company);
      for (const prefix of ["PAP", "U", "ORG"]) {
        const target = `/${prefix}${profile}`;
        expect(applyCompanyPrefix(profile, prefix)).toBe(target);
        expect(applyCompanyPrefix(target, "OTHER")).toBe(target);
      }
    },
  );

  it.each([
    ["U", "/u/Company/settings/Members/?tab=invites#row"],
    ["U", "/U/Companies/?tab=all#company"],
    ["U", "/u/QuOtEs/new?issueId=123#form"],
    ["ORG", "/oRg/company/SETTINGS/members/?tab=invites#row"],
    ["ORG", "/org/companies/?tab=all#company"],
    ["ORG", "/ORG/quotes/123?issueId=456#detail"],
  ])("keeps %s on a sign-in return to %s", (prefix, path) => {
    expect(extractCompanyPrefixFromPath(path)).toBe(prefix);
    expect(applyCompanyPrefix(path, "PAP")).toBe(path);
  });

  it("only reserves matching Puqi paths and keeps the native org link company-relative", () => {
    expect(isPuqiBusinessPath("/u/QuOtEs/?issueId=123#detail")).toBe(true);
    expect(isPuqiBusinessPath("/u/coordination/?section=plans#card")).toBe(true);
    for (const path of ["/invite/test?next=/u/issues", "/u/quotes/new", "/PAP/u/quotes", "/u/org", "/u/quotes-team/"]) {
      expect(isPuqiUCompanyPath(path)).toBe(false);
    }
    for (const path of ["/u/org", "/U/someone", "/u/dashboard", "/u/quotes-team/"]) {
      expect(extractCompanyPrefixFromPath(path, { puqi: true })).toBeNull();
      expect(applyCompanyPrefix(path, "PAP")).toBe(`/PAP${path}`);
    }
    for (const prefix of ["U", "ORG"]) {
      const org = `/${prefix}/org`;
      expect(applyCompanyPrefix("/org", prefix)).toBe(org);
      expect(applyCompanyPrefix(org, "PAP")).toBe(org);
      expect(toCompanyRelativePath(org)).toBe("/org");
    }
  });

  it("keeps public Dot consent outside company-prefixed routes", () => {
    const path = `/dot-connect/pcmcp_request_${"a".repeat(43)}`;
    expect(extractCompanyPrefixFromPath(path)).toBeNull();
    expect(applyCompanyPrefix(path, "DOT")).toBe(path);
  });
  it("keeps a company task path whose prefix matches a board route name", () => {
    expect(extractCompanyPrefixFromPath("/ORG/issues/ORG-1")).toBe("ORG");
    expect(applyCompanyPrefix("/ORG/issues/ORG-1", "ORG")).toBe("/ORG/issues/ORG-1");
    expect(applyCompanyPrefix("/ORG/issues/ORG-1", "COM")).toBe("/ORG/issues/ORG-1");
    expect(applyCompanyPrefix("/org", "ORG")).toBe("/ORG/org");
    expect(applyCompanyPrefix("/issues/ORG-1", "ORG")).toBe("/ORG/issues/ORG-1");
  });
  it("treats the task-list alias as an unprefixed board route", () => {
    expect(isBoardPathWithoutPrefix("/tasks")).toBe(true);
    expect(extractCompanyPrefixFromPath("/tasks")).toBeNull();
    expect(applyCompanyPrefix("/tasks", "PAP")).toBe("/PAP/tasks");
  });

  it("treats execution workspace paths as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/execution-workspaces/workspace-123")).toBe(true);
    expect(isBoardPathWithoutPrefix("/execution-workspaces/workspace-123/routines")).toBe(true);
    expect(extractCompanyPrefixFromPath("/execution-workspaces/workspace-123")).toBeNull();
    expect(applyCompanyPrefix("/execution-workspaces/workspace-123", "PAP")).toBe(
      "/PAP/execution-workspaces/workspace-123",
    );
    expect(applyCompanyPrefix("/execution-workspaces/workspace-123/routines", "PAP")).toBe(
      "/PAP/execution-workspaces/workspace-123/routines",
    );
  });

  it("normalizes prefixed execution workspace paths back to company-relative paths", () => {
    expect(toCompanyRelativePath("/PAP/execution-workspaces/workspace-123")).toBe(
      "/execution-workspaces/workspace-123",
    );
    expect(toCompanyRelativePath("/PAP/execution-workspaces/workspace-123/routines")).toBe(
      "/execution-workspaces/workspace-123/routines",
    );
  });

  it("treats Responsibilities as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/responsibilities")).toBe(true);
    expect(extractCompanyPrefixFromPath("/responsibilities/resp-1")).toBeNull();
    expect(applyCompanyPrefix("/responsibilities/resp-1", "pap")).toBe("/PAP/responsibilities/resp-1");
    expect(toCompanyRelativePath("/PAP/responsibilities/resp-1")).toBe("/responsibilities/resp-1");
  });

  it("treats /search as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/search")).toBe(true);
    expect(extractCompanyPrefixFromPath("/search")).toBeNull();
    expect(applyCompanyPrefix("/search", "PAP")).toBe("/PAP/search");
    expect(applyCompanyPrefix("/search?q=hello%20world", "PAP")).toBe("/PAP/search?q=hello%20world");
    expect(toCompanyRelativePath("/PAP/search?q=foo")).toBe("/search?q=foo");
  });

  it("rewrites company package paths with the active prefix", () => {
    expect(applyCompanyPrefix("/company/export", "NEU")).toBe("/NEU/company/export");
    expect(applyCompanyPrefix("/company/import", "NEU")).toBe("/NEU/company/import");
    expect(applyCompanyPrefix("/org", "NEU")).toBe("/NEU/org");
  });

  it("does not double-apply the company prefix", () => {
    expect(applyCompanyPrefix("/NEU/company/export", "NEU")).toBe("/NEU/company/export");
  });

  it("normalizes prefixed company export file URLs for parsing", () => {
    expect(toCompanyRelativePath("/NEU/company/export/files/agents/ceo/AGENTS.md")).toBe(
      "/company/export/files/agents/ceo/AGENTS.md",
    );
  });

  // Regression for PAP-10257: Team Catalog navigation (auto-select + row/file
  // clicks) produces company-relative `/teams-catalog/<key>` paths. Without
  // `teams-catalog` in the board-route allowlist, `extractCompanyPrefixFromPath`
  // misread the first segment as a company prefix and `useNavigate` skipped the
  // rewrite, dropping the `/PAP/` prefix and crashing into "Company not found".
  it("re-prefixes team catalog routes so navigate preserves the company prefix", () => {
    expect(isBoardPathWithoutPrefix("/teams")).toBe(false);
    expect(isBoardPathWithoutPrefix("/teams-catalog")).toBe(true);
    expect(isBoardPathWithoutPrefix("/teams-catalog/core-exec-team")).toBe(true);
    expect(extractCompanyPrefixFromPath("/teams-catalog/core-exec-team")).toBeNull();

    // Auto-select effect: `/teams-catalog/<first-key>` must gain the `/PAP/` prefix.
    expect(applyCompanyPrefix("/teams-catalog/core-exec-team", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team",
    );
    // File-tree click: nested `/files/<encoded>` path is preserved under the prefix.
    expect(applyCompanyPrefix("/teams-catalog/core-exec-team/files/TEAM.md", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team/files/TEAM.md",
    );
    // Already-prefixed paths are left untouched (idempotent — no double prefix).
    expect(applyCompanyPrefix("/PAP/teams-catalog/core-exec-team", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team",
    );
    // Round-trips back to a company-relative path.
    expect(toCompanyRelativePath("/PAP/teams-catalog/core-exec-team")).toBe(
      "/teams-catalog/core-exec-team",
    );
  });

  it("treats /artifacts as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/artifacts")).toBe(true);
    expect(extractCompanyPrefixFromPath("/artifacts")).toBeNull();
    expect(applyCompanyPrefix("/artifacts", "PAP")).toBe("/PAP/artifacts");
    expect(toCompanyRelativePath("/PAP/artifacts")).toBe("/artifacts");
  });

  it("treats /audit as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/audit")).toBe(true);
    expect(extractCompanyPrefixFromPath("/audit")).toBeNull();
    expect(applyCompanyPrefix("/audit", "PAP")).toBe("/PAP/audit");
    expect(toCompanyRelativePath("/PAP/audit")).toBe("/audit");
  });

  it("treats /tools routes as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/tools")).toBe(true);
    expect(isBoardPathWithoutPrefix("/tools/runtime")).toBe(true);
    expect(extractCompanyPrefixFromPath("/tools")).toBeNull();
    expect(applyCompanyPrefix("/tools", "PAP")).toBe("/PAP/tools");
    expect(applyCompanyPrefix("/tools/runtime", "PAP")).toBe("/PAP/tools/runtime");
    expect(applyCompanyPrefix("/PAP/tools/runtime", "PAP")).toBe("/PAP/tools/runtime");
    expect(toCompanyRelativePath("/PAP/tools/runtime")).toBe("/tools/runtime");
  });

  it("recognizes Decisions without retaining the legacy attention route", () => {
    expect(isBoardPathWithoutPrefix("/decisions")).toBe(true);
    expect(extractCompanyPrefixFromPath("/decisions")).toBeNull();
    expect(applyCompanyPrefix("/decisions", "PAP")).toBe("/PAP/decisions");

    expect(isBoardPathWithoutPrefix("/attention")).toBe(false);
    expect(extractCompanyPrefixFromPath("/attention")).toBe("ATTENTION");
  });

  it("treats /timeline as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/timeline")).toBe(true);
    expect(extractCompanyPrefixFromPath("/timeline")).toBeNull();
    expect(applyCompanyPrefix("/timeline", "PAP")).toBe("/PAP/timeline");
    expect(toCompanyRelativePath("/PAP/timeline")).toBe("/timeline");
  });

  it.each(["cases", "status"])("keeps the active company on /%s navigation links", (root) => {
    expect(isBoardPathWithoutPrefix(`/${root}`)).toBe(true);
    expect(extractCompanyPrefixFromPath(`/${root}`)).toBeNull();
    expect(applyCompanyPrefix(`/${root}`, "PAP")).toBe(`/PAP/${root}`);
    expect(applyCompanyPrefix(`/PAP/${root}`, "REA")).toBe(`/PAP/${root}`);
    expect(toCompanyRelativePath(`/PAP/${root}`)).toBe(`/${root}`);
  });

  it("treats Skill Studio create mode as an unprefixed board route", () => {
    expect(isBoardPathWithoutPrefix("/skills/studio/new")).toBe(true);
    expect(extractCompanyPrefixFromPath("/skills/studio/new")).toBeNull();
    expect(applyCompanyPrefix("/skills/studio/new?forkFrom=skill-1", "PAP")).toBe(
      "/PAP/skills/studio/new?forkFrom=skill-1",
    );
    expect(toCompanyRelativePath("/PAP/skills/studio/new?forkFrom=skill-1")).toBe(
      "/skills/studio/new?forkFrom=skill-1",
    );
  });

  it("preserves artifact deep-link anchors when applying the company prefix", () => {
    expect(applyCompanyPrefix("/issues/PAP-10205#work-product-wp-1", "PAP")).toBe(
      "/PAP/issues/PAP-10205#work-product-wp-1",
    );
    expect(applyCompanyPrefix("/issues/PAP-10306#attachment-att-1", "PAP")).toBe(
      "/PAP/issues/PAP-10306#attachment-att-1",
    );
    // Already-prefixed paths are returned untouched.
    expect(applyCompanyPrefix("/PAP/artifacts", "PAP")).toBe("/PAP/artifacts");
  });
});
