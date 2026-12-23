// @vitest-environment jsdom

import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  CoordinationBoard, CoordinationCardDetail, CoordinationItem, CoordinationProposal, CoordinationRequest,
} from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { readOnlyBoard, readOnlyDetail } from "@/components/continuity/access";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { DialogProvider } from "@/context/DialogContext";
import { useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { Assistance } from "./Assistance";
import type { BoardTab } from "./BoardOverview";
import { Plans } from "./Plans";
import { planIndex, proposalReview } from "./plan-model";
import { PrivateFacts } from "./PrivateFacts";
import { WorkJourney, WorkJourneyPanel } from "./WorkJourney";
import { workJourney } from "./WorkJourneyModel";

vi.mock("@/lib/router", () => ({ Link: "a" }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: vi.fn() }));

const issueId = "02b72c58-8273-4f91-bb03-00bf81e86700";
const createdAt = "2026-01-01T04:00:00Z";
const deadline = "2099-01-01T04:00:00Z";
const evidence = { source: "凭据正文", version: "v1" };
const delivery = { result: "成果正文", evidence: [evidence], spentCents: 0 };
const spec = {
  executorUserId: "lin", reviewerUserId: "wu", ownerUserId: "gu", audienceUserIds: ["lin", "wu", "gu"],
  agentId: null, bindingId: null, backupBindingId: null, budgetCents: 100, output: "成果说明", acceptance: "验收全文",
  inputs: [{ lineId: "row", version: 1, evidence }], nextCheckinAt: deadline, finalDeadlineAt: deadline,
};
const active: CoordinationCardDetail = {
  id: "card", issueId, version: 3, goalId: "goal", status: "active", spec, createdAt, accessExpiresAt: null,
  executorUserId: "lin", reviewerUserId: "wu", ownerUserId: "gu", nextCheckinAt: deadline, finalDeadlineAt: deadline,
  claimedAt: createdAt, lastProgressAt: null, managementOnly: false, actions: ["submit", "ask"],
  hasPendingConflict: false, spentBaselineCents: 0, delivery: null, decision: null, firstDecision: null,
  wait: null, pausedFrom: null, takeover: null, blockers: [], history: [], requests: [], facts: [], proposals: [], followUps: [],
};
const help: CoordinationRequest = {
  id: "request", issueId, version: 1, cardVersion: 3, kind: "help", status: "pending", createdAt, actions: ["answer"],
  requesterUserId: "lin", responderUserId: "wu", lineId: "row", lineVersion: 1, question: "求助正文",
  hasPendingConflict: false, canCancel: false, evidence: null, answer: null, answeredAt: null, verifiedAt: null, resumedAt: null,
};
const decision = { decision: "accept" as const, reviewerUserId: "wu", reason: "意见全文", decidedAt: createdAt };

function item(kind: CoordinationItem["kind"], targetId = active.id): CoordinationItem {
  return { kind, targetId, issueId, dueAt: deadline };
}

function board(card: CoordinationCardDetail, userId = "lin", ...todo: CoordinationItem[]): CoordinationBoard {
  return {
    companyId: "company", userId, viewerRevision: "a".repeat(64), roles: userId === "gu" ? ["owner", "employee"] : ["employee"], accessExpiresAt: null,
    members: ["lin", "wu", "gu"].map(id => ({ userId: id, name: id, canApprove: id === "gu" })),
    goals: [{ id: "goal", title: "目标", status: "active" }], agents: [], bindings: [], bindingIssues: [],
    issues: [{ id: issueId, title: "任务", identifier: null, quoteLines: null, quoteFinalized: null, goalId: "goal" }],
    canBind: false, canPropose: true, cards: [card], proposals: card.proposals, waiting: [], todo,
  };
}

function model(card: CoordinationCardDetail, source = board(card)) {
  const journey = workJourney(source, card, id => id, Date.now());
  return journey && { ...journey, actions: journey.actions.map(target => target.action) };
}

// Use the real panels so these checks fail if a shortcut loses its destination.
function mount(card: CoordinationCardDetail, source: CoordinationBoard, start: BoardTab = "plans") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  const navigate = vi.fn();
  const run = vi.fn(async () => false);
  let selectTab: (tab: BoardTab) => void;
  function Workspace({ pending = false, readOnly = false, unsettled = false, loadingFacts = false, defer = false, detail = card, viewer = source }) {
    const [tab, select] = useState<BoardTab>(start);
    selectTab = select;
    const panels = useRef<HTMLDivElement>(null);
    const { memberName } = useBoardLabels(viewer);
    const loading = tab === "people" && loadingFacts;
    const props: CoordinationProps = {
      board: readOnly ? readOnlyBoard(viewer) : viewer, detail: readOnly ? readOnlyDetail(detail) : detail,
      companyId: viewer.companyId, userId: viewer.userId, issueId: detail.issueId, notes: [], selectIssue: vi.fn(), refresh: vi.fn(), run, pending,
    };
    return <DialogProvider><Tabs value={tab}>
      <WorkJourney board={props.board} card={props.detail!} tab={tab} memberName={memberName} panels={panels}
        pending={pending || loading} readOnly={readOnly} unsettled={unsettled}
        open={(to, id) => { navigate(to, id); if (!defer) select(to); }} />
      <div ref={panels}>
        <WorkJourneyPanel value="plans" active={tab === "plans"} retain><Plans {...props} pending={pending || tab !== "plans"} /></WorkJourneyPanel>
        <WorkJourneyPanel value="assistance" active={tab === "assistance"} retain><Assistance {...props} pending={pending || tab !== "assistance"} /></WorkJourneyPanel>
        {tab === "people" && <TabsContent value="people" data-work-panel="people">{!loading && <PrivateFacts {...props} />}</TabsContent>}
      </div>
    </Tabs></DialogProvider>;
  }
  const render = (options = {}) => act(() => root.render(<Workspace {...options} />));
  render();
  const journey = () => host.querySelector<HTMLElement>('[aria-label="责任卡流程"]')!;
  function go(label: string) {
    const button = [...journey().querySelectorAll("button")].find(node => node.textContent?.includes(label));
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(run).not.toHaveBeenCalled();
    return document.activeElement as HTMLElement;
  }
  return { host, journey, render, go, navigate, select: (tab: BoardTab) => act(() => selectTab(tab)) };
}

it("focuses live delivery and assistance controls without dropping either same-card draft", () => {
  const { go, navigate } = mount(active, board(active, "lin", item("execute")), "assistance");
  const result = go("交付") as HTMLInputElement;
  expect(navigate).toHaveBeenCalledWith("plans", issueId);
  expect(result.name).toBe("result");
  result.value = "未保存的交付";
  expect(go("交付")).toBe(result);
  expect(navigate).toHaveBeenCalledTimes(1);
  const ask = go("求助");
  expect(navigate).toHaveBeenLastCalledWith("assistance", issueId);
  act(() => ask.click());
  const draft = document.querySelector<HTMLInputElement>("input[name=question]")!;
  draft.value = "未保存的问题";
  expect((go("交付") as HTMLInputElement).value).toBe("未保存的交付");
  expect(draft.closest("[hidden][inert]")).toBeTruthy();
  expect(go("求助").contains(draft)).toBe(true);
  expect(draft.value).toBe("未保存的问题");
});

it("keeps a stale delivery draft without redirecting the shortcut to an unavailable control", () => {
  const { go, render, journey } = mount(active, board(active));
  const result = go("交付") as HTMLInputElement;
  result.value = "仍须复核版本";
  go("求助");
  const newer = { ...active, version: 4 };
  render({ detail: newer, viewer: board(newer) });
  expect(go("交付")).not.toBe(result);
  expect(result.value).toBe("仍须复核版本");
  expect(journey().querySelector('[role="status"]')?.textContent).toContain("重新选择");
  const updated = { ...newer, version: 5 };
  render({ detail: updated, viewer: board(updated) });
  expect(journey().querySelector('[role="status"]')).toBeNull();
});

it("waits through unrelated renders and a pending destination, but cancels after a change of intent or access", () => {
  const source = board(active);
  const { go, render, select, host, journey } = mount(active, source, "assistance");
  const result = () => host.querySelector("input[name=result]");
  render({ defer: true });
  go("交付");
  render({ viewer: { ...source }, pending: true });
  select("plans");
  expect(document.activeElement).not.toBe(result());
  render();
  expect(document.activeElement).toBe(result());
  for (const cancel of ["focus", "leave", "revoke", "change", "scope"] as const) {
    select("assistance");
    render({ defer: true });
    const trigger = journey().querySelector("button")!;
    trigger.focus();
    go("交付");
    render({ pending: true });
    select("plans");
    if (cancel === "focus") {
      const summary = host.querySelector("summary")!;
      summary.tabIndex = -1;
      summary.focus();
      expect(document.activeElement).toBe(summary);
    }
    if (cancel === "leave") select("assistance");
    if (cancel === "revoke") render({ pending: true, readOnly: true });
    if (cancel === "change") render({ pending: true, viewer: { ...source, cards: [{ ...active, actions: [] }] } });
    if (cancel === "scope") render({ pending: true, viewer: { ...source, viewerRevision: "b".repeat(64) } });
    render();
    select("plans");
    expect(document.activeElement).not.toBe(result());
  }
});

it("keeps a claim scoped to the task and distinguishes the dependency owner from the executor", () => {
  const claim: CoordinationCardDetail = { ...active, status: "assigned", claimedAt: null, actions: ["claim"] };
  const source = board(claim, "lin", item("claim"));
  const { go } = mount(claim, source);
  expect(go("认领").textContent).toBe("认领任务");
  expect(model(claim, { ...source, issues: [{ ...source.issues[0], quoteLines: [] }] })?.actions).toEqual([]);
  const wait: CoordinationCardDetail = { ...active, status: "waiting", actions: ["resumeWait"], wait: {
    responsibleUserId: "wu", dependency: "等待全文", evidence, nextCheckinAt: deadline, finalDeadlineAt: deadline,
  } };
  const current = board(wait);
  current.waiting = [item("wait")];
  const journey = model(wait, current);
  expect(journey?.next).toContain("等待 wu");
  expect(journey?.actions).toEqual(["resumeWait"]);
  expect(JSON.stringify(journey)).not.toContain("等待全文");
});

it("routes a current addressed request, then distinguishes verification, resumption and takeover", () => {
  const waiting: CoordinationCardDetail = { ...active, status: "waiting", actions: ["proposeFact"], requests: [help] };
  const source = board(waiting, "wu", item("help", help.id));
  const { go } = mount(waiting, source);
  expect(go("答复").textContent).toBe("答复求助");
  expect(model(waiting, { ...source, cards: [{ ...waiting, actions: [] }] })?.actions).toEqual([]);
  const answered: CoordinationRequest = { ...help, status: "answered", evidence, answer: "回复正文", actions: ["verify"] };
  const verifying = { ...waiting, requests: [answered] };
  expect(model(verifying, board(verifying, "lin", item("verify", help.id)))?.actions).toEqual(["verify"]);
  const verified: CoordinationCardDetail = { ...waiting, requests: [{ ...answered, status: "verified", actions: ["resumeHelp"] }] };
  expect(model(verified, board(verified, "lin", item("resume", help.id)))?.actions).toEqual(["resumeHelp"]);
  const paused: CoordinationCardDetail = { ...verified, status: "paused", pausedFrom: "waiting", actions: ["resume"],
    takeover: { remaining: "剩余", unknown: "未知", lastCheckpoint: "节点", evidence: [evidence] } };
  expect(model(paused, board(paused, "gu"))?.actions).toEqual(["resume"]);
  expect(model({ ...waiting, requests: [{ ...help, cardVersion: 2 }] }, source)?.actions).toEqual([]);
  expect(model({ ...waiting, requests: [{ ...help, hasPendingConflict: true }] }, source)?.actions).toEqual([]);
  const transfer: CoordinationCardDetail = { ...active, requests: [{ ...help, kind: "transfer", actions: ["declineTransfer"] }] };
  expect(model(transfer, board(transfer, "wu", item("transfer", help.id)))?.actions).toEqual(["transfer"]);
  expect(model(transfer)?.actions).not.toContain("submit");
});

it.each(["help", "transfer"] as const)("matches the queued %s even with two open rows and an existing draft", kind => {
  const row: CoordinationRequest = kind === "help" ? help : { ...help, kind, actions: ["declineTransfer"] };
  const card: CoordinationCardDetail = { ...active, status: kind === "help" ? "waiting" : "active", actions: ["proposeFact"],
    requests: [{ ...row, id: "other", question: "另一项" }, { ...row, question: "当前事项" }] };
  const { go, host } = mount(card, board(card, "wu", item(kind, row.id), item(kind, "other")));
  const label = kind === "help" ? "答复" : "处理转交";
  const target = go(label);
  expect(host.querySelectorAll("article")).toHaveLength(2);
  expect(target.closest("article")?.textContent).toContain("当前事项");
  act(() => target.click());
  const draft = go(label);
  expect(draft.tagName).toBe("FIELDSET");
  expect(draft.closest("article")?.textContent).toContain("当前事项");
  const watching = model(card, { ...board(card), waiting: [item(kind, row.id)] });
  expect(watching?.requestId).toBe(row.id);
  expect(watching?.actions).toEqual([]);
});

it("keeps a return distinct from acceptance, completion authorization and archival", () => {
  const returned: CoordinationCardDetail = { ...active, delivery, decision: { ...decision, decision: "return" } };
  expect(model(returned)?.steps).toContain("验收退回");
  expect(model(returned)?.steps).not.toContain("已签收");
  const reviewing: CoordinationCardDetail = { ...active, status: "submitted", delivery, actions: ["review"] };
  const review = mount(reviewing, board(reviewing, "wu", item("review")));
  expect(review.go("验收").textContent).toContain("签收本次交付");
  const accepted: CoordinationCardDetail = { ...reviewing, status: "accepted", actions: ["propose"], decision };
  expect(model(accepted, board(accepted, "gu"))?.actions).toEqual(["complete"]);
  expect(model({ ...accepted, blockers: ["blocked"] })?.actions).toEqual([]);
  expect(model({ ...accepted, status: "completed" })?.title).toBe("已完成");
  expect(model({ ...returned, status: "archived" })?.steps).not.toContain("已完成");
});

it("routes a stale submitted quote to the existing return decision without offering acceptance", () => {
  const card: CoordinationCardDetail = { ...active, status: "submitted", delivery, actions: ["review"] };
  const source = board(card, "wu", item("review"));
  source.issues[0].quoteLines = [{ id: "row", version: 2, lineNo: 1 }];
  source.issues[0].quoteFinalized = false;
  const { go, journey, render } = mount(card, source, "assistance");
  const decision = go("核对退回");
  expect([...decision.querySelectorAll("button")].map(node => node.textContent)).toEqual(["退回"]);
  render({ viewer: { ...source, cards: [{ ...card, actions: [] }] } });
  expect(journey().querySelector("button")).toBeNull();
});

it("returns to the same completion draft and hides the shortcut for a stale or unrelated draft", async () => {
  const card: CoordinationCardDetail = { ...active, status: "accepted", decision, delivery, actions: ["propose"] };
  const source = board(card, "gu", item("complete"));
  const { go, select, host, journey, render } = mount(card, source, "assistance");
  const start = go("核对完成");
  expect(start.textContent).toBe("申请完成");
  act(() => start.click());
  const reason = go("核对完成") as HTMLInputElement;
  expect(reason.closest("label")?.textContent).toContain("申请原因");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reason, "核对完成的草稿");
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  select("assistance");
  expect(go("核对完成")).toBe(reason);
  expect(reason.value).toBe("核对完成的草稿");
  const newer = { ...card, version: 4 };
  render({ viewer: board(newer, "gu"), detail: newer });
  expect(journey().querySelector("button")).toBeNull();
  expect(reason.value).toBe("核对完成的草稿");
  const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent === label)!;
  await act(async () => button("取消").click());
  expect(journey().textContent).toContain("前往核对完成");
  await act(async () => button("申请取消并归档").click());
  expect(journey().querySelector("button")).toBeNull();
  select("assistance");
  expect(journey().querySelector("button")).toBeNull();
});

function completionProposal(): CoordinationProposal {
  const now = Date.now();
  return {
    id: "p", issueId, goalId: "goal", version: 1, kind: "complete", expectedVersion: 3, issueVersion: 2, digest: "a".repeat(64),
    beforeSpec: spec, spec: null, reason: "申请全文", status: "pending", proposerUserId: "gu", approverUserId: "gu",
    canDecide: true, canReturn: true, blocksResubmission: true, createdAt: new Date(now - 60000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
    decidedAt: null, decisionReason: null, impact: { goalUpdatedAt: createdAt, issueUpdatedAt: createdAt, dependencies: [],
      blockers: [], quoteVersion: null, quoteFinalized: null, spentCents: 0, inFlight: false, executedActions: 0, hasPendingConflict: false },
  };
}

it("focuses the matching approval, withholding expired or out-of-sync decisions", () => {
  const proposal = completionProposal();
  const previous: CoordinationProposal = { ...proposal, id: "previous", status: "superseded", canDecide: false,
    blocksResubmission: false, version: 2, expectedVersion: 2 };
  const card: CoordinationCardDetail = { ...active, status: "accepted", decision, delivery, actions: ["propose"], proposals: [previous, proposal] };
  const source = board(card, "gu", item("approval", proposal.id), item("approval", previous.id));
  source.proposals = [{ ...proposal, issueId: "another-card", id: "foreign" }, ...card.proposals];
  const { go, host } = mount(card, source, "assistance");
  const target = go("授权");
  expect(host.querySelectorAll('button[aria-expanded]')).toHaveLength(2);
  expect(target.getAttribute("aria-expanded")).toBe("false");
  expect(target.closest('[data-slot="card"]')?.textContent).toContain("申请版本 1");
  act(() => target.click());
  const expanded = go("授权");
  expect(expanded.closest('[data-slot="card"]')).toBe(target.closest('[data-slot="card"]'));
  expect(expanded.querySelector("button")).toBeTruthy();
  expect(model({ ...card, proposals: [{ ...proposal, version: 2 }] }, source)?.actions).toEqual([]);
  expect(model(card, { ...source, proposals: [{ ...proposal, expiresAt: createdAt }] })?.actions).not.toContain("approval");
});

it("keeps return independent of approval when checking a completion against incomplete projections", () => {
  const proposal = completionProposal();
  const card: CoordinationCardDetail = { ...active, status: "accepted", decision, delivery, actions: ["propose"], proposals: [proposal] };
  const source = board(card, "gu", item("approval", proposal.id));
  const index = planIndex(source);
  const review = (detail: CoordinationCardDetail | null) => proposalReview(proposal, index, detail, source.userId, Date.now());
  expect(review(card).canAccept).toBe(true);
  for (const detail of [null, { ...card, blockers: ["dependency"] }, { ...card, managementOnly: true }]) {
    expect(review(detail)).toMatchObject({ canAccept: false, sendBack: true, blocked: true });
  }
  const { go, render, journey } = mount(card, { ...source, goals: [] });
  const disclosure = go("退回申请");
  act(() => disclosure.click());
  const controls = go("退回申请").querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
  expect([...controls].map(button => button.textContent)).toEqual(["退回"]);
  const lost = { ...proposal, canDecide: false, canReturn: false };
  for (const proposals of [[], [lost]]) {
    render({ viewer: source, detail: { ...card, proposals } });
    expect(journey().querySelector("button")).toBeNull();
  }
  render({ viewer: readOnlyBoard(source) });
  expect(journey().querySelector("button")).toBeNull();
  render({ viewer: { ...source, issues: [] } });
  expect(journey()).toBeNull();
});

it("can return an obsolete application that no longer occupies the slot without blocking a new one", () => {
  const proposal: CoordinationProposal = { ...completionProposal(), status: "superseded", canDecide: false, blocksResubmission: false };
  const card: CoordinationCardDetail = { ...active, status: "accepted", decision, delivery, actions: ["propose"], proposals: [proposal] };
  const { go } = mount(card, board(card, "gu", item("approval", proposal.id), item("complete")));
  const disclosure = go("退回申请");
  act(() => disclosure.click());
  expect(go("退回申请").textContent).toBe("退回");
  expect(go("核对完成").textContent).toBe("申请完成");
});

it("rechecks the clock with unchanged data on a click and on the next render", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const before = Date.now();
  const soon = { ...active, finalDeadlineAt: new Date(before + 100).toISOString() };
  const { go, navigate, journey, render } = mount(soon, board(soon));
  vi.setSystemTime(before + 101);
  go("求助");
  expect(navigate).not.toHaveBeenCalled();
  render();
  expect(journey().textContent).not.toContain("前往按行求助");
});

it("only routes facts in the viewer's audience and suppresses blocked delivery", () => {
  const card: CoordinationCardDetail = { ...active, actions: ["reviewFact"], hasPendingConflict: true, facts: [{
    id: "fact", issueId, cardVersion: 3, version: 1, lineId: "row", lineVersion: 1, createdAt, status: "pending",
    authorUserId: "lin", audienceUserIds: ["wu"], fact: "变更全文", reason: null, canReview: true, canReturn: true,
    reviewedAt: null, reviewedByUserId: null,
  }] };
  const source = board(card, "wu", item("fact", "fact"));
  const other = { ...card.facts[0], id: "another", fact: "更早的事实" };
  const multiple = { ...card, facts: [other, ...card.facts] };
  const queue = board(multiple, "wu", item("fact", "fact"), item("fact", other.id));
  const { go, navigate, host } = mount(multiple, queue);
  const target = go("核对事实");
  expect(target.textContent).toBe("核对这项变更");
  expect(host.querySelectorAll('[data-state="active"] [data-slot="card"]')).toHaveLength(2);
  expect(target.closest('[data-slot="card"]')?.textContent).toContain("变更全文");
  expect(navigate).toHaveBeenCalledWith("people", issueId);
  const loaded = mount(multiple, queue);
  loaded.render({ loadingFacts: true });
  loaded.go("核对事实");
  loaded.render();
  expect(loaded.host.contains(document.activeElement)).toBe(true);
  expect(document.activeElement?.closest('[data-slot="card"]')?.textContent).toContain("变更全文");
  const delayed = mount(multiple, queue);
  delayed.render({ loadingFacts: true });
  delayed.go("核对事实");
  delayed.render({ detail: { ...card, facts: [other] } });
  expect(delayed.host.querySelector('[data-state="active"]')?.contains(document.activeElement)).toBe(false);
  expect(delayed.host.querySelector('[role="status"]')?.textContent).toContain("重新选择");
  expect(model({ ...card, facts: [{ ...card.facts[0], audienceUserIds: ["gu"] }] }, source)?.actions).toEqual([]);
  expect(model({ ...active, hasPendingConflict: true })?.actions).not.toContain("submit");

  // Only the last item is shared. Matching a large personal queue must not
  // rescan all of its target IDs for every fact on this card.
  const many = Array.from({ length: 500 }, (_, i) => ({ ...card.facts[0], id: String(i), audienceUserIds: i === 499 ? ["wu"] : [] }));
  let reads = 0;
  const todo = many.map(fact => ({ ...item("fact"), get targetId() {
    if (++reads > many.length * 3) throw new Error("Repeated queue scan");
    return fact.id;
  } }));
  expect(model({ ...card, facts: many }, { ...source, todo })?.actions).toEqual(["fact"]);
  expect(reads).toBeGreaterThan(0);
});

it("limits expanded progress to dates and evidence counts and drops shortcuts on a downgrade", () => {
  const card: CoordinationCardDetail = { ...active, delivery, decision: { ...decision, decision: "return" } };
  const source = board(card, "lin", item("execute"));
  const { journey, render } = mount(card, source);
  expect(journey().querySelectorAll('[aria-current="step"]')).toHaveLength(1);
  const details = journey().querySelector("details")!;
  act(() => { details.open = true; details.dispatchEvent(new Event("toggle")); });
  expect(journey().querySelector("time")).toBeTruthy();
  expect(journey().innerHTML).not.toMatch(/正文|全文|02b72c58/);
  for (const option of [{ pending: true }, { unsettled: true }, { readOnly: true }]) {
    render(option);
    expect(journey().querySelector("button")).toBeNull();
  }
  const limited = { ...card, managementOnly: true };
  expect(model(limited)?.actions).toEqual([]);
  expect(model(limited)?.steps).not.toContain("验收退回");
  expect(model({ ...card, version: 4 }, source)).toBeNull();
  expect(model({ ...card, accessExpiresAt: createdAt }, source)).toBeNull();
  expect(model(card, { ...source, cards: [{ ...card, actions: [] }] })?.actions).toEqual([]);
  expect(workJourney(board(card, "wu"), card, () => issueId, Date.now())?.next).not.toContain(issueId);
});
