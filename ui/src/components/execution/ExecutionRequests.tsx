import {
  executionCommandSchema,
  type CoordinationBoard,
  type CoordinationCard,
  type ExecutionBoard,
  type ExecutionCard,
  type ExecutionCommand,
} from "@paperclipai/shared";
import type { ExecutionRequest } from "@/api/execution";
import { createUuid } from "@/lib/uuid";

export type ExecutionView = ExecutionBoard | ExecutionCard;
export type ExecutionTarget = Pick<ExecutionCard, "issueId" | "expectedVersion" | "viewerRevision">;

// Do not request private details on the strength of a management fallback,
// audience membership or an administrator badge. The API rechecks P1 and P2.
export function showExecutionEntry(board: Pick<CoordinationBoard, "roles" | "userId">,
  card: Pick<CoordinationCard, "managementOnly" | "executorUserId" | "reviewerUserId">) {
  return !card.managementOnly && board.roles.includes("employee")
    && (board.userId === card.executorUserId || board.userId === card.reviewerUserId || board.roles.includes("owner"));
}

export function expired(deadline: string | null) {
  return deadline !== null && Date.parse(deadline) <= Date.now();
}

// The browser's maximum timer delay is shorter than many subscription terms.
export function scheduleExecutionDeadline(deadline: number, due: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  function tick() {
    const remaining = deadline - Date.now();
    if (remaining <= 0) due();
    else timer = setTimeout(tick, Math.min(remaining, 2147483647));
  }
  if (Number.isFinite(deadline)) tick();
  return () => clearTimeout(timer);
}

// Keep changes to the task, projected actions and the approved terms out of
// stale event handlers. Server checks remain authoritative for every write.
function matches(view: ExecutionView, input: ExecutionCommand) {
  if (expired(view.accessExpiresAt)) return false;
  if (input.action === "setBudget") {
    if (!("budgets" in view) || !view.canManage || view.subscription?.status !== "active"
      || Date.parse(view.subscription.validFrom) > Date.now() || expired(view.subscription.expiresAt)
      || !view.budgetOptions.some(b => b.scope === input.scope && b.scopeId === input.scopeId)) return false;
    const budget = view.budgets.find(b => b.scope === input.scope && b.scopeId === input.scopeId);
    return (budget?.version ?? 0) === input.expectedVersion;
  }
  if (!("issueId" in view) || view.issueId !== input.issueId || view.expectedVersion !== input.expectedVersion
    || !view.actions.includes(input.action)) return false;
  if (input.action !== "review" && input.action !== "cancel" && view.blockers.length) return false;
  if (input.action === "authorize") {
    return !!view.preview && view.preview.digest === input.digest && !expired(view.preview.expiresAt)
      && input.expiresAt === view.preview.expiresAt;
  }
  const { effect } = view;
  if (!effect || input.effectId !== effect.id || input.effectVersion !== effect.version) return false;
  if (input.action === "cancel" || input.action === "review") return true;
  return !effect.invocationId && effect.settlement === "none"
    && effect.preview.digest === input.digest && !expired(effect.expiresAt)
    && !expired(effect.preview.expiresAt) && effect.status === (input.action === "approve" ? "requested" : "approved");
}

export interface ExecutionAttempt extends ExecutionRequest {
  accessExpiresAt: string | null;
  grantExpiresAt: string | null;
  state: "waiting" | "checked" | "stopped";
}

function target(input: ExecutionCommand) {
  return input.action === "setBudget" ? null : input.issueId;
}

// A rotating preview is not a new task. Never accept a second dispatch on
// the same grant, including after the user has stopped watching its receipt.
function conflicts(previous: ExecutionAttempt, next: ExecutionCommand) {
  const { input, state } = previous;
  if (input.action === "execute" && next.action === "execute" && input.effectId === next.effectId) return true;
  if (input.expectedVersion !== next.expectedVersion) return false;
  if (input.action === "setBudget" || next.action === "setBudget") {
    return input.action === "setBudget" && next.action === "setBudget"
      && input.scope === next.scope && input.scopeId === next.scopeId
      && (state !== "stopped" || input.limitUnits === next.limitUnits);
  }
  if (next.action === "cancel") {
    return input.action === "cancel" && input.effectId === next.effectId && input.effectVersion === next.effectVersion;
  }
  if (next.action === "review") {
    return input.action === "review" && input.effectId === next.effectId
      && (state !== "stopped" || input.decision === next.decision);
  }
  if (input.action === "execute" && state !== "stopped") return true;
  if (next.action === "authorize") {
    return input.action === "authorize" && (state !== "stopped" || !expired(input.expiresAt) || input.digest === next.digest);
  }
  return "effectId" in input && input.effectId === next.effectId
    && (input.action === next.action || input.action === "cancel" || input.action === "execute");
}

// A missing receipt may race admission. Require the original grant to be
// retired on the server as well as a lookup started after its deadline.
function retired(request: ExecutionAttempt, view: ExecutionView, lookupAt: number) {
  const { input, grantExpiresAt } = request;
  if (input.action !== "execute") return true;
  if (!("issueId" in view) || view.expectedVersion !== input.expectedVersion
    || view.blockers.includes("pending") || view.blockers.includes("unknown")) return false;
  const effect = view.effect;
  return !!effect && effect.id === input.effectId && effect.preview.digest === input.digest
    && !effect.invocationId && effect.settlement === "none" && !effect.reconcileBy
    && (effect.status === "cancelled" || (effect.status === "expired" && !!grantExpiresAt
      && lookupAt >= Date.parse(grantExpiresAt) && lookupAt >= Date.parse(effect.expiresAt)));
}

// Owned by one mounted company/account/session. Stopping only dismisses
// the wait. Keep the original body and key for read-only lookups.
export class ExecutionRequests {
  private readonly items = new Map<string, ExecutionAttempt>();

  constructor(private readonly onChange: () => void = () => {}) {}

  get waitingCount() {
    return Array.from(this.items.values()).filter(item => item.state !== "stopped").length;
  }

  get hasKeys() {
    return this.items.size > 0;
  }

  confirmLeave(here: URL, next: URL, confirm: (message: string) => boolean) {
    return next.origin !== here.origin || next.pathname === here.pathname || !this.prune()
      || confirm("仍有操作结果未确认。离开将清除本页核对编号和参数，已提交的操作仍可能生效。确认离开协作工作台？");
  }

  has(view: ExecutionView, item: ExecutionAttempt) {
    return this.items.get(item.key) === item && item.companyId === view.companyId && item.userId === view.userId
      && item.viewerRevision === view.viewerRevision && !expired(item.accessExpiresAt) && !expired(view.accessExpiresAt)
      && ("issueId" in view ? target(item.input) === view.issueId : view.canManage && target(item.input) === null);
  }

  list(view: ExecutionView) {
    return Array.from(this.items.values()).filter(item => this.has(view, item));
  }

  conflict(view: ExecutionView, command: ExecutionCommand) {
    return this.list(view).find(item => conflicts(item, command));
  }

  begin(view: ExecutionView, command: ExecutionCommand) {
    const parsed = executionCommandSchema.safeParse(command);
    if (!parsed.success || !matches(view, parsed.data) || this.conflict(view, parsed.data)) return;
    const { companyId, userId, viewerRevision, accessExpiresAt } = view;
    const request: ExecutionAttempt = {
      companyId, userId, viewerRevision, accessExpiresAt, input: parsed.data, key: createUuid(), state: "waiting",
      grantExpiresAt: "issueId" in view ? view.effect?.expiresAt ?? null : null,
    };
    this.items.set(request.key, request);
    this.onChange();
    return request;
  }

  // Only called on a successful, authorized read started after a 404
  // from /receipt. A regular refresh alone cannot dismiss a request.
  checked(request: ExecutionAttempt, view: ExecutionView, lookupAt: number) {
    if (!this.has(view, request) || request.state === "stopped") return;
    request.state = retired(request, view, lookupAt) ? "checked" : "waiting";
  }

  canStop(request: ExecutionAttempt, view: ExecutionView) {
    return this.has(view, request) && request.state === "checked" && retired(request, view, Date.now());
  }

  stop(request: ExecutionAttempt, view: ExecutionView) {
    if (!this.canStop(request, view)) return false;
    request.state = "stopped";
    this.onChange();
    return true;
  }

  settle(request: ExecutionAttempt) {
    if (this.items.get(request.key) === request && this.items.delete(request.key)) this.onChange();
  }

  revoke(issueId: string | null) {
    for (const request of this.items.values()) if (target(request.input) === issueId) this.settle(request);
  }

  nextExpiry() {
    let deadline = Infinity;
    for (const request of this.items.values()) {
      if (request.accessExpiresAt) deadline = Math.min(deadline, Date.parse(request.accessExpiresAt));
    }
    return deadline;
  }

  prune(viewerRevision?: string) {
    for (const request of this.items.values()) {
      if (expired(request.accessExpiresAt) || (viewerRevision && request.viewerRevision !== viewerRevision)) {
        this.settle(request);
      }
    }
    return this.items.size;
  }

  refreshAccess(view: ExecutionView) {
    if (!this.prune(view.viewerRevision)) return;
    for (const request of this.items.values()) {
      const { input } = request;
      if (request.userId !== view.userId || request.companyId !== view.companyId) {
        this.settle(request);
      } else if ("canManage" in view && input.action === "setBudget"
        && (!view.canManage || !view.budgetOptions.some(row => row.scope === input.scope && row.scopeId === input.scopeId))) {
        this.settle(request);
      } else if (this.has(view, request) && view.accessExpiresAt
        && (!request.accessExpiresAt || Date.parse(request.accessExpiresAt) > Date.parse(view.accessExpiresAt))) {
        request.accessExpiresAt = view.accessExpiresAt;
        this.onChange();
      }
    }
  }

  reconcile(board: Pick<CoordinationBoard, "roles" | "userId" | "viewerRevision"> & {
    cards: Pick<CoordinationCard, "issueId" | "managementOnly" | "executorUserId" | "reviewerUserId">[];
  }) {
    if (!this.prune(board.viewerRevision)) return;
    if (!board.roles.includes("owner")) this.revoke(null);
    const visible = new Map<string, string | null>();
    for (const card of board.cards) if (showExecutionEntry(board, card)) visible.set(card.issueId, card.executorUserId);
    for (const request of this.items.values()) {
      const { input } = request;
      if (input.action === "setBudget") continue;
      if (!visible.has(input.issueId)
        || ((input.action === "authorize" || input.action === "execute") && visible.get(input.issueId) !== board.userId)
        || (input.action === "approve" && !board.roles.includes("owner"))) this.settle(request);
    }
  }
}
