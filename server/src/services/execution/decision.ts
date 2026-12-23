import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  centsToUnits, executionCandidateSchema, executionInputSchema, type DecisionProvider, type DecisionRequest,
  type DecisionUnavailableReason, type ExecutionCandidate, type ExecutionInput,
} from "@paperclipai/shared";
import { isManualOnly } from "../agent-invokability.js";
import type { DecisionProviderOutcome } from "../decision-model-provider.js";

export const EXECUTION_DECISION_FEATURE_ID = "execution.card_risk";

export function executionEnabled() {
  return isManualOnly() && process.env.PAPERCLIP_ADAPTERS === "[]" && process.env.BPROJECT_CARD_RISK_ENABLED === "1";
}

// A partially configured deployment must not turn a card permit into generic model access.
export function restrictDecisions() {
  return isManualOnly() || process.env.BPROJECT_CARD_RISK_ENABLED === "1";
}

export interface ExecutionDecisionContext {
  companyId: string;
  issueId: string;
  userId: string;
}

export interface ExecutionDecisionRoute {
  connectionId: string;
  grantId: string;
  provider: DecisionProvider;
  model: string;
  revision: string;
}

export interface ExecutionDecisionOptions {
  route: ExecutionDecisionRoute;
  input: ExecutionInput;
  maxCostCents: string;
  expiresAt: Date;
  admit(tx: Db, binding: { invocationId: string; route: ExecutionDecisionRoute }): Promise<void>;
  validate(tx: Db, result: { invocationId: string; candidate: ExecutionCandidate }): Promise<ExecutionCandidate | null>;
}

export type ExecutionDecisionResult =
  | { status: "unavailable"; reason: DecisionUnavailableReason }
  | { status: "completed"; invocationId: string };

// Do not return the secret reference or connection metadata to the caller.
export function executionDecisionRoute(
  selection: {
    config: { updatedAt: Date; model: string | null };
    connection: {
      provider: DecisionProvider;
      connection: { id: string; updatedAt: Date };
      grant: { id: string; updatedAt: Date };
    };
  },
  secret: { id: string; version: number },
): ExecutionDecisionRoute {
  const { config, connection: { provider, connection, grant } } = selection;
  const revision = createHash("sha256").update(JSON.stringify([
    EXECUTION_DECISION_FEATURE_ID, config.updatedAt, connection.id, connection.updatedAt,
    grant.id, grant.updatedAt, provider, config.model, secret.id, secret.version,
  ])).digest("hex");
  return { connectionId: connection.id, grantId: grant.id, provider, model: config.model!, revision };
}

export function sameExecutionRoute(expected: ExecutionDecisionRoute, actual: ExecutionDecisionRoute) {
  return expected.connectionId === actual.connectionId && expected.grantId === actual.grantId
    && expected.provider === actual.provider && expected.model === actual.model && expected.revision === actual.revision;
}

/** Rebuild the payload from the strict, server-generated disclosure. No issue or actor identifiers. */
export function cardDecisionRequest(input: ExecutionInput): DecisionRequest {
  return {
    state: executionInputSchema.parse(input),
    questions: {
      risk: {
        type: "choice",
        instructions: "Estimate the risk of missing the task deadline from the disclosed state alone.",
        criteria: { low: "On track", medium: "Needs attention", high: "At risk of missing the deadline" },
      },
      nextStep: {
        type: "choice",
        instructions: "Choose one next step for the responsible person to consider.",
        criteria: {
          check_inputs: "Check that the inputs are complete",
          resolve_blockers: "Resolve a blocking dependency",
          follow_up: "Follow up on a pending request",
          request_help: "Ask for assistance",
          review_progress: "Review progress against the deadline",
          prepare_review: "Prepare for human review",
        },
      },
    },
  };
}

type CardOutcome =
  | { status: "succeeded"; candidate: ExecutionCandidate; errorCode: null }
  | { status: "unknown" | "failed"; candidate: null; errorCode: string };

export function cardDecisionOutcome(outcome: DecisionProviderOutcome): CardOutcome {
  const { answers, errorCode, receipt } = outcome;
  if (outcome.noProviderWork) {
    return { status: "failed", candidate: null, errorCode: errorCode === "not_dispatched" ? errorCode : "provider_rejected" };
  }
  if (errorCode === "refused" || outcome.invalidResponse) {
    return { status: "failed", candidate: null, errorCode: errorCode === "refused" ? "refused" : "invalid_response" };
  }
  if (!answers || errorCode) {
    return { status: "unknown", candidate: null, errorCode: errorCode === "interrupted" ? "interrupted" : "provider_unknown" };
  }
  const parsed = executionCandidateSchema.safeParse({
    risk: answers.risk?.type === "choice" ? answers.risk.choice : null,
    nextStep: answers.nextStep?.type === "choice" ? answers.nextStep.choice : null,
  });
  if (Object.keys(answers).length !== 2 || !parsed.success) {
    return { status: "failed", candidate: null, errorCode: "invalid_response" };
  }
  if (!Number.isSafeInteger(receipt.inputTokens) || receipt.inputTokens === null || receipt.inputTokens <= 0
    || !Number.isSafeInteger(receipt.outputTokens) || receipt.outputTokens === null || receipt.outputTokens < 0
    || receipt.costStatus === "unpriced" || receipt.costCents === null || centsToUnits(receipt.costCents) <= 0n) {
    return { status: "unknown", candidate: null, errorCode: "incomplete_receipt" };
  }
  return { status: "succeeded", candidate: parsed.data, errorCode: null };
}
