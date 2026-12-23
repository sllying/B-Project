import { createHash } from "node:crypto";
import type { issues } from "@paperclipai/db";
import type { HumanCompanyMembershipRole } from "@paperclipai/shared";
import { HttpError, notFound } from "../../errors.js";
import type { BoardIssue as NativeIssue, Principal, QuoteTx } from "../quote-access.js";
import type { PuqiDeployment } from "../puqi-workspace.js";

export type Member = {
  userId: string;
  role: HumanCompanyMembershipRole;
  generation: string;
};

// Internal only. Never return the raw issue, member or receipt from a route.
export type BoardIssue = NativeIssue & Pick<typeof issues.$inferSelect,
  "goalId" | "checkoutRunId" | "executionRunId" | "claimEpoch" | "claimTokenHash" | "statusVersion" | "updatedAt">;
export type CommandResult = { targetId: string; version: number };

export type CoordinationContext = Member & {
  deployment?: PuqiDeployment;
  readOnly?: boolean;
  tx: QuoteTx;
  companyId: string;
  viewerRevision: string;
  readonly accessExpiresAt: string | null;
  member: Member;
  now(): Promise<Date>;
  /** Deadlines always guard commit. Only viewer grants also invalidate the response. */
  validUntil(date: Date | null, visible?: boolean): void;
  /** Accept only retained rows. accept(false) keeps all commit checks but omits their viewer expiry. */
  fork(): CoordinationContext & { accept(visible?: boolean): void };
  memberFor(userId: string): Promise<Member>;
  /** Write locks go in issue id order before locking linked business records. */
  issue(issueId: string, write?: boolean, member?: Member): Promise<BoardIssue>;
};

export function invisible() {
  return notFound("协作事项不存在或无权访问");
}

export function viewerRevision(actor: Principal, generation: string) {
  return createHash("sha256").update(JSON.stringify([
    "coordination", actor.companyId, actor.userId, actor.sessionId, generation,
  ])).digest("hex");
}

export function changedViewer() {
  return new HttpError(412, "登录身份或成员权限已变化，请刷新后重试");
}

export function assertVersion(actual: number, expected: number) {
  if (actual !== expected) throw new HttpError(412, "内容已更新，请刷新核对后重试");
}
