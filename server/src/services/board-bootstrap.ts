import type { Db } from "@paperclipai/db";
import type { BoardBootstrap } from "@paperclipai/shared";
import { boardAuthService } from "./board-auth.js";
import { companyService } from "./companies.js";
import { closedCompanies } from "../middleware/continuity-guard.js";

/** The actor has already authenticated and resolved current company authority. */
export async function loadBoardBootstrap(db: Db, principal: {
  userId: string;
  companyIds: readonly string[];
}): Promise<BoardBootstrap | undefined> {
  const [companies, access] = await Promise.all([
    companyService(db).list(),
    boardAuthService(db).resolveBoardAccess(principal.userId),
  ]);
  const accessible = new Set(principal.companyIds);
  // The optional bootstrap requires a complete Company. When any membership
  // is closed, let the UI fetch the session-checked, minimal navigation list.
  if ((await closedCompanies(db, [...accessible, ...access.companyIds])).size) return undefined;
  return {
    userId: principal.userId,
    // Match /companies?scope=accessible: directory visibility through instance
    // admin alone does not grant entry to a company's inbox or tasks.
    companies: companies.filter((company) => accessible.has(company.id)),
    boardAccess: {
      userId: principal.userId,
      isInstanceAdmin: access.isInstanceAdmin,
      companyIds: access.companyIds,
    },
  };
}
