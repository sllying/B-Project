import type { DeploymentExposure, DeploymentMode } from "@paperclipai/shared";
import { isCloudManagedInstance } from "./cloud-instance.js";

export type PuqiDeployment = { deploymentMode: DeploymentMode; deploymentExposure: DeploymentExposure };

// The resolved configuration includes file settings and defaults. Standalone
// callers without runtime options must explicitly supply both environment values.
export function isPuqiWorkspace(
  deployment?: Partial<PuqiDeployment>,
  env: Record<string, string | undefined> = process.env,
) {
  return env.PUQI_WORKSPACE === "1" && env.BPROJECT_MANUAL_ONLY === "1"
    && (deployment?.deploymentMode ?? env.PAPERCLIP_DEPLOYMENT_MODE) === "authenticated"
    && (deployment?.deploymentExposure ?? env.PAPERCLIP_DEPLOYMENT_EXPOSURE) === "private"
    && !isCloudManagedInstance(env);
}
