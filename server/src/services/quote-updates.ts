import { and, eq, sql } from "drizzle-orm";
import { quoteGrants, quotes } from "@paperclipai/db";
import { isUuidLike, type QuoteCommand } from "@paperclipai/shared";
import { publishBoardSessionUpdate } from "./live-events.js";
import {
  accessFor, activeMember, assertAccessCurrent, currentAuthority, grantForUser, lockIssue,
} from "./quote-access.js";
import { withQuoteSession } from "./quote-session.js";
import { byId } from "./quote-storage.js";
import { invisible } from "./quote-workflow.js";

type QuoteChange = {
  companyId: string;
  quoteId: string;
  actorId: string;
  action: "create" | QuoteCommand["action"];
  targetUserId?: string;
};

const changes = new Set<QuoteChange["action"]>([
  "create", "price", "decide", "supplement", "quantity", "grant", "finalize",
]);

// Called only after commit. The actor's other tabs need the same invalidation.
export function publishQuoteChange({ companyId, quoteId, action, targetUserId }: QuoteChange) {
  if (!isUuidLike(companyId) || !isUuidLike(quoteId) || !changes.has(action)) return;
  const grant = action === "grant";
  publishBoardSessionUpdate(companyId, async (db, viewer) => {
    // Revalidate the actual session on the ordinary connection, even for an
    // owner. No pricing connection, document projection or line reads.
    const result = await withQuoteSession(db, () => { throw invisible(); }, viewer, async tx => {
      const member = await activeMember(tx, viewer);
      const [link] = await tx.select({ issueId: quotes.issueId, createdByUserId: quotes.createdByUserId })
        .from(quotes).leftJoin(quoteGrants, grantForUser(member))
        .where(and(byId(companyId, quoteId), currentAuthority(tx, member)));
      if (!link) {
        if (!grant || targetUserId !== viewer.userId) return null;
        // Only a current revocation tombstone justifies clearing the target's
        // stale pages. Ordinary denial, expiry and lookup failures are silent.
        const [revoked] = await tx.select({ id: quoteGrants.quoteId }).from(quoteGrants).where(and(
          eq(quoteGrants.companyId, companyId), eq(quoteGrants.quoteId, quoteId),
          eq(quoteGrants.userId, viewer.userId), sql`cardinality(${quoteGrants.permissions}) = 0`,
        ));
        return revoked ? "revoked" as const : null;
      }
      // Quote writes lock this same issue exclusively. Recheck the grant and
      // membership generation after any wait for that lock.
      await lockIssue(tx, companyId, member, link.issueId, false);
      return accessFor(tx, { companyId, id: quoteId, createdByUserId: link.createdByUserId }, member);
    });
    if (!result) return null;
    if (result === "revoked") return { entityType: "company_membership", action: "access.changed" };
    assertAccessCurrent(result);
    return { entityType: "quote", entityId: quoteId, action: grant ? "quote.grant" : "quote.changed" };
  });
}
