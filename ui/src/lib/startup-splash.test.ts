// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

function start() {
  vi.useFakeTimers();
  const html = readFileSync(resolve(import.meta.dirname, "../../index.html"), "utf8");
  const page = new DOMParser().parseFromString(html, "text/html");
  const root = page.getElementById("root")!;
  const splash = page.getElementById("paperclip-splash")!;
  const notice = page.getElementById("paperclip-startup")!;
  const reload = vi.fn();
  const events = Object.assign(new EventTarget(), { location: { reload } });
  // Run the real startup guard without loading the app or navigating the test window.
  const guard = page.body.querySelector("script:not([src])")!;
  new Function("window", "document", guard.textContent!)(events, page);
  return { root, splash, notice, events, reload };
}

afterEach(() => {
  vi.useRealTimers();
});

it("hands the screen to the mounted app without showing recovery later", async () => {
  const { root, splash, notice } = start();
  root.appendChild(document.createElement("main"));
  await Promise.resolve();
  expect(splash.isConnected).toBe(false);
  expect(notice.isConnected).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the splash outside the mount point and clears it on a failed import", () => {
  const { root, splash, notice, events, reload } = start();
  expect(root.childElementCount).toBe(0);
  expect(splash.isConnected).toBe(true);
  expect(notice.hidden).toBe(true);
  events.dispatchEvent(new ErrorEvent("error"));
  expect(splash.isConnected).toBe(false);
  expect(notice.hidden).toBe(false);
  notice.querySelector("button")!.click();
  expect(reload).toHaveBeenCalledOnce();
});

it("replaces a stalled splash with recovery and removes it when the app mounts late", async () => {
  const { root, splash, notice } = start();
  vi.advanceTimersByTime(30_000);
  expect(splash.isConnected).toBe(false);
  expect(notice.hidden).toBe(false);
  root.appendChild(document.createElement("main"));
  await Promise.resolve();
  expect(notice.isConnected).toBe(false);
});
