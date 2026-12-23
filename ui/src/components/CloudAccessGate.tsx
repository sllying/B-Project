import { useEffect, useLayoutEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Navigate as AbsoluteNavigate } from "react-router-dom";
import { Navigate, Outlet, useLocation } from "@/lib/router";
import { useMutation, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { ApiError } from "@/api/client";
import { authApi } from "@/api/auth";
import { boardAccessQueryOptions, boardGate } from "@/api/board-access-query";
import { useBootstrapQuery } from "@/api/bootstrap-query";
import { companyListQueryOptions } from "@/api/companies-query";
import { healthApi, type HealthStatus } from "@/api/health";
import { isTemporaryApiError } from "@/api/response";
import { useCompany } from "@/context/CompanyContext";
import { hasUnverifiedSession } from "@/lib/cached-session";
import { readOnlyDeadline } from "@/lib/company-selection";
import { useConnectivityStore } from "@/lib/connectivity";
import { reconnectDelayFor, retryWhileTransient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { BootstrapPendingPage, PrivateBootstrapPendingPage } from "@/components/BootstrapPendingPage";
import { PaperclipLoading } from "@/components/AnimatedPaperclipIcon";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CloudSignIn } from "@/components/CloudSignIn";
import { useSuppressConnectionBanner } from "@/components/ConnectionStatusBanner";
import { clearCloudSignInAttempt } from "@/lib/cloud-sign-in";

/** Poll while the server reports `starting`; outages are polled by `lib/connectivity`. */
const SERVER_STARTING_POLL_MS = 5_000;

function isAdminProvisioned(health: HealthStatus | undefined) {
  return !health?.cloud && health?.signUpDisabled === true;
}

// Puqi may stay unclaimed indefinitely. The flag enables personal company
// creation, never instance administration or access to another company.
export function isPuqiWorkspace(health?: HealthStatus) {
  return health?.puqiWorkspace === true && health.deploymentMode === "authenticated"
    && health.deploymentExposure === "private" && health.bprojectCompanyControls === true
    && health.signUpDisabled === false && !health.cloud && health.authReady !== false
    && (health.bootstrapStatus === "bootstrap_pending" || health.bootstrapStatus === "ready");
}

export function isCompanyCreationRoute(pathname: string) {
  return /^\/onboarding\/*$/i.test(pathname);
}

export function CloudAccessError({
  temporary,
  retrying,
  onRetry,
}: {
  temporary: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  useSuppressConnectionBanner(temporary);
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-4 px-4 py-16">
      <RefreshCw className="size-6 text-muted-foreground" aria-hidden="true" />
      <div className="flex flex-col gap-2" role="status">
        <h1 className="text-xl font-semibold">
          {temporary ? "Reconnecting to Paperclip" : "Unable to load Paperclip"}
        </h1>
        <p className="text-sm text-muted-foreground">
          {temporary
            ? "The server may be restarting or your connection was interrupted. We’ll try again every few seconds and reconnect automatically."
            : "We couldn’t check your access to this instance. Try again, or contact your instance administrator if this continues."}
        </p>
      </div>
      <div>
        <Button variant="outline" onClick={onRetry} disabled={retrying}>
          {retrying ? "Connecting…" : "Try again"}
        </Button>
      </div>
    </div>
  );
}

function NoBoardAccessPage({ adminProvisioned }: { adminProvisioned: boolean }) {
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card className="block p-6">
        <h1 className="text-xl font-semibold">{adminProvisioned ? "暂无企业访问权限" : "No organization access"}</h1>
        {adminProvisioned ? (
          <p className="mt-2 text-sm text-muted-foreground">
            已登录。请私下联系实例管理员确认企业成员权限，开通后刷新此页。
          </p>
        ) : (
          <>
            <p className="mt-2 text-sm text-muted-foreground">
              This account is signed in, but it does not have an active organization membership or instance-admin access on
              this Paperclip instance.
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              Use an organization invite or sign in with an account that already belongs to this org.
            </p>
          </>
        )}
      </Card>
    </div>
  );
}

// The company provider also observes this account-scoped key. Even a pending
// first read may belong to an older login, so cancel it before refetching.
function recheckForLogin(client: QueryClient, queryKey: QueryKey, refetch: () => Promise<unknown>, done: () => void) {
  let current = true;
  void client.cancelQueries({ queryKey, exact: true }).then(async () => {
    if (!current) return;
    await refetch();
    if (current) done();
  });
  return () => { current = false; };
}

// Mounted only for a personal login without ordinary board access.
function ReadOnlyCompanyGate({ userId, adminProvisioned, puqi }: {
  userId: string; adminProvisioned: boolean; puqi: boolean;
}) {
  const client = useQueryClient();
  const { pathname, search, hash } = useLocation();
  const { companies, selectedCompanyId, loading } = useCompany();
  const directory = useQuery({
    ...companyListQueryOptions(userId), enabled: false, retry: retryWhileTransient, retryDelay: reconnectDelayFor,
  });
  const { refetch } = directory;
  const [checked, setChecked] = useState(false);
  useEffect(() => recheckForLogin(client, queryKeys.companies.list(userId), refetch, () => setChecked(true)),
    [client, refetch, userId]);

  const waiting = directory.fetchStatus === "paused" || isTemporaryApiError(directory.failureReason);
  if (directory.isError || waiting) {
    return <CloudAccessError temporary={waiting || isTemporaryApiError(directory.error)}
      retrying={directory.isFetching} onRetry={() => void refetch()} />;
  }
  if (!checked || loading || directory.isFetching) return <PaperclipLoading />;
  if (!directory.isSuccess || directory.data.unauthorized || client.getQueryState(queryKeys.companies.list(userId))?.isInvalidated) {
    return <NoBoardAccessPage adminProvisioned={adminProvisioned} />;
  }

  // Use only the live projection published by CompanyProvider. It removes
  // expired entries on a timer and CompanyLayout owns route-to-selection sync.
  const now = Date.now();
  const available = companies.filter(company => company.id && /^[a-z0-9]+$/i.test(company.issuePrefix)
    && (readOnlyDeadline(company) ?? 0) > now);
  const prefix = pathname.split("/")[1]?.toUpperCase();
  const addressed = available.find(company => company.issuePrefix.toUpperCase() === prefix);
  const target = addressed ?? available.find(company => company.id === selectedCompanyId) ?? available[0];
  if (!target) return puqi ? <AbsoluteNavigate replace to="/onboarding" />
    : <NoBoardAccessPage adminProvisioned={adminProvisioned} />;
  if (!directory.data.companies.includes(target)) return <PaperclipLoading />;
  if (addressed && /^\/[^/]+\/(coordination|companies)\/*$/i.test(pathname)) return <Outlet />;

  // Absolute paths also work for prefixes like U and ORG. Never carry a
  // different company's query or a pre-exit page into the workspace.
  const destination = /^\/(coordination|companies)\/*$/i.test(pathname)
    ? pathname + search + hash : "/coordination";
  return <AbsoluteNavigate replace to={`/${target.issuePrefix}${destination}`} />;
}

export function CloudAccessGate({ allowMembershipRequest = false }: { allowMembershipRequest?: boolean } = {}) {
  const location = useLocation();
  const queryClient = useQueryClient();
  const connectivity = useConnectivityStore();
  const [hasOpenedBoard, setHasOpenedBoard] = useState(false);
  // The board cannot open without these checks, so transient failures retry
  // until they succeed (never a 401/403). During an outage the retries pause
  // and the connectivity store's single probe loop decides when to resume.
  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.status === "starting") return SERVER_STARTING_POLL_MS;
      return data?.deploymentMode === "authenticated" && data.bootstrapStatus === "bootstrap_pending" && !isPuqiWorkspace(data)
        ? 2000
        : false;
    },
    refetchIntervalInBackground: true,
  });

  const isAuthenticatedMode = healthQuery.data?.deploymentMode === "authenticated";
  const puqi = isPuqiWorkspace(healthQuery.data);
  const isBootstrapPending = isAuthenticatedMode && healthQuery.data?.bootstrapStatus === "bootstrap_pending" && !puqi;
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: isAuthenticatedMode,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  });

  useEffect(() => {
    if (sessionQuery.data) clearCloudSignInAttempt();
  }, [sessionQuery.data]);

  const health = healthQuery.data;
  const session = sessionQuery.data;
  const userId = session?.user.id;
  const privateBoard = isAuthenticatedMode && health?.status === "ok" && (puqi || health.bootstrapStatus === "ready")
    && health.deploymentExposure === "private" && health.bprojectCompanyControls === true
    && !health.cloud && health.authReady !== false && !allowMembershipRequest;
  const personalLogin = privateBoard
    && session?.session?.id && userId && userId !== "local-board"
    && session.session.userId === userId ? JSON.stringify([userId, session.session.id]) : null;
  const [boardLogin, setBoardLogin] = useState<string | null>(null);
  // An invalidated session can still carry the previous login's bootstrap.
  // Ordinary background reads must not remount an already open workspace.
  const waitingForSession = privateBoard && !!session && (!personalLogin || hasUnverifiedSession(queryClient)
    || (sessionQuery.isSuccess && !!queryClient.getQueryState(queryKeys.auth.session)?.isInvalidated)
    || (!hasOpenedBoard && (!sessionQuery.isSuccess
      || (sessionQuery.fetchStatus !== "idle" && boardLogin !== personalLogin))));
  const sessionBootstrap = sessionQuery.isSuccess && !waitingForSession ? session?.boardBootstrap : undefined;
  const bootstrap = sessionBootstrap?.userId === userId
    && sessionBootstrap?.boardAccess.userId === userId ? sessionBootstrap : undefined;
  const loginWithoutBootstrap = sessionQuery.isSuccess && !waitingForSession && !bootstrap ? personalLogin : null;
  const changingLogin = !!loginWithoutBootstrap && loginWithoutBootstrap !== boardLogin;
  const holdAccess = waitingForSession || changingLogin;
  const boardAccessQuery = useBootstrapQuery({
    ...boardAccessQueryOptions(
      holdAccess ? null : userId ?? null,
      bootstrap,
      sessionQuery.dataUpdatedAt,
      () => { void queryClient.invalidateQueries({ queryKey: queryKeys.auth.session }); },
    ),
    enabled: isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data && !holdAccess,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  }, bootstrap ? { identity: bootstrap, data: bootstrap.boardAccess, updatedAt: sessionQuery.dataUpdatedAt } : undefined);
  useLayoutEffect(() => {
    if (changingLogin) {
      // /auth unmounts the gate. Reset would restore the old bootstrap as
      // initialData, and removal would strand the setup overlay's observer.
      // Clear in place before subscribing, as in persisted-query-cache.
      const filter = { queryKey: [...queryKeys.access.currentBoardAccess, userId], exact: true };
      const previous = queryClient.getQueryCache().find(filter);
      if (previous) {
        void queryClient.cancelQueries(filter, { silent: true, revert: false });
        previous.setState({
          data: undefined, dataUpdatedAt: 0, error: null, status: "pending", fetchStatus: "idle",
          fetchFailureCount: 0, fetchFailureReason: null, isInvalidated: true,
        });
      }
    }
    if (health?.status === "ok" && sessionQuery.isSuccess) setBoardLogin(loginWithoutBootstrap);
  }, [changingLogin, health?.status, loginWithoutBootstrap, queryClient, sessionQuery.isSuccess, userId]);
  const claimMutation = useMutation({
    mutationFn: async () => {
      // Health is polled during setup. Ignore stale clicks after a policy change.
      const current = queryClient.getQueryData<HealthStatus>(queryKeys.health);
      if (!current || current.puqiWorkspace || isAdminProvisioned(current)) throw new Error("请刷新页面确认开通状态。");
      return accessApi.claimBootstrapAdmin();
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      await queryClient.invalidateQueries({ queryKey: queryKeys.health });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.stats });
      await queryClient.invalidateQueries({ queryKey: queryKeys.access.currentBoardAccess });
    },
  });

  const activeQueries = [
    healthQuery,
    ...(isAuthenticatedMode ? [sessionQuery] : []),
    ...(isAuthenticatedMode && !isBootstrapPending && sessionQuery.data && !holdAccess ? [boardAccessQuery] : []),
  ];
  const isServerStarting = healthQuery.data?.status === "starting";
  // A background outage must not unmount editors and discard drafts. Cached
  // access is only retained for transport failures; 401/403 still fail closed.
  const blockingError = activeQueries.find((query) => query.error && !isTemporaryApiError(query.error))?.error;
  // An old session awaiting verification is no more useful than missing data.
  const isWaitingForConnection = activeQueries.some((query) =>
    (query.data === undefined || (query === sessionQuery && waitingForSession))
    && (query.fetchStatus === "paused" || isTemporaryApiError(query.error ?? query.failureReason)));
  const isLoading =
    healthQuery.isLoading || changingLogin ||
    (isAuthenticatedMode && (sessionQuery.isLoading || (waitingForSession && sessionQuery.isFetching))) ||
    (isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data && boardAccessQuery.isLoading);
  const access = holdAccess ? undefined : boardAccessQuery.data;
  const hasBoardAccess = allowMembershipRequest || !isAuthenticatedMode
    || !!access?.isInstanceAdmin || (access?.companyIds.length ?? 0) > 0;
  const canAccessBoard = !isLoading && !blockingError && !isBootstrapPending
    && (!isAuthenticatedMode || !!sessionQuery.data) && hasBoardAccess;
  const verifiedSessionId = personalLogin && canAccessBoard && sessionQuery.isSuccess
    && boardAccessQuery.isSuccess && access?.userId === userId ? session?.session.id : null;
  useLayoutEffect(() => {
    if (verifiedSessionId && userId) return boardGate(queryClient).open(userId, verifiedSessionId, bootstrap?.boardAccess);
  }, [queryClient, userId, verifiedSessionId, bootstrap?.boardAccess]);
  useEffect(() => {
    if (!canAccessBoard) setHasOpenedBoard(false);
    else if (healthQuery.data?.status === "ok") setHasOpenedBoard(true);
  }, [canAccessBoard, healthQuery.data?.status]);
  // A restarting server answers health with `starting`. Hand that to the
  // connectivity store so the app-level banner shows and its probe loop
  // refreshes everything once health reports `ok`.
  useEffect(() => {
    if (isServerStarting) connectivity.reportServerStarting();
  }, [isServerStarting, connectivity]);

  if (blockingError || isWaitingForConnection || (isServerStarting && !hasOpenedBoard)) {
    return (
      <CloudAccessError
        temporary={!blockingError}
        // A query sleeping between retries is still "fetching"; only an attempt
        // the user is waiting on counts.
        retrying={activeQueries.some((query) => query.isFetching && query.failureCount === 0)}
        onRetry={() => {
          connectivity.probeNow();
          for (const query of activeQueries) {
            if (query.error || query.data === undefined || (query === healthQuery && isServerStarting)
              || (query === sessionQuery && waitingForSession)) {
              // Skip the rest of the current backoff step: the user asked now.
              void query.refetch({ cancelRefetch: true });
            }
          }
        }}
      />
    );
  }

  if (isLoading) {
    return <PaperclipLoading />;
  }

  const adminProvisioned = isAdminProvisioned(healthQuery.data);
  if (isAuthenticatedMode && healthQuery.data?.cloud && !sessionQuery.data) {
    return <CloudSignIn cloud={healthQuery.data.cloud} returnTo={`${location.pathname}${location.search}${location.hash}`} />;
  }

  if (isBootstrapPending) {
    const health = healthQuery.data;
    if (!health) {
      return <PaperclipLoading />;
    }
    if (adminProvisioned || health.puqiWorkspace) {
      const next = encodeURIComponent(`${location.pathname}${location.search}${location.hash}`);
      return (
        <PrivateBootstrapPendingPage
          signInPath={sessionQuery.data ? null : `/auth?next=${next}`}
          refreshing={healthQuery.isFetching}
          onRefresh={() => { void healthQuery.refetch(); }}
        />
      );
    }
    const claimError = claimMutation.error instanceof ApiError
      ? { status: claimMutation.error.status, message: claimMutation.error.message }
      : claimMutation.error instanceof Error
        ? { message: claimMutation.error.message }
        : null;
    return (
      <BootstrapPendingPage
        claimAvailable={health.deploymentExposure === "private"}
        hasActiveInvite={health.bootstrapInviteActive}
        session={sessionQuery.data}
        claimState={claimMutation.isSuccess ? "success" : claimMutation.isPending ? "claiming" : "idle"}
        claimError={claimError}
        onClaim={() => claimMutation.mutate()}
      />
    );
  }

  if (isAuthenticatedMode && !sessionQuery.data) {
    const next = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate to={`/auth?next=${next}`} replace />;
  }

  // Private invitation pages may let signed-in nonmembers request access.
  // Their token APIs still enforce membership before granting any authority.
  if (!hasBoardAccess) {
    // Closed memberships are deliberately absent from /cli-auth/me and
    // suppress the complete bootstrap. Never turn navigation into membership.
    if (personalLogin && userId && (puqi || !bootstrap) && access?.userId === userId
      && access.isInstanceAdmin === false && access.companyIds.length === 0) {
      // An ordinary background session read can be initiated by Coordination
      // itself. Do not remount it on every such read.
      const current = sessionQuery.isSuccess && boardAccessQuery.isSuccess && !hasUnverifiedSession(queryClient)
        && !queryClient.getQueryState(queryKeys.auth.session)?.isInvalidated
        && !queryClient.getQueryState([...queryKeys.access.currentBoardAccess, userId])?.isInvalidated;
      if (boardAccessQuery.fetchStatus !== "idle" || sessionQuery.fetchStatus === "paused"
        || sessionQuery.failureReason || (!current && sessionQuery.isFetching)) return <PaperclipLoading />;
      if (current) {
        // Only the unprefixed setup route is available without membership.
        // Keep boardGate closed. Without a complete bootstrap, check for
        // read-only destinations before redirecting an ordinary board URL.
        if (puqi && isCompanyCreationRoute(location.pathname)) return <Outlet />;
        if (puqi && bootstrap) return <AbsoluteNavigate replace to="/onboarding" />;
        return <ReadOnlyCompanyGate key={personalLogin} userId={userId} adminProvisioned={adminProvisioned} puqi={puqi} />;
      }
    }
    return <NoBoardAccessPage adminProvisioned={adminProvisioned} />;
  }

  // Outages after the board opened are shown by the app-level
  // `ConnectionStatusBanner`, not here.
  return <Outlet />;
}
