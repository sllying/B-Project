import { Router } from "express";
import { and, eq, exists, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authSessions, authUsers } from "@paperclipai/db";
import {
  authSessionSchema,
  currentUserProfileSchema,
  updateCurrentUserProfileSchema,
} from "@paperclipai/shared";
import { HttpError, unauthorized } from "../errors.js";
import { boardMutationGuard } from "../middleware/board-mutation-guard.js";
import { resolveSentryDsns } from "../sentry-dsn.js";
import { resolveBrowserTracingConfig, warnOnce } from "../browser-tracing-config.js";
import { logger } from "../middleware/logger.js";
import { isManualOnly } from "../services/agent-invokability.js";
import { manualSessionProjection } from "../services/session-projection.js";
import { loadBoardBootstrap } from "../services/board-bootstrap.js";
import { resolveBrowserAnalyticsConfig } from "../services/cloud-posthog-browser.js";
import {
  setResolvedCloudTrialInferenceEnabled,
  setResolvedOnboardingVariant,
} from "../services/cloud-posthog-cohort.js";
import { getDefaultCloudTrialInferenceController } from "../services/cloud-trial-inference.js";

function profileIdentity(actor: Express.Request["actor"]) {
  if (actor.type !== "board" || !actor.userId) throw unauthorized("Board authentication required");
  if (actor.source !== "session" || !isManualOnly()) return { userId: actor.userId };
  if (!actor.sessionId?.trim()) throw unauthorized("Board authentication required");
  return { userId: actor.userId, sessionId: actor.sessionId };
}

const profileFields = {
  id: authUsers.id,
  email: authUsers.email,
  name: authUsers.name,
  image: authUsers.image,
};

function profileFilter(db: Db, userId: string, sessionId: string | undefined, access: "read" | "write") {
  const user = eq(authUsers.id, userId);
  if (!sessionId) return user;

  // The login may have ended while membership reads were pending. On writes,
  // hold that session through the update or fail closed if revocation is in flight.
  const login = db.select({ id: authSessions.id }).from(authSessions).where(and(
    eq(authSessions.id, sessionId),
    eq(authSessions.userId, userId),
    sql`${authSessions.expiresAt} > clock_timestamp()`,
  ));
  return and(user, exists(access === "write" ? login.for("share", { noWait: true }) : login));
}

async function loadCurrentUserProfile(db: Db, userId: string, sessionId?: string) {
  let user;
  try {
    [user] = await db
      .select(profileFields)
      .from(authUsers)
      .where(profileFilter(db, userId, sessionId, "read"));
  } catch (err) {
    if (!sessionId) throw err;
    throw new HttpError(503, "暂时无法核对会话，请稍后重试");
  }

  if (!user) {
    throw unauthorized(sessionId ? "Board authentication required" : "Signed-in user not found");
  }

  return currentUserProfileSchema.parse({
    id: user.id,
    email: user.email ?? null,
    name: user.name ?? null,
    image: user.image ?? null,
  });
}

const warnBrowserTracing = warnOnce((message) => logger.warn(message));

export function authRoutes(db: Db) {
  const router = Router();

  router.get("/get-session", async (req, res) => {
    const { userId, sessionId } = profileIdentity(req.actor);
    const bootstrap = (req.actor.source === "session" || req.actor.source === "cloud_tenant")
      && Array.isArray(req.actor.companyIds)
      ? loadBoardBootstrap(db, { userId, companyIds: req.actor.companyIds }).catch((err) => {
        logger.warn(sessionId ? {} : { err }, "failed to load optional board bootstrap");
        return undefined;
      })
      : Promise.resolve(undefined);
    const [user, boardBootstrap, onboardingConfig] = await Promise.all([
      loadCurrentUserProfile(db, userId, sessionId),
      bootstrap,
      getDefaultCloudTrialInferenceController()
        .resolveOnboardingConfig(db)
        .catch(() => null),
    ]);
    const cloudTrialInferenceEnabled =
      onboardingConfig !== null ? onboardingConfig.trialInferenceEnabled : undefined;
    const onboardingVariant = onboardingConfig?.onboardingVariant;
    if (typeof cloudTrialInferenceEnabled === "boolean") {
      setResolvedCloudTrialInferenceEnabled(cloudTrialInferenceEnabled);
    }
    if (onboardingVariant) {
      setResolvedOnboardingVariant(onboardingVariant);
    }
    res.setHeader("Cache-Control", "private, no-store");
    const session = authSessionSchema.parse({
      session: {
        id: sessionId ? manualSessionProjection(userId, sessionId) : `paperclip:${req.actor.source ?? "none"}:${userId}`,
        userId,
      },
      user,
      // The browser reads this value to open its own Sentry gate — see
      // `ui/src/lib/sentry.ts`. `req.actor.type` already gates this whole
      // handler, so no second authorization check runs here. This field
      // carries the front-end DSN only; it never carries the backend DSN.
      sentryDsn: resolveSentryDsns().frontend,
      // Match the server SDK's runtime environment, including in reused images.
      sentryEnvironment: process.env.SENTRY_ENVIRONMENT || null,
      // Hosted Paperclip Cloud only; null everywhere else. The ingest key is
      // ingest-only by construction — see `server/src/browser-tracing-config.ts`.
      browserTracing: resolveBrowserTracingConfig(process.env, warnBrowserTracing),
      // Hosted Paperclip Cloud with PAPERCLIP_POSTHOG_BROWSER_ENABLED=1 only;
      // null everywhere else. See `server/src/services/cloud-posthog-browser.ts`.
      browserAnalytics: resolveBrowserAnalyticsConfig(process.env, req.headers, {
        ...(typeof cloudTrialInferenceEnabled === "boolean" ? { cloudTrialInferenceEnabled } : {}),
        ...(onboardingVariant ? { onboardingVariant } : {}),
      }),
      ...(onboardingVariant ? { onboardingVariant } : {}),
    });
    res.json({ ...session, ...(boardBootstrap ? { boardBootstrap } : {}) });
  });

  router.get("/profile", async (req, res) => {
    const { userId, sessionId } = profileIdentity(req.actor);
    res.json(await loadCurrentUserProfile(db, userId, sessionId));
  });

  // /api/auth is mounted before the API-wide mutation guard. Keep ordinary
  // validation order, but admit manual browser writes before parsing fields.
  const guardOrigin = boardMutationGuard();
  router.patch("/profile", (req, res, next) => {
    if (isManualOnly() && (req.actor.type === "none" || req.actor.source === "session")) {
      profileIdentity(req.actor);
      return guardOrigin(req, res, next);
    }
    next();
  }, async (req, res) => {
    const patch = updateCurrentUserProfileSchema.parse(req.body);
    req.body = undefined;
    const { userId, sessionId } = profileIdentity(req.actor);
    let updated;
    try {
      [updated] = await db
        .update(authUsers)
        .set({
          name: patch.name,
          ...(patch.image !== undefined ? { image: patch.image } : {}),
          updatedAt: new Date(),
        })
        .where(profileFilter(db, userId, sessionId, "write"))
        .returning(profileFields);
    } catch (err) {
      if (!sessionId) throw err;
      // The update may have committed before the connection failed.
      throw new HttpError(503, "暂时无法确认资料是否已更新，请稍后刷新会话并核对个人资料");
    }

    if (!updated) {
      throw unauthorized(sessionId ? "Board authentication required" : "Signed-in user not found");
    }

    res.json(currentUserProfileSchema.parse({
      id: updated.id,
      email: updated.email ?? null,
      name: updated.name ?? null,
      image: updated.image ?? null,
    }));
  });

  return router;
}
