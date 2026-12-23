import { describe, expect, it } from "vitest";
import {
  executionCandidateSchema, executionCommandSchema, executionInputSchema, executionPricingSchema,
  executionUnitsSchema,
} from "./execution.js";

describe("controlled card suggestions", () => {
  it("only accepts versioned confirmation of a server preview", () => {
    const authorize = {
      action: "authorize", issueId: "00000000-0000-4000-8000-000000000001", expectedVersion: 1,
      digest: "a".repeat(64), expiresAt: "2030-01-01T00:00:00Z",
    };
    expect(executionCommandSchema.safeParse(authorize).success).toBe(true);
    for (const change of [
      { expectedVersion: 0 }, { digest: undefined }, { expiresAt: undefined }, { free: true },
      { maxUnits: "0" }, { input: {} }, { route: {} }, { provider: "" }, { userId: "" },
      { action: "approve" }, { action: "grant" }, { action: "reverse" }, { action: "rate" },
    ]) expect(executionCommandSchema.safeParse({ ...authorize, ...change }).success).toBe(false);
  });

  it("keeps all customer amounts lossless through the full signed bigint range", () => {
    for (const value of ["0", "9007199254740993", "9223372036854775807"]) {
      expect(executionUnitsSchema.parse(value)).toBe(value);
    }
    for (const value of ["9223372036854775808", "00", "1.0", " 1", "1e2", "-1", 1, 1n, null]) {
      expect(executionUnitsSchema.safeParse(value).success).toBe(false);
    }
    const pricing = {
      usage: "decision_totals", rounding: "ceil", inputUnitsPerMillion: "1", outputUnitsPerMillion: "1",
      estimatedInputTokens: 1, estimatedOutputTokens: 1, maxInputTokens: 1, maxOutputTokens: 1,
    };
    expect(executionPricingSchema.safeParse(pricing).success).toBe(true);
    for (const change of [
      { inputUnitsPerMillion: "0" }, { outputUnitsPerMillion: undefined }, { cachedTokens: 1 },
      { rounding: undefined }, { maxInputTokens: 0 }, { estimatedOutputTokens: 2 },
    ]) expect(executionPricingSchema.safeParse({ ...pricing, ...change }).success).toBe(false);
  });

  it("rejects extra fields on both sides of the model boundary", () => {
    const input = {
      status: "active", inputCount: 1, blockerCount: 0, pendingHelpCount: 0, followUpCount: 0,
      nextCheckin: "within_day", finalDeadline: "later",
    };
    expect(executionInputSchema.safeParse(input).success).toBe(true);
    for (const change of [{ issueId: "" }, { prompt: "" }, { cost: 0 }, { blockerCount: -1 }, { status: "completed" }]) {
      expect(executionInputSchema.safeParse({ ...input, ...change }).success).toBe(false);
    }
    expect(executionCandidateSchema.keyof().options).toEqual(["risk", "nextStep"]);
    expect(executionCandidateSchema.safeParse({ risk: "high", nextStep: "send" }).success).toBe(false);
    expect(executionCandidateSchema.safeParse({ risk: "low", nextStep: "follow_up", text: "" }).success).toBe(false);
  });
});
