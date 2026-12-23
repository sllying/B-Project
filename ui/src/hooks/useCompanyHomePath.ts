import { useContext } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { healthApi } from "@/api/health";
import { DASHBOARD_HOME_PATH, resolveCompanyHomePath, type CompanyHomePath } from "@/lib/company-home";
import { queryKeys } from "@/lib/queryKeys";
import { useResponsibilitiesEnabled } from "./useResponsibilitiesEnabled";

// CloudAccessGate owns the health check. Like the shell's flag hooks, support
// isolated router harnesses with no QueryClientProvider and no requests.
let detachedClient: QueryClient | undefined;
export function usePuqiWorkspace() {
  const client = useContext(QueryClientContext);
  const { data } = useQuery({
    queryKey: queryKeys.health,
    queryFn: healthApi.get,
    enabled: false,
    select: (health) => health.puqiWorkspace === true,
  }, client ?? (detachedClient ??= new QueryClient()));
  return data === true;
}

/** Links always have a target. Redirects wait for the applicable flags. */
export function useCompanyHomePath(): { path: CompanyHomePath; loaded: boolean; error: unknown; retry: () => void } {
  const flag = useResponsibilitiesEnabled();
  const puqi = usePuqiWorkspace();
  const resolved = resolveCompanyHomePath(flag, puqi);
  return { path: resolved ?? DASHBOARD_HOME_PATH, loaded: resolved !== null, error: puqi ? null : flag.error, retry: flag.retry };
}
