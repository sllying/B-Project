import { createHash } from "node:crypto";

// Public browser cache boundary and optimistic precondition only. The native
// Better Auth session id stays server-side for authorization and row locks.
export function manualSessionProjection(userId: string, sessionId: string) {
  const digest = createHash("sha256").update(JSON.stringify(["paperclip:session", userId, sessionId])).digest("hex");
  return `paperclip:session:${digest}`;
}
