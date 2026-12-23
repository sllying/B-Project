import { AgentLifecycleConflict } from "../modules/agent-lifecycle/index.js";
import { DrizzleQueryError } from "drizzle-orm";
import type { Request, Response, NextFunction } from "express";
import type { Db } from "@paperclipai/db";
import { ZodError } from "zod";
import { HttpError } from "../errors.js";
import { trackErrorHandlerCrash } from "@paperclipai/shared/telemetry";
import { getTelemetryClient } from "../telemetry.js";
import { captureException } from "../sentry.js";
import { COMPANY_IMPORT_API_PATH } from "../routes/company-import-paths.js";
import { logger } from "./logger.js";
import {
  privateCompanyRoute,
  privateManualAuthRoute,
  isSecretSensitiveHttpRequest,
  secretSensitiveRouteFamily,
} from "./http-log-policy.js";
import { SecretSensitiveRequestError } from "./secret-sensitive-request-error.js";
import { isQuoteIssueGuard } from "../services/quote-workflow.js";
import { classifyRemoteConnectionError } from "../services/remote-connection-failure.js";
import { postgresErrorCode, TRANSIENT_LOCK_CONTENTION_CODES } from "../services/transient-lock-contention.js";
import {
  collectSensitiveStringValues,
  redactSensitiveValueOccurrences,
} from "./redact-sensitive.js";
import { recordResponsibleUserDenialOnActiveRun } from "../services/responsible-user-denial-run-outcomes.js";
import { isObjectJournalBusyError } from "../services/object-byte-journal.js";
import { isExpectedMcpConnectionFailure } from "../services/mcp-connection-failure.js";
import { isExpectedOAuthProviderFailure } from "../services/tool-access/oauth/provider-failure-diagnostics.js";
import { isOpenRouterCatalogUnavailable } from "../services/openrouter-models.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE, readTransientSandboxCreationRefusal } from "../services/environment-provider-unavailable-error.js";
import { isEndedDbPoolError, isTransientDbConnectionError } from "../database-retry.js";
import { ToolGatewayHttpError } from "../services/tool-gateway.js";
import { isStorageCredentialRejection, isStorageUnavailableError, recordedStorageFailureDiagnostics, STORAGE_TEMPORARILY_UNAVAILABLE_MESSAGE, STORAGE_UNAVAILABLE_CODE } from "../storage/storage-unavailable.js";

export interface ErrorContext {
  error: {
    message: string;
    stack?: string;
    name?: string;
    details?: unknown;
    raw?: unknown;
  };
  method: string;
  url: string;
  reqBody?: unknown;
  reqParams?: unknown;
  reqQuery?: unknown;
}

function isRedactedSkillPolicyDenial(details: Record<string, unknown> | null) {
  return details?.code === "skill_policy_denied";
}

function readZodIssues(err: unknown): unknown[] | null {
  if (err instanceof ZodError) return err.issues;
  if (
    !err ||
    typeof err !== "object" ||
    (err as { name?: unknown }).name !== "ZodError"
  )
    return null;
  const issues = (err as { issues?: unknown }).issues;
  return Array.isArray(issues) ? issues : null;
}

function attachErrorContext(
  req: Request,
  res: Response,
  payload: ErrorContext["error"],
  rawError?: Error,
) {
  if (rawError) {
    (res as any).err = rawError;
    // Keep only the sanitized diagnostics. The original URL and request
    // fields can contain the invitation token and recipient email.
    if (rawError instanceof SecretSensitiveRequestError && rawError.diagnostics.routeFamily === "puqi_invitation") return;
  }
  (res as any).__errorContext = {
    error: payload,
    method: req.method,
    url: req.originalUrl ?? req.url,
    reqBody: req.body,
    reqParams: req.params,
    reqQuery: req.query,
  } satisfies ErrorContext;
}

function sanitizeSecretSensitiveError(req: Request, error: Error): Error {
  const routeFamily = secretSensitiveRouteFamily(req.method, req.originalUrl ?? req.url);
  if (!routeFamily) return error;
  return new SecretSensitiveRequestError(error, {
    routeFamily,
    method: req.method,
    routePath: (req.route as { path?: unknown } | undefined)?.path,
  });
}

function sanitizeSecretSensitiveResponse(
  req: Request,
  value: unknown,
): unknown {
  if (!isSecretSensitiveHttpRequest(req.method, req.originalUrl ?? req.url)) return value;
  return redactSensitiveValueOccurrences(
    value,
    collectSensitiveStringValues(req.body),
  );
}

/** Report a server-side crash to every error sink. */
function reportCrash(error: Error, req: Request, reportToSentry = true): void {
  const tc = getTelemetryClient();
  if (tc) trackErrorHandlerCrash(tc, { errorCode: error.name });
  if (reportToSentry) {
    if (req.actor?.type === "agent" && req.actor.runId && req.actor.companyId && req.actor.agentId) {
      captureException(error, { runId: req.actor.runId, companyId: req.actor.companyId, agentId: req.actor.agentId });
    } else captureException(error);
  }
}

/** Set by the orderly shutdown just before it ends the database pools. */
function isDatabaseClosing(req: Request): boolean {
  const locals = req.app?.locals as { paperclipDatabaseClosing?: boolean } | undefined;
  return locals?.paperclipDatabaseClosing === true;
}

function getPaperclipDb(req: Request): Db | null {
  const locals = req.app?.locals as { paperclipDb?: Db; db?: Db } | undefined;
  return locals?.paperclipDb ?? locals?.db ?? null;
}

function recordResponsibleUserDenialFromHttpError(
  req: Request,
  details: Record<string, unknown> | null,
) {
  if (req.actor?.type !== "agent") return;
  const db = getPaperclipDb(req);
  if (!db) return;

  void recordResponsibleUserDenialOnActiveRun(db, {
    runId: req.actor.runId ?? null,
    agentId: req.actor.agentId ?? null,
    companyId: req.actor.companyId ?? null,
    code: details?.code,
  }).catch((recordErr) => {
    logger.warn(
      {
        err: recordErr,
        runId: req.actor?.runId ?? null,
        agentId:
          req.actor?.type === "agent" ? (req.actor.agentId ?? null) : null,
      },
      "failed to record responsible-user denial on heartbeat run",
    );
  });
}

// The same guard can reject a native member/agent change or an execution
// command. Match both driver fields on one cause, never the SQL error text.
function isExecutionSeatLimit(error: unknown) {
  for (let depth = 0; error && typeof error === "object" && depth < 6; depth++) {
    const pg = error as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
    if (pg.code === "23514" && (pg.constraint_name ?? pg.constraint) === "execution_seat_limit") return true;
    error = pg.cause;
  }
  return false;
}

// A quote read can fail during a draft refresh or after a write committed.
// Signal temporary unavailability without replaying the transaction.
const TRANSIENT_QUOTE_SQLSTATES = new Set([
  ...TRANSIENT_LOCK_CONTENTION_CODES,
  "57014", "57P01", "57P02", "57P03", // query canceled or server unavailable
  "53300", "08000", "08001", "08003", "08006", "08007", // connection failure or uncertain transaction outcome
]);

function isQuoteDbConnectionFailure(error: unknown): boolean {
  if (isTransientDbConnectionError(error)) return true;
  for (let depth = 0; error instanceof Error && depth < 4; depth++) {
    // BEGIN can fail before Drizzle wraps the error. postgres.js attaches
    // both fields even then. Check only their presence, never the SQL or values.
    if (error instanceof DrizzleQueryError || (Object.hasOwn(error, "query") && Object.hasOwn(error, "parameters"))) {
      const reason = classifyRemoteConnectionError(error);
      return reason === "connection_refused" || reason === "connection_reset"
        || reason === "connection_timeout" || reason === "network_unreachable";
    }
    if ("code" in error) return false;
    error = error.cause;
  }
  return false;
}

function isTransientQuoteDbFailure(error: unknown) {
  return isQuoteDbConnectionFailure(error) || TRANSIENT_QUOTE_SQLSTATES.has(postgresErrorCode(error) ?? "");
}

// These native reads recheck access while a manual quote draft is open.
// Match the same parsed query values as the routes, including duplicate handling.
function isManualQuotePreflight(req: Request) {
  if (req.method !== "GET" || process.env.BPROJECT_MANUAL_ONLY !== "1") return false;
  const path = req.path;
  return /^\/api\/cli-auth\/me\/?$/i.test(path)
    || /^\/api\/health\/?$/i.test(path)
    || /^\/api\/companies\/[^/]+\/issues\/summaries\/?$/i.test(path)
    || (/^\/api\/companies\/?$/i.test(path) && req.query.scope === "accessible")
    || (/^\/api\/issues\/[^/]+\/?$/i.test(path) && req.query.view === "core");
}

// Guard failures can also come from native issue routes. Transaction conflicts
// and unique races are only mapped for the private command endpoints.
function isCoordinationConflict(error: unknown, privateRoute: boolean) {
  for (let depth = 0; error && typeof error === "object" && depth < 6; depth++) {
    const pg = error as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
    if (pg.code === "23514" && (pg.constraint_name ?? pg.constraint) === "coordination_issue_guard") return true;
    if (privateRoute && ["23505", "40001", "40P01", "55P03"].includes(pg.code ?? "")) return true;
    error = pg.cause;
  }
  return false;
}

/**
 * The tool gateway rejects requests with its own error type. A route that lets
 * one reach this handler (such as approving a tool review from a task card)
 * would otherwise turn an expected rejection, for example a 409 asking for a
 * new review, into a 500 crash report. Gateway server failures stay on the
 * crash path so their provider text is not exposed.
 */
function clientToolGatewayErrorAsHttpError(err: unknown): unknown {
  if (!(err instanceof ToolGatewayHttpError) || err.status < 400 || err.status >= 500) return err;
  const mapped = new HttpError(err.status, err.message, { ...err.details, code: err.reasonCode });
  mapped.stack = err.stack;
  return mapped;
}

// The JSON parser can fail before the logger and the actor middleware. Never
// attach its body, a validation issue or a database error to a crash report.
function manualAuthFailure(thrown: unknown, req: Request, res: Response) {
  if (res.destroyed) return;
  if (res.headersSent) { res.end(); return; }
  res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  const status = (thrown as { status?: unknown } | null)?.status;
  if (status === 400 || status === 413 || status === 415) {
    res.status(status).json({ error: "请求格式或大小不符合要求" });
    return;
  }
  if (readZodIssues(thrown)) {
    res.status(400).json({ error: "Validation error" });
    return;
  }
  if (status === 401 || status === 403) {
    res.status(status).json({ error: status === 401 ? "Board authentication required" : "Forbidden" });
    return;
  }
  if (status === 503) {
    // Actor resolution failed before a write, or the write itself may have
    // committed. Only the former can safely advise retrying.
    const uncertainWrite = req.method.toUpperCase() === "PATCH" && req.actor?.source === "session";
    const message = uncertainWrite
      ? "暂时无法确认资料是否已更新，请稍后刷新会话并核对个人资料"
      : "暂时无法核对会话，请稍后重试";
    res.status(503).json({ error: message });
    return;
  }
  res.status(500).json({ error: "Internal server error" });
}

// A provider, accounting or device error may carry private details even in a 4xx.
function privateCommandRejection(status: number) {
  if (status === 409) return "操作编号或执行状态冲突，请核对原操作";
  if (status === 412) return "身份、权限或内容已变化，请刷新后核对";
  if (status === 422) return "请核对操作、编号、版本和授权内容";
  return "请求未能处理，请刷新后核对";
}

// Both continuity POSTs are reads. Never imply a pending command receipt,
// echo provider or parser diagnostics, or send failed exports to crash sinks.
function continuityFailure(thrown: unknown, res: Response) {
  if (res.destroyed) return;
  if (res.headersSent) { res.end(); return; }
  res.set({ "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" });
  const status = (thrown as { status?: unknown } | null)?.status;
  if (thrown instanceof HttpError && status === 413 &&
      (thrown.details as { code?: unknown } | null)?.code === "CONTINUITY_VOLUME_LIMIT") {
    res.status(413).json({ code: "CONTINUITY_VOLUME_LIMIT", error: "本卷超限，请减少选择并分卷导出" });
    return;
  }
  if (status === 400 || status === 413 || status === 415) {
    res.status(status).json({ error: "请求格式或大小不符合要求" });
    return;
  }
  if (thrown instanceof HttpError) {
    if (status === 401) { res.status(401).json({ error: "请先登录" }); return; }
    if (status === 403 || status === 404) { res.status(status).json({ error: "事项不存在或无权访问" }); return; }
    if (status === 409 || status === 412) { res.status(status).json({ error: "身份、权限或内容已变化，请刷新后核对" }); return; }
    if (status === 422) { res.status(422).json({ error: "请核对所选类型、条目和版本" }); return; }
    if (status === 429) { res.status(429).json({ error: "读取过于频繁，请稍后重试" }); return; }
  }
  if (postgresErrorCode(thrown) === "42501") {
    res.status(404).json({ error: "事项不存在或无权访问" });
    return;
  }
  res.status(503).json({ error: "服务或资料来源暂不可用，请稍后重试" });
}

export function errorHandler(
  thrown: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  const url = req.originalUrl ?? req.url;
  if (privateManualAuthRoute(req.method, url)
      && (!req.actor || req.actor.type === "none" || req.actor.source === "session")) {
    return manualAuthFailure(thrown, req, res);
  }
  const family = privateCompanyRoute(url);
  if (family === "continuity") return continuityFailure(thrown, res);
  const privateManual = family === "devices" || family === "assistant-handoffs" || family === "knowledge";
  // Covers native issue routes and alternate status mutation paths too.
  if (!privateManual && isQuoteIssueGuard(thrown)) {
    res.status(409).json({ error: "关联询价尚未验收，无法结束工单" });
    return;
  }
  if (!privateManual && isExecutionSeatLimit(thrown)) {
    if (!family) {
      // Without a context the native 4xx logger falls back to the request
      // body and params. Supply only a fixed marker, with no driver error.
      const context: ErrorContext = {
        error: { message: "Conflict" },
        method: req.method,
        url: "[REDACTED]",
      };
      Object.assign(res, { __errorContext: context });
    }
    if (res.headersSent) { res.end(); return; }
    if (family) res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    res.status(409).json({ error: "当前订阅或名额不允许此操作，请联系企业所有者核对" });
    return;
  }
  // Manual workbenches share P3's fixed errors and pending-receipt policy.
  // Never attach their parser, key or driver errors to logs or crash telemetry.
  const privateCommand = family === "execution" || privateManual;
  if (family === "coordination" || family === "industry" || privateCommand) {
    if (res.headersSent) { res.end(); return; }
    const cache = privateManual ? "private, no-store, no-transform" : "private, no-store";
    res.set({ "Cache-Control": cache, "X-Content-Type-Options": "nosniff" });
    const status = (thrown as { status?: number } | null)?.status;
    if (status === 400 || status === 413 || status === 415) {
      res.status(status).json({ error: "请求格式或大小不符合要求" });
      return;
    }
    if (family === "knowledge" && thrown instanceof HttpError && thrown.status === 409 &&
        (thrown.details as { code?: unknown } | null)?.code === "knowledge_rule_limit") {
      res.status(thrown.status).json({
        code: "knowledge_rule_limit", error: "规则数量或复杂度超限，无法完成核对，请联系企业所有者处理",
      });
      return;
    }
    if (thrown instanceof HttpError && thrown.status >= 400 && thrown.status < 500) {
      // Only domain rejections carry user-facing text. Never reflect auth
      // details, raw parser diagnostics, validation paths, or database errors.
      const message = thrown.status === 401 ? "请先登录"
        : thrown.status === 403 || thrown.status === 404 ? "事项不存在或无权访问"
        : privateCommand ? privateCommandRejection(thrown.status)
        : [409, 412, 422].includes(thrown.status) ? thrown.message : "请求未能处理，请刷新后重试";
      res.status(thrown.status).json({ error: message });
      return;
    }
    // A read-only preview never creates a receipt.
    const mayHaveReceipt = family !== "knowledge" || /\/(?:commands|receipt)\/?$/i.test(url);
    const failure = privateCommand && req.method === "POST" && mayHaveReceipt
      ? "未能确认操作结果，请用原请求核对回执" : "服务暂不可用，请稍后重试";
    // A native accounting 503 can carry a retryable SQLSTATE. A 409 here
    // would make the client discard the key for an already committed write.
    // The handoff service maps known conflicts itself. A raw driver failure
    // here could be a failed read after commit, so keep the original key.
    if (family === "assistant-handoffs" || (privateCommand && status === 503)) {
      res.status(503).json({ error: failure });
      return;
    }
    if (privateCommand && postgresErrorCode(thrown) === "42501") {
      res.status(404).json({ error: "事项不存在或无权访问" });
      return;
    }
    // Only the knowledge service can classify a business conflict. A raw
    // failure must not look like a rejection or an empty rule graph.
    if (family === "knowledge") {
      res.status(503).json({ error: failure });
      return;
    }
    if (isCoordinationConflict(thrown, true)) {
      res.status(409).json({ error: "当前状态不允许此操作，请刷新核对后重试" });
      return;
    }
    res.status(family === "devices" || status === 503 ? 503 : 500).json({ error: failure });
    return;
  }
  if (isCoordinationConflict(thrown, false)) {
    res.status(409).json({ error: "工单有关联的协作约束，请先核对授权" });
    return;
  }
  if (family === "quotes") {
    // Neither malformed JSON nor a driver error (including its bound SQL
    // parameters) may reach HTTP error context, crash reports, or telemetry.
    if (res.headersSent) { res.end(); return; }
    if (thrown instanceof HttpError && thrown.status < 500) {
      res.status(thrown.status).json({ error: thrown.message });
      return;
    }
    const status = (thrown as { status?: number } | null)?.status;
    if (status === 400 || status === 413 || status === 415) {
      res.status(status).json({ error: "询价请求格式或大小不符合要求" });
      return;
    }
    const unavailable = status === 503 || isTransientQuoteDbFailure(thrown);
    res.status(unavailable ? 503 : 500).json({ error: "询价服务暂不可用" });
    return;
  }
  const err = clientToolGatewayErrorAsHttpError(thrown);
  if (err instanceof AgentLifecycleConflict) { res.status(409).json({ error: err.message }); return; }
  // A server error may wrap the same driver failure. Leave explicit client
  // rejections on their native path even when they retain a database cause.
  const preflightOutage = !(err instanceof HttpError && err.status < 500)
    && isManualQuotePreflight(req) && isTransientQuoteDbFailure(err);
  if (err instanceof HttpError && !preflightOutage) {
    const details =
      err.details &&
      typeof err.details === "object" &&
      !Array.isArray(err.details)
        ? (err.details as Record<string, unknown>)
        : null;
    const redactedSkillPolicyDenial = isRedactedSkillPolicyDenial(details);
    const workspaceRepairPreconditionFailure =
      details?.code === "workspace_repair_precondition_failed";
    // Its code and remediation are already top-level; repeating them only lengthens agent context.
    const boardAccessDenial = details?.code === "board_access_required";
    const structuredConnectionError = new Set([
      "user_authorization_required",
      "organization_authorization_required",
      "grant_audience_denied",
      "grant_revoked",
      "needs_reauthorization",
      "installation_required",
      "connection_not_installed",
      "subject_not_permitted",
      "standing_delegation_required",
      "grant_owner_membership_inactive",
    ]).has(typeof details?.code === "string" ? details.code : "");
    const responseDetailsValue = sanitizeSecretSensitiveResponse(
      req,
      err.details,
    );
    const responseDetails =
      responseDetailsValue &&
      typeof responseDetailsValue === "object" &&
      !Array.isArray(responseDetailsValue)
        ? (responseDetailsValue as Record<string, unknown>)
        : null;
    recordResponsibleUserDenialFromHttpError(req, details);
    if (err.status >= 500) {
      const reportableError = sanitizeSecretSensitiveError(req, err);
      attachErrorContext(
        req,
        res,
        isSecretSensitiveHttpRequest(req.method, url)
          ? { message: reportableError.message, name: reportableError.name }
          : {
              message: err.message,
              stack: err.stack,
              name: err.name,
              details: err.details,
            },
        reportableError,
      );
      // An unreachable public provider catalog still answers 503 with its
      // retry guidance, but it is the provider's outage, not a server fault.
      reportCrash(
        reportableError,
        req,
        !isExpectedMcpConnectionFailure(err)
          && !isOpenRouterCatalogUnavailable(err)
          && !isExpectedOAuthProviderFailure(err),
      );
    }
    const secretSensitiveServerError =
      err.status >= 500 &&
      isSecretSensitiveHttpRequest(req.method, url);
    res.status(err.status).json(
      secretSensitiveServerError
        ? { error: "Internal server error" }
        : {
            error: sanitizeSecretSensitiveResponse(req, err.message),
            ...(typeof responseDetails?.code === "string"
              ? { code: responseDetails.code }
              : {}),
            ...(redactedSkillPolicyDenial &&
            typeof responseDetails?.reason === "string"
              ? { reason: responseDetails.reason }
              : {}),
            ...(workspaceRepairPreconditionFailure &&
            typeof responseDetails?.reason === "string"
              ? { reason: responseDetails.reason }
              : {}),
            ...(workspaceRepairPreconditionFailure &&
            typeof responseDetails?.repairPhase === "string"
              ? { repairPhase: responseDetails.repairPhase }
              : {}),
            ...(typeof responseDetails?.remediation === "string" ||
            (structuredConnectionError &&
              responseDetails?.remediation &&
              typeof responseDetails.remediation === "object")
              ? { remediation: responseDetails.remediation }
              : {}),
            ...(structuredConnectionError && responseDetails?.connection
              ? { connection: responseDetails.connection }
              : {}),
            ...(structuredConnectionError && responseDetails?.subject
              ? { subject: responseDetails.subject }
              : {}),
            ...(structuredConnectionError &&
            typeof responseDetails?.grantId === "string"
              ? { grantId: responseDetails.grantId }
              : {}),
            ...(!redactedSkillPolicyDenial &&
            !workspaceRepairPreconditionFailure &&
            !boardAccessDenial &&
            responseDetailsValue
              ? { details: responseDetailsValue }
              : {}),
          },
    );
    return;
  }

  const zodIssues = readZodIssues(err);
  if (zodIssues) {
    res.status(400).json({
      error: "Validation error",
      details: sanitizeSecretSensitiveResponse(req, zodIssues),
    });
    return;
  }

  // Only body-parser's malformed-JSON errors are client input failures.
  // Parser messages can quote request bytes; return a constant response and
  // keep the raw error out of crash reporting and HTTP error context.
  if (
    err instanceof SyntaxError &&
    "status" in err && err.status === 400 &&
    "type" in err && err.type === "entity.parse.failed"
  ) {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }

  const rootError = err instanceof Error ? err : new Error(String(err));

  // The client tore down the connection mid-request (closed tab, dropped
  // mobile network, cancelled upload): Node surfaces it as `Error: aborted`
  // with ECONNRESET. There is no server fault to report and nobody left to
  // answer, so skip the error sinks and just close out the response.
  const errorCode = (rootError as NodeJS.ErrnoException).code;
  const isAbortedBodyRead =
    errorCode === "ECONNABORTED" &&
    "type" in rootError && rootError.type === "request.aborted" &&
    "status" in rootError && rootError.status === 400;
  if (
    (isAbortedBodyRead || (rootError.message === "aborted" && errorCode === "ECONNRESET")) &&
    !isStorageUnavailableError(rootError)
  ) {
    if (!res.headersSent) res.status(499);
    res.end();
    return;
  }

  // multer (multipart uploads) rejects with a plain `Error: Request aborted` or
  // `Error: Request closed` when the client drops the connection before the
  // body ends. Treat it as a disconnect only when the request stream really
  // stopped early, so the same text from a connected request is still reported.
  if (isMultipartClientDisconnect(rootError, req)) {
    if (!res.headersSent) res.status(499);
    res.end();
    return;
  }

  // A route that cancels its work when the response closes (for example a
  // storage read) rejects with AbortError after the client has gone. That
  // rejection is the cancellation, not a server fault. An AbortError while
  // the client is still connected is still reported.
  if (rootError.name === "AbortError" && res.destroyed && !res.writableFinished) {
    if (!res.headersSent) res.status(499);
    res.end();
    return;
  }

  // Shutdown drains the HTTP listener before it ends the pool, but a handler
  // whose client already disconnected (or whose socket the drain timeout
  // closed) keeps running. Its next query then fails with CONNECTION_ENDED
  // against the pool this process deliberately ended. That is shutdown, not a
  // server fault, so skip the error sinks. Any other error during shutdown is
  // still reported.
  if (isDatabaseClosing(req) && isEndedDbPoolError(rootError)) {
    if (!res.headersSent) {
      res.status(503).json({ error: "Server is shutting down" });
    } else {
      res.end();
    }
    return;
  }

  // Native validation, disconnect and shutdown handling above take priority.
  // Never attach a failed query or its parameters to logs or crash reports.
  if (preflightOutage) {
    if (res.destroyed) return;
    if (res.headersSent) { res.end(); return; }
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    const { status, statusCode } = err as { status?: number; statusCode?: number };
    const rejection = [status, statusCode].find(code =>
      code != null && Number.isInteger(code) && code >= 400 && code < 500);
    res.status(rejection ?? 503).json({ error: rejection ? "请求未能处理" : "暂时无法核对访问权限，请稍后重试" });
    return;
  }

  if (isObjectJournalBusyError(rootError)) {
    if (!res.headersSent) {
      res.set("Retry-After", "2");
      res.status(503).json({ error: rootError.message, code: rootError.code });
    } else {
      res.end();
    }
    return;
  }

  // A sandbox provider outage during a sandbox creation that this request
  // started is not a server fault. The answer is fixed text: provider text and
  // provisional sandbox names stay out, and cleanup stays with its own record.
  const providerRefusal = readTransientSandboxCreationRefusal(rootError);
  if (providerRefusal) {
    if (!res.headersSent) {
      res.set("Retry-After", "30");
      res.status(503).json({ error: providerRefusal.message, code: ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE });
    } else {
      res.end();
    }
    return;
  }

  if (isStorageUnavailableError(rootError) && !isStorageCredentialRejection(rootError)) {
    logger.warn({ method: req.method, route: req.route?.path, storageFailure: recordedStorageFailureDiagnostics(rootError) },
      "File storage was unavailable for a request");
    if (!res.headersSent) {
      res.set("Retry-After", "30");
      res.status(503).json({ error: STORAGE_TEMPORARILY_UNAVAILABLE_MESSAGE, code: STORAGE_UNAVAILABLE_CODE });
    } else {
      res.end();
    }
    return;
  }

  const reportableError = sanitizeSecretSensitiveError(req, rootError);
  attachErrorContext(
    req,
    res,
    isSecretSensitiveHttpRequest(req.method, url)
      ? { message: reportableError.message, name: reportableError.name }
      : err instanceof Error
        ? { message: err.message, stack: err.stack, name: err.name }
        : {
            message: String(err),
            raw: err,
            stack: rootError.stack,
            name: rootError.name,
          },
    reportableError,
  );

  reportCrash(reportableError, req);

  res.status(500).json({
    error: "Internal server error",
    ...(shouldExposeTrustedCloudTenantImportError(req)
      ? { message: rootError.message }
      : {}),
  });
}

const MULTIPART_CLIENT_DISCONNECT_MESSAGES = new Set(["Request aborted", "Request closed"]);

function isMultipartClientDisconnect(error: Error, req: Request) {
  return (
    error.name === "Error" &&
    MULTIPART_CLIENT_DISCONNECT_MESSAGES.has(error.message) &&
    (error as NodeJS.ErrnoException).code === undefined &&
    req.readableAborted === true
  );
}

function shouldExposeTrustedCloudTenantImportError(req: Request) {
  return (
    req.actor?.source === "cloud_tenant" &&
    req.method === "POST" &&
    (req.originalUrl ?? req.url).split("?")[0] === COMPANY_IMPORT_API_PATH
  );
}
