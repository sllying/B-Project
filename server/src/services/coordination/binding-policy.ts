import type { coordinationBindings } from "@paperclipai/db";
import type { Member } from "./context.js";
import { invisible } from "./context.js";

export type Binding = typeof coordinationBindings.$inferSelect;
export type Delegation = {
  companyId: string;
  member: Member;
  issueId: string | null;
  roles: readonly string[];
  agentId: string | null;
};

export function canManageBindings(member: Member) {
  return member.role === "owner" || member.role === "admin";
}

export function checkCurrentBinding(row: Binding, companyId: string, member: Member, now: Date) {
  if (row.companyId !== companyId || row.userId !== member.userId || member.role === "viewer" ||
      row.membershipGeneration !== member.generation || row.revokedAt !== null ||
      !(row.expiresAt > now)) throw invisible();
}

// A role in another row (even for the same person or Agent) cannot widen this
// delegation. An explicit null Agent selects a human-only binding.
export function checkBinding(row: Binding, request: Delegation, now: Date) {
  const { companyId, member, issueId, roles, agentId } = request;
  checkCurrentBinding(row, companyId, member, now);
  if (!roles.includes(row.role) ||
      (row.issueId !== null && row.issueId !== issueId) ||
      row.agentId !== agentId) throw invisible();
}
