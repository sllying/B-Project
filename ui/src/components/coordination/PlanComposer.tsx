import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  COORDINATION_PROPOSAL_MAX_AGE_MS, type CoordinationCardDetail, type CoordinationKind, type CoordinationProposal,
} from "@paperclipai/shared";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { useDialogActions } from "@/context/DialogContext";
import type { CoordinationProps } from "@/hooks/useCoordination";
import { formatCents } from "@/lib/utils";
import { PlanFields } from "./PlanFields";
import { PlanScope } from "./PlanFacts";
import { journeyAnchor, journeyTarget } from "./WorkJourneyTarget";
import { substantive } from "./assistance-rules";
import {
  asTimestamp, canComplete, cents, completionOwner, conflictArchiveRisk, draftFor, goalAllows, operation, planTime,
  proposalExpiryError, proposalMatches, proposalReceipt, readSpec, risk, scopeError, sendProposals, spentFloor,
  type Draft, type PlanIssue, type PlanNames, type Proposal, type ProposalResult,
} from "./plan-model";

type Props = Pick<CoordinationProps, "board" | "pending" | "refresh" | "run"> & {
  names: PlanNames;
  holds: ReadonlyMap<string, CoordinationProposal>;
  kind: CoordinationKind;
  card?: CoordinationCardDetail;
  initialIssue?: PlanIssue;
  close?: () => void;
};

type Receipt = ReturnType<typeof proposalReceipt>;

const resultLabel: Record<ProposalResult, string> = {
  sent: "已提交申请", unconfirmed: "提交未确认，请核对", unsent: "未提交", sending: "提交中",
};

function newRow(userId: string, issue: PlanIssue) {
  const draft = draftFor(userId);
  if (issue.quoteLines) draft.inputs = [];
  return draft;
}

function IssuePicker({ issues, goalId, userId, names, add, refresh }: {
  issues: PlanIssue[];
  goalId: string;
  userId: string;
  names: PlanNames;
  add: (issue: PlanIssue) => void;
  refresh: () => void;
}) {
  const { openNewIssue } = useDialogActions();
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const matches = search ? issues.filter(i => names.issueName(i.id).toLowerCase().includes(search)) : issues;
  return <section className="grid min-w-0 gap-2" aria-label="可选任务">
    <CollectionToolbar ariaLabel="选择任务" search={<ToolbarSearch label="查找任务" placeholder="按编号或标题查找任务"
      query={query} onQueryChange={setQuery} clearLabel="清空搜索" />}
      controls={<Button type="button" variant="ghost" onClick={refresh}>刷新列表</Button>}
      actions={<Button type="button" variant="outline" onClick={() =>
        openNewIssue({ goalId, assigneeUserId: userId, navigateOnCreate: false })}>新建任务</Button>} />
    {!matches.length ? <p className="text-muted-foreground" role="status">
      {search ? "没有匹配的任务。" : "暂无可添加的任务。可新建任务，保存后刷新列表。"}
    </p> : <ul className="max-h-56 divide-y overflow-y-auto">
      {matches.map(issue => <li key={issue.id} className="flex items-center justify-between gap-2 py-1">
        <span className="min-w-0 break-all">{names.issueName(issue.id)}</span>
        <Button type="button" variant="outline" size="sm" onClick={() => add(issue)}
          aria-label={`添加 ${names.issueName(issue.id)}`}>添加</Button>
      </li>)}
    </ul>}
  </section>;
}

export function PlanComposer({ board, names, holds, card, kind, initialIssue, run, pending, refresh, close }: Props) {
  const { openNewGoal } = useDialogActions();
  const create = kind === "create";
  const conflictArchive = kind === "delete" && card?.hasPendingConflict === true;
  const title = conflictArchive ? "作废归档" : operation[kind];
  const lockedApprover = card && completionOwner(kind, card.spec);
  const owners = board.members.filter(m => m.canApprove);
  const [base] = useState(() => card && { id: card.id, issueId: card.issueId, version: card.version, spec: card.spec });
  const [goalId, setGoalId] = useState(card?.goalId ?? initialIssue?.goalId ?? "");
  const [selectedApprover, setApprover] = useState(owners.length === 1 ? owners[0].userId : "");
  const approver = lockedApprover ?? selectedApprover;
  const [acknowledged, setAcknowledged] = useState(false);
  const [reason, setReason] = useState("");
  const [expires, setExpires] = useState("");
  const terms = useMemo(() => ({ goalId, approver, reason, expires, acknowledged }),
    [goalId, approver, reason, expires, acknowledged]);
  const [recovered, setRecovered] = useState<Receipt | null>(null);
  const lastAttempt = useRef(new Map<string, Receipt>());
  const [drafts, setDrafts] = useState(() => {
    const rows = new Map<string, Draft>();
    if (card) rows.set(card.issueId, draftFor(board.userId, card.spec));
    else if (initialIssue) rows.set(initialIssue.id, newRow(board.userId, initialIssue));
    return rows;
  });
  const [editing, setEditing] = useState(card?.issueId ?? initialIssue?.id);
  const [preview, setPreview] = useState<Proposal[] | null>(null);
  const [error, setError] = useState("");
  const [results, setResults] = useState<Map<string, ProposalResult>>(new Map());
  const [sending, setSending] = useState(false);
  const active = useRef(false);
  const writing = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const latest = useRef({ names, holds, owners, board, run, card });
  useLayoutEffect(() => { latest.current = { names, holds, owners, board, run, card }; });
  const goalReady = goalAllows(names.goals.get(goalId), kind);
  const options = create && goalReady ? board.issues.filter(i =>
    (!i.goalId || i.goalId === goalId) && !holds.has(i.id) && !names.cards.has(i.id) && !drafts.has(i.id)) : [];
  const selected = [...drafts.keys()];
  const issue = editing ? names.issues.get(editing) : undefined;
  const draft = editing ? drafts.get(editing) : undefined;
  const lost = selected.filter(id => !names.issues.has(id));
  // A deferred retry settles one original row. Never send the rest of the batch.
  useLayoutEffect(() => {
    if (!recovered) return;
    setRecovered(null);
    const id = recovered.issueId;
    const row = drafts.get(id);
    if (!names.issues.has(id)) return;
    const matches = row && recovered.matches(row, terms);
    if (matches || lastAttempt.current.get(id) === recovered) {
      setResults(previous => new Map(previous).set(id, "sent"));
      lastAttempt.current.delete(id);
    }
    if (!matches) {
      if (row) setError(`${names.issueName(id)} · 原申请已确认，另存的修改仍在清单内。请核对后移出已办任务。`);
      return;
    }
    const remaining = new Map(drafts);
    remaining.delete(id);
    setDrafts(remaining);
    if (editing === id) setEditing(remaining.keys().next().value);
    setPreview(null);
    setError("");
    if (!remaining.size) {
      setReason("");
      setExpires("");
      close?.();
    }
  }, [recovered, drafts, names, terms, editing, close]);
  // Discard only drafts that lost their task projection. Never submit the remainder silently.
  if (lost.length && create) {
    const allowed = new Map(drafts);
    for (const id of lost) allowed.delete(id);
    setDrafts(allowed);
    if (editing && !allowed.has(editing)) setEditing(allowed.keys().next().value);
    setReason("");
    setPreview(null);
    setError("部分任务已不可访问，相关草稿已清除。请重新核对清单。");
  }
  const changed = card && base?.version !== card.version;
  const completionBlocked = kind === "complete" && (!card || !canComplete(card, names));
  const blocked = pending || sending;
  const occupied = selected.some(id => holds.has(id));
  // Keep the address while the tab is retained. The inactive panel is inert
  // and a pending read disables the fieldset. Never bind a newer card to it.
  const completion = kind === "complete" && card && base && base.id === card.id && base.issueId === card.issueId &&
    issue?.id === card.issueId && draft && goalReady && owners.length && !sending && !occupied && !changed && !completionBlocked
    ? journeyTarget(base, "complete") : undefined;
  const requiresConsent = conflictArchive && !acknowledged;
  const now = Date.now();
  const total = [...drafts.values()].reduce((sum, d) => sum + cents(d.budget), 0);
  const hasScope = create || kind === "modify";

  function add(row: PlanIssue) {
    setDrafts(new Map(drafts).set(row.id, newRow(board.userId, row)));
    setEditing(row.id);
    setError("");
  }

  function prepare() {
    const expiresAt = asTimestamp(expires);
    if (!goalReady || occupied || requiresConsent) return;
    if (!owners.some(m => m.userId === approver)) return setError("请选择有权审批的公司所有者。");
    if (conflictArchive && !substantive(reason)) return setError("请说明必须作废的具体原因，不要填写冲突内容。");
    if (!reason.trim()) return setError("请说明申请原因与影响。");
    const timeError = proposalExpiryError(expiresAt, Date.now());
    if (timeError) return setError(timeError);
    if (!drafts.size) return setError("请先添加至少一项任务。");
    if (changed || completionBlocked) return setError("责任卡已更新。请核对当前版本后重新发起。");
    const proposals: Proposal[] = [];
    for (const [id, row] of drafts) {
      function fail(text: string) {
        setEditing(id);
        setError(`${names.issueName(id)} · ${text}`);
      }
      const target = names.issues.get(id);
      if (!target || (target.goalId && target.goalId !== goalId && kind !== "delete")) return fail("目标与任务不匹配。");
      if (create && names.cards.has(id)) return fail("已有责任卡，请先核对。");
      const spec = hasScope ? readSpec(row, base?.spec) : null;
      if (typeof spec === "string") return fail(spec);
      if (spec) {
        const problem = scopeError(spec, target, names, approver);
        if (problem) return fail(problem);
        if (Date.parse(spec.nextCheckinAt) <= Date.now()) return fail("请将检查点设在当前时间之后。");
        if (card && spec.budgetCents < spentFloor(card)) return fail("上限不能低于已承接的累计消耗。");
        if (base && JSON.stringify(spec) === JSON.stringify(base.spec)) return fail("尚未修改执行范围。");
      }
      const command: Proposal = {
        action: "propose", kind, issueId: id, goalId, expectedVersion: base?.version ?? 0,
        approverUserId: approver, reason: reason.trim(), expiresAt, spec,
        ...(conflictArchive && acknowledged ? { acknowledgeConflict: true } : {}),
      };
      if (!proposalMatches(command, card, board)) return fail("申请权限或待核冲突状态已变化，请刷新后核对。");
      proposals.push(command);
    }
    if (hasScope && !Number.isSafeInteger(total)) return setError("合计上限超出精确计算范围，请分批申请。");
    setError("");
    setPreview(proposals);
  }

  function valid(command: Proposal) {
    const live = latest.current;
    const current = live.names.issues.get(command.issueId);
    if (!active.current || !current || live.holds.has(command.issueId) || !proposalMatches(command, live.card, live.board)
      || !goalAllows(live.names.goals.get(command.goalId), command.kind)
      || (current.goalId && current.goalId !== command.goalId && kind !== "delete")
      || (live.names.cards.get(command.issueId)?.version ?? 0) !== command.expectedVersion
      || !live.owners.some(m => m.userId === command.approverUserId)
      || (live.board.accessExpiresAt && Date.parse(live.board.accessExpiresAt) <= Date.now())
      || proposalExpiryError(command.expiresAt, Date.now())) return false;
    return !command.spec || (!scopeError(command.spec, current, live.names, command.approverUserId)
      && Date.parse(command.spec.nextCheckinAt) > Date.now());
  }

  async function send() {
    if (!preview || blocked || writing.current || changed || completionBlocked || !goalReady || occupied || requiresConsent) return;
    const timeError = proposalExpiryError(preview[0].expiresAt, Date.now());
    if (timeError) return setError(timeError);
    writing.current = true;
    setSending(true);
    try {
      const outcomes = await sendProposals(preview, valid,
        (command, confirm) => latest.current.run(command, confirm),
        progress => {
          if (active.current) setResults(previous => new Map([...previous, ...progress]));
        },
        command => {
          const receipt = proposalReceipt(command.issueId, drafts.get(command.issueId)!, terms);
          lastAttempt.current.set(command.issueId, receipt);
          return setRecovered.bind(null, receipt);
        });
      if (!active.current) return;
      const remaining = new Map([...drafts].filter(([id]) =>
        outcomes.get(id) !== "sent" && latest.current.names.issues.has(id)));
      setDrafts(remaining);
      setEditing(remaining.keys().next().value);
      setPreview(null);
      setError([...outcomes.values()].some(value => value !== "sent")
        ? "已停止后续申请。请核对回执、权限、有效期和未提交项。" : "");
      if (!remaining.size) {
        setReason("");
        setExpires("");
        close?.();
      }
    } finally {
      writing.current = false;
      setSending(false);
    }
  }

  return <Card className="@container min-w-0 gap-3 p-4 text-sm">
    <h3 {...journeyAnchor(preview ? completion : undefined)}
      className="text-base font-medium">{preview ? "核对申请" : create ? "拟建计划" : `申请${title}`}</h3>
    {conflictArchive ? <p className="rounded-md bg-muted p-3 font-medium">{conflictArchiveRisk}</p>
      : <p className="text-muted-foreground">{risk[kind]}</p>}
    {kind === "modify" && card && <p>批准后，执行人将承接已申报的累计消耗
      <strong className="font-mono"> {formatCents(spentFloor(card))} </strong>美元。换人后金额继续累计，上限须涵盖这笔消耗。</p>}
    {results.size > 0 && <ol role="status" className="grid gap-1">
      {[...results].map(([id, state], i) => <li key={id} className="flex flex-wrap justify-between gap-2">
        <span className="min-w-0 break-all">{i + 1}. {names.issueName(id)}</span><strong>{resultLabel[state]}</strong>
      </li>)}
    </ol>}
    {preview ? <>
      <p className="break-all">{names.goalName(goalId)} · {preview.length} 张卡 · 审批人 {names.memberName(approver)}</p>
      <p className="break-all">{reason}</p>
      <p>授权失效 <span className="font-mono">{planTime(preview[0].expiresAt)}</span></p>
      {preview.map(p => <section key={p.issueId} className="grid min-w-0 gap-3 border-t pt-3">
        <h4 className="break-all font-medium">{names.issueName(p.issueId)} · {title} · 依据卡版本 {p.expectedVersion}</h4>
        {p.spec && <PlanScope issueId={p.issueId} names={names} spec={p.spec} before={base?.spec} />}
      </section>)}
    </> : <fieldset disabled={blocked} className="grid min-w-0 gap-3">
      {create && <>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-0 flex-1 gap-1">所属目标
            <NativeSelect className="min-w-0 text-base md:text-sm" value={goalId}
              onChange={event => setGoalId(event.target.value)}>
              <option value="">{board.goals.length ? "选择一个目标" : "请先新建目标"}</option>
              {board.goals.map(g => <option key={g.id} value={g.id} disabled={!goalAllows(g.status, kind)}>
                {g.title}{!goalAllows(g.status, kind) && " · 不可建卡"}
              </option>)}
            </NativeSelect>
          </label>
          <Button type="button" variant="outline" onClick={() => openNewGoal()}>新建目标</Button>
          {!goalId && <Button type="button" variant="ghost" onClick={refresh}>刷新列表</Button>}
        </div>
        <p className="text-muted-foreground">新建后刷新列表再选择。目标和任务中只写可公开的标题与说明。</p>
        {goalReady && <IssuePicker issues={options} goalId={goalId} userId={board.userId}
          names={names} add={add} refresh={refresh} />}
        {selected.length > 0 && <div className="grid min-w-0 gap-2">
          <h4 className="font-medium">拟建清单 · {selected.length} 张卡</h4>
          {selected.map(id => {
            const amount = cents(drafts.get(id)!.budget);
            return <div key={id} className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-all">{names.issueName(id)} · {Number.isFinite(amount) ? formatCents(amount) : "待填上限"}</span>
              {holds.has(id) && <span>已有待处理申请</span>}
              <div className="flex gap-1">
                <Button type="button" size="sm" variant={id === editing ? "secondary" : "outline"}
                  aria-pressed={id === editing} onClick={() => setEditing(id)}>{id === editing ? "编辑中" : "编辑"}</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => {
                  const next = new Map(drafts);
                  next.delete(id);
                  setDrafts(next);
                  if (id === editing) setEditing(next.keys().next().value);
                }}>移除</Button>
              </div>
            </div>;
          })}
        </div>}
      </>}
      {issue && draft && hasScope && <>
        <h4 className="break-all border-t pt-3 font-medium">{names.issueName(issue.id)} · 执行范围</h4>
        <PlanFields board={board} issue={issue} draft={draft} names={names}
          change={next => setDrafts(new Map(drafts).set(issue.id, next))} />
      </>}
      {selected.length > 0 && <>
        <div className="grid min-w-0 gap-3 border-t pt-3 @lg:grid-cols-2">
          {lockedApprover ? <p className="break-all">个人卡仅限本人发起并批准完成。
            <strong>审批人 · {names.memberName(lockedApprover)}</strong>
          </p> : <label className="grid min-w-0 gap-1">指定审批人
            <NativeSelect className="min-w-0 text-base md:text-sm" value={approver} onChange={event => setApprover(event.target.value)}>
              <option value="">{owners.length ? "选择公司所有者" : "暂无有权审批的成员"}</option>
              {owners.map(m => <option key={m.userId} value={m.userId}>{names.memberName(m.userId)}</option>)}
            </NativeSelect>
          </label>}
          <label className="grid min-w-0 gap-1">授权失效时间（本地时间）
            <Input type="datetime-local" value={expires} onChange={event => setExpires(event.target.value)}
              min={toDateTimeLocalValue(new Date(now).toISOString())}
              max={toDateTimeLocalValue(new Date(now + COORDINATION_PROPOSAL_MAX_AGE_MS).toISOString())} />
            <span className="text-muted-foreground">自提交起最多 7 天（168 小时）</span>
          </label>
        </div>
        <label className="grid min-w-0 gap-1">
          {conflictArchive ? "作废原因与下游影响（请勿填写冲突内容）" : "申请原因与下游影响"}{create && "（各卡共用）"}
          <Input {...journeyAnchor(completion)} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
        </label>
        {conflictArchive && <label className="flex min-h-11 items-center gap-2">
          <Checkbox checked={acknowledged} onCheckedChange={value => setAcknowledged(value === true)} />
          我确认申请作废归档，并保留未解决的冲突记录。
        </label>}
      </>}
    </fieldset>}
    {goalId && !goalReady && <p role="alert" className="text-destructive">{names.goals.has(goalId)
      ? "只有计划中或进行中的目标可创建或修改责任卡，请先核对目标状态。" : "原目标已不可用，请刷新后核对。"}</p>}
    {occupied && <p role="alert">已有申请正在等待审批或退回，请先处理或等待到期。{create && "也可从清单移出对应任务。"}</p>}
    {(changed || completionBlocked) && <p role="alert" className="text-destructive">责任卡或阻断项已更新。请取消本次编辑，核对最新状态再申请。</p>}
    {error && <p role="alert" className="break-all text-destructive">{error}</p>}
    {selected.length > 0 && <>
      {hasScope && <p>合计消耗上限（美元） <strong className="font-mono">{Number.isSafeInteger(total) ? formatCents(total) : "待核对"}</strong></p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {preview ? <Button type="button" variant="ghost" disabled={blocked} onClick={() => setPreview(null)}>返回调整</Button>
          : close ? <Button type="button" variant="ghost" disabled={blocked} onClick={close}>取消</Button>
            : <span className="text-muted-foreground">逐卡申请，分别授权</span>}
        <Button type="button" disabled={blocked || changed || completionBlocked || !owners.length || !goalReady || occupied || requiresConsent}
          onClick={() => preview ? void send() : prepare()}>
          {preview ? `提交${title}申请` : "核对申请"}
        </Button>
      </div>
    </>}
  </Card>;
}
