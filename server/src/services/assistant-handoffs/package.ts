import {
  assistantPackageContents, type AssistantPackage, type AssistantSelection,
} from "@paperclipai/shared/validators/assistant-artifact";
import { planDigest } from "../coordination/plan-rules.js";

// Caller supplies a fresh, unrelated UUID and the DB-clock deadline already
// capped by the current session, delegation and card. No Issue text or actor
// identifiers enter the hash. Reconstruct from the original grant on replay.
export function buildAssistantPackage(
  input: AssistantSelection & Pick<AssistantPackage, "delegationId" | "expiresAt">,
): AssistantPackage {
  const contents = assistantPackageContents(input);
  return { ...contents, packageDigest: planDigest(contents) };
}
