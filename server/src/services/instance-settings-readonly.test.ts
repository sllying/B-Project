import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { instanceSettingsService } from "./instance-settings.js";
function fixture(rows: Array<{ experimental?: unknown; general?: unknown }> = []) {
  const mutation = vi.fn(() => { throw new Error("read-only settings inspection mutated state"); });
  const select = vi.fn(() => ({ from: () => ({ where: async () => rows }) }));
  return { db: { select, insert: mutation, update: mutation, delete: mutation, execute: mutation } as unknown as Db, mutation, select };
}
describe("read-only general settings view", () => {
  it("uses the supplied runner and shares its raw row across settings views", async () => {
    const root = fixture();
    const runner = fixture([{ general: { censorUsernameInLogs: true, executionMode: "kubernetes", future: true } }]);
    const settings = instanceSettingsService(root.db, {
      runtimeEnv: { PAPERCLIP_SETTING_DEFAULTS: JSON.stringify({ feedbackDataSharingPreference: "allowed" }) },
    });
    const general = await settings.getGeneral({ db: runner.db });
    expect(general).toMatchObject({
      censorUsernameInLogs: true, executionMode: "kubernetes", feedbackDataSharingPreference: "allowed",
    });
    expect(general).not.toHaveProperty("future");
    const plain = await instanceSettingsService(runner.db, { runtimeEnv: {} }).get();
    expect(plain.general.feedbackDataSharingPreference).toBe("prompt");
    expect(root.select).not.toHaveBeenCalled();
    expect(runner.select).toHaveBeenCalledTimes(1);
  });

  it("leaves a missing singleton for a subsequent full settings read to initialize", async () => {
    const f = fixture();
    const created = { id: "settings", general: {}, experimental: {} };
    const insert = vi.fn(() => ({
      values: () => ({ onConflictDoUpdate: () => ({ returning: async () => [created] }) }),
    }));
    const db = { ...f.db, insert } as unknown as Db;
    const settings = instanceSettingsService(db, { runtimeEnv: {} });
    const general = await settings.getGeneral();
    expect(general.censorUsernameInLogs).toBe(false);
    expect(insert).not.toHaveBeenCalled();
    expect(await settings.get()).toMatchObject({ id: created.id, general });
    expect(await settings.getGeneral()).toEqual(general);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(f.select).toHaveBeenCalledTimes(2);
  });
});

describe("read-only experimental settings view", () => {
  it("returns enabled public-MCP defaults without creating a missing singleton", async () => {
    const f = fixture();
    const value = await instanceSettingsService(f.db,{ runtimeEnv: {} }).getExperimentalReadOnly();
    expect(value.enablePublicMcp).toBe(true);
    expect(f.select).toHaveBeenCalledTimes(1);
    expect(f.mutation).not.toHaveBeenCalled();
  });
  it("preserves the existing managed overlay on missing and stored rows", async () => {
    const runtimeEnv = { PAPERCLIP_MANAGED_CONFIG: JSON.stringify({ v: 1, mode: "cloud", catalogVersion: "test",
      features: { enablePublicMcp: false, enableOpenAiDot: true }, plugins: { autoInstall: [] } }) };
    for (const rows of [[], [{ experimental: { enablePublicMcp: false } }]]) {
      const f = fixture(rows);
      const value = await instanceSettingsService(f.db,{ runtimeEnv }).getExperimentalReadOnly();
      expect(value.enablePublicMcp).toBe(true); expect(value.enableOpenAiDot).toBe(true);
      expect(f.mutation).not.toHaveBeenCalled();
    }
  });
});
