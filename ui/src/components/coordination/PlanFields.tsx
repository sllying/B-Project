import type { CoordinationBinding, CoordinationBoard } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import {
  available, emptyLine, personalReviewRule, planTime, quoteNumber, type Draft, type PlanIssue, type PlanNames,
} from "./plan-model";

export function bindingName(binding: CoordinationBinding, names: PlanNames) {
  const agent = binding.agentId ? names.agents.get(binding.agentId) || "智能体不可见" : "人工";
  return `${binding.position} · ${names.memberName(binding.userId)} · ${agent} · 至 ${planTime(binding.expiresAt)}`;
}

export function PlanFields({ board, names, issue, draft, change }: {
  board: CoordinationBoard;
  names: PlanNames;
  issue: PlanIssue;
  draft: Draft;
  change: (draft: Draft) => void;
}) {
  const edit = (values: Partial<Draft>) => change({ ...draft, ...values });
  const primary = draft.bindingId && names.bindings.get(draft.bindingId);
  const bindings = board.bindings.filter(b => available(b, issue.id) && (!b.agentId || names.agents.has(b.agentId)));
  const mainOptions = bindings.filter(b => b.userId === draft.executorUserId && ["primary", "use"].includes(b.role));
  const backups = bindings.filter(b => b.userId !== draft.executorUserId && b.userId !== draft.reviewerUserId && b.role === "backup"
    && b.agentId === draft.agentId && (!primary || primary.position === b.position));
  const backup = draft.backupBindingId ? names.bindings.get(draft.backupBindingId) : undefined;
  const audience = new Set(draft.audienceUserIds);

  return <>
    <div className="grid min-w-0 gap-3 @2xl:grid-cols-3">
      {([["ownerUserId", "负责人"], ["executorUserId", "执行人"], ["reviewerUserId", "验收人"]] as const)
        .map(([field, label]) => <label key={field} className="grid min-w-0 gap-1">
          {label}
          <NativeSelect className="min-w-0 text-base md:text-sm" value={draft[field]}
            onChange={event => edit({
              [field]: event.target.value,
              ...(field === "executorUserId" ? { bindingId: null, agentId: null, backupBindingId: null } : {}),
            })}>
            {!names.members.has(draft[field]) && <option value={draft[field]}>{draft[field] ? "请重选成员" : "选择验收人"}</option>}
            {board.members.map(m => <option key={m.userId} value={m.userId}
              disabled={field === "reviewerUserId" && (m.userId === backup?.userId || (m.userId === draft.executorUserId && !m.canApprove))}>
              {names.memberName(m.userId)}
            </option>)}
          </NativeSelect>
        </label>)}
    </div>
    {draft.reviewerUserId === draft.executorUserId
      ? <p role="status" className="rounded-md bg-muted p-3">{personalReviewRule} 本人签收缺少独立核验。</p>
      : <p className="text-muted-foreground">团队卡请另选验收人，执行人及可接班的备岗均不能验收。</p>}
    <div className="grid min-w-0 gap-3 @xl:grid-cols-2">
      <label className="grid min-w-0 gap-1">
        主岗与智能体
        <NativeSelect className="min-w-0 text-base md:text-sm" value={draft.bindingId ?? ""} onChange={event => {
          const bindingId = event.target.value || null;
          edit({ bindingId, agentId: bindingId ? names.bindings.get(bindingId)?.agentId ?? null : null, backupBindingId: null });
        }}>
          <option value="">由执行人手动办理</option>
          {draft.bindingId && !mainOptions.some(b => b.id === draft.bindingId)
            && <option value={draft.bindingId}>主岗已不可用，请重选</option>}
          {mainOptions.map(b => <option key={b.id} value={b.id}>{bindingName(b, names)}</option>)}
        </NativeSelect>
      </label>
      <label className="grid min-w-0 gap-1">
        备岗
        <NativeSelect className="min-w-0 text-base md:text-sm" value={draft.backupBindingId ?? ""}
          onChange={event => edit({ backupBindingId: event.target.value || null })}>
          <option value="">{backups.length ? "不指定备岗" : "暂无可用备岗"}</option>
          {draft.backupBindingId && !backups.some(b => b.id === draft.backupBindingId)
            && <option value={draft.backupBindingId}>备岗已不可用，请重选</option>}
          {backups.map(b => <option key={b.id} value={b.id}>{bindingName(b, names)}</option>)}
        </NativeSelect>
      </label>
    </div>
    <InputRows issue={issue} inputs={draft.inputs} change={inputs => edit({ inputs })} />
    <label className="grid min-w-0 gap-1">
      交付成果与格式
      <Input maxLength={500} value={draft.output} onChange={event => edit({ output: event.target.value })} />
    </label>
    <label className="grid min-w-0 gap-1">
      验收标准
      <Input maxLength={500} value={draft.acceptance} onChange={event => edit({ acceptance: event.target.value })} />
    </label>
    <fieldset className="grid min-w-0 gap-1">
      <legend>成果接收人（可多选）</legend>
      <p className="text-muted-foreground">接收人可查看本卡内容，仍须具备任务和关联业务的访问权限。</p>
      <div className="flex max-h-40 flex-wrap gap-x-4 overflow-y-auto">
        {board.members.map(m => <label key={m.userId} className="flex min-h-11 items-center gap-2 break-all">
          <Checkbox checked={audience.has(m.userId)} onCheckedChange={value => {
            edit({ audienceUserIds: value === true ? [...audience, m.userId] : draft.audienceUserIds.filter(id => id !== m.userId) });
          }} />{names.memberName(m.userId)}
        </label>)}
      </div>
      {draft.audienceUserIds.some(id => !names.members.has(id)) &&
        <Button type="button" variant="outline" onClick={() =>
          edit({ audienceUserIds: draft.audienceUserIds.filter(id => names.members.has(id)) })}>
          移除不可用接收人
        </Button>}
    </fieldset>
    <div className="grid min-w-0 gap-3 @lg:grid-cols-2">
      <label className="grid min-w-0 gap-1">
        下次检查（本地时间）
        <Input type="datetime-local" value={draft.nextCheckinAt} onChange={event => edit({ nextCheckinAt: event.target.value })} />
      </label>
      <label className="grid min-w-0 gap-1">
        最终交期（本地时间）
        <Input type="datetime-local" value={draft.finalDeadlineAt} onChange={event => edit({ finalDeadlineAt: event.target.value })} />
      </label>
      <label className="grid min-w-0 gap-1">
        本卡消耗上限（美元）
        <Input inputMode="decimal" maxLength={14} className="font-mono" value={draft.budget}
          onChange={event => edit({ budget: event.target.value })} />
      </label>
    </div>
  </>;
}

function InputRows({ issue, inputs, change }: {
  issue: PlanIssue;
  inputs: Draft["inputs"];
  change: (rows: Draft["inputs"]) => void;
}) {
  const lines = issue.quoteLines;
  const byId = new Map(lines?.map(row => [row.id, row]));
  const selected = new Set(inputs.map(row => row.lineId));
  function update(i: number, patch: Partial<Draft["inputs"][number]>) {
    const next = inputs.slice();
    next[i] = { ...next[i], ...patch };
    change(next);
  }
  return <section className="grid min-w-0 gap-2" aria-label="输入依据">
    <h4 className="font-medium">输入依据 · {inputs.length} 行</h4>
    <p className="text-muted-foreground">只填写本卡可共享的引用和版本，请勿粘贴私聊、供应商信息或底价。</p>
    {lines && <label className="grid min-w-0 gap-1">
      添加关联询价行
      <NativeSelect className="min-w-0 text-base md:text-sm" value="" onChange={event => {
        const line = byId.get(event.target.value);
        if (!line || selected.has(line.id)) return;
        change([...inputs, { ...emptyLine(), lineId: line.id, version: String(line.version) }]);
      }}>
        <option value="">{lines.length ? "按行号和版本选择" : "暂无可用询价行"}</option>
        {lines.map(row => <option key={row.id} value={row.id} disabled={selected.has(row.id)}>
          {quoteNumber(row.lineNo)} · 版本 {row.version}{selected.has(row.id) && " · 已选"}
        </option>)}
      </NativeSelect>
    </label>}
    {inputs.map((input, i) => {
      const current = byId.get(input.lineId);
      return <fieldset key={i} className="grid min-w-0 gap-2 rounded-md bg-muted/40 p-3">
        <legend className="sr-only">输入第 {i + 1} 行</legend>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">{lines
            ? `${current ? quoteNumber(current.lineNo) : "询价行不可用"} · 版本 ${input.version}`
            : `第 ${i + 1} 行`}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => change(inputs.filter((_, n) => n !== i))}>
            移除此行
          </Button>
        </div>
        {current && input.version !== String(current.version) && <div role="alert">
          询价行已更新，请核对新证据。
          <Button type="button" variant="outline" onClick={() => update(i, { version: String(current.version) })}>
            改用版本 {current.version}
          </Button>
        </div>}
        <div className="grid min-w-0 gap-2 @lg:grid-cols-2">
          {!lines && <>
            <label className="grid min-w-0 gap-1">业务行号
              <Input maxLength={128} value={input.lineId} onChange={event => update(i, { lineId: event.target.value })} />
            </label>
            <label className="grid min-w-0 gap-1">行版本
              <Input inputMode="numeric" maxLength={10} value={input.version}
                onChange={event => update(i, { version: event.target.value })} />
            </label>
          </>}
          <label className="grid min-w-0 gap-1">证据来源
            <Input maxLength={500} value={input.evidence.source}
              onChange={event => update(i, { evidence: { ...input.evidence, source: event.target.value } })} />
          </label>
          <label className="grid min-w-0 gap-1">证据版本
            <Input maxLength={120} value={input.evidence.version}
              onChange={event => update(i, { evidence: { ...input.evidence, version: event.target.value } })} />
          </label>
        </div>
      </fieldset>;
    })}
    {!lines && <Button type="button" variant="outline" onClick={() => change([...inputs, emptyLine()])}>
      添加输入行
    </Button>}
  </section>;
}
