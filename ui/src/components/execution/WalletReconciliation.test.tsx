// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executionBoardSchema, type ExecutionBoard, type ExecutionLedgerKind } from "@paperclipai/shared";
import { Wallet } from "./Wallet";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const asOf = "2026-01-03T00:00:00.000Z";
function movement(n: number, kind: ExecutionLedgerKind, batch: number, units: string, original?: number) {
  const scoped = kind !== "grant";
  return {
    id: id(n), kind, batchId: id(batch), units, createdAt: asOf, originalId: original ? id(original) : null,
    effectId: scoped ? id(20) : null, receiptId: scoped ? id(21) : null, invocationId: scoped ? id(22) : null,
  };
}

function snapshot(open = false) {
  const ledger = [
    movement(4, "hold", 12, "6000000", 2), movement(3, "hold", 11, "6000000", 1),
    movement(2, "grant", 12, "6000000"), movement(1, "grant", 11, "6000000"),
  ];
  if (!open) ledger.unshift(
    movement(10, "expire", 12, "1", 9), movement(9, "reverse", 12, "1", 6),
    movement(8, "expire", 12, "3000000", 7), movement(7, "release", 12, "3000000", 4),
    movement(6, "settle", 12, "3000000", 4), movement(5, "settle", 11, "6000000", 3),
  );
  const lot = {
    source: "subscription", purpose: "card_risk", cancellationPolicy: "expire_at_end",
    validFrom: "2026-01-01T00:00:00.000Z", expiresAt: asOf,
    issuedUnits: "6000000", heldUnits: open ? "6000000" : "0", availableUnits: "0",
  };
  return executionBoardSchema.parse({
    companyId: id(30), userId: id(31), viewerRevision: "a".repeat(64), accessExpiresAt: null, canManage: true,
    asOf, ledger, ledgerTruncated: false, subscription: null, members: [], budgetOptions: [], seatOptions: [],
    blockers: ["disabled"], budgets: [],
    wallet: {
      issuedUnits: "12000000", heldUnits: open ? "12000000" : "0", availableUnits: "0",
      spentUnits: open ? "0" : "8999999", expiredUnits: open ? "0" : "3000001",
      batches: [
        { ...lot, id: id(11), spentUnits: open ? "0" : "6000000", expiredUnits: "0" },
        { ...lot, id: id(12), spentUnits: open ? "0" : "2999999", expiredUnits: open ? "0" : "3000001" },
      ],
    },
  });
}

let host: HTMLDivElement;
let root: Root;
const run = vi.fn(async () => true);
const refresh = vi.fn();
const render = (board: ExecutionBoard) => act(() => {
  root.render(<Wallet board={board} run={run} refresh={refresh} pending={false} />);
});
const button = (text: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === text)!;
const detail = () => host.querySelector<HTMLElement>('section[aria-label="动作积分核对"]');

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("reconciles all batches from a single filtered reversal, expands the exact original and returns to the same row", () => {
  const board = snapshot();
  board.members.push({ userId: id(32), name: "private-name" });
  render(board);
  const search = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, id(12));
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const reverse = button("冲正");
  act(() => reverse.click());
  expect(host.textContent).toContain("匹配 1 条");
  const trigger = button("核对动作流水");
  const row = trigger.closest("details")!;
  row.open = true;
  act(() => trigger.click());
  const panel = detail()!;
  expect(document.activeElement).toBe(panel.querySelector("h3"));
  expect(panel.textContent).toContain("净消耗 8.999999 点");
  expect(panel.textContent).toContain("预留 12 点");
  expect(panel.textContent).toContain("实结 9 点");
  expect(panel.textContent).toContain("释放 3 点");
  expect(panel.textContent).toContain("部分冲正");
  expect(panel.textContent).toContain("退回即到期 3.000001 点");
  expect(panel.textContent).toContain("不再可用");
  expect(panel.textContent).toContain("任务验收");
  expect(panel.textContent).not.toContain("private-name");
  expect(panel.querySelectorAll("ol")).toHaveLength(2);
  const undo = Array.from(panel.querySelectorAll("li")).find(li => li.querySelector("p")?.textContent?.includes(id(9)))!;
  const original = undo.querySelector("details")!;
  act(() => original.querySelector("summary")!.click());
  expect(original.open).toBe(true);
  expect(original.textContent).toContain(id(6));
  expect(original.textContent).not.toContain(id(5));
  act(() => button("返回积分流水").click());
  expect(detail()).toBeNull();
  expect(search.value).toBe(id(12));
  expect(row.open).toBe(true);
  expect(document.activeElement).toBe(trigger);
  expect(host.textContent).toContain("匹配 1 条");
  expect(run).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
});

it("opens from pending actions and drops conclusions when a refreshed snapshot is truncated or inconsistent", () => {
  render(snapshot(true));
  const trigger = host.querySelector("ul button") as HTMLButtonElement;
  trigger.closest("details")!.open = true;
  act(() => trigger.click());
  expect(detail()?.textContent).toContain("未核销预留 12 点");
  expect(detail()?.textContent).not.toContain("净消耗 0 点");
  const closed = snapshot();
  render(closed);
  expect(detail()?.textContent).toContain("净消耗 8.999999 点");
  const mixed = closed.ledger.map(row => row.kind === "reverse" ? { ...row, originalId: id(5) } : row);
  for (const board of [
    { ...closed, ledgerTruncated: true }, { ...closed, ledger: mixed }, { ...closed, ledger: [] },
  ]) {
    render(board);
    expect(detail()?.textContent).toContain("仅当前可见 · 待核对");
    expect(detail()?.textContent).not.toMatch(/净消耗 [\d,]+|未核销预留 [\d,]+|已结清/);
  }
  expect(detail()?.textContent).not.toContain(id(20));
  expect(run).not.toHaveBeenCalled();
});

it("removes the selected action on a viewer change, missing wallet, denial or access cutoff", () => {
  const board = snapshot();
  for (const change of [
    { companyId: id(40) }, { userId: id(41) }, { viewerRevision: "b".repeat(64) },
    { canManage: false }, { accessExpiresAt: asOf }, { wallet: null },
  ]) {
    render(board);
    act(() => button("核对动作流水").click());
    expect(detail()).not.toBeNull();
    render({ ...board, ...change });
    expect(detail()).toBeNull();
    if ("canManage" in change || "accessExpiresAt" in change || "wallet" in change) {
      expect(host.textContent).not.toContain(id(20));
      expect(button("核对动作流水")).toBeUndefined();
    }
  }
  expect(run).not.toHaveBeenCalled();
});

it("rechecks the access cutoff on local navigation before the next panel refresh", () => {
  const deadline = Date.parse(asOf) + 1;
  const clock = vi.spyOn(Date, "now").mockReturnValue(deadline - 1);
  render({ ...snapshot(), accessExpiresAt: new Date(deadline).toISOString() });
  const trigger = button("核对动作流水");
  clock.mockReturnValue(deadline);
  act(() => trigger.click());
  expect(detail()).toBeNull();
  expect(host.textContent).not.toContain(id(20));
  expect(run).not.toHaveBeenCalled();
});
