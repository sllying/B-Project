import { describe, expect, it } from "vitest";
import {
  isReadOnlyUserPrefixPath,
  resolveArchivedCompanyBounce,
  resolveCompanyArchiveDeparture,
  shouldSyncCompanySelectionFromRoute,
  visibleCompanyNavigation,
} from "./company-selection";

describe("visibleCompanyNavigation", () => {
  const active = { id: "pap", name: "Paperclip", issuePrefix: "PAP", status: "active" };
  const archived = { ...active, id: "old", status: "archived" };
  const now = Date.parse("2030-03-01T10:00:00Z");
  const first = { ...archived, id: "one", issuePrefix: "ONE", continuityReadOnlyUntil: "2030-03-01T10:00:01.000Z" };
  const second = { ...archived, id: "two", issuePrefix: "TWO", continuityReadOnlyUntil: "2030-03-01T10:00:02Z" };

  it("withholds unverified projections and expires each entry independently, including at the boundary", () => {
    const list = [second, archived, first, active];
    expect(visibleCompanyNavigation(list, false, now)).toEqual({
      companies: [archived, active], deadline: Infinity, unavailable: new Set(["ONE", "TWO"]),
    });
    expect(visibleCompanyNavigation(list, true, now)).toEqual({ companies: list, deadline: now + 1000, unavailable: new Set() });
    expect(visibleCompanyNavigation(list, true, now + 1000)).toEqual({
      companies: [second, archived, active], deadline: now + 2000, unavailable: new Set(["ONE"]),
    });
    expect(visibleCompanyNavigation(list, true, now + 2000)).toEqual({
      companies: [archived, active], deadline: Infinity, unavailable: new Set(["ONE", "TWO"]),
    });
  });

  it("never converts a malformed projection into an editable archive or treats active firms as closed", () => {
    const invalid = ["", "2030-04-31T12:00:00Z", "2030-06-01", "2030-07-01T12:00:00"];
    const open = { ...active, continuityReadOnlyUntil: second.continuityReadOnlyUntil };
    const list = [open, ...invalid.map(continuityReadOnlyUntil => ({ ...archived, continuityReadOnlyUntil }))];
    expect(visibleCompanyNavigation(list, true, now).companies).toEqual([open]);
  });

  it("only disambiguates the supported read-only U routes, leaving profile links alone", () => {
    const closed = { ...first, issuePrefix: "U" };
    expect(isReadOnlyUserPrefixPath("/U/coordination", [closed])).toBe(true);
    expect(isReadOnlyUserPrefixPath("/u/companies/", [closed])).toBe(true);
    expect(isReadOnlyUserPrefixPath("/U/coordination", [], new Set(["U"]))).toBe(true);
    expect(isReadOnlyUserPrefixPath("/u/person", [closed])).toBe(false);
    expect(isReadOnlyUserPrefixPath("/u/coordination", [{ ...archived, issuePrefix: "U" }])).toBe(false);
    expect(isReadOnlyUserPrefixPath("/u/companies", [{ ...active, issuePrefix: "U" }])).toBe(false);
  });
});

describe("shouldSyncCompanySelectionFromRoute", () => {
  it("does not resync when selection already matches the route", () => {
    expect(
      shouldSyncCompanySelectionFromRoute({
        selectionSource: "route_sync",
        selectedCompanyId: "pap",
        routeCompanyId: "pap",
      }),
    ).toBe(false);
  });

  it("defers route sync while a manual company switch is in flight", () => {
    expect(
      shouldSyncCompanySelectionFromRoute({
        selectionSource: "manual",
        selectedCompanyId: "pap",
        routeCompanyId: "ret",
      }),
    ).toBe(false);
  });

  it("syncs back to the route company for non-manual mismatches", () => {
    expect(
      shouldSyncCompanySelectionFromRoute({
        selectionSource: "route_sync",
        selectedCompanyId: "pap",
        routeCompanyId: "ret",
      }),
    ).toBe(true);
  });
});

describe("resolveArchivedCompanyBounce", () => {
  const archived = { id: "old", name: "Old Co", issuePrefix: "OLD", status: "archived" };
  const active = { id: "pap", name: "Paperclip", issuePrefix: "PAP", status: "active" };
  const other = { id: "ret", name: "Retail", issuePrefix: "RET", status: "active" };

  it("keeps a direct visit to a server-projected read-only company even with an active selection", () => {
    const closed = { ...archived, continuityReadOnlyUntil: new Date(Date.now() + 60_000).toISOString() };
    expect(resolveArchivedCompanyBounce({
      matchedCompany: closed, selectedCompanyId: active.id, companies: [closed, active],
    })).toBeNull();
  });

  it("bounces a cold arrival on an archived company's URL to the active selection", () => {
    expect(
      resolveArchivedCompanyBounce({
        matchedCompany: archived,
        selectedCompanyId: "pap",
        companies: [archived, active, other],
      }),
    ).toEqual(active);
  });

  it("bounces to the first active company when nothing is selected", () => {
    expect(
      resolveArchivedCompanyBounce({
        matchedCompany: archived,
        selectedCompanyId: null,
        companies: [archived, other],
      }),
    ).toEqual(other);
  });

  it("does not bounce a deliberate visit where the archived company is already selected", () => {
    expect(
      resolveArchivedCompanyBounce({
        matchedCompany: archived,
        selectedCompanyId: "old",
        companies: [archived, active],
      }),
    ).toBeNull();
  });

  it("does not bounce active companies or when every company is archived", () => {
    expect(
      resolveArchivedCompanyBounce({
        matchedCompany: active,
        selectedCompanyId: null,
        companies: [archived, active],
      }),
    ).toBeNull();
    expect(
      resolveArchivedCompanyBounce({
        matchedCompany: archived,
        selectedCompanyId: null,
        companies: [archived],
      }),
    ).toBeNull();
  });
});

describe("resolveCompanyArchiveDeparture", () => {
  const justArchived = { id: "old", name: "Old Co", issuePrefix: "OLD", status: "archived" };
  const active = { id: "pap", name: "Paperclip", issuePrefix: "PAP", status: "active" };
  const alsoArchived = { id: "ret", name: "Retail", issuePrefix: "RET", status: "archived" };
  const portfolioUrl = "https://my.paperclip.app/orgs?manage=1";

  it("switches to another active company when one exists, even on cloud", () => {
    expect(
      resolveCompanyArchiveDeparture({
        archivedCompanyId: "old",
        companies: [justArchived, alsoArchived, active],
        cloudPortfolioUrl: portfolioUrl,
      }),
    ).toEqual({ kind: "company", company: active });
  });

  it("never departs into the company that was just archived, whatever its cached status", () => {
    // The caller's company list is pre-invalidation, so the archived
    // company can still read "active" there.
    expect(
      resolveCompanyArchiveDeparture({
        archivedCompanyId: "old",
        companies: [{ ...justArchived, status: "active" }],
        cloudPortfolioUrl: null,
      }),
    ).toEqual({ kind: "companies_list" });
  });

  it("leaves for the Cloud portfolio when no active company remains", () => {
    expect(
      resolveCompanyArchiveDeparture({
        archivedCompanyId: "old",
        companies: [justArchived, alsoArchived],
        cloudPortfolioUrl: portfolioUrl,
      }),
    ).toEqual({ kind: "cloud_portfolio", url: portfolioUrl });
  });

  it("falls back to the companies list on self-hosted instances", () => {
    expect(
      resolveCompanyArchiveDeparture({
        archivedCompanyId: "old",
        companies: [justArchived],
        cloudPortfolioUrl: null,
      }),
    ).toEqual({ kind: "companies_list" });
  });
});
