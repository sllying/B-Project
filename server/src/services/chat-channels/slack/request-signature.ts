import { createHmac, timingSafeEqual } from "node:crypto";

// Slash commands use the captured bytes directly. Keep the existing string
// contract for the Slack SDK callback and registration checks.
export function slackRequestSignatureIsValid(
  request: Pick<Request, "headers">,
  body: string | Buffer,
  signingSecret: string,
): boolean {
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (!timestamp || !signature) return false;
  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds) || Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) > 300)
    return false;
  const digest = createHmac("sha256", signingSecret).update(`v0:${timestamp}:`).update(body).digest("hex");
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(`v0=${digest}`));
  } catch {
    return false;
  }
}
