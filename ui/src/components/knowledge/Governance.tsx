import { useMemo, useState } from "react";
import type { KnowledgeCandidate, KnowledgeCommand, KnowledgeVersion } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { actions, localRow, outcomes, possibleReplacement, proposal, type Controls, type Row } from "./model";
import { Records, Terms, Time } from "./References";

function Verification() {
  return (
    <div className="grid gap-2">
      <label className="flex items-start gap-2">
        <Checkbox className="mt-1" name="evidence" required />我已核对签验行、原件和证据版本。
      </label>
      <label className="flex items-start gap-2">
        <Checkbox className="mt-1" name="boundary" required />我已核实客户、数量、有效期、例外和替代边界。
      </label>
    </div>
  );
}

export type ProposalDraft = Partial<Record<"customerScope" | "outcome" | "min" | "max" | "from" | "until" | "supersedes", string>>;

// Quantity inputs are text fields. Do not retain arbitrary pasted text.
function digits(value: string) {
  return /^\d{0,10}$/.test(value) ? value : "";
}

export function Proposal({ row, index, disabled, run, draft, onDraft }: Controls & {
  row: Row; draft?: ProposalDraft; onDraft: (value?: ProposalDraft) => void;
}) {
  const [revision, resetChecks] = useState(0);
  const [error, setError] = useState("");
  const editing = !!draft;
  const versions = useMemo(() => editing ? index.board.versions.filter(rule => possibleReplacement(index, row, rule)) : [],
    [editing, index, row]);
  if (!draft) return (
    <div><Button variant="outline" type="button" disabled={disabled}
      onClick={() => onDraft({})}>按此行提出规则</Button></div>
  );
  const replacement = draft.supersedes ?? "";
  const lost = !!replacement && !versions.some(v => v.id === replacement);
  return (
    <form className="grid min-w-0 gap-3 border-t pt-3" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const input = proposal(row, new FormData(event.currentTarget));
      if (lost || !input || input.action !== "propose" || input.supersedesVersionId !== (replacement || null)) {
        setError("请核实两项依据，数量须为 1 至 2147483647 的整数，下限不得高于上限，结束时间须晚于开始时间。");
        return;
      }
      run(input);
    }}>
      <h3 className="font-medium">新建采购核对提案</h3>
      <p className="text-muted-foreground">沿用该行 SKU 和单位，不分地区。须由另一位公司所有者复核，发布后才会参与裁决。</p>
      <fieldset disabled={disabled} className="grid min-w-0 gap-3 @xl:grid-cols-2" onChange={() => {
        resetChecks(n => n + 1);
        setError("");
      }}>
        <label className="grid min-w-0 gap-1">客户范围
          <NativeSelect className="min-w-0 text-base md:text-sm" name="customerScope" defaultValue={draft.customerScope}
            onChange={event => onDraft({ ...draft, customerScope: event.target.value })}>
            <option value="source">仅来源客户</option><option value="all">全部客户</option>
          </NativeSelect>
        </label>
        <label className="grid min-w-0 gap-1">核对结论
          <NativeSelect className="min-w-0 text-base md:text-sm" name="outcome" required defaultValue={draft.outcome ?? ""}
            onChange={event => onDraft({ ...draft, outcome: event.target.value })}>
            <option value="" disabled>选择结论</option>
            <option value="hold">{outcomes.hold}</option><option value="allow">{outcomes.allow}</option>
          </NativeSelect>
        </label>
        <label className="grid min-w-0 gap-1">最少数量（含）
          <Input name="min" required inputMode="numeric" maxLength={10} defaultValue={draft.min ?? row.quantity}
            onChange={event => onDraft({ ...draft, min: digits(event.target.value) })} />
        </label>
        <label className="grid min-w-0 gap-1">最多数量（含）
          <Input name="max" required inputMode="numeric" maxLength={10} defaultValue={draft.max ?? row.quantity}
            onChange={event => onDraft({ ...draft, max: digits(event.target.value) })} />
        </label>
        <label className="grid min-w-0 gap-1">业务开始（UTC，含）
          <Input name="from" type="datetime-local" step="0.001" required defaultValue={draft.from}
            onChange={event => onDraft({ ...draft, from: event.target.value })} />
        </label>
        <label className="grid min-w-0 gap-1">业务结束（UTC，不含，选填）
          <Input name="until" type="datetime-local" step="0.001" defaultValue={draft.until}
            onChange={event => onDraft({ ...draft, until: event.target.value })} />
        </label>
        <label className="grid min-w-0 gap-1 @xl:col-span-2">局部替代（选填）
          <NativeSelect className="min-w-0 text-base md:text-sm" name="supersedes" value={replacement}
            onChange={event => onDraft({ ...draft, supersedes: event.target.value })}>
            <option value="">不指定替代版本</option>
            {lost && <option value={replacement} disabled>所选版本已不可用，请重新选择</option>}
            {versions.map(v => <option key={v.id} value={v.id}>
              {v.id} · {outcomes[v.outcome]} · {v.minQuantity}–{v.maxQuantity}
            </option>)}
          </NativeSelect>
        </label>
      </fieldset>
      <p className="text-xs text-muted-foreground">请先在版本记录中核实来源。只替代所选版本与新规则重合的范围和业务时间，系统会复查交集。</p>
      {lost && <p role="alert">原替代版本已不可用，请重新选择并核实规则边界。</p>}
      <Verification key={revision} />
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" disabled={disabled}
          onClick={() => { onDraft(); setError(""); }}>取消</Button>
        <Button disabled={disabled || lost} type="submit">提交提案</Button>
      </div>
    </form>
  );
}

function ConfirmAction({ input, disabled, run }: Pick<Controls, "disabled" | "run"> & { input: KnowledgeCommand }) {
  const [confirm, setConfirm] = useState(false);
  const label = actions[input.action];
  if (!confirm) return <Button type="button" variant="outline" disabled={disabled} size="sm"
    onClick={() => setConfirm(true)}>{label}</Button>;
  return <div className="grid gap-2">
    {input.action === "revoke" && <p>撤销将结束此版本的系统认知期。原记录保留，恢复须重新提案并复核。</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" size="sm" variant="ghost" onClick={() => setConfirm(false)}>取消</Button>
      <Button type="button" size="sm" variant="destructive" disabled={disabled}
        onClick={() => run(input)}>确认{label}</Button>
    </div>
  </div>;
}

const states = { pending: "待复核", approved: "已发布", rejected: "已退回", withdrawn: "已撤回" };

function Candidate({ item, index, disabled, run }: Controls & { item: KnowledgeCandidate }) {
  const local = localRow(index, item.source);
  const pending = item.status === "pending" && item.version === 1;
  const ref = { quoteId: item.source.quoteId, candidateId: item.id, expectedVersion: 1 } as const;
  return (
    <article className="grid min-w-0 gap-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{states[item.status]}</Badge>
        {item.mine && <span>我提出的</span>}
        <span className="break-all font-mono text-xs">{item.id}</span>
      </div>
      <Terms index={index} rule={item} />
      <p className="text-muted-foreground">提出于 <Time value={item.createdAt} />
        {item.decidedAt && <> · 处理于 <Time value={item.decidedAt} /></>}</p>
      {pending && local && item.mine && item.canWithdraw && <div>
        <ConfirmAction input={{ ...ref, action: "withdraw" }} disabled={disabled} run={run} />
      </div>}
      {pending && item.mine && <p className="text-muted-foreground">等待另一位公司所有者复核。本人不能审批自己的提案。</p>}
      {pending && local && !item.mine && index.board.canManage && item.canReview &&
        <form className="grid min-w-0 gap-3" onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          if (data.get("evidence") === "on" && data.get("boundary") === "on") {
            run({ ...ref, action: "approve", evidenceVerified: true, boundaryVerified: true });
          }
        }}>
          <Verification />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ConfirmAction input={{ ...ref, action: "reject" }} disabled={disabled} run={run} />
            <Button type="submit" disabled={disabled}>核实并发布</Button>
          </div>
        </form>}
    </article>
  );
}

export function Candidates(props: Controls) {
  const { candidates, moreCandidates } = props.index.board;
  if (!candidates.length) return <p>暂无可见提案。请先选择签验行，核实依据后提出规则。</p>;
  return <Records items={candidates} more={moreCandidates} render={item =>
    <Candidate key={item.id + item.version} item={item} {...props} />} />;
}

export function Versions({ index, disabled, run }: Controls) {
  if (!index.board.versions.length) return <p>暂无可见规则版本。通过复核的提案会在这里保留发布和撤销记录。</p>;
  function render(item: KnowledgeVersion) {
    return <article key={item.id} className="grid min-w-0 gap-2 border-t pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{item.knownUntil ? "已撤销" : "已发布"}</Badge>
        <span className="break-all font-mono text-xs">{item.id}</span>
      </div>
      <Terms index={index} rule={item} />
      {index.board.canManage && item.canRevoke && !item.knownUntil && localRow(index, item.source) && <div>
        <ConfirmAction disabled={disabled} run={run}
          input={{ action: "revoke", quoteId: item.source.quoteId, versionId: item.id, expectedVersion: 2 }} />
      </div>}
    </article>;
  }
  return <Records items={index.board.versions} more={index.board.moreVersions} render={render} />;
}
