import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { createActivityDetailsRedactor, persistActivity } from "./activity-log.js";
import { reconcileExecutionBill } from "./execution/provider-cost.js";

// Neither importing the offline billing path nor redacting an audit row may
// load the settings writers and their agent notification dependencies.
vi.mock("./instance-settings.js", () => {
  throw new Error("Billing loaded the full instance settings service");
});

afterEach(() => vi.unstubAllEnvs());

describe("billing activity settings", () => {
  it("persists sanitized details without initializing a missing settings row", async () => {
    expect(reconcileExecutionBill).toBeTypeOf("function");
    const values = vi.fn(() => ({ returning: async () => [{ id: "receipt" }] }));
    const db = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => ({ values }),
    } as unknown as Db;
    const { publication } = await persistActivity(db, {
      companyId: "company", actorType: "system", actorId: "cost_accounting",
      action: "accounting.charge_corrected", entityType: "cost_event", entityId: "event",
      responsibleUserIdOverride: null, details: { password: "discard", reason: "correction" },
    });
    const details = { password: REDACTED_EVENT_VALUE, reason: "correction" };
    expect(values).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ details }));
    expect(publication.payload.details).toEqual(details);
  });

  it.each(["PAPERCLIP_MANAGED_CONFIG", "PAPERCLIP_SETTING_DEFAULTS"])(
    "rejects malformed %s before reading the database",
    async (key) => {
      vi.stubEnv(key, "{bad");
      const select = vi.fn();
      await expect(createActivityDetailsRedactor({ select } as unknown as Db)).rejects.toThrow(key);
      expect(select).not.toHaveBeenCalled();
    },
  );
});
