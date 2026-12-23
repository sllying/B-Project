import { OPENROUTER_ATTRIBUTION_HEADERS } from "@paperclipai/shared/openrouter-attribution";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { experimental_decide as decide, type Experimental_DecisionModel } from "ai";
import { centsToUnits, unitsToCents, usdToUnits, type DecisionAnswer, type DecisionProvider, type DecisionRequest } from "@paperclipai/shared";
import { executionEnabled, restrictDecisions } from "./execution/decision.js";

export interface DecisionProviderReceipt {
  inputTokens: number | null; outputTokens: number | null; providerRequestId: string | null;
  costCents: string | null; costStatus: "reported" | "estimated" | "unpriced";
  pricingProvenance: { source: "provider_reported" | "rate_card" | "unknown"; version?: string; evidence?: string; inputCentsPerMillion?: string };
}
export interface DecisionProviderOutcome {
  noProviderWork?: boolean;
  invalidResponse?: boolean;
  answers?: Record<string, DecisionAnswer>;
  errorCode?: string;
  receipt: DecisionProviderReceipt;
}
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const tokenCount = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 2_147_483_647 ? v : null;
function rejectedResponseData(error: unknown) {
  const value = record(error);
  if (value.data) return record(value.data);
  if (record(value.cause).value) return record(record(value.cause).value);
  // SDK schema rejection may retain only responseBody. Read a bounded body in
  // memory for accounting; never forward it to the ledger, logger, or caller.
  if (typeof value.responseBody === "string" && value.responseBody.length <= 1_000_000) {
    try { return record(JSON.parse(value.responseBody)); } catch { /* Not valid JSON. */ }
  }
  return {};
}
export function decisionReceipt(provider: DecisionProvider, result: unknown): DecisionProviderReceipt {
  return readReceipt(provider, result, restrictDecisions());
}

function readReceipt(provider: DecisionProvider, result: unknown, controlled: boolean): DecisionProviderReceipt {
  const value = record(result), usage = record(value.usage), metadata = record(value.providerMetadata);
  const response = record(value.response);
  const headers = record(response.headers);
  const inputTokens = tokenCount(usage.inputTokens), outputTokens = tokenCount(usage.outputTokens);
  const reported = record(record(metadata.openrouter).usage).cost;
  const base = { inputTokens, outputTokens, providerRequestId: typeof response.id === "string" ? response.id.slice(0, 250) : typeof headers["x-request-id"] === "string" ? headers["x-request-id"].slice(0, 250) : null };
  if (provider === "openrouter" && typeof reported === "number" && Number.isFinite(reported) && reported >= 0) {
    // Keep ordinary Paperclip's reported-zero contract. A paid card needs
    // positive evidence even after conversion to the native ledger precision.
    let units: bigint | null = null;
    try { units = controlled ? usdToUnits(reported) : centsToUnits(reported * 100); } catch { /* Outside ledger precision. */ }
    if (units !== null && (!controlled || units > 0n)) {
      return { ...base, costCents: unitsToCents(units), costStatus: "reported", pricingProvenance: { source: "provider_reported" } };
    }
  }
  // V1 uses the official default endpoint and bounded short text requests. Decisions has its own rate, not the chat model's rate.
  if (provider === "openai" && inputTokens !== null && (!controlled || inputTokens > 0) && inputTokens <= 32_000) {
    return { ...base, costCents: unitsToCents(centsToUnits("10") * BigInt(inputTokens) / 1_000_000n), costStatus: "estimated",
      pricingProvenance: { source: "rate_card", version: "openai-decisions-2026-10-07", inputCentsPerMillion: "10.0000000" } };
  }
  return { ...base, costCents: null, costStatus: "unpriced", pricingProvenance: { source: "unknown" } };
}
export function decisionNotDispatched(provider: DecisionProvider): DecisionProviderOutcome {
  return {
    noProviderWork: true, errorCode: "not_dispatched",
    receipt: { ...decisionReceipt(provider, null), inputTokens: 0, outputTokens: 0, costCents: "0.0000000",
      costStatus: "estimated", pricingProvenance: { source: "unknown", evidence: "Stopped before provider dispatch" } },
  };
}

export async function runDecisionProvider(input: {
  provider: DecisionProvider; model: string; apiKey: string; request: DecisionRequest; signal: AbortSignal;
}, options: { fetch?: typeof fetch } = {}): Promise<DecisionProviderOutcome> {
  const restricted = restrictDecisions();
  const permit = restricted && executionEnabled()
    ? (await import("./execution/decision-admission.js")).takeCardPermit(input.request, input.provider, input.model)
    : undefined;
  if (restricted && !permit) return decisionNotDispatched(input.provider);
  let sent = false, responded = false, decoded = false;
  // The SDK may consult ambient endpoint overrides. Only the exact native
  // endpoint disclosed by this card is allowed, including on redirects.
  const transport: typeof fetch | undefined = permit ? async (url, init) => {
    const endpoint = input.provider === "openai"
      ? "https://api.openai.com/v1/decisions" : "https://openrouter.ai/api/alpha/decisions";
    if (sent || !executionEnabled() || input.signal.aborted || !permit.current()
      || String(url) !== endpoint || init?.method !== "POST") throw new Error("Decision dispatch denied");
    sent = true;
    const signal = init.signal ? AbortSignal.any([input.signal, init.signal]) : input.signal;
    const response = await (options.fetch ?? fetch)(url, { ...init, signal, redirect: "error" });
    responded = response.ok;
    return response;
  } : options.fetch;
  let receipt = decisionReceipt(input.provider, null);
  try {
    const native = input.provider === "openai"
      ? createOpenAI({ apiKey: input.apiKey, fetch: transport }).decisionModel(input.model)
      : createOpenRouter({ apiKey: input.apiKey, fetch: transport, headers: OPENROUTER_ATTRIBUTION_HEADERS }).evaluationModel(input.model);
    // Capture only accounting metadata before SDK answer validation/refusal errors.
    const model: Exclude<Experimental_DecisionModel, string> = {
      specificationVersion: "v4", provider: native.provider, modelId: native.modelId, supportedQuestionTypes: native.supportedQuestionTypes,
      async doDecide(args) {
        const response = await ("doDecide" in native ? native.doDecide(args) : native.doEvaluate(args));
        decoded = true;
        receipt = readReceipt(input.provider, response, restricted);
        return { ...response, warnings: [] };
      },
    };
    const result = await decide({ model, ...input.request, maxRetries: 0, abortSignal: input.signal,
      telemetry: { isEnabled: false, recordInputs: false, recordOutputs: false } });
    if (permit && (input.signal.aborted || !permit.current())) return { errorCode: "timeout", receipt };
    const metadata = record(result.providerMetadata);
    const answers = Object.fromEntries(Object.entries(result.answers).map(([id, answer]) => {
      const confidence = input.provider === "openai" ? record(record(metadata.openai).confidence)[id]
        : record(record(record(metadata.openrouter).answers)[id]).confidence;
      return [id, { ...answer, ...(typeof confidence === "number" && confidence >= 0 && confidence <= 1 ? { confidence } : {}) }];
    }));
    return { answers, receipt };
  } catch (error) {
    if (permit && !sent) return decisionNotDispatched(input.provider);
    // Never expose provider error messages/bodies; they may contain inputs or credentials.
    const name = error instanceof Error ? error.name : "";
    const status = record(error).statusCode;
    // SDKs can reject refusals or malformed answers before normalized usage.
    // Keep only validated accounting fields, even in this failure path.
    const data = rejectedResponseData(error);
    const rawUsage = record(data.usage);
    if (receipt.costStatus === "unpriced") {
      const rejected = readReceipt(input.provider, { usage: { inputTokens: rawUsage.input_tokens, outputTokens: rawUsage.output_tokens },
        providerMetadata: { openrouter: { usage: { cost: rawUsage.cost } } },
        response: { id: data.id, headers: record(error).responseHeaders } }, restricted);
      receipt = { ...rejected, inputTokens: rejected.inputTokens ?? receipt.inputTokens,
        outputTokens: rejected.outputTokens ?? receipt.outputTokens,
        providerRequestId: rejected.providerRequestId ?? receipt.providerRequestId };
    }
    const rawAnswers = Array.isArray(data.answers) ? data.answers : Object.values(record(data.answers));
    const refused = name.includes("Refusal") || record(data.error).type === "refusal" || rawAnswers.some(answer => record(answer).type === "refusal");
    const errorCode = input.signal.aborted ? "timeout" : refused ? "refused"
      : status === 401 || status === 403 ? "provider_auth_failed" : status === 429 ? "provider_rate_limited" : "provider_failed";
    // An explicit authentication/validation rejection occurs before model work.
    // Server errors and network failures remain unresolved: their charge is unknown.
    const rejected = [400, 401, 403, 404, 422, 429].includes(Number(status));
    const noProviderWork = rejected && receipt.costStatus === "unpriced" && (!permit || (!decoded && !Object.keys(rawUsage).length
      && receipt.inputTokens === null && receipt.outputTokens === null));
    if (noProviderWork) receipt = { ...receipt, inputTokens: 0, outputTokens: 0, costCents: "0.0000000", costStatus: "estimated",
      pricingProvenance: { source: "unknown", evidence: `Provider rejected request before model work (HTTP ${status})` } };
    // Response headers alone cannot prove that the body arrived intact.
    const invalidResponse = !input.signal.aborted && ((responded && (decoded || Object.keys(data).length > 0))
      || (permit !== undefined && rejected && !noProviderWork));
    return { errorCode, receipt, noProviderWork, invalidResponse };
  }
}
