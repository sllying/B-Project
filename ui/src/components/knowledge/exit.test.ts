// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { guardKnowledgeExit, guardKnowledgeReload, syncKnowledgeLocation } from "./exit";

it("guards an in-app Link before the router, including during a workspace reset", () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const link = document.createElement("a");
  link.href = "/company/quotes";
  link.innerHTML = "<span>List</span>";
  document.body.append(link);
  const route = vi.fn((event: Event) => event.preventDefault());
  link.addEventListener("click", route);
  let unresolved = true;
  const release = guardKnowledgeExit(() => unresolved);
  const settle = guardKnowledgeReload({} as QueryClient, () => unresolved, vi.fn(), () => null);
  try {
    const click = (options?: MouseEventInit) => link.firstElementChild!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ...options }));
    click();
    expect(confirm).toHaveBeenCalledOnce();
    expect(route).not.toHaveBeenCalled();
    click({ ctrlKey: true });
    link.href = "#line";
    click();
    expect(confirm).toHaveBeenCalledOnce();
    expect(route).toHaveBeenCalledTimes(2);
    link.href = "/company/quotes";
    confirm.mockReturnValueOnce(true);
    click();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(route).toHaveBeenCalledTimes(3);
    const unload = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(unload()).toBe(false);
    unresolved = false;
    expect(unload()).toBe(true);
    settle();
    click();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(unload()).toBe(true);
  } finally {
    release();
    settle();
    link.remove();
    confirm.mockRestore();
  }
});

it("keeps a single cross-company guard after the quote unmounts and restores the most recent entry", () => {
  const app = {} as QueryClient;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const go = vi.spyOn(history, "go").mockImplementation(() => {});
  const initial = { href: location.href, state: history.state };
  history.replaceState({ idx: 4 }, "", "/AAA/quotes/id");
  const releaseDetail = guardKnowledgeExit(() => true);
  const abandon = vi.fn();
  const release = guardKnowledgeReload(app, next => next !== "a", abandon,
    path => path.startsWith("/BBB/") ? "b" : "a");
  const router = vi.fn();
  window.addEventListener("popstate", router);
  const link = document.createElement("a");
  const follow = vi.fn((event: Event) => event.preventDefault());
  link.addEventListener("click", follow);
  document.body.append(link);
  function pop(idx: number, path: string) {
    history.replaceState({ idx }, "", path);
    window.dispatchEvent(new PopStateEvent("popstate", { state: { idx } }));
  }
  try {
    link.href = "/BBB/dashboard";
    confirm.mockReturnValueOnce(true);
    link.click();
    expect(confirm).toHaveBeenCalledOnce();
    expect(follow).toHaveBeenCalledOnce();
    // A handler may still cancel a link. Only a committed change loses the key.
    expect(abandon).not.toHaveBeenCalled();
    releaseDetail();
    link.href = "/AAA/dashboard";
    link.click();
    link.href = "/BBB/dashboard";
    link.click();
    expect(follow).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledTimes(2);

    history.replaceState({ idx: 6 }, "", "/AAA/companies?view=list#active");
    syncKnowledgeLocation(app, "a");
    pop(2, "/BBB/issues");
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(router).not.toHaveBeenCalled();
    expect(go).toHaveBeenCalledWith(4);
    pop(6, "/AAA/companies?view=list#active");
    expect(abandon).not.toHaveBeenCalled();
    confirm.mockReturnValueOnce(true);
    pop(7, "/BBB/quotes");
    expect(confirm).toHaveBeenCalledTimes(4);
    expect(router).toHaveBeenCalledTimes(2);
    syncKnowledgeLocation(app, "a");
    expect(abandon).toHaveBeenCalledExactlyOnceWith("b");
  } finally {
    releaseDetail();
    release();
    window.removeEventListener("popstate", router);
    link.remove();
    history.replaceState(initial.state, "", initial.href);
    go.mockRestore();
    confirm.mockRestore();
  }
});
