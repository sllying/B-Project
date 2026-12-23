import { coordinationCommandSchema, type CoordinationBoard, type CoordinationCommand } from "@paperclipai/shared";
import { createUuid } from "@/lib/uuid";
import { personalBindings } from "./people-scope";

type Viewer = Pick<CoordinationBoard, "companyId" | "userId" | "viewerRevision">;

// Only opaque, per-viewer identifiers can outlive the mounted form. Never
// put commands or receipts in the application QueryCache or browser storage.
const guards = new WeakMap<object, Map<string, string>>();

async function fingerprint(viewer: Viewer, command: CoordinationCommand) {
  // The command has already passed through the server's shared Zod schema.
  const text = JSON.stringify([viewer.companyId, viewer.userId, viewer.viewerRevision, command]);
  if (globalThis.crypto?.subtle) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  // HTTP LAN previews lack SubtleCrypto. Use the same cheap comparison as
  // cross-tab-poll. The server independently checks the exact request hash
  // and rejects a different command under an existing key.
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 2654435761);
    b = Math.imul(b ^ text.charCodeAt(i), 1597334677);
  }
  return [text.length, a, b].join("/");
}

export type BoardAttempt = {
  key: string;
  signature: string;
  input: CoordinationCommand;
  onConfirmed?: () => void;
  checked: boolean;
  startedAt: number;
};

export function uncertainWrite(status: number, temporary: boolean) {
  return temporary || status < 400 || status >= 500 || status === 408 || status === 425 || status === 429;
}

export function attemptVisible(board: CoordinationBoard, input: CoordinationCommand) {
  if (board.accessExpiresAt && Date.parse(board.accessExpiresAt) <= Date.now()) return false;
  switch (input.action) {
    case "bind": return board.canBind && (!input.issueId || board.bindingIssues.some(i => i.id === input.issueId));
    case "revokeBinding": return board.bindings.some(b => b.id === input.bindingId);
    case "addNote": return board.roles.includes("employee") && (!input.bindingId || (
      board.agents.some(agent => agent.id === input.agentId) && personalBindings(board.bindings, board.userId, Date.now())
        .some(b => b.id === input.bindingId && b.agentId === input.agentId)));
    case "decideProposal": return board.proposals.some(p => p.id === input.proposalId);
    case "propose": return board.canPropose && board.issues.some(i => i.id === input.issueId);
    default: return board.cards.some(c => c.issueId === input.issueId && !c.managementOnly);
  }
}

export class BoardAttempts {
  private readonly keys: Map<string, string>;
  private readonly waiting = new Map<string, BoardAttempt>();

  constructor(app: object) {
    this.keys = guards.get(app) ?? new Map<string, string>();
    guards.set(app, this.keys);
  }

  list() {
    return Array.from(this.waiting.values());
  }

  async prepare(viewer: Viewer, command: CoordinationCommand, onConfirmed?: () => void, signal?: AbortSignal) {
    const input = coordinationCommandSchema.parse(command);
    const signature = await fingerprint(viewer, input);
    signal?.throwIfAborted();
    const key = this.keys.get(signature);
    const attempt = this.waiting.get(signature) ?? {
      signature, key: key ?? createUuid(), input, onConfirmed, checked: false, startedAt: Date.now(),
    };
    // Resubmitting a form (including a batch or a reopened workspace) must
    // never implicitly replay an uncertain write, even with its original key.
    if (key) this.waiting.set(signature, attempt);
    return { attempt, needsConfirmation: !!key };
  }

  start(attempt: BoardAttempt, retry: boolean) {
    if (retry && this.waiting.get(attempt.signature) !== attempt) return false;
    if (!retry && this.keys.has(attempt.signature)) return false;
    this.keys.set(attempt.signature, attempt.key);
    // Aborting a dispatched fetch cannot establish whether the server committed.
    // Keep it here until a definitive reply, even if the login check wins the race.
    this.waiting.set(attempt.signature, attempt.checked ? { ...attempt, checked: false } : attempt);
    return true;
  }

  uncertain(attempt: BoardAttempt) {
    if (this.waiting.get(attempt.signature) === attempt) {
      this.waiting.set(attempt.signature, { ...attempt, checked: false });
    }
  }

  checked(attempt: BoardAttempt) {
    if (this.waiting.get(attempt.signature) === attempt) {
      this.waiting.set(attempt.signature, { ...attempt, checked: true });
    }
  }

  abandon(attempt: BoardAttempt) {
    if (!attempt.checked || this.waiting.get(attempt.signature) !== attempt) return false;
    // Forget the body and callback, but do not infer a receipt from a GET.
    this.waiting.delete(attempt.signature);
    return true;
  }

  settle(attempt: BoardAttempt, outcome: "confirmed" | "rejected" | "replayRejected") {
    if (this.keys.get(attempt.signature) !== attempt.key || this.waiting.get(attempt.signature)?.key !== attempt.key) return;
    // A definitive rejection on a replay does not settle the earlier POST.
    if (outcome !== "replayRejected") this.keys.delete(attempt.signature);
    this.waiting.delete(attempt.signature);
    if (outcome === "confirmed") attempt.onConfirmed?.();
  }

  prune(board: CoordinationBoard) {
    for (const [signature, attempt] of this.waiting) {
      if (!attemptVisible(board, attempt.input)) this.waiting.delete(signature);
    }
  }

  clear() {
    this.waiting.clear();
  }
}
