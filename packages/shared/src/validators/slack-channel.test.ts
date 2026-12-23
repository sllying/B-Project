import { describe, expect, it } from "vitest";
import { slackChannelBoardSchema, slackChannelCommandSchema, slackChannelResultSchema } from "./slack-channel.js";

const id = "ba000000-0000-4000-8000-000000000001";
const installationRevision = "a".repeat(64);
const expiresAt = "2030-01-01T00:00:00Z";
const policy = { direction: "inbound_ephemeral", messageType: "slash_command", hourlyLimit: 1 };

describe("Slack channel contracts", () => {
  it("accepts legacy boards but only exposes installation expiry to enabled managers", () => {
    const board = {
      companyId: id, userId: "owner", viewerRevision: installationRevision, installationRevision, enabled: true,
      accessExpiresAt: expiresAt, canManage: true, groups: [], bindings: [],
    };
    expect(slackChannelBoardSchema.safeParse(board).success).toBe(true);
    const current = { ...board, installationExpiresAt: expiresAt };
    expect(slackChannelBoardSchema.safeParse(current).success).toBe(true);
    expect(slackChannelBoardSchema.safeParse({ ...current, canManage: false }).success).toBe(false);
    expect(slackChannelBoardSchema.safeParse({ ...current, installationExpiresAt: "invalid" }).success).toBe(false);
    const disabled = { ...current, enabled: false, installationRevision: null, accessExpiresAt: null };
    expect(slackChannelBoardSchema.safeParse(disabled).success).toBe(false);
    expect(slackChannelBoardSchema.safeParse({ ...disabled, installationExpiresAt: null }).success).toBe(true);
  });

  it("permits only explicit group commands and a member-scoped personal challenge", () => {
    const group = { action: "grantGroup", installationRevision, ...policy, channelId: "C00000000", expiresAt };
    const grant = { action: "grantMember", groupId: id, expectedVersion: 1, installationRevision,
      userId: "member", slackUserId: "U00000000", expiresAt };
    const code = { action: "issueNonce", installationRevision, bindingId: id, expectedVersion: 1 };
    for (const command of [group, grant, code]) {
      expect(slackChannelCommandSchema.safeParse(command).success).toBe(true);
      expect(slackChannelCommandSchema.safeParse({ ...command, installationRevision: undefined }).success).toBe(false);
      expect(slackChannelCommandSchema.safeParse({ ...command, signingSecretId: id }).success).toBe(false);
    }
    for (const command of [
      { ...group, channelId: "D00000000" }, { ...group, hourlyLimit: 121 }, { ...group, direction: "outbound" },
      { ...group, messageType: "history" }, { ...grant, slackUserId: "USLACKBOT" },
      { ...grant, membershipGeneration: id }, { ...code, userId: "member" }, { ...code, expectedVersion: 0 },
    ]) expect(slackChannelCommandSchema.safeParse(command).success).toBe(false);
    expect(slackChannelCommandSchema.safeParse({ action: "revokeMember", bindingId: id, expectedVersion: 2 }).success).toBe(true);
  });

  it("fails closed on cross-member projections, raw identifiers, unverified delivery and code replays", () => {
    const group = { id, version: 1, ...policy, channelHint: "***0000", status: "active", expiresAt };
    const binding = {
      id, groupId: id, userId: "member", version: 2, userHint: "***0000", status: "pending",
      mine: true, expiresAt, nonceExpiresAt: expiresAt, lastReceivedAt: null, receipt: null,
    };
    const board = {
      companyId: id, userId: "member", viewerRevision: installationRevision, installationRevision, enabled: true,
      accessExpiresAt: expiresAt, canManage: false, groups: [group], bindings: [binding],
    };
    const result = { board, receipt: { id, replayed: false }, nonce: { value: "A".repeat(43), expiresAt } };
    expect(slackChannelResultSchema.safeParse(result).success).toBe(true);
    expect(slackChannelResultSchema.safeParse({ ...result, receipt: { id, replayed: true } }).success).toBe(false);
    for (const patch of [
      { userId: "other", mine: false, nonceExpiresAt: null }, { userHint: "U00000000" },
      { nonceHash: installationRevision }, { lastReceivedAt: expiresAt, receipt: "delivered" },
      { lastReceivedAt: expiresAt, receipt: "accepted" }, { status: "bound", nonceExpiresAt: null },
    ]) expect(slackChannelBoardSchema.safeParse({ ...board, bindings: [{ ...binding, ...patch }] }).success).toBe(false);
    expect(slackChannelBoardSchema.safeParse({ ...board, bindings: [] }).success).toBe(false);
    expect(slackChannelBoardSchema.safeParse({ ...board, bindings: [binding, binding] }).success).toBe(false);
    expect(slackChannelBoardSchema.safeParse({ ...board, accessExpiresAt: null }).success).toBe(false);
    const disabled = { ...board, enabled: false, installationRevision: null, accessExpiresAt: null,
      groups: [{ ...group, status: "invalid" }] };
    expect(slackChannelBoardSchema.safeParse(disabled).success).toBe(false);
    expect(slackChannelBoardSchema.safeParse({
      ...disabled, bindings: [{ ...binding, status: "invalid", nonceExpiresAt: null }],
    }).success).toBe(true);
  });
});
