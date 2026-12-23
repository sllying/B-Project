import type { industryBatches } from "@paperclipai/db";
import type { IndustryAssignment, IndustryBatchAssignment, IndustryQuoteLine, IndustryRole } from "@paperclipai/shared";
import type { CoordinationContext } from "../coordination/context.js";

export type BoundAssignment = IndustryAssignment & { membershipGeneration: string };

// One withCoordination transaction. The common entry point locks the request
// key, Issue, finalized quote and batch (in that order) before dispatch.
// Domain handlers own their subsequent effect locks, never a second session.
export type IndustryContext = CoordinationContext & {
  quoteId: string;
  issueId: string;
  quoteVersion: number;
  /** Populated for purchasing and reconciliation commands only. */
  sourceLines: IndustryQuoteLine[];
  /** Revalidated against current memberships and Issue access before opening or retrying. */
  assignments: BoundAssignment[];
};

export type BatchContext = IndustryContext & {
  /** Already advanced once for writes. Reads/preflights see the current version. */
  batch: typeof industryBatches.$inferSelect;
  /** Current explicit assignments only. Company ownership grants no execution role. */
  roles: IndustryRole[];
  /** Owner detail only. Never used for authorization, digests or writing grants. */
  inactiveAssignments?: IndustryBatchAssignment[];
};
