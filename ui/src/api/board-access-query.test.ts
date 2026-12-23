import { QueryClient } from "@tanstack/react-query";
import type { BoardBootstrap } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardAccessQueryOptions, boardGate } from "./board-access-query";
import { queryKeys } from "../lib/queryKeys";

const readAccess = vi.hoisted(() => vi.fn());
vi.mock("./access", () => ({ accessApi: { getCurrentBoardAccess: readAccess } }));
afterEach(() => readAccess.mockReset());

const bootstrap = (userId: string): BoardBootstrap => ({
  userId, companies: [], boardAccess: { userId, isInstanceAdmin: false, companyIds: [`company-${userId}`] },
});

describe("account-scoped board bootstrap", () => {
  it("only exposes the live gate for this client and login, including to a late subscriber", async () => {
    const [client, other] = [new QueryClient(), new QueryClient()];
    const key = [...queryKeys.access.currentBoardAccess, "one"];
    const login = (id: string) => ({ user: { id: "one" }, session: { userId: "one", id } });
    const { boardAccess } = bootstrap("one");
    for (const app of [client, other]) {
      app.setQueryData(queryKeys.auth.session, login("first"));
      app.setQueryData(key, boardAccess);
    }
    const gate = boardGate(client);
    expect(gate.getSnapshot()).toBeNull();
    const close = gate.open("one", "first", undefined);
    expect(boardGate(other).getSnapshot()).toBeNull();
    const changed = vi.fn();
    const unsubscribe = gate.subscribe(changed);
    expect(gate.getSnapshot()).toEqual(boardAccess);
    await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
    expect(changed).toHaveBeenCalled();
    expect(gate.getSnapshot()).toBeNull();
    client.setQueryData(key, boardAccess);
    expect(gate.getSnapshot()).toEqual(boardAccess);
    client.setQueryData(queryKeys.auth.session, login("second"));
    expect(gate.getSnapshot()).toBeNull();
    close();
    client.setQueryData(queryKeys.auth.session, login("first"));
    client.setQueryData(key, boardAccess);
    expect(gate.getSnapshot()).toBeNull();
    expect(readAccess).not.toHaveBeenCalled();
    unsubscribe();
    client.clear();
    other.clear();
  });

  it("opens from the session snapshot and uses the ordinary reader after invalidation", async () => {
    const client = new QueryClient();
    const options = boardAccessQueryOptions("one", bootstrap("one"), Date.now(), vi.fn());
    expect(await client.fetchQuery({ ...options, staleTime: 30_000 })).toEqual(bootstrap("one").boardAccess);
    expect(readAccess).not.toHaveBeenCalled();
    await client.invalidateQueries({ queryKey: queryKeys.access.currentBoardAccess });
    readAccess.mockResolvedValue({ userId: "one", isInstanceAdmin: false, companyIds: [] });
    expect(await client.fetchQuery(options)).toEqual({ userId: "one", isInstanceAdmin: false, companyIds: [] });
    expect(readAccess).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it("cannot reuse another account's bootstrap or cache entry", async () => {
    const client = new QueryClient();
    const first = boardAccessQueryOptions("one", bootstrap("one"), Date.now(), vi.fn());
    await client.fetchQuery({ ...first, staleTime: Infinity });
    const second = boardAccessQueryOptions("two", bootstrap("one"), Date.now(), vi.fn());
    expect(second.initialData).toBeUndefined();
    expect(second.queryKey).not.toEqual(first.queryKey);
    readAccess.mockResolvedValue({ userId: "two", isInstanceAdmin: false, companyIds: [] });
    expect(await client.fetchQuery(second)).toMatchObject({ userId: "two", companyIds: [] });
    client.clear();
  });

  it("refreshes identity instead of caching a response from a changed account", async () => {
    const changed = vi.fn();
    readAccess.mockResolvedValue({ userId: "two", isInstanceAdmin: true, companyIds: ["foreign"] });
    await expect(boardAccessQueryOptions("one", undefined, 0, changed).queryFn()).rejects.toMatchObject({ status: 401 });
    expect(changed).toHaveBeenCalledOnce();
  });
});
