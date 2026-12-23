import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Context,
  type ReactNode,
} from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useInRouterContext, useLocation } from "react-router-dom";
import type { Company } from "@paperclipai/shared";
import { companiesApi } from "../api/companies";
import { scheduleExecutionDeadline } from "../components/execution/ExecutionRequests";
import { syncKnowledgeLocation } from "../components/knowledge/exit";
import {
  fetchCompanyListForCurrentAccount,
  useAccountIdentity,
  useCompanyListQuery,
} from "../api/companies-query";
import { queryKeys } from "../lib/queryKeys";
import { readOnlyDeadline, visibleCompanyNavigation, type CompanySelectionSource } from "../lib/company-selection";
type CompanySelectionOptions = { source?: CompanySelectionSource };

interface CompanyContextValue {
  companies: Company[];
  unavailableReadOnlyPrefixes?: ReadonlySet<string>;
  selectedCompanyId: string | null;
  selectedCompany: Company | null;
  selectionSource: CompanySelectionSource;
  loading: boolean;
  error: Error | null;
  /**
   * There is no usable company list *and* the reason is a failed request rather
   * than an account that owns nothing. Consumers need the two apart: an empty
   * list is a fact to render, this is a dead end to offer a way out of.
   */
  companyListUnavailable: boolean;
  /** Re-fetches the list for the account signed in now. Pairs with the flag above. */
  retryCompanies: () => Promise<void>;
  setSelectedCompanyId: (companyId: string, options?: CompanySelectionOptions) => void;
  reloadCompanies: () => Promise<void>;
  createCompany: (data: {
    name: string;
    description?: string | null;
    budgetMonthlyCents?: number;
  }) => Promise<Company>;
}

const STORAGE_KEY = "paperclip.selectedCompanyId";

// A refresh can replace consumers before a mounted provider is replaced. Keep
// their context identity in Vite's per-module data; never store account state.
const CompanyContext: Context<CompanyContextValue | null> =
  import.meta.hot?.data?.companyContext ?? createContext<CompanyContextValue | null>(null);
if (import.meta.hot?.data) import.meta.hot.data.companyContext = CompanyContext;

export function resolveBootstrapCompanySelection(input: {
  companies: Array<Pick<Company, "id">>;
  sidebarCompanies: Array<Pick<Company, "id">>;
  selectedCompanyId: string | null;
  storedCompanyId: string | null;
  routeCompanyId?: string | null;
}) {
  if (input.companies.length === 0) return null;

  const selectableCompanies = input.sidebarCompanies.length > 0
    ? input.sidebarCompanies
    : input.companies;
  // An already-selected company only needs to EXIST — not to be featured in
  // the sidebar. The Layout route-sync selects whatever company the URL names
  // (archived included, since archived pages are still routable); if this
  // resolver vetoed that selection against the sidebar-filtered list, the two
  // effects would re-select against each other forever and blow React's
  // nested-update limit (the archived-company blank-screen crash). The
  // sidebar filter keeps shaping fresh boots below, where no explicit
  // selection exists yet.
  if (input.selectedCompanyId && input.companies.some((company) => company.id === input.selectedCompanyId)) {
    return input.selectedCompanyId;
  }
  if (input.routeCompanyId && input.sidebarCompanies.some((company) => company.id === input.routeCompanyId)) {
    return input.routeCompanyId;
  }
  if (input.storedCompanyId && selectableCompanies.some((company) => company.id === input.storedCompanyId)) {
    return input.storedCompanyId;
  }
  return selectableCompanies[0]?.id ?? null;
}

export function shouldClearStoredCompanySelection(input: {
  companies: Array<Pick<Company, "id">>;
  isLoading: boolean;
  unauthorized: boolean;
  /**
   * Whether the company request failed. An error is not an answer, and this
   * branch is destructive.
   *
   * `companiesListQueryOptions` sets `retry: false`, and a request that fails
   * before ever succeeding leaves `data` undefined - which the provider
   * defaults to `{ companies: [], unauthorized: false }`. That is
   * indistinguishable from "this account was asked, and owns nothing", so a
   * single failed request on a cold load would clear the customer's stored
   * company and drop them onto whichever company sorts first next time.
   *
   * Not clearing costs nothing: a stored id that no longer resolves is
   * ignored by {@link resolveBootstrapCompanySelection}, which checks it
   * against the current list before using it.
   */
  errored: boolean;
}) {
  if (input.errored) return false;
  return !input.isLoading && !input.unauthorized && input.companies.length === 0;
}

export function CompanyProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [selectionSource, setSelectionSource] = useState<CompanySelectionSource>("bootstrap");
  const [selectedCompanyId, setSelectedCompanyIdState] = useState<string | null>(null);

  // Keyed by account, so there is no such thing here as "the list, but whose?".
  // A change of account changes the key, which leaves this observer pending
  // rather than holding the previous account's answer.
  const { data: companiesResult = { companies: [], unauthorized: false }, isLoading: listLoading, error, refetch } =
    useCompanyListQuery({
      // `retry: 1` against the shared `retry: false`, and it is load-bearing
      // here even though an earlier measurement found retries pointless. That
      // measurement was taken against an implementation that removed the cache
      // entry on an account change, which made the observer rebind and issue a
      // second request for free. Keying by account replaced that mechanism, and
      // the free attempt went with it: without this, one blip during a switch
      // leaves the customer with no companies until they find Try again.
      retry: 1,
    });
  const { userId: sessionUserId, sessionId, settled: isSessionSettled, current } = useAccountIdentity();
  const rawCompanies = companiesResult.companies;
  const hasReadOnly = useMemo(() => rawCompanies.some(company => readOnlyDeadline(company) !== null), [rawCompanies]);
  // The account-keyed list can come from disk or an earlier login. Recheck
  // those entries before publishing a read-only destination. Never persist
  // the login identifier or let a late response verify a different login.
  const [checkedSession, setCheckedSession] = useState<string | null>(null);
  useEffect(() => {
    if (!current || checkedSession === sessionId) return;
    if (!sessionId || !hasReadOnly) {
      setCheckedSession(sessionId);
      return;
    }
    let active = true;
    void refetch().then(() => { if (active) setCheckedSession(sessionId); });
    return () => { active = false; };
  }, [checkedSession, current, hasReadOnly, refetch, sessionId]);
  const checking = hasReadOnly && (!current || (!!sessionId && checkedSession !== sessionId));
  const isLoading = listLoading || checking;
  const verified = current && !!sessionId && !!sessionUserId && sessionUserId !== "local-board"
    && checkedSession === sessionId && !error && !companiesResult.unauthorized;
  const [clock, setClock] = useState(0);
  const { companies, deadline, unavailable: unavailableReadOnlyPrefixes } = useMemo(
    () => visibleCompanyNavigation(rawCompanies, verified, Date.now()), [rawCompanies, verified, clock],
  );
  useEffect(() => scheduleExecutionDeadline(deadline, () => setClock(value => value + 1)), [deadline]);
  const companyListUnauthorized = companiesResult.unauthorized;
  const sidebarCompanies = useMemo(() => {
    const active = companies.filter(company => company.status !== "archived");
    // Keep active companies first on an unaddressed boot, but allow a
    // read-only URL or a deliberate previous selection to win.
    return hasReadOnly ? active.concat(companies.filter(company => readOnlyDeadline(company) !== null)) : active;
  }, [companies, hasReadOnly]);

  // The list is account-keyed, but the *selection* is component state and does
  // not change key with it. It belongs to the account that just went away, so it
  // is dropped here. The stored id deliberately survives:
  // resolveBootstrapCompanySelection re-validates it against the incoming list,
  // so an account signing back in keeps its company while an unrelated account
  // cannot inherit it.
  const observedUserIdRef = useRef<string | null | undefined>(undefined);
  const selectionBelongsToPreviousAccount = isSessionSettled
    && observedUserIdRef.current !== undefined && observedUserIdRef.current !== sessionUserId;

  useEffect(() => {
    // Until the session settles the account is unknown, not changed.
    if (!isSessionSettled) return;
    const previousUserId = observedUserIdRef.current;
    observedUserIdRef.current = sessionUserId;
    // First settled observation is this tab's boot: no previous account to leave.
    if (previousUserId === undefined || previousUserId === sessionUserId) return;

    setSelectedCompanyIdState(null);
    setSelectionSource("bootstrap");
  }, [isSessionSettled, sessionUserId]);

  // Auto-select first company when list loads
  useEffect(() => {
    // `isLoading` covers the account change too: the key moved, so this observer
    // is pending on a list for the new account rather than holding the old one.
    if (isLoading) return;
    // An errored list says nothing about which companies this account has, and
    // `retry: false` makes a single network blip stick. Treat it as undecided
    // rather than as "no companies", which would clear the stored selection.
    if (error) return;
    if (companies.length === 0) {
      if (shouldClearStoredCompanySelection({
        companies,
        isLoading: false,
        unauthorized: companyListUnauthorized,
        errored: error !== null,
      })) {
        if (selectedCompanyId !== null) {
          setSelectedCompanyIdState(null);
        }
        localStorage.removeItem(STORAGE_KEY);
      }
      return;
    }

    const next = resolveBootstrapCompanySelection({
      companies,
      sidebarCompanies,
      selectedCompanyId,
      storedCompanyId: localStorage.getItem(STORAGE_KEY),
      routeCompanyId: companies.find(company =>
        company.issuePrefix.toLowerCase() === window.location.pathname.split("/")[1]?.toLowerCase(),
      )?.id,
    });
    if (next === null || next === selectedCompanyId) return;
    setSelectedCompanyIdState(next);
    setSelectionSource("bootstrap");
    localStorage.setItem(STORAGE_KEY, next);
  }, [
    companies,
    companyListUnauthorized,
    error,
    isLoading,
    selectedCompanyId,
    sidebarCompanies,
  ]);

  const setSelectedCompanyId = useCallback((companyId: string, options?: CompanySelectionOptions) => {
    setSelectedCompanyIdState(companyId);
    setSelectionSource(options?.source ?? "manual");
    localStorage.setItem(STORAGE_KEY, companyId);
  }, []);

  const reloadCompanies = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
  }, [queryClient]);

  // The way out of the dead end. Not `reloadCompanies`: invalidation refetches
  // only through a mounted observer, and it leaves an errored query reporting
  // its old error, so the recovery affordance would keep telling the customer
  // the list is unavailable after a retry had already succeeded.
  const retryCompanies = useCallback(async () => {
    try {
      await fetchCompanyListForCurrentAccount(queryClient);
    } catch {
      // Not swallowed — `fetchQuery` records it on the query, which is where
      // `companyListUnavailable` below reads it from. Caught only so the
      // rejection does not go unhandled.
    }
  }, [queryClient]);

  // Empty because we could not find out, as opposed to empty because the account
  // owns nothing. Derived from the query rather than tracked alongside it: the
  // query is the only thing that knows whether the last attempt succeeded, and a
  // second copy of that answer drifts — it did, reporting a failure over a later
  // empty list that was simply the truth.
  const companyListUnavailable = companies.length === 0 && Boolean(error);

  const createMutation = useMutation({
    mutationFn: (data: {
      name: string;
      description?: string | null;
      budgetMonthlyCents?: number;
    }) =>
      companiesApi.create(data),
    onSuccess: (company) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      setSelectedCompanyId(company.id);
    },
  });

  const createCompany = useCallback(
    async (data: {
      name: string;
      description?: string | null;
      budgetMonthlyCents?: number;
    }) => {
      return createMutation.mutateAsync(data);
    },
    [createMutation],
  );

  const selectedCompany = useMemo(
    () => selectionBelongsToPreviousAccount ? null : companies.find((company) => company.id === selectedCompanyId) ?? null,
    [companies, selectedCompanyId, selectionBelongsToPreviousAccount],
  );

  // Root redirects otherwise run against the first raw row before the
  // bootstrap effect can apply the addressed / remembered / active priority.
  const loading = isLoading || (hasReadOnly && verified && companies.length > 0 && !selectedCompany);
  const value = useMemo(
    () => ({
      companies,
      unavailableReadOnlyPrefixes,
      selectedCompanyId: selectionBelongsToPreviousAccount ? null : selectedCompanyId,
      selectedCompany,
      selectionSource,
      loading,
      error: error as Error | null,
      companyListUnavailable,
      retryCompanies,
      setSelectedCompanyId,
      reloadCompanies,
      createCompany,
    }),
    [
      companies,
      unavailableReadOnlyPrefixes,
      selectedCompanyId,
      selectionBelongsToPreviousAccount,
      selectedCompany,
      selectionSource,
      loading,
      error,
      companyListUnavailable,
      retryCompanies,
      setSelectedCompanyId,
      reloadCompanies,
      createCompany,
    ],
  );

  return <CompanyContext.Provider value={value}><CompanyNavigation />{children}</CompanyContext.Provider>;
}

// Keep route changes local to this observer. Standalone providers have no router.
function CompanyNavigation() {
  return useInRouterContext() ? <CompanyRouteSync /> : null;
}

function CompanyRouteSync() {
  const app = useQueryClient();
  const { selectedCompanyId } = useCompany();
  const location = useLocation();
  useLayoutEffect(() => {
    if (location.pathname === window.location.pathname) syncKnowledgeLocation(app, selectedCompanyId);
  }, [app, location, selectedCompanyId]);
  return null;
}

export function useCompany() {
  const ctx = useContext(CompanyContext);
  if (!ctx) {
    throw new Error("useCompany must be used within CompanyProvider");
  }
  return ctx;
}

/**
 * Non-throwing variant of {@link useCompany}. Returns null when called outside a
 * CompanyProvider instead of throwing, so components that may render in
 * provider-less surfaces (e.g. exported/standalone markdown) can read company
 * state without crashing.
 */
export function useOptionalCompany(): CompanyContextValue | null {
  return useContext(CompanyContext);
}
