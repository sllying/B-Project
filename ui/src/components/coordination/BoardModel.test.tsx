import { describe, expect, it } from "vitest";
import type { CoordinationCard, CoordinationItem } from "@paperclipai/shared";
import { boardSummary, memberLabels, nextBoardChange, orderQueue } from "./BoardModel";

const time = (ms: number) => new Date(ms).toISOString();

function card(id: string): CoordinationCard {
  return {
    id, issueId: id, goalId: id, executorUserId: id, reviewerUserId: id, ownerUserId: id,
    status: "active", version: 1, createdAt: time(0), lastProgressAt: null, claimedAt: time(1),
    nextCheckinAt: time(20), finalDeadlineAt: time(100), actions: [], managementOnly: false,
  };
}

describe("workboard projections", () => {
  it("prioritizes decisions without consuming or adding to the server's personal queue", () => {
    const kinds: CoordinationItem["kind"][] = ["execute", "review", "claim", "approval", "help"];
    const items = kinds.map((kind, i) => ({ kind, issueId: String(i), targetId: String(i), dueAt: null }));
    expect(orderQueue(items)).toEqual([items[1], items[3], items[0], items[2], items[4]]);
    expect(items.map(i => i.kind)).toEqual(kinds);
  });

  it("counts each visible open card once and ignores closed deadlines", () => {
    const size = 1000;
    let reads = 0;
    const cards = Array.from({ length: size }, (_, i): CoordinationCard => ({
      ...card(String(i)),
      get executorUserId() {
        if (++reads > size * 3) throw new Error("Repeated scan");
        return String(i % 10);
      },
      status: i % 4 === 0 ? "completed" : i % 4 === 1 ? "archived" : "active",
      nextCheckinAt: i % 4 < 2 ? time(5) : time(20),
    }));
    const summary = boardSummary(cards, 10);
    expect(summary.active).toBe(500);
    expect(summary.goals.size).toBe(500);
    expect(summary.risks).toHaveLength(500);
    expect(summary.workload.get("0")).toBe(50);
    const input = { cards, bindings: [], proposals: [], todo: [], waiting: [] };
    expect(nextBoardChange(input, 3)).toBe(20);
    expect(nextBoardChange(input, 20)).toBe(100);
    expect(nextBoardChange(input, 100)).toBe(Infinity);
  });

  it("soft-refreshes pending, return-only and binding deadlines without touching revoked or decided entries", () => {
    const input = {
      cards: [], todo: [], waiting: [],
      bindings: [{ expiresAt: time(5), revokedAt: time(1) }, { expiresAt: time(25), revokedAt: null }],
      proposals: [
        { status: "pending" as const, canReturn: false, expiresAt: time(10) },
        { status: "superseded" as const, canReturn: true, expiresAt: time(20) },
        { status: "superseded" as const, canReturn: false, expiresAt: time(15) },
      ],
    };
    expect(nextBoardChange(input, 2)).toBe(10);
    expect(nextBoardChange(input, 10)).toBe(20);
    expect(nextBoardChange(input, 20)).toBe(25);
    expect(nextBoardChange(input, 25)).toBe(Infinity);
  });

  it("keeps duplicate names distinguishable even with matching account suffixes", () => {
    const members = ["x012345", "y012345", "z987654"].map(userId => ({ userId, name: "同名", canApprove: false }));
    const labels = memberLabels(members);
    expect(new Set(labels.values()).size).toBe(members.length);
  });
});
