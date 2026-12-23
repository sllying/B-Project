import {
  assistantPackageSchema, parseAssistantArtifact, type AssistantPackage,
} from "@paperclipai/shared/validators/assistant-artifact";
import { planDigest } from "../coordination/plan-rules.js";

// The service checks present authority, deadline, receipt and one-use status.
// Echoed package fields are correlation only. Hash the entire strict candidate,
// including the declared evidence, independently of any external assertion.
export function verifyAssistantArtifact(raw: string, pack: AssistantPackage) {
  const parsed = assistantPackageSchema.safeParse(pack);
  if (!parsed.success) return null;
  const { packageDigest, ...contents } = parsed.data;
  if (packageDigest !== planDigest(contents)) return null;
  const artifact = parseAssistantArtifact(raw);
  if (!artifact || artifact.version !== contents.version || artifact.delegationId !== contents.delegationId ||
      artifact.packageDigest !== packageDigest || artifact.fileName !== contents.fileName) return null;
  return { artifact, artifactDigest: planDigest(artifact) };
}
