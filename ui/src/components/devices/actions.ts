import { DEVICE_CLOCK_SKEW_MS, DEVICE_REGISTRATION_TTL_MS } from "@paperclipai/shared";
import type {
  CoordinationBoard, CoordinationCard, CoordinationCardDetail, DeviceBinding, DeviceBoard, DeviceCommand, DeviceJob,
} from "@paperclipai/shared";
import type { DeviceAttempt } from "@/api/devices";
import { uncertainWrite } from "@/components/coordination/BoardAttempts";
import { expired } from "@/components/execution/ExecutionRequests";
import { validRegistrationTime } from "./pairing";

export type DeviceCard = Pick<CoordinationCardDetail, "issueId" | "version" | "managementOnly" | "executorUserId"
  | "status" | "claimedAt" | "actions" | "finalDeadlineAt" | "accessExpiresAt">;

export function eligibleCard(viewer: Pick<CoordinationBoard, "roles" | "userId" | "accessExpiresAt">,
  card: DeviceCard | null): card is DeviceCard {
  return !!card && viewer.roles.includes("employee") && !expired(viewer.accessExpiresAt)
    && !card.managementOnly && card.executorUserId === viewer.userId && card.status === "active"
    && !!card.claimedAt && card.actions.includes("submit") && !expired(card.finalDeadlineAt) && !expired(card.accessExpiresAt);
}

// Keep a receipt across tab switches, never across a membership revision,
// reassignment, lost card access or another version of the same task.
export function authorizedAttempts<T extends TrackedAttempt>(items: T[], viewer: Pick<CoordinationBoard,
  "companyId" | "userId" | "viewerRevision" | "roles" | "accessExpiresAt"> & {
    cards: Pick<CoordinationCard, "issueId" | "version" | "managementOnly" | "executorUserId" | "actions" | "finalDeadlineAt">[];
  }) {
  if (!items.length) return items;
  if (!viewer.roles.includes("employee") || expired(viewer.accessExpiresAt)) return [];
  const cards = new Map(viewer.cards.map(c => [c.issueId, c]));
  return items.filter(({ userId, companyId, viewerRevision, input, until }) => {
    if (until !== undefined && until <= Date.now()) return false;
    if (userId !== viewer.userId || companyId !== viewer.companyId || viewerRevision !== viewer.viewerRevision) return false;
    if (input.action === "revoke") return true;
    const card = cards.get(input.issueId);
    return card && !card.managementOnly && card.version === input.expectedVersion
      && card.executorUserId === userId && card.actions.includes("submit") && !expired(card.finalDeadlineAt);
  });
}

export const deviceActionNames = {
  pair: "配对设备", start: "发起检查", revoke: "撤销绑定", cancel: "取消检查", retry: "原机重试",
} satisfies Record<DeviceCommand["action"], string>;

export function deviceFailure(operation: "write" | "lookup" | "board", status: number, temporary: boolean) {
  if (uncertainWrite(status, temporary)) return "unknown";
  if (operation === "write" && status === 412) return "precondition";
  if ([401, 403, 412].includes(status) || (operation === "board" && status === 404)) return "access";
  if (operation === "lookup" && status === 404) return "missing";
  if (operation !== "write" || status === 404) return "unknown";
  return "rejected";
}

export function deviceJobs(jobs: DeviceJob[]) {
  const groups = new Map<string, DeviceJob[]>();
  for (const job of jobs) {
    const group = groups.get(job.bindingId);
    if (group) group.push(job);
    else groups.set(job.bindingId, [job]);
  }
  return groups;
}

export function reserved(job: DeviceJob) {
  return job.status === "waiting" || job.status === "leased" || job.status === "expired";
}

export function sameCard(binding: DeviceBinding, card: DeviceCard | null) {
  return binding.mine && !!card && binding.issueId === card.issueId && binding.cardVersion === card.version;
}

// Use the same guards to render actions and when confirming them. Never
// derive lease expiry or retryability from a countdown on the browser.
export function bindingActions(board: DeviceBoard, binding: DeviceBinding, card: DeviceCard | null, jobs: DeviceJob[]) {
  const revoke = (binding.mine || board.canManage) && binding.status !== "revoked";
  const active = board.enabled && sameCard(binding, card) && binding.status === "active" && !expired(binding.expiresAt);
  const busy = jobs.find(reserved);
  return {
    revoke,
    start: active && !busy,
    cancel: (job: DeviceJob) => active && reserved(job),
    retry: (job: DeviceJob) => active && (!busy || busy.id === job.id)
      && (job.status === "expired" || job.status === "failed"),
  };
}

export function canSubmit(board: DeviceBoard, card: DeviceCard | null, input: DeviceCommand) {
  if (expired(board.accessExpiresAt)) return false;
  if (input.action !== "revoke" && (!board.enabled || !card
    || card.issueId !== input.issueId || card.version !== input.expectedVersion)) return false;
  if (input.action === "pair") return validRegistrationTime(input.registration.issuedAt);
  const job = "jobId" in input ? board.jobs.find(j => j.id === input.jobId && j.version === input.jobVersion) : null;
  const id = "bindingId" in input ? input.bindingId : job?.bindingId;
  const binding = board.bindings.find(b => b.id === id);
  if (!binding || ("generation" in input && binding.generation !== input.generation)) return false;
  const actions = bindingActions(board, binding, card, board.jobs.filter(j => j.bindingId === id));
  if (input.action === "start" || input.action === "revoke") return actions[input.action];
  return !!job && actions[input.action](job);
}

export type TrackedAttempt = DeviceAttempt & {
  until?: number;
  binding?: Pick<DeviceBinding, "id" | "generation" | "mine" | "expiresAt">;
  registration?: { prior: Set<string>; deadline: number };
  jobPrecondition?: boolean;
  // A number is the newer job version already visible at original-key lookup.
  missing?: "pending" | "retired" | number;
  stopped?: boolean;
};

// Only the active binding's jobs are projected. Keep the original target
// of retry/cancel even if revocation subsequently hides the job.
export function trackAttempt(attempt: DeviceAttempt, board: DeviceBoard): TrackedAttempt {
  const { input } = attempt;
  if (input.action === "pair") {
    const prior = new Set(board.bindings.filter(b => b.mine && b.issueId === input.issueId
      && b.cardVersion === input.expectedVersion).map(b => b.id));
    const deadline = performance.now() + DEVICE_REGISTRATION_TTL_MS + DEVICE_CLOCK_SKEW_MS;
    return { ...attempt, registration: { prior, deadline } };
  }
  const target = "bindingId" in input ? input.bindingId : board.jobs.find(j => j.id === input.jobId)?.bindingId;
  const binding = board.bindings.find(b => b.id === target);
  if (!binding) return attempt;
  const { id, generation, mine, expiresAt } = binding;
  return { ...attempt, binding: { id, generation, mine, expiresAt } };
}

function currentAttempt(item: TrackedAttempt, board: DeviceBoard) {
  return !item.stopped && item.companyId === board.companyId && item.userId === board.userId
    && item.viewerRevision === board.viewerRevision && !expired(board.accessExpiresAt) && (item.until ?? Infinity) > Date.now();
}

export function retiredGrant(item: TrackedAttempt, board: DeviceBoard) {
  const { input, binding, registration } = item;
  if (!currentAttempt(item, board)) return false;
  if (board.jobs.some(job => reserved(job) && (job.bindingId === binding?.id
    || ("issueId" in input && job.issueId === input.issueId)))) return false;
  if (input.action === "pair") {
    // There is no binding id before admission. Allow for clock skew and a
    // fast browser clock, and don't infer absence from a capped projection.
    return !!registration && performance.now() >= registration.deadline
      && Date.now() >= input.registration.issuedAt + DEVICE_REGISTRATION_TTL_MS
      && board.bindings.length < 100 && board.bindings.every(b => !b.mine
        || b.issueId !== input.issueId || b.cardVersion !== input.expectedVersion
        || registration.prior.has(b.id) || b.status === "revoked" || b.status === "expired");
  }
  if (!binding) return false;
  const current = board.bindings.find(b => b.id === binding.id);
  if (!current || current.mine !== binding.mine || current.expiresAt !== binding.expiresAt) return false;
  if (input.action !== "revoke" && (!current.mine || current.issueId !== input.issueId
    || current.cardVersion !== input.expectedVersion)) return false;
  return (current.status === "revoked" && current.generation === binding.generation + 1)
    || (current.status === "expired" && current.generation === binding.generation && expired(binding.expiresAt));
}

// changeJob locks the binding and compares jobVersion under the job lock.
// Only a strictly newer version fences the original cancel/retry after a
// 412 or 503. It says nothing about the old command's past effect.
export function lookupEvidence(item: TrackedAttempt, board: DeviceBoard): NonNullable<TrackedAttempt["missing"]> {
  if (retiredGrant(item, board)) return "retired";
  const { input, binding } = item;
  if (!item.jobPrecondition || !("jobId" in input) || !binding?.mine || !board.enabled
    || !currentAttempt(item, board) || expired(binding.expiresAt)) return "pending";
  const active = board.bindings.find(b => b.id === binding.id);
  if (!active?.mine || active.status !== "active" || active.generation !== binding.generation
    || active.expiresAt !== binding.expiresAt || active.issueId !== input.issueId
    || active.cardVersion !== input.expectedVersion) return "pending";
  const job = board.jobs.find(j => j.id === input.jobId);
  return job && job.bindingId === binding.id && job.issueId === input.issueId && job.cardVersion === input.expectedVersion
    && job.version > input.jobVersion ? job.version : "pending";
}

export function canStopWaiting(item: TrackedAttempt, board: DeviceBoard) {
  return item.missing !== undefined && item.missing !== "pending" && item.missing === lookupEvidence(item, board);
}

// Unknown starts/retries keep the card blocked. A missing protective command
// may be explicitly confirmed again against a fresh generation/job version.
export function pendingActions(pending: TrackedAttempt[], jobs: DeviceJob[]) {
  const blockedBindings = new Set<string>();
  const revoking = new Set<string>();
  const cancelling = new Set<string>();
  const obsolete = new Map<string, number>();
  const unresolved = new Set<string>();
  const jobBindings = new Map(jobs.map(job => [job.id, job.bindingId]));
  for (const { input, binding, stopped, missing } of pending) {
    if (stopped && typeof missing === "number" && "jobId" in input) {
      obsolete.set(input.jobId, Math.max(obsolete.get(input.jobId) ?? 0, input.jobVersion));
    } else if (stopped) {
      if (binding) blockedBindings.add(binding.id);
      if (binding && "jobId" in input) jobBindings.set(input.jobId, binding.id);
    } else if (input.action === "revoke") {
      blockedBindings.add(input.bindingId);
      if (!missing) revoking.add(input.bindingId);
    } else {
      unresolved.add(input.issueId);
      if (input.action === "cancel" && !missing) cancelling.add(input.jobId);
    }
  }
  return (next: DeviceCommand) => {
    if ("jobId" in next && next.jobVersion <= (obsolete.get(next.jobId) ?? 0)) return true;
    if (next.action === "revoke") return revoking.has(next.bindingId);
    if (next.action === "cancel") return cancelling.has(next.jobId);
    if (next.action === "start" && blockedBindings.has(next.bindingId)) return true;
    if (next.action === "retry" && blockedBindings.has(jobBindings.get(next.jobId) ?? "")) return true;
    return unresolved.has(next.issueId);
  };
}
