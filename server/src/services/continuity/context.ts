import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { ContinuityPolicy, ContinuityViewer } from "@paperclipai/shared";
import type { StorageService } from "../../storage/types.js";
import type { ProjectionContext } from "../coordination/access.js";
import type { Principal } from "../quote-access.js";

// Fixed-width UTC text preserves PG microseconds through the driver and
// sorts chronologically, including two admissions in the same millisecond.
export function utc(value: SQL) {
  return sql`to_char(${value} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export type ContinuityRequest = {
  db: Db;
  actor: Principal;
  revision: string;
  storage: StorageService;
  signal?: AbortSignal;
};

// Domain projections share the P2 transaction, including all of its access
// checks. Only the server can supply storage or a deadline.
export type ContinuityContext = ProjectionContext & {
  readonly sessionId: string;
  // Exact database time sampled independently for capture and verification.
  readonly asOf: string;
  storage: StorageService;
  signal: AbortSignal;
};

export type ContinuityRead<T> = {
  viewer: ContinuityViewer;
  policy: ContinuityPolicy;
  asOf: ContinuityContext["asOf"];
  canExport: boolean;
  data: T;
};
