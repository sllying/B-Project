import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { companies, feedbackExports, feedbackVotes, issueComments, issues, type Db } from "@paperclipai/db";
import { customerSuccessRoutes } from "../routes/customer-success.js";
import { readCustomerSuccessResource } from "../services/customer-success-inspection.js";
import { feedbackService } from "../services/feedback.js";
import type { StorageService } from "../storage/types.js";

describe("manual-only feedback and Cloud inspection", () => {
  beforeEach(() => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network request"); }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    { allowSharing: true, enabled: true },
    { allowSharing: true, enabled: false },
    { allowSharing: false, enabled: false },
  ])("keeps the vote local with allowSharing=$allowSharing and prior consent=$enabled", async ({ allowSharing, enabled }) => {
    const records = new Map<unknown, unknown>([
      [issues, { id: "issue", companyId: "company" }],
      [issueComments, {
        id: "comment", companyId: "company", issueId: "issue", authorAgentId: "agent",
        body: "comment", createdAt: new Date(0),
      }],
      [companies, { feedbackDataSharingEnabled: enabled, feedbackDataSharingTermsVersion: enabled ? "prior" : null }],
    ]);
    const upserts = new Map<unknown, { insert: unknown; update: unknown }>();
    const tx = {
      select: () => ({ from: (table: unknown) => ({ where: async () => {
        if (!records.has(table)) throw new Error("Unexpected context or settings read");
        return [records.get(table)];
      } }) }),
      insert: (table: unknown) => ({ values: (insert: object) => ({
        onConflictDoUpdate: ({ set }: { set: unknown }) => {
          upserts.set(table, { insert, update: set });
          return { returning: async () => [{ id: "id", ...insert }] };
        },
      }) }),
      update: (table: unknown) => {
        expect(table).toBe(feedbackVotes);
        return { set: () => ({ where: async () => undefined }) };
      },
    };
    const db = { transaction: (run: (value: typeof tx) => unknown) => run(tx) } as unknown as Db;
    const result = await feedbackService(db).saveIssueVote({
      issueId: "issue", targetType: "issue_comment", targetId: "comment", vote: "down",
      reason: " reason ", authorUserId: "member", allowSharing,
    });
    const vote = { vote: "down", reason: "reason", sharedWithLabs: false, sharedAt: null, consentVersion: null };
    expect(result).toMatchObject({ vote, consentEnabledNow: false, persistedSharingPreference: null, sharingEnabled: false });
    expect(upserts.get(feedbackVotes)).toMatchObject({ insert: vote, update: vote });
    const local = {
      status: "local_only", destination: null, exportId: null, consentVersion: null,
      payloadSnapshot: { exportEligible: false, bundle: null, vote: { sharedWithLabs: false, sharedAt: null } },
    };
    expect(upserts.get(feedbackExports)).toMatchObject({
      insert: local, update: { ...local, exportedAt: null, lastAttemptedAt: null, attemptCount: 0 },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("omits a previous export's skill snapshot even when the caller requests the payload", async () => {
    const snapshot = { bundle: { agentContext: { skills: {} } } };
    const row = { status: "sent", payloadSnapshot: snapshot };
    const db = { select: () => ({ from: () => ({ innerJoin: () => ({ where: async () => [row] }) }) }) } as unknown as Db;
    const feedback = feedbackService(db);
    await expect(feedback.getFeedbackTraceById("prior", true)).resolves.toMatchObject({ status: "sent", payloadSnapshot: null });
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    await expect(feedback.getFeedbackTraceById("prior", true)).resolves.toMatchObject({ payloadSnapshot: snapshot });
  });

  it("does not fetch, assemble or retry old traces, even with an upload client", async () => {
    const select = vi.fn();
    const uploadTraceBundle = vi.fn();
    const feedback = feedbackService({ select } as unknown as Db, { shareClient: { uploadTraceBundle } });
    expect(await feedback.hasPendingFeedbackTraces()).toBe(false);
    expect(await feedback.flushPendingFeedbackTraces({ traceId: "prior" })).toEqual({ attempted: 0, sent: 0, failed: 0 });
    expect(await feedback.getFeedbackTraceBundle("prior")).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(uploadTraceBundle).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    select.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ id: "prior" }] }) }) });
    expect(await feedback.hasPendingFeedbackTraces()).toBe(true);
  });

  it("blocks inspection before both SQL and run search, retaining the ordinary read path", async () => {
    const transaction = vi.fn(async () => "ordinary");
    const db = { transaction } as unknown as Db;
    const read = (operation: "list" | "runs.search") => readCustomerSuccessResource(db, {} as StorageService,
      { operation, resource: "skills", companyId: "company" });
    await expect(read("list")).rejects.toMatchObject({ status: 403 });
    await expect(read("runs.search")).rejects.toMatchObject({ status: 403 });
    expect(transaction).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "0");
    await expect(read("list")).resolves.toBe("ordinary");
  });

  it.each(["read", "read-v2", "read-v3", "run-authority", "run-liveness"])(
    "rejects /%s before inspecting request headers, consuming permits or reading run state",
    async (path) => {
      vi.stubEnv("PAPERCLIP_CUSTOMER_SUCCESS_INSPECTION_ENABLED", "true");
      vi.stubEnv("PAPERCLIP_CUSTOMER_SUCCESS_AUTHORITY_ENABLED", "true");
      const readHeaders = vi.fn(() => ({}));
      const router = customerSuccessRoutes({} as Db, {} as StorageService);
      const request = { method: path === "run-authority" ? "GET" : "POST", url: "/" + path, get headers() { return readHeaders(); } };
      const result = await new Promise((resolve) => router(request as never, { setHeader: vi.fn() } as never, resolve));
      expect(result).toMatchObject({ status: 403 });
      expect(readHeaders).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
