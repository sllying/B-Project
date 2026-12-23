import { coordinationCardSchema, type CoordinationCard } from "@paperclipai/shared";
import { DOUBLES_HOME_PATH } from "@/lib/company-home";

export type TaskBriefEntry = Pick<CoordinationCard, "issueId" | "version">;

function entry(issueId: string | null, version: number): TaskBriefEntry | null {
  const id = coordinationCardSchema.shape.issueId.safeParse(issueId);
  return id.success && coordinationCardSchema.shape.version.safeParse(version).success
    ? { issueId: id.data, version } : null;
}

export function taskBriefPath(card: TaskBriefEntry) {
  const value = entry(card.issueId, card.version);
  if (!value) return null;
  const search = new URLSearchParams({ issueId: value.issueId, cardVersion: String(value.version) });
  return `${DOUBLES_HOME_PATH}?${search}`;
}

// A location is a hint, never a target for a detail read. Require exactly
// the two fields emitted by the card, including a canonical decimal version.
export function taskBriefEntry(search: string) {
  const params = new URLSearchParams(search);
  const version = params.get("cardVersion");
  if (params.size !== 2 || !version || !/^[1-9]\d*$/.test(version)) return null;
  return entry(params.get("issueId"), Number(version));
}
