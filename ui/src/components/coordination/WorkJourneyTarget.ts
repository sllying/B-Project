import type { CoordinationCardDetail } from "@paperclipai/shared";
import type { recoveryFor } from "./assistance-rules";
import type { JourneyAction } from "./WorkJourneyModel";

type Card = Pick<CoordinationCardDetail, "issueId" | "id" | "version">;
export type JourneyTarget = { action: JourneyAction; key: string };

export function journeyTarget(
  card: Card, action: JourneyAction, row: Pick<Card, "id" | "version"> = card, variant?: string,
): JourneyTarget {
  return { action, key: JSON.stringify([card.issueId, card.id, card.version, action, row.id, row.version, variant]) };
}

export function recoveryTarget(card: Card, recovery: NonNullable<ReturnType<typeof recoveryFor>>) {
  return journeyTarget(card, "resume", card, JSON.stringify(recovery));
}

// Keep identifiers and digests out of HTML. The live control registers its
// own identity on mount, including when a draft replaces a button.
const controls = new WeakMap<HTMLElement, string>();

export function journeyAnchor(target?: JourneyTarget) {
  if (!target) return {};
  return {
    "data-journey-action": target.action,
    ref(node: HTMLElement | null) {
      if (!node) return;
      controls.set(node, target.key);
      return () => { controls.delete(node); };
    },
  };
}

function journeyControl(panel: HTMLElement, target: JourneyTarget) {
  const matches = [...panel.querySelectorAll<HTMLElement>(`[data-journey-action="${target.action}"]`)]
    .filter(node => controls.get(node) === target.key && node.closest("[data-work-panel]") === panel);
  return matches.length === 1 ? matches[0] : null;
}

// Before the first visit there is no draft to displace the completion button.
// Afterwards the composer may change locally without rendering WorkJourney.
export function watchCompletion(root: HTMLElement | null, key: string, update: (missing: boolean) => void) {
  const panel = root?.querySelector<HTMLElement>(':scope > [data-work-panel="plans"]');
  const plan = panel?.querySelector("[data-work-plan]");
  if (!panel || !plan) {
    update(false);
    return;
  }
  const check = () => update(!journeyControl(panel, { action: "complete", key }));
  check();
  const observer = new MutationObserver(check);
  observer.observe(plan, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-journey-action"] });
  return () => observer.disconnect();
}

export function focusJourneyTarget(root: HTMLElement | null, tab: string, target: JourneyTarget) {
  const active = root?.querySelectorAll<HTMLElement>(':scope > [data-work-panel][data-state="active"]');
  if (active?.length !== 1 || active[0].dataset.workPanel !== tab) return false;
  const node = journeyControl(active[0], target);
  if (!node || node.closest('[hidden], [inert], [aria-hidden=true], [aria-disabled=true], :disabled, details:not([open])')) return false;
  if (node.tabIndex < 0) node.tabIndex = -1;
  node.focus({ preventScroll: true });
  if (node.ownerDocument.activeElement !== node) return false;
  node.scrollIntoView?.({ block: "center" });
  return true;
}
