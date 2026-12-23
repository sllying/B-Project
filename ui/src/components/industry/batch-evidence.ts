import type { QuoteEvidence } from "@paperclipai/shared";

// Match the server's comparableEvidence. Keep the original text for display and commands.
function comparablePart(value: string) {
  return value.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase().replace(/^0+(?=\d+$)/, "");
}

export function industryEvidenceKey(ref: QuoteEvidence): string {
  return JSON.stringify([comparablePart(ref.source), comparablePart(ref.version)]);
}
