import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  assertOwnerGrant, checkOwnerTransition, ownerGrantSession, requiresOwnerApproval,
} from "../services/owner-authorization.js";

const decidePrincipalGrant = vi.hoisted(() => vi.fn());
vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({ decidePrincipalGrant }),
}));

const owner = { type: "board", source: "session", userId: "owner", sessionId: "session" } as const;
const session = ownerGrantSession("authenticated", owner);

function lockedAuthority(keys: string[]) {
  const query = {
    select: () => query,
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    for: vi.fn().mockResolvedValue(keys.map(permissionKey => ({ permissionKey }))),
  };
  return { tx: query as unknown as Db, lock: query.for };
}

describe("company owner grants", () => {
  it("checks the resulting role and the locked target, even on a status-only restore", async () => {
    const member = { companyId: "company", principalType: "user", membershipRole: "operator", status: "active" };
    const { tx } = lockedAuthority(["users:manage_permissions"]);
    await checkOwnerTransition(tx, member, "admin", null);
    await expect(checkOwnerTransition(tx, member, "owner", null)).rejects.toMatchObject({ status: 403 });
    const suspended = { ...member, membershipRole: "owner", status: "suspended" };
    await expect(checkOwnerTransition(tx, suspended, "owner")).rejects.toMatchObject({ status: 403 });
    const promoted = { ...member, membershipRole: "owner" };
    await expect(checkOwnerTransition(tx, promoted, "operator", session)).rejects.toMatchObject({ status: 403 });
    await expect(checkOwnerTransition(tx, promoted, "operator")).rejects.toMatchObject({ status: 403 });
    decidePrincipalGrant.mockResolvedValue({ allowed: true });
    await checkOwnerTransition(tx, member, "owner", session);
  });

  it("requires a personal board session even for an instance administrator", async () => {
    const { tx, lock } = lockedAuthority(["users:manage_permissions"]);
    for (const actor of [
      { ...owner, source: "board_key", isInstanceAdmin: true },
      { ...owner, type: "agent", source: "agent_jwt" },
      { ...owner, onBehalfOfUserId: "someone" },
      { ...owner, sessionId: null },
      { ...owner, userId: "local-board" },
    ] as const) {
      await expect(assertOwnerGrant(tx, "company", ownerGrantSession("authenticated", actor), "manage"))
        .rejects.toMatchObject({ status: 403 });
    }
    expect(lock).not.toHaveBeenCalled();
  });

  it("denies missing live authority and requires the original scoped permissions", async () => {
    const admin = ownerGrantSession("authenticated", { ...owner, isInstanceAdmin: true });
    await expect(assertOwnerGrant(lockedAuthority([]).tx, "company", admin, "manage"))
      .rejects.toMatchObject({ status: 403 });
    const { tx, lock } = lockedAuthority(["users:manage_permissions", "joins:approve"]);
    decidePrincipalGrant.mockResolvedValue({ allowed: true });
    await expect(assertOwnerGrant(tx, "company", session, "invite")).rejects.toMatchObject({ status: 403 });
    await assertOwnerGrant(tx, "company", session, "approve");
    expect(lock).toHaveBeenCalledWith("share");
    expect(decidePrincipalGrant).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company", principalType: "user", principalId: "owner", permissionKey: "joins:approve",
    }));
    decidePrincipalGrant.mockResolvedValue({ allowed: false });
    await expect(assertOwnerGrant(tx, "company", session, "manage")).rejects.toMatchObject({ status: 403 });
  });

  it("uses the stored human role for new and legacy invites without affecting other joins", () => {
    const invite = { allowedJoinTypes: "both", defaultsPayload: { human: { role: "owner" } } };
    expect(requiresOwnerApproval("authenticated", invite)).toBe(true);
    expect(requiresOwnerApproval("authenticated", { ...invite, allowedJoinTypes: "human" })).toBe(true);
    expect(requiresOwnerApproval("authenticated", { ...invite, allowedJoinTypes: "agent" })).toBe(false);
    expect(requiresOwnerApproval("authenticated", { ...invite, defaultsPayload: null })).toBe(false);
    expect(requiresOwnerApproval("local_trusted", invite)).toBe(false);
  });
});
