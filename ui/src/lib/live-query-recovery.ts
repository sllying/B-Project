import { matchQuery, type Query, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { queryKeys } from "./queryKeys";

const sessionFilter = { queryKey: queryKeys.auth.session, exact: true, type: "active" } as const;
const recovering = new WeakMap<QueryClient, { session: Query; replaced: boolean }>();
const listeners = new WeakMap<QueryClient, Set<() => void>>();

export function isSessionRecovering(client: QueryClient) {
  const session = recovering.get(client)?.session;
  return session !== undefined && session.state.fetchStatus !== "idle";
}

// A single suspension can span multiple gaps. Allow one more replacement
// without releasing the guards or notifying the open panels again.
export function markSessionGap(client: QueryClient) {
  const active = recovering.get(client);
  if (active) active.replaced = false;
}

// Joining an ordinary background read does not emit another query fetch event.
// Tell open panels to suspend even in that case. The session query owns completion.
export function onSessionRecovery(client: QueryClient, suspend: () => void) {
  const callbacks = listeners.get(client) ?? new Set<() => void>();
  listeners.set(client, callbacks);
  callbacks.add(suspend);
  return () => { callbacks.delete(suspend); };
}

function recheckSession(client: QueryClient, session: Query, replacePending: boolean) {
  // An explicit session invalidation signals lost access. Network recovery
  // must neither manufacture one nor clear one that already happened.
  // A read sent before a connection or visibility gap can still return the old
  // login. Supersede it once per gap, even if recovery already joined
  // it. A paused read hasn't been sent and must resume normally.
  const cancelRefetch = replacePending && session.state.fetchStatus === "fetching" && session.state.data !== undefined;
  const active = recovering.get(client);
  if (active) {
    if (cancelRefetch && !active.replaced) {
      active.replaced = true;
      void client.refetchQueries(sessionFilter, { cancelRefetch });
    }
    return;
  }
  // Cache listeners run synchronously inside refetchQueries.
  const recovery = { session, replaced: cancelRefetch };
  recovering.set(client, recovery);
  const stop = client.getQueryCache().subscribe(event => {
    if (event.query === session && (event.type === "removed" || session.state.fetchStatus === "idle")) finish();
  });
  function finish() {
    stop();
    recovering.delete(client);
  }
  void client.refetchQueries(sessionFilter, { cancelRefetch });
  if (session.state.fetchStatus === "idle") finish();
  else if (recovering.get(client) === recovery) {
    for (const suspend of listeners.get(client) ?? []) suspend();
  }
}

/** Start the login check before React re-enables queries that were hidden. */
export function recheckActiveSession(client: QueryClient) {
  const session = client.getQueryCache().find(sessionFilter);
  if (!session) return false;
  recheckSession(client, session, true);
  return true;
}

export function refreshActiveQueries(
  client: QueryClient,
  predicate?: QueryFilters["predicate"],
  login: "poll" | "join" | "replace" | "started" = "join",
) {
  const session = client.getQueryCache().find(sessionFilter);
  if (login !== "started" && session && (!predicate || predicate(session))) {
    // A fallback tick is a background read. Keep open forms mounted and
    // let any slower login or recovery finish, including an explicit denial.
    if (login === "poll") void client.refetchQueries(sessionFilter, { cancelRefetch: false });
    else recheckSession(client, session, login === "replace");
  }
  void client.invalidateQueries({
    type: "active",
    predicate: query => query !== session && (!predicate || predicate(query)),
  }, { cancelRefetch: false });
}

export function createLiveQueryRecovery(client: QueryClient, isCurrent: () => boolean, filters: QueryFilters = {}) {
  const waiting = new WeakSet<Query>();
  return () => {
    if (!isCurrent()) return;
    for (const query of client.getQueryCache().findAll({ ...filters, type: "active" })) {
      if (waiting.has(query)) continue;
      // Share the same suspension across resync and its acknowledgement.
      if (matchQuery(sessionFilter, query)) {
        recheckSession(client, query, true);
        continue;
      }
      const refresh = () => client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false });
      if (query.state.fetchStatus !== "fetching") {
        void refresh();
        continue;
      }
      waiting.add(query);
      void (query.promise ?? refresh()).catch(() => undefined).then(() => {
        waiting.delete(query);
        if (isCurrent() && query.isActive() && client.getQueryCache().get(query.queryHash) === query) return refresh();
      }).catch(() => undefined);
    }
  };
}
