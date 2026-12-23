// @vitest-environment jsdom

import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useSearchParams } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  ASSISTANT_FILE_NAME, assistantPackageContents, type AssistantArtifact, type AssistantHandoffBoard, type AssistantHandoffItem,
} from "@paperclipai/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { assistantHandoffsApi } from "@/api/assistantHandoffs";
import { journeyAnchor, journeyTarget } from "@/components/coordination/WorkJourneyTarget";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { queryKeys } from "@/lib/queryKeys";
import { AssistantEntry } from "./AssistantEntry";
import { AssistantSession, useAssistantSession } from "./AssistantSession";
import * as files from "./files";
import type { Detail, Viewer } from "./policy";

const company = vi.hoisted(() => ({ id: "company" }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: company }) }));
vi.mock("@/lib/router", async () => import("react-router-dom"));

async function mount(draftVersion = 4) {
  vi.stubGlobal("crypto", webcrypto);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    client.clear();
    company.id = "company";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const scope = { companyId: company.id, userId: "executor", viewerRevision: "a".repeat(64) };
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const card: Detail = {
    id: crypto.randomUUID(), issueId: crypto.randomUUID(), version: 4, executorUserId: scope.userId,
    status: "active", actions: ["submit"], managementOnly: false, finalDeadlineAt: expiresAt, accessExpiresAt: null,
    claimedAt: new Date(0).toISOString(), hasPendingConflict: false, pausedFrom: null, wait: null,
  };
  const viewer: Viewer = { ...scope, roles: ["employee", "owner"], accessExpiresAt: null, cards: [card] };
  const selection = { template: "csv_import" as const, checks: ["headers"] };
  const delegationId = crypto.randomUUID();
  const packageDigest = await files.canonicalDigest(assistantPackageContents({ ...selection, delegationId, expiresAt }));
  const artifact = {
    version: 1, fileName: ASSISTANT_FILE_NAME, delegationId, packageDigest,
    content: "核对首行名称", diff: "新增重名提示", toolName: "文本工具", toolVersion: "1", evidence: ["尚未实测"],
  } satisfies AssistantArtifact;
  const artifactDigest = await files.canonicalDigest(artifact);
  const item: AssistantHandoffItem = {
    delegationId, packageDigest, selection, artifact, artifactDigest, expiresAt,
    id: crypto.randomUUID(), version: 3, mine: true, status: "confirmed", issueId: card.issueId, cardVersion: card.version,
  };
  const board: AssistantHandoffBoard = {
    ...scope, accessExpiresAt: expiresAt, enabled: true, canManage: true, handoffs: [item],
  };
  const read = vi.spyOn(assistantHandoffsApi, "board").mockResolvedValue(board);
  const write = vi.spyOn(assistantHandoffsApi, "command").mockRejectedValue(new Error("Unexpected command"));
  const lookup = vi.spyOn(assistantHandoffsApi, "receipt").mockRejectedValue(new Error("Unexpected receipt"));
  const inspected = vi.spyOn(files, "inspectStored");
  client.setQueryData(queryKeys.auth.session, { session: { id: "login", userId: scope.userId }, user: { id: scope.userId } });
  let session!: NonNullable<ReturnType<typeof useAssistantSession>>;
  let selectionParams!: URLSearchParams;
  function Workspace({ detail }: { detail: Detail }) {
    session = useAssistantSession()!;
    const [params] = useSearchParams();
    selectionParams = params;
    return <Tabs value={params.get("section")!}>
      <AssistantEntry viewer={viewer} detail={{ ...detail, spec: { output: "交付要求", acceptance: "验收要求" } }}
        available disabled={false} issueName={() => "原任务"} selectIssue={vi.fn()} />
      <div>
        <TabsContent value="plans" data-work-panel="plans" forceMount hidden={params.get("section") !== "plans"}>
          <input {...journeyAnchor(journeyTarget({ ...card, version: draftVersion }, "submit"))}
            name="result" defaultValue="原有草稿" />
        </TabsContent>
      </div>
    </Tabs>;
  }
  const render = (change: Partial<Detail> = {}) => act(async () => {
    root.render(<QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/coordination?section=assistance&issueId=" + card.issueId]}>
        <AssistantSession sessionId="login"><Workspace detail={{ ...card, ...change }} /></AssistantSession>
      </MemoryRouter>
    </QueryClientProvider>);
  });
  const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent === label);
  const click = (label: string) => act(async () => { button(label)!.click(); });
  async function reveal() {
    await click("重新校验并只读查看");
    await act(async () => { await inspected.mock.results.at(-1)?.value; });
  }
  function hidden() {
    for (const value of [artifact.content, artifact.diff, artifact.toolName, ...artifact.evidence,
      packageDigest, artifactDigest, delegationId]) expect(host.textContent).not.toContain(value);
    expect(button("定位原卡交付")).toBeUndefined();
  }
  function lock(waiting: boolean) {
    act(() => session.update(waiting ? [{ ...scope, key: crypto.randomUUID(), until: Date.parse(expiresAt),
      input: { action: "revoke", handoffId: item.id, handoffVersion: item.version } }] : []));
  }
  await render();
  await click("自带助手");
  await click("复看已核实候选");
  return { host, card, item, artifact, board, read, write, lookup, inspected, reveal, hidden, render, click, lock,
    params: () => Object.fromEntries(selectionParams) };
}

it("re-authorizes a confirmed return, verifies the digest and locates only the original delivery draft", async () => {
  const h = await mount();
  h.hidden();
  await h.reveal();
  expect(h.read).toHaveBeenCalledTimes(2);
  const review = h.host.querySelector('[aria-label="候选核对"]')!;
  for (const value of [h.artifact.content, h.artifact.diff, h.artifact.toolName, h.artifact.evidence[0],
    h.item.artifactDigest, h.item.packageDigest, "交付要求", "验收要求"]) expect(review.textContent).toContain(value);
  expect(review.querySelector("input, [role=checkbox], a, form")).toBeNull();
  expect(h.host.textContent).toContain("当前责任卡 v4");
  expect(h.host.textContent).toContain("核实候选不等于业务签收");
  await h.click("定位原卡交付");
  expect(h.params()).toEqual({ section: "plans", issueId: h.card.issueId });
  const result = h.host.querySelector<HTMLInputElement>("input[name=result]")!;
  expect(document.activeElement).toBe(result);
  expect(result.value).toBe("原有草稿");
  await h.click("清除预览");
  h.hidden();
  await h.reveal();
  expect(h.inspected).toHaveBeenCalledTimes(2);
  expect(h.write).not.toHaveBeenCalled();
  expect(h.lookup).not.toHaveBeenCalled();
});

it("leaves an older delivery draft untouched and never targets it", async () => {
  const h = await mount(3);
  await h.reveal();
  await h.click("定位原卡交付");
  const result = h.host.querySelector<HTMLInputElement>("input[name=result]")!;
  expect(document.activeElement).not.toBe(result);
  expect(result.value).toBe("原有草稿");
  expect(h.host.textContent).toContain("交付入口暂不可用");
  expect(h.write).not.toHaveBeenCalled();
});

it("rejects changed evidence and drops the open review while a withdrawal is unresolved", async () => {
  const h = await mount();
  h.read.mockResolvedValueOnce({ ...h.board, handoffs: [{ ...h.item, artifact: { ...h.artifact, diff: "已修改" } }] });
  await h.reveal();
  h.hidden();
  expect(h.host.textContent).not.toContain("已修改");
  expect(h.host.querySelector('[role="alert"]')).not.toBeNull();
  await h.reveal();
  expect(h.host.textContent).toContain(h.artifact.content);
  h.lock(true);
  h.hidden();
  expect(h.host.querySelector('[aria-label="候选核对"]')).toBeNull();
  h.lock(false);
  h.hidden();
  expect(h.write).not.toHaveBeenCalled();
});

it("drops a prior review when a refresh replaces its digest without changing the row identifier", async () => {
  const h = await mount();
  await h.reveal();
  expect(h.host.textContent).toContain(h.artifact.content);
  h.read.mockResolvedValue({ ...h.board, handoffs: [{ ...h.item, artifactDigest: "c".repeat(64) }] });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  h.hidden();
  expect(h.inspected).toHaveBeenCalledTimes(1);
});

it.each(["revoked", "invalid", "expired", "foreign", "version"] as const)(
  "refuses a stale read when the current projection is %s", async change => {
    const h = await mount();
    const redacted = { ...h.item, issueId: null, cardVersion: null, packageDigest: null, delegationId: null,
      artifact: null, artifactDigest: null, selection: null };
    const row = change === "foreign" ? { ...redacted, mine: false } : change === "version"
      ? { ...h.item, cardVersion: 5 } : { ...redacted, status: change };
    h.read.mockResolvedValue({ ...h.board, handoffs: [row] });
    await h.reveal();
    h.hidden();
    expect(h.inspected).not.toHaveBeenCalled();
  });

it("aborts pending inspection on company switch and clears a previous preview on lost execution rights", async () => {
  const h = await mount();
  await h.reveal();
  expect(h.host.textContent).toContain(h.artifact.content);
  await h.render({ actions: [] });
  h.hidden();
  await h.render();
  await h.click("复看已核实候选");
  let finish!: (board: AssistantHandoffBoard) => void;
  h.read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await h.click("重新校验并只读查看");
  const signal = h.read.mock.calls.at(-1)![1];
  company.id = "other";
  await h.render();
  expect(signal.aborted).toBe(true);
  await act(async () => { finish(h.board); });
  h.hidden();
  expect(h.inspected).toHaveBeenCalledTimes(1);
});
