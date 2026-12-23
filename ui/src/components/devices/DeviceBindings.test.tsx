// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import type { DeviceBinding, DeviceBoard, DeviceJob } from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import type { DeviceCard } from "./actions";
import { DeviceBindings } from "./DeviceBindings";

const past = "1970-01-01T00:00:00Z";
const expiresAt = "2099-01-01T00:00:00Z";
const card: DeviceCard = {
  issueId: "task", version: 7, executorUserId: "worker", actions: ["submit"], status: "active",
  claimedAt: past, managementOnly: false, finalDeadlineAt: expiresAt, accessExpiresAt: null,
};
const binding: DeviceBinding = {
  id: "original", mine: true, generation: 1, status: "active", issueId: card.issueId,
  cardVersion: card.version, deviceFingerprint: "a".repeat(64), expiresAt,
};
const result = { status: "succeeded" as const, sha256: "ab12".repeat(16), bytes: 1304, rows: 15, columns: 4 };
const job: DeviceJob = {
  id: "inspection", bindingId: binding.id, version: 3, issueId: card.issueId, cardVersion: card.version,
  status: "succeeded", result, createdAt: past, leaseExpiresAt: null,
};
const board: DeviceBoard = {
  companyId: "company", userId: card.executorUserId, viewerRevision: "b".repeat(64),
  enabled: true, canManage: true, accessExpiresAt: expiresAt, bindings: [binding], jobs: [job],
};

function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const run = vi.fn(async () => {});
  const conflicts = vi.fn(() => false);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });
  function render(change: Partial<DeviceBoard> = {}, selected: DeviceCard | null = card) {
    act(() => root.render(<DeviceBindings owner board={{ ...board, ...change }}
      controls={{ card: selected, run, blocked: false, conflicts }} />));
  }
  render();
  const receipt = () => host.querySelector<HTMLDetailsElement>("li li details");
  function expand(open = true) {
    const node = receipt()!;
    act(() => { node.open = open; node.dispatchEvent(new Event("toggle")); });
  }
  const form = () => host.querySelector("form")!;
  const inputs = () => [...form().querySelectorAll("input")];
  const status = () => form().querySelector('[role="status"]')?.textContent;
  const compare = () => act(() => form().querySelector<HTMLButtonElement>('[type="submit"]')!.click());
  function paste(value: string) {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => value } });
    act(() => { inputs()[0].dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  }
  function edit(index: number, value: string) {
    const input = inputs()[index];
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  return { host, render, run, fetch, conflicts, receipt, expand, form, inputs, compare, status, paste, edit };
}

it("compares only explicitly supplied values against this card's successful receipt, locally", () => {
  const h = mount();
  expect(h.form()).toBeNull();
  expect(h.host.textContent).not.toContain(result.sha256);
  h.expand();
  expect(h.host.textContent).toContain("v7");
  expect(h.host.textContent).toContain(result.sha256);
  expect(h.form().querySelector("input[type=file]")).toBeNull();
  h.paste(" " + result.sha256.toUpperCase() + "\r\n");
  expect(h.status()).toBeUndefined();
  h.compare();
  expect(h.status()).toContain("SHA-256 · 一致");
  expect(h.status()?.match(/未比对/g)).toHaveLength(3);
  h.edit(1, "4");
  h.edit(2, "14");
  h.edit(3, "1305");
  expect(h.status()).toBeUndefined();
  h.compare();
  expect(h.status()).toContain("列数 · 一致");
  expect(h.status()).toContain("逻辑行数（含表头） · 不一致");
  expect(h.status()).toContain("字节数 · 不一致");
  h.paste("c".repeat(64));
  h.edit(2, "15");
  h.edit(3, "1304");
  h.compare();
  expect(h.status()).toContain("SHA-256 · 不一致");
  expect(h.status()).toContain("字节数 · 一致");
  h.paste(result.sha256);
  h.compare();
  expect(h.status()).not.toMatch(/未比对|不一致/);
  expect([...new FormData(h.form())]).toEqual([]);
  act(() => h.form().querySelector<HTMLButtonElement>('[type="button"]')!.click());
  expect(h.inputs().every(input => !input.value)).toBe(true);
  expect(h.status()).toBeUndefined();
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
});

it("rejects malformed, truncated or overlong digests and non-integer or out-of-range counts", () => {
  const h = mount();
  h.expand();
  for (const digest of ["", "g".repeat(64), "a".repeat(63), result.sha256 + " 0", "a\n" + "b".repeat(63)]) {
    h.paste(digest);
    h.compare();
    expect(h.inputs()[0].getAttribute("aria-invalid")).toBe("true");
    expect(h.status()).toBeUndefined();
  }
  h.paste(result.sha256);
  for (const values of [["1.0", "1e2", "-2"], ["4097", "100001", "10485761"], ["0", "0", "0"]]) {
    values.forEach((value, i) => h.edit(i + 1, value));
    h.compare();
    expect(h.form().querySelectorAll('[aria-invalid="true"]')).toHaveLength(3);
    expect(h.status()).toBeUndefined();
  }
});

it("drops private inputs on close, failed jobs, lost grants, pending withdrawals and mismatched cards", () => {
  const h = mount();
  const closed: Partial<DeviceBoard>[] = [
    { enabled: false }, { accessExpiresAt: past }, { userId: "other" },
    { jobs: [{ ...job, issueId: "other" }] }, { jobs: [{ ...job, cardVersion: 6 }] },
    { jobs: [{ ...job, status: "failed", result: { status: "failed" } }] },
    { bindings: [{ ...binding, expiresAt: past }] }, { bindings: [{ ...binding, mine: false }] },
    ...(["revoked", "invalid", "expired", "pending"] as const).map(status => ({ bindings: [{ ...binding, status }] })),
  ];
  h.expand();
  h.paste(result.sha256);
  h.expand(false);
  for (const change of closed) {
    h.expand();
    expect(h.inputs()[0].value).toBe("");
    h.paste(result.sha256);
    h.compare();
    h.render(change);
    expect(h.receipt()).toBeNull();
    expect(h.host.textContent).not.toContain(result.sha256);
    h.render();
    expect(h.form()).toBeNull();
  }
  h.expand();
  h.paste(result.sha256);
  h.render({}, { ...card, version: 8 });
  expect(h.receipt()).toBeNull();
  expect(h.host.textContent).toContain("与当前责任卡 v8 不符");
  h.render({}, null);
  expect(h.receipt()).toBeNull();
  h.conflicts.mockReturnValue(true);
  h.render();
  expect(h.receipt()).toBeNull();
  expect(h.run).not.toHaveBeenCalled();
});

it("retains a draft through an unchanged poll but clears it when the session or evidence changes", () => {
  const h = mount();
  for (const change of [
    { companyId: "other" }, { viewerRevision: "c".repeat(64) }, { bindings: [{ ...binding, generation: 2 }] },
    { jobs: [{ ...job, version: 4 }] }, { jobs: [{ ...job, result: { ...result, bytes: 1305 } }] },
  ]) {
    h.render();
    h.expand();
    h.paste(result.sha256);
    h.render({ jobs: [{ ...job, result: { ...result } }] });
    expect(h.inputs()[0].value).toBe(result.sha256);
    h.render(change);
    expect(h.form()).toBeNull();
  }
});
