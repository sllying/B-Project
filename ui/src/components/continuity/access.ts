import type { ContinuityBoard, CoordinationBoard, CoordinationCardDetail } from "@paperclipai/shared";

// Keep only the decision and the clock bound while the panel is closed.
// For a GET, the request start is a conservative lower bound on asOf.
// A download rechecks the board after hashing. Keep the prior skew then,
// so the time spent building a volume doesn't shorten access to the page.
export function policyWindow(
  boardExpiry: string | null, result: Pick<ContinuityBoard, "policy" | "accessExpiresAt" | "asOf">,
  started: number, previousOffset = 0,
) {
  const offset = Math.max(previousOffset, Date.parse(result.asOf) - started);
  const expires = Math.min(...[boardExpiry, result.accessExpiresAt, result.policy.readOnlyUntil]
    .map(value => value === null ? Infinity : Date.parse(value)));
  return { boardExpiry, state: result.policy.state, offset, expires, deadline: expires - offset };
}

export type PolicyWindow = ReturnType<typeof policyWindow>;

// withCoordination includes readOnlyUntil in every live P2 board, including
// owners. A finite bound can also come from an ordinary grant. Only
// continuity can distinguish those cases, never the navigation cache.
export function workspaceMode(expiry: string | null, policy: PolicyWindow | undefined, now: number) {
  if (expiry !== null && !(now < Date.parse(expiry))) return "expired";
  if (policy?.boardExpiry === expiry) return now < policy.deadline ? policy.state : "expired";
  if (expiry !== null || policy?.state === "read_only") return "checking";
  return "active";
}

// Narrow only the props passed to the existing forms. Session queues must
// reconcile against the original board, not a synthetic loss of authority.
export function readOnlyBoard(board: CoordinationBoard): CoordinationBoard {
  return {
    ...board, canBind: false, canPropose: false,
    // These roles expose the private note editor and the member settings
    // shortcut respectively. Keep the actual role labels on the toolbar.
    roles: board.roles.filter(role => role !== "employee" && role !== "admin"),
    cards: board.cards.map(card => ({ ...card, actions: [] })),
    proposals: board.proposals.map(p => ({ ...p, canDecide: false, canReturn: false })),
    bindings: board.bindings.map(binding => ({ ...binding, canRevoke: false })),
  };
}

export function readOnlyDetail(detail: CoordinationCardDetail): CoordinationCardDetail {
  return {
    ...detail, actions: [],
    requests: detail.requests.map(request => ({ ...request, actions: [] })),
    facts: detail.facts.map(fact => ({ ...fact, canReview: false, canReturn: false })),
  };
}
