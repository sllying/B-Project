import { instanceSettings, type Db } from "@paperclipai/db";
import {
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE,
  applyOperatorGeneralDefaults,
  instanceGeneralSettingsSchema,
  type InstanceGeneralSettings,
} from "@paperclipai/shared";
import { eq } from "drizzle-orm";
import { readThroughInstanceSettings } from "./instance-settings-cache.js";
import { getManagedInstanceConfig, type ManagedConfigEnv } from "./managed-config.js";
import { getOperatorSettingDefaults } from "./setting-defaults.js";

export const DEFAULT_SINGLETON_KEY = "default";
const instanceGeneralSettingsStorageSchema = instanceGeneralSettingsSchema.strip();

export function normalizeGeneralSettings(raw: unknown): InstanceGeneralSettings {
  const parsed = instanceGeneralSettingsStorageSchema.safeParse(raw ?? {});
  if (parsed.success) {
    return {
      censorUsernameInLogs: parsed.data.censorUsernameInLogs ?? false,
      feedbackDataSharingPreference:
        parsed.data.feedbackDataSharingPreference ?? DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE,
      backupRetention: parsed.data.backupRetention ?? DEFAULT_BACKUP_RETENTION,
      // Absent => unrestricted; only carry through an explicit policy.
      ...(parsed.data.executionMode ? { executionMode: parsed.data.executionMode } : {}),
    };
  }
  return {
    censorUsernameInLogs: false,
    feedbackDataSharingPreference: DEFAULT_FEEDBACK_DATA_SHARING_PREFERENCE,
    backupRetention: DEFAULT_BACKUP_RETENTION,
  };
}

export async function findInstanceSettingsRow(runner: Pick<Db, "select">) {
  const [row] = await runner.select().from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY));
  return row ?? null;
}

// Activity logging also runs in offline accounting transactions. Keep reads
// independent of the settings writers and their agent notification graph.
export function instanceGeneralSettingsReader(runtimeEnv: ManagedConfigEnv = process.env) {
  // Both policies must fail closed even when only reading the redaction flag.
  const managedConfig = getManagedInstanceConfig(runtimeEnv);
  const operatorDefaults = getOperatorSettingDefaults(runtimeEnv);

  function toGeneralView(raw: unknown): InstanceGeneralSettings {
    return applyOperatorGeneralDefaults(normalizeGeneralSettings(raw), operatorDefaults);
  }

  async function getGeneral(runner: Pick<Db, "select">): Promise<InstanceGeneralSettings> {
    // The cache holds the full raw singleton for all views and bypasses transactions.
    const row = await readThroughInstanceSettings(runner, () => findInstanceSettingsRow(runner));
    return toGeneralView(row?.general);
  }

  return { managedConfig, operatorDefaults, toGeneralView, getGeneral };
}
