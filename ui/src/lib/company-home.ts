/**
 * The company home: where the app lands when no other page was asked for
 * (company root, company switch, a gated page whose flag is off).
 *
 * The Puqi workspace opens on role doubles. Other deployments use Dashboard
 * or the experimental Responsibilities overview.
 */
export const DASHBOARD_HOME_PATH = "/dashboard";
export const RESPONSIBILITIES_HOME_PATH = "/responsibilities";
export const DOUBLES_HOME_PATH = "/doubles";

export type CompanyHomePath = typeof DASHBOARD_HOME_PATH | typeof RESPONSIBILITIES_HOME_PATH | typeof DOUBLES_HOME_PATH;

/**
 * Company-relative home path, or `null` while the flag is still loading so
 * callers can wait instead of redirecting to the wrong page and back.
 */
export function resolveCompanyHomePath(
  flag: { enabled: boolean; loaded: boolean },
  puqiWorkspace = false,
): CompanyHomePath | null {
  if (puqiWorkspace) return DOUBLES_HOME_PATH;
  if (!flag.loaded) return null;
  return flag.enabled ? RESPONSIBILITIES_HOME_PATH : DASHBOARD_HOME_PATH;
}
