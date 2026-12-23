import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AgentConfigurationRecord } from "../lib/agent-records.js";
import { prepareAgentConfiguration } from "../services/agent-configuration.js";
import { createAgentLifecycleEffects } from "../services/agent-lifecycle.js";

const existing = { id: "agent", companyId: "company", status: "idle", budgetMonthlyCents: 500 } as AgentConfigurationRecord;
// Preparation queues retention work through the database before reading the patch.
const fakeDb = () => ({
  execute: async () => [],
  select: () => ({ from: () => ({ where: () => ({
    orderBy: async () => [{ id: "ceo", companyId: "company", permissions: {} }],
  }) }) }),
}) as unknown as Db;
describe("budget authority in configuration preparation", () => {
  it("keeps a locked agent's budget out of manual imports, rollbacks and pending hire approval", async () => {
    vi.stubEnv("BPROJECT_MANUAL_ONLY", "1");
    try {
      const effects = createAgentLifecycleEffects();
      for (const budgetMonthlyCents of [0, 500, 5000]) {
        const data = Object.freeze({ title: "New title", budgetMonthlyCents });
        const expected = { title: "New title" };
        expect(await prepareAgentConfiguration(fakeDb(), existing, data)).toEqual(expected);
        expect(await prepareAgentConfiguration(fakeDb(), existing, data, {
          recordRevision: { createdByUserId: "operator-user", source: "rollback" },
        })).toEqual(expected);
        expect(await effects.prepareHireApproval(fakeDb(), existing, data)).toEqual(expected);
      }
      await expect(effects.setAgentBudget(fakeDb(), [], "company", "agent", 5000, "approver")).rejects.toMatchObject({ status: 403 });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("rejects agent-originated budget changes before persistence or policy audit", async () => {
    const db = fakeDb();
    await expect(prepareAgentConfiguration(db, existing, { budgetMonthlyCents: 5000 }, { recordRevision: { createdByAgentId: "ceo" } })).rejects.toMatchObject({ status: 403 });
    await expect(prepareAgentConfiguration(db, existing, { budgetMonthlyCents: 0 }, { recordRevision: { createdByAgentId: "ceo" } })).rejects.toMatchObject({ status: 403 });
  });
  it("removes an unchanged legacy budget from agent rollback so it cannot rewrite policy or invent a board actor", async () => {
    expect(await prepareAgentConfiguration(fakeDb(), existing, { budgetMonthlyCents: 500 }, { recordRevision: { createdByAgentId: "ceo", source: "rollback" } })).toEqual({});
  });
  it("preserves the actual board-authorized amount for the existing policy writer", async () => {
    expect(await prepareAgentConfiguration(fakeDb(), existing, { budgetMonthlyCents: 5000 }, { recordRevision: { createdByUserId: "operator-user" } })).toEqual({ budgetMonthlyCents: 5000 });
  });
});
