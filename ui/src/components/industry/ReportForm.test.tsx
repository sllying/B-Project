// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { IndustryBatch, IndustryBoard, IndustryPeriod } from "@paperclipai/shared";
import { ReportForm } from "./ReportForm";
import { ReportTasks } from "./ReportTasks";

const userId = "member";
const dueAt = "2026-10-23T09:00:00Z";
const expiresAt = "2099-01-01T00:00:00Z";
const totals = { registered: 0, failed: 0, unknown: 0, totals: [] };
const batch: IndustryBatch = {
  ...totals, id: crypto.randomUUID(), quoteId: crypto.randomUUID(), issueId: crypto.randomUUID(), version: 3,
  quoteVersion: 1, createdAt: dueAt, roles: ["follow", "review"], lines: [], report: null, timeZone: "UTC",
  assignments: [{ userId, role: "follow", expiresAt }, { userId, role: "review", expiresAt }],
  schedule: { weekday: 5, hour: 9, minute: 0, timeZone: "UTC", template: "quality", escalateAfterHours: 1, endsAt: expiresAt },
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => { await act(() => root.unmount()); });

it("分别清除失去跟单或核验权的草稿，保留另一项授权和其他期次的编辑", async () => {
  const pending: IndustryPeriod = {
    dueAt, status: "pending", canSubmit: true, canReview: false, escalated: false, changed: false, history: [],
  };
  const submitted: IndustryPeriod = {
    ...pending, dueAt: "2026-10-16T09:00:00Z", status: "submitted", canSubmit: false, canReview: true,
    history: [{
      id: crypto.randomUUID(), batchVersion: 2, actorUserId: "other", createdAt: dueAt, status: "submitted",
      minutes: 0, evidence: null, correction: null, reason: null, snapshot: totals,
    }],
  };
  const select = () => host.querySelector("select")!;
  async function render(period: IndustryPeriod, lost?: "follow" | "review") {
    const assignments = batch.assignments.map(item => item.role === lost ? { ...item, inactive: true as const } : item);
    await act(() => root.render(<ReportForm period={period} batch={{ ...batch, assignments }}
      userId={userId} pending={false} run={async () => null} />));
  }
  async function choose(value: string) {
    await act(() => {
      select().value = value;
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  await render(pending);
  await choose("quantity");
  await render(submitted);
  await choose("return");
  await render(submitted, "follow");
  expect(select().value).toBe("return");
  await render(pending);
  expect(select().value).toBe("");
  await choose("quality");
  await render(pending, "review");
  expect(select().value).toBe("quality");
  await render(submitted);
  expect(select().value).toBe("");
  await render(pending);
  expect(select().value).toBe("quality");
});

it("待办在未知时区明确显示 UTC 和前八位编号，打开时沿用完整标识", async () => {
  const open = vi.fn();
  const board: IndustryBoard = {
    companyId: crypto.randomUUID(), viewerRevision: "a".repeat(64), accessExpiresAt: null, canManage: false,
    batches: [{ ...batch, timeZone: "Unrecognized/Zone", report: {
      due: 0, submitted: 0, accepted: 0, overdue: 0, returned: 0, awaitingReview: 0, reviewable: 0,
      rate: null, nextDueAt: dueAt, nextSubmitAt: dueAt,
    } }],
  };
  await act(() => root.render(<ReportTasks board={board} userId={userId} open={open} />));
  const row = host.querySelector("li")!;
  expect(row.textContent).toContain("UTC");
  expect(row.textContent).not.toContain("Unrecognized/Zone");
  expect(row.textContent).toContain(batch.id.slice(0, 8));
  expect(row.textContent).toContain(batch.quoteId.slice(0, 8));
  await act(() => row.querySelector("button")!.click());
  expect(open).toHaveBeenCalledWith(batch.quoteId, batch.id, "report");
});
