import { describe, expect, it } from "vitest";
import type { CoordinationBoard, CoordinationNote } from "@paperclipai/shared";
import { activeDoubles, doubleHistory, draftHistory, draftNote, personalDoubles, sameGrant, type DoubleBinding } from "./access";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const createdAt = new Date(0).toISOString();
const grant: DoubleBinding = {
  id: id(1), agentId: id(2), userId: "a", version: 1, position: "p", role: "primary",
  double: { name: "n", instructions: "i" }, issueId: null, revokedAt: null, canRevoke: true,
  createdAt, expiresAt: new Date(100).toISOString(), grantedByUserId: "b",
};
const board: CoordinationBoard = {
  companyId: id(3), userId: "a", viewerRevision: "a".repeat(64), accessExpiresAt: null,
  roles: ["admin", "employee"], canBind: true, canPropose: false, members: [], goals: [],
  agents: [], bindings: [grant],
  issues: [], bindingIssues: [], proposals: [], cards: [], todo: [], waiting: [],
};

describe("岗位替身授权", () => {
  it("separates company management from personal use and ignores ordinary or inactive bindings", () => {
    const other = { ...grant, id: id(4), userId: "b" };
    const mixed: CoordinationBoard = {
      ...board, bindings: [
        grant, other, { ...grant, double: undefined }, { ...grant, agentId: null },
        { ...grant, revokedAt: createdAt }, { ...grant, expiresAt: createdAt },
        { ...grant, role: "manage" }, { ...grant, issueId: id(6) },
      ],
    };
    const visible = activeDoubles(mixed, 99);
    expect(visible).toEqual([grant, other]);
    expect(personalDoubles(mixed, visible)).toEqual([grant]);
    expect(activeDoubles({ ...mixed, canBind: false }, 99)).toEqual([grant]);
    expect(personalDoubles({ ...mixed, roles: [] }, visible)).toEqual([]);
    expect(personalDoubles({ ...mixed, roles: ["employee"], canBind: false }, visible)).toEqual([grant]);
  });

  it("stops showing and using a still-current binding at the company deadline", () => {
    const expiring = { ...board, accessExpiresAt: new Date(75).toISOString() };
    expect(sameGrant(expiring, grant, expiring, 74)).toBe(true);
    expect(activeDoubles(expiring, 75)).toEqual([]);
    expect(sameGrant(expiring, grant, expiring, 75)).toBe(false);
  });

  it("rejects replaced, expired and revoked grants before releasing a late draft", () => {
    expect(sameGrant(board, grant, board, 99)).toBe(true);
    expect(sameGrant(board, grant, board, 100)).toBe(false);
    expect(sameGrant(board, { ...grant, revokedAt: createdAt }, board, 99)).toBe(false);
    expect(sameGrant(board, { ...grant, issueId: id(8) }, board, 99)).toBe(false);
    const changes: Partial<CoordinationBoard>[] = [
      { companyId: id(4) }, { userId: "b" }, { viewerRevision: "b".repeat(64) },
      { roles: ["admin"] }, { roles: ["owner", "employee"] }, { canBind: false }, { accessExpiresAt: createdAt },
      { bindings: [{ ...grant, agentId: id(9) }] },
      { bindings: [] }, { bindings: [{ ...grant, userId: "b" }] }, { bindings: [{ ...grant, id: id(5) }] },
      { bindings: [{ ...grant, version: 2 }] }, { bindings: [{ ...grant, revokedAt: createdAt }] },
      { bindings: [{ ...grant, position: "q" }] }, { bindings: [{ ...grant, expiresAt: new Date(150).toISOString() }] },
      { bindings: [{ ...grant, double: { ...grant.double, instructions: "changed" } }] },
    ];
    for (const change of changes) expect(sameGrant(board, grant, { ...board, ...change }, 99)).toBe(false);
  });

  it("matches both agent and binding when selecting personal history", () => {
    const note: CoordinationNote = {
      id: id(4), agentId: grant.agentId, bindingId: grant.id, conversationId: id(5),
      content: "x", createdAt, version: 1, remindAt: null,
    };
    expect(doubleHistory([note, { ...note, agentId: id(6) }, { ...note, bindingId: id(7) }], grant)).toEqual([note]);
  });

  it("keeps the server head even for tied timestamps, legacy notes and searches matching only old versions", () => {
    const latest: CoordinationNote = {
      id: id(9), agentId: grant.agentId, bindingId: grant.id, conversationId: id(5),
      content: "新正文", createdAt, version: 1, remindAt: null,
    };
    const other = { ...latest, conversationId: id(6), id: id(8) };
    const first = { ...latest, id: id(7), content: "旧正文 ABC" };
    const notes = [
      { ...first, bindingId: id(2) }, { ...first, agentId: id(4) }, { ...first, bindingId: null, agentId: null },
      latest, other, { ...latest, id: id(3) }, first,
    ];
    expect(draftHistory(notes, grant, "").map(thread => thread.latest)).toEqual([latest, other]);
    expect(draftHistory(notes, grant, " abc ")).toEqual([{
      latest, count: 3, matches: [{ note: latest, version: 3 }, { note: first, version: 1 }],
    }]);
    expect(draftNote(grant, first.conversationId, first.content, latest.id)).toMatchObject({
      conversationId: first.conversationId, previousNoteId: latest.id, content: first.content,
    });
  });

  it("searches a large private history with one content read per authorized note", () => {
    let reads = 0;
    const notes = Array.from({ length: 2000 }, (_, index) => ({
      id: id(index + 10), agentId: grant.agentId, bindingId: index % 2 ? id(6) : grant.id,
      conversationId: id(3000 + (index % 200)), createdAt, version: 1, remindAt: null,
      get content() {
        if (++reads > 1000) throw new Error("Repeated or out-of-scope search");
        return "match";
      },
    }));
    expect(draftHistory(notes, grant, "MATCH")).toHaveLength(100);
    expect(reads).toBe(1000);
  });

  it("uses the dedicated agent even with an empty ordinary directory and never truncates an oversized note", () => {
    const [item] = personalDoubles(board, activeDoubles(board, 99));
    const text = "x".repeat(4000);
    expect(draftNote(item, id(6), text)).toEqual({
      action: "addNote", expectedVersion: 0, agentId: grant.agentId, bindingId: grant.id,
      conversationId: id(6), previousNoteId: null, content: text, remindAt: null,
    });
    expect(draftNote(item, id(6), text + "x")).toBeNull();
    expect(draftNote(item, id(6), "  ")).toBeNull();
    expect(draftNote(item, id(6), "x\0y")).toBeNull();
  });

  it("visits a large company roster once per filter", () => {
    let reads = 0;
    const bindings = Array.from({ length: 1000 }, (_, i) => ({
      ...grant, id: id(i + 1000), agentId: id(i),
      get userId() {
        if (++reads > 1000) throw new Error("Repeated scan");
        return i % 2 ? "a" : "b";
      },
    }));
    expect(personalDoubles(board, activeDoubles({ ...board, bindings }, 99))).toHaveLength(500);
    expect(reads).toBe(1000);
  });
});
