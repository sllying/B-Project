import {
  ASSISTANT_ARTIFACT_MAX_BYTES, canonicalJson, parseAssistantArtifact,
  type AssistantArtifact, type AssistantHandoffItem, type AssistantPackage,
} from "@paperclipai/shared";

const encoder = new TextEncoder();

async function sha256(bytes: BufferSource) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function canonicalDigest(value: unknown) {
  return sha256(encoder.encode(canonicalJson(value)));
}

export interface Preview {
  artifact: AssistantArtifact;
  digest: string;
}

async function readCandidate(file: File, item: AssistantHandoffItem) {
  if (!item.mine || Date.parse(item.expiresAt) <= Date.now()
    || !/\.json$/i.test(file.name) || !file.size || file.size > ASSISTANT_ARTIFACT_MAX_BYTES) return null;
  try {
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== file.size || bytes.byteLength > ASSISTANT_ARTIFACT_MAX_BYTES) return null;
    // Keep a BOM in the text so the same strict parser rejects it on both ends.
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const artifact = parseAssistantArtifact(raw);
    if (!artifact || artifact.delegationId !== item.delegationId || artifact.packageDigest !== item.packageDigest) return null;
    const [digest, fileDigest] = await Promise.all([canonicalDigest(artifact), sha256(bytes)]);
    return Date.parse(item.expiresAt) > Date.now() ? { raw, bytes: bytes.byteLength, fileDigest, artifact, digest } : null;
  } catch {
    return null;
  }
}

export async function inspectCandidate(file: File, item: AssistantHandoffItem) {
  return item.status === "pending" ? readCandidate(file, item) : null;
}

// Only the exact original UTF-8 file can reconstruct a private lookup
// after a login check failed or a newer candidate replaced this one.
export async function originalImport(file: File, item: AssistantHandoffItem, fileDigest: string) {
  if (item.status !== "pending" && item.status !== "imported" && item.status !== "confirmed") return null;
  const original = await readCandidate(file, item);
  return original && original.fileDigest === fileDigest ? original.raw : null;
}

export async function inspectStored(item: AssistantHandoffItem): Promise<Preview | null> {
  if (!item.mine || (item.status !== "imported" && item.status !== "confirmed") || !item.artifact
    || !item.artifactDigest || Date.parse(item.expiresAt) <= Date.now()) return null;
  const artifact = parseAssistantArtifact(JSON.stringify(item.artifact));
  if (!artifact || artifact.delegationId !== item.delegationId || artifact.packageDigest !== item.packageDigest) return null;
  const digest = await canonicalDigest(artifact);
  return digest === item.artifactDigest && Date.parse(item.expiresAt) > Date.now() ? { artifact, digest } : null;
}

// Called only by the explicit download button after the original receipt
// has just been re-authorized. The board and request never enter this Blob.
export function savePackage(pack: AssistantPackage) {
  const bytes = encoder.encode(JSON.stringify(pack, null, 2));
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/json;charset=utf-8" }));
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "assistant-" + pack.delegationId + ".json";
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
