// @vitest-environment node
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

function worker(development = false) {
  const handlers = new Map<string, (event: unknown) => void>();
  const put = vi.fn();
  const match = vi.fn();
  const remove = vi.fn().mockResolvedValue(true);
  const waitUntil = vi.fn();
  const buckets = new Map<string, Set<string>>([
    ["paperclip-public-assets-old", new Set()],
    ["paperclip-public-assets-fixture-production", new Set()],
  ]);
  const caches = {
    keys: async () => [...buckets.keys()],
    delete: async (name: string) => buckets.delete(name),
    open: async (name: string) => ({
      put, match,
      delete: async (request: Request, options: CacheQueryOptions) => {
        await remove(request, options);
        return buckets.get(name)?.delete(request.url);
      },
    }),
    match,
  };
  const fetch = vi.fn().mockResolvedValue(new Response("public asset"));
  const source = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
  vm.runInNewContext(development ? source : source.replace("__PAPERCLIP_BUILD_ID__", "fixture-production"), {
    self: {
      location: { origin: "https://example.test" },
      clients: { claim: vi.fn() },
      addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
    },
    URL, Response, fetch, caches,
  });
  const activate = () => handlers.get("activate")!({ waitUntil });
  const request = (cache: RequestCache = "default", pathname = "/extension/history", method = "GET") => {
    const respondWith = vi.fn();
    handlers.get("fetch")!({ request: new Request(`https://example.test${pathname}`, { cache, method }), respondWith, waitUntil });
    return respondWith;
  };
  return { activate, request, waitUntil, fetch, put, match, remove, buckets };
}

describe("service worker model cache isolation", () => {
  const path = "/puqi-model-v1/Qwen3-0.6B-Q4_K_M.gguf";
  const url = `https://example.test${path}`;

  function seededWorker() {
    const w = worker();
    w.buckets.set("puqi-model-v1", new Set());
    w.buckets.set("puqi-model-v10", new Set());
    for (const bucket of w.buckets.values()) bucket.add(url);
    return w;
  }

  it("preserves only the model cache when a new build activates", async () => {
    const w = seededWorker();
    w.activate();
    await w.waitUntil.mock.calls[0]![0];
    expect(w.buckets).toEqual(new Map([["puqi-model-v1", new Set([url])]]));
  });

  it.each(["no-store request", "private response"])("evicts the model URL from every other cache on a %s", async reason => {
    const w = seededWorker();
    if (reason === "no-store request") {
      expect(w.request("no-store", path)).not.toHaveBeenCalled();
      await w.waitUntil.mock.calls[0]![0];
    } else {
      w.fetch.mockResolvedValue(new Response("private", { headers: { "Cache-Control": "private" } }));
      await w.request("default", path).mock.calls[0]![0];
    }
    expect(w.buckets.get("puqi-model-v1")).toEqual(new Set([url]));
    expect(w.buckets.get("puqi-model-v10")?.size).toBe(0);
    expect(w.buckets.get("paperclip-public-assets-old")?.size).toBe(0);
    expect(w.buckets.get("paperclip-public-assets-fixture-production")?.size).toBe(0);
    expect(w.put).not.toHaveBeenCalled();
  });

  it("passes HEAD through and never stores the model as a public asset", async () => {
    const w = worker();
    expect(w.request("default", path, "HEAD")).not.toHaveBeenCalled();
    await w.request("default", path).mock.calls[0]![0];
    expect(w.put).not.toHaveBeenCalled();
  });
});

describe("service worker privacy boundaries", () => {
  it.each([
    "/@fs/tmp/runner/vite-cache/deps/@assistant-ui_react.js?v=fixture",
    "/@vite/client", "/@id/__x00__virtual:module", "/src/main.tsx", "/node_modules/.vite/deps/react.js",
  ])("leaves conditional Vite module request %s to the browser", pathname => {
    const w = worker();
    w.fetch.mockResolvedValue(new Response(null, { status: 304 }));
    expect(w.request("default", pathname)).not.toHaveBeenCalled();
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.put).not.toHaveBeenCalled();
    expect(w.match).not.toHaveBeenCalled();
  });
  it("leaves development navigation and module revalidation to the browser", () => {
    const w = worker(true);
    for (const path of ["/RUN/issues/RUN-1", "/src/main.tsx", "/@fs/vite-cache/deps/react.js?v=1"]) {
      expect(w.request("default", path)).not.toHaveBeenCalled();
    }
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.put).not.toHaveBeenCalled();
    expect(w.match).not.toHaveBeenCalled();
  });
  it("bypasses both caching and offline fallback for a no-store request outside /api", () => {
    const w = worker();
    expect(w.request("no-store")).not.toHaveBeenCalled();
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.match).not.toHaveBeenCalled();
    expect(w.put).not.toHaveBeenCalled();
  });
  it.each(["no-store", "max-age=0, no-store", "private", 'private="Set-Cookie"', "PRIVATE, max-age=60"])("never caches a response marked %s", async directive => {
    const w = worker();
    w.fetch.mockResolvedValue(new Response("personal content", { headers: { "cache-control": directive } }));
    const response = await w.request().mock.calls[0]![0];
    expect(await response.text()).toBe("personal content");
    expect(w.put).not.toHaveBeenCalled();
  });
  it("keeps public asset offline caching", async () => {
    const w = worker();
    await w.request("default", "/assets/index-AbCd1234.js").mock.calls[0]![0];
    expect(w.put).toHaveBeenCalledOnce();
    w.fetch.mockRejectedValue(new Error("offline"));
    w.match.mockResolvedValue(new Response("cached build asset"));
    expect(await (await w.request("default", "/assets/index-AbCd1234.js").mock.calls[0]![0]).text()).toBe("cached build asset");
  });
  it.each(["private", "no-store"])("evicts stale entries when a response becomes %s and blocks offline reuse", async directive => {
    const w = worker();
    w.match.mockResolvedValue(new Response("stale personal content"));
    w.fetch.mockResolvedValue(new Response("fresh", { headers: { "cache-control": directive } }));
    await w.request().mock.calls[0]![0];
    expect(w.remove).toHaveBeenCalledTimes(2);
    expect(w.remove).toHaveBeenCalledWith(expect.any(Request), { ignoreVary: true });
    w.fetch.mockRejectedValue(new Error("offline"));
    const offline = await w.request().mock.calls[0]![0];
    expect(offline.type).toBe("error"); expect(w.match).not.toHaveBeenCalled();
  });
  it("does not serve stale data when cache eviction itself fails", async () => {
    const w = worker(); w.remove.mockRejectedValue(new Error("cache unavailable"));
    w.fetch.mockResolvedValue(new Response("fresh", { headers: { "cache-control": "private" } }));
    expect(await (await w.request().mock.calls[0]![0]).text()).toBe("fresh");
    w.fetch.mockRejectedValue(new Error("offline"));
    expect((await w.request().mock.calls[0]![0]).type).toBe("error");
    expect(w.match).not.toHaveBeenCalled();
  });

  it.each(["/extension/history", "/extensions/support/messages", "/", "/assets/avatar.png", "/assets/index-AbCd1234.js?user=1"])("never caches or falls back to uncertain resource %s after a worker restart", async pathname => {
    const previous = worker();
    previous.remove.mockRejectedValue(new Error("storage unavailable"));
    previous.fetch.mockResolvedValue(new Response("personal content", { headers: { "cache-control": "private" } }));
    await previous.request("default", pathname).mock.calls[0]![0];
    const restarted = worker();
    restarted.match.mockResolvedValue(new Response("stale personal content"));
    await restarted.request("default", pathname).mock.calls[0]![0];
    expect(restarted.put).not.toHaveBeenCalled();
    restarted.fetch.mockRejectedValue(new Error("offline"));
    expect((await restarted.request("default", pathname).mock.calls[0]![0]).type).toBe("error");
    expect(restarted.match).not.toHaveBeenCalled();
  });

  it("rejects a cached asset explicitly marked private even after restart", async () => {
    const w = worker();
    w.match.mockResolvedValue(new Response("personal content", { headers: { "cache-control": "private" } }));
    w.fetch.mockRejectedValue(new Error("offline"));
    expect((await w.request("default", "/assets/index-AbCd1234.js").mock.calls[0]![0]).type).toBe("error");
  });
});
