import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { taskRetryRefusal } from "./task-interruption-presentation.js";
import { requestTaskRetry } from "./task-retry.js";

function dbWithWake(wake: { status: string; runId: string | null; reason: string | null } | null) {
  return { select: () => ({ from: () => ({ where: async () => (wake ? [wake] : []) }) }) } as unknown as Pick<Db, "select">;
}

const held = (reason: string) => dbWithWake({ status: "deferred_issue_execution", runId: null, reason });

describe("Retry refusal in the Retry answer", () => {
  it("refuses manual-only retries before opening a transaction or deferring any work", async () => {
    const transaction = vi.fn().mockRejectedValue(new Error("entered retry admission"));
    const input = { db: { transaction } as unknown as Db, companyId: "company", issueId: "issue",
      actorId: "operator", idempotencyKey: "key", observedRunId: "run", prepareChatRetry: vi.fn() };
    try {
      vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
      for (const initiatedBy of [undefined, "restart_recovery", "provider_limit_reset"] as const) {
        await expect(requestTaskRetry({ ...input, initiatedBy })).rejects.toMatchObject({
          status: 409, message: expect.stringContaining("manual-only"), details: { code: "manual_only" },
        });
      }
      expect(transaction).not.toHaveBeenCalled();
      expect(input.prepareChatRetry).not.toHaveBeenCalled();

      vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
      await expect(requestTaskRetry(input)).rejects.toThrow("entered retry admission");
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("names a refusal that another click cannot change", async () => {
    expect(await taskRetryRefusal(held("previous_execution_unverified"), "company", "request"))
      .toMatchObject({ reason: "previous_execution_unverified", message: expect.stringContaining("can't confirm") });
  });

  it("refuses a quarantined session's Retry while the task view says its cleanup is still settling", async () => {
    const presentation = { canRetry: false, retryWait: { reason: "cleanup_quarantined", message: "Cleanup is still settling." } };
    expect(await taskRetryRefusal(held("cleanup_quarantined"), "company", "request", presentation))
      .toEqual({ reason: "cleanup_quarantined", message: "Cleanup is still settling." });
    expect(await taskRetryRefusal(held("cleanup_quarantined"), "company", "request",
      { ...presentation, canRetry: true })).toBeNull();
  });

  it("keeps a wait that the system finishes by itself accepted even when the task view hides Retry", async () => {
    expect(await taskRetryRefusal(held("finalizing_saved_result"), "company", "request",
      { canRetry: false, retryWait: { reason: "finalizing_saved_result", message: "Finishing." } })).toBeNull();
  });

  it.each([
    ["a wait that another click can change", held("execution_settling")],
    ["an admitted request", dbWithWake({ status: "coalesced", runId: "run", reason: "previous_execution_unverified" })],
    ["a request without a recorded wait", dbWithWake({ status: "deferred_issue_execution", runId: null, reason: null })],
    ["a missing request", dbWithWake(null)],
  ])("reports no refusal for %s", async (_label, db) => {
    expect(await taskRetryRefusal(db, "company", "request")).toBeNull();
  });
});
