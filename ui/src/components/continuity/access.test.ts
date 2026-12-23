import { expect, it } from "vitest";
import type { CoordinationBoard, CoordinationCardDetail } from "@paperclipai/shared";
import { policyWindow, readOnlyBoard, readOnlyDetail, workspaceMode } from "./access";

const at = (ms: number) => new Date(ms).toISOString();
const closed = { state: "read_only" as const, effectiveAt: at(1), readOnlyUntil: at(8000),
  retainUntil: at(9000), backupRotateAt: at(10000), pointsPolicy: "manual_review" as const };
const active = { state: "active" as const, effectiveAt: null, readOnlyUntil: null,
  retainUntil: null, backupRotateAt: null, pointsPolicy: null };

it("uses the live P2 cutoff as a reason to check, never as proof of termination", () => {
  expect(workspaceMode(null, undefined, 0)).toBe("active");
  expect(workspaceMode(at(6000), undefined, 0)).toBe("checking");
  const grant = policyWindow(at(6000), { policy: active, asOf: at(0), accessExpiresAt: at(7500) }, 0);
  expect(workspaceMode(at(6000), grant, 1)).toBe("active");
  expect(workspaceMode(at(5000), grant, 1)).toBe("checking");
  expect(workspaceMode(at(6000), grant, 6000)).toBe("expired");
});

it("keeps the earliest deadline, compensating for a slow client even when collapsed", () => {
  const access = policyWindow(at(8000), { policy: closed, asOf: at(3000), accessExpiresAt: at(7000) }, 1000);
  expect(workspaceMode(at(8000), access, 4999)).toBe("read_only");
  expect(workspaceMode(at(8000), access, 5000)).toBe("expired");
  expect(workspaceMode(null, access, 4000)).not.toBe("active");
  expect(workspaceMode(at(2000), undefined, 2000)).toBe("expired");
  const afterDownload = policyWindow(at(8000), { policy: closed, asOf: at(5500), accessExpiresAt: at(7000) },
    3600, access.offset);
  expect(afterDownload.deadline).toBe(access.deadline);
});

it("removes business actions without narrowing the original viewer used to reconcile requests", () => {
  const card = { actions: ["submit", "proposeFact"], requests: [{ actions: ["answer"] }],
    facts: [{ canReview: true, canReturn: true, fact: "retained" }] } as CoordinationCardDetail;
  const board: CoordinationBoard = {
    companyId: "company", userId: "person", viewerRevision: "a".repeat(64), accessExpiresAt: null,
    roles: ["owner", "employee", "admin"], canBind: true, canPropose: true, cards: [card],
    bindings: [{ canRevoke: true } as CoordinationBoard["bindings"][number]],
    proposals: [{ canDecide: true, canReturn: true } as CoordinationBoard["proposals"][number]],
    bindingIssues: [], members: [], agents: [], issues: [], goals: [], todo: [], waiting: [],
  };
  const projection = readOnlyBoard(board);
  expect(projection).toMatchObject({ canBind: false, canPropose: false, cards: [{ actions: [] }],
    bindings: [{ canRevoke: false }], proposals: [{ canDecide: false, canReturn: false }] });
  expect(projection.roles).toEqual(["owner"]);
  expect(readOnlyDetail(card)).toMatchObject({ actions: [], requests: [{ actions: [] }],
    facts: [{ fact: "retained", canReview: false, canReturn: false }] });
  expect(board.canPropose).toBe(true);
  expect(card.actions).toContain("submit");
  expect(board.roles).toContain("employee");
});
