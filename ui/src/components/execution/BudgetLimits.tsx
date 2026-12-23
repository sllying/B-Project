import { useId, useMemo, useRef, useState } from "react";
import type { ExecutionBudget } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import type { ExecutionBoardProps } from "@/hooks/useExecution";
import { executionPoints } from "./ExecutionFormat";
import {
  budgetChanged, budgetCommand, budgetUse, canSetBudget, filterBudgets, indexBudgets,
  limitError, overSeats, parseLimit, pointInput, scopeNames, type BudgetRow,
} from "./limits-model";

const levelNames = { normal: "正常", warning: "接近上限", stopped: "停止新增付费" };
const levelColors = {
  normal: "bg-(--status-task-done)", warning: "bg-(--status-task-todo)", stopped: "bg-(--status-task-blocked)",
};

function BudgetAmounts({ budget }: { budget: ExecutionBudget }) {
  const { remaining, percent, used, excess } = budgetUse(budget.limitUnits, budget);
  const ratio = budget.limitUnits === "0" ? "上限为零" : percent === "0" && used !== "0" ? "不足 1%" : `${percent}%`;
  return (
    <div className="grid min-w-0 gap-2">
      <dl className="grid grid-cols-2 gap-2 @2xl:grid-cols-4">
        {[["上限", budget.limitUnits], ["已用", budget.spentUnits], ["已预留", budget.heldUnits], ["剩余", remaining]]
          .map(([name, value]) => (
            <div key={name}>
              <dt className="text-xs text-muted-foreground">{name}</dt>
              <dd className="font-mono">{executionPoints(value)}</dd>
            </div>
          ))}
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={budget.level === "stopped" ? "destructive" : "secondary"}>{levelNames[budget.level]}</Badge>
        <div aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
          <div className={`h-full ${levelColors[budget.level]}`} style={{ width: `${percent}%` }} />
        </div>
        <span className="font-mono text-xs">{excess === "0" ? ratio : `超出 ${executionPoints(excess)}`}</span>
      </div>
    </div>
  );
}

interface EditorProps extends ExecutionBoardProps {
  row: BudgetRow;
  close: () => void;
}

function BudgetEditor({ row, board, pending, run, close }: EditorProps) {
  const [base, setBase] = useState(row);
  const [input, setInput] = useState(() => row.budget ? pointInput(row.budget.limitUnits) : "");
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const hint = useId();
  const changed = budgetChanged(base, row);
  const limit = parseLimit(input);
  // First creation can inherit historical usage and outstanding allocations.
  const preview = limit !== null && row.budget ? budgetUse(limit, row.budget) : null;
  const problem = limitError(row, limit, overSeats(board));
  const error = problem === "invalid" ? "请输入非负点数，最多 6 位小数，且不能超出计量范围。"
    : problem === "seats" ? "当前名额超限，不能提高上限。未设预算的范围只可设为 0。" : null;
  const disabled = pending || saving || changed || unconfirmed || !!error || limit === row.budget?.limitUnits;

  async function save() {
    if (disabled || submitting.current) return;
    const command = budgetCommand(board, base, input, Date.now());
    if (!command) {
      setUnconfirmed(true);
      return;
    }
    submitting.current = true;
    setSaving(true);
    try {
      if (await run(command)) close();
      else setUnconfirmed(true);
    } catch {
      setUnconfirmed(true);
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return (
    <form className="grid min-w-0 gap-3" onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="grid min-w-0 gap-1">
        <h4 className="font-medium">{scopeNames[row.scope]} · {row.label}</h4>
        <span className="font-mono text-xs text-muted-foreground">{row.scopeId}</span>
      </div>
      {row.budget ? <BudgetAmounts budget={row.budget} /> : <p>该范围尚未设置预算。</p>}
      <label className="grid min-w-0 gap-1">
        新上限（点，最多 6 位小数）
        <Input autoFocus inputMode="decimal" autoComplete="off" className="font-mono" value={input}
          disabled={saving} aria-invalid={!!input && !!error} aria-describedby={hint}
          onChange={event => setInput(event.target.value)} />
      </label>
      <div id={hint} aria-live="polite" className="grid min-w-0 gap-1">
        {error && input && <p className="text-destructive">{error}</p>}
        {!row.budget && !error && limit !== null && <p>
          新上限 <span className="font-mono">{executionPoints(limit)}</span>。
          首次设置会计入该范围的历史用量和在途预留，请在保存后核对剩余额度。
        </p>}
        {preview && !error && (
          <p className={preview.level === "stopped" ? "font-medium text-destructive" : "font-medium"}>
            调整后剩余 <span className="font-mono">{executionPoints(preview.remaining)}</span>
            {" · "}{levelNames[preview.level]}
            {preview.excess !== "0" && <>，已用和预留超出新上限 <span className="font-mono">{executionPoints(preview.excess)}</span></>}
          </p>
        )}
        {board.wallet ? (
          <p>企业钱包可用 <span className="font-mono">{executionPoints(board.wallet.availableUnits)}</span>
            {" · "}已预留 <span className="font-mono">{executionPoints(board.wallet.heldUnits)}</span></p>
        ) : <p>钱包尚不可用，设置上限不会开通付费调用。</p>}
        <p className="text-xs text-muted-foreground">
          设为 0 会停止该范围的新付费。调整不发放积分，保留原有用量和预留。实际可用还受其他预算、批次期限和用途限制。
        </p>
      </div>
      {(changed || unconfirmed) && (
        <div role="alert" className="grid gap-2">
          <p>{changed ? "预算或范围已更新，已保留输入。请核对最新上限、已用和预留。"
            : "本次保存尚未确认，已保留输入。请先核对操作回执与最新预算，勿重复提交。"}</p>
          <Button type="button" variant="outline" disabled={pending || saving}
            onClick={() => { setBase(row); setUnconfirmed(false); }}>
            已核对，继续编辑
          </Button>
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" disabled={saving} onClick={close}>取消</Button>
        <Button type="submit" disabled={disabled}>{saving ? "保存中…" : "保存上限"}</Button>
      </div>
    </form>
  );
}

const pageSize = 6;

export function BudgetLimits(props: ExecutionBoardProps) {
  const { board, pending } = props;
  const [scope, setScope] = useState("");
  const [search, setSearch] = useState("");
  const [count, setCount] = useState(pageSize);
  const [editing, setEditing] = useState<string | null>(null);
  const editable = canSetBudget(board, Date.now());
  const reduceOnly = overSeats(board);
  const rows = useMemo(() => indexBudgets(board), [board]);
  const selected = editing === null ? undefined : rows.get(editing);
  const matching = useMemo(() => filterBudgets(rows.values(), scope, search), [scope, search, rows]);

  if (!board.subscription && !rows.size) return null;
  return (
    <Card className="min-w-0 gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">积分预算</h3>
        {!editable && <Badge variant="outline">只读</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">
        企业、任务组和任务都须设置预算。组内任务共用组上限，跨部门只扣一次。已用与预留合计达 80% 提醒，达 100% 停止新付费，已有预留仅按原上限收尾。
      </p>
      {editable && reduceOnly && <p className="text-destructive">名额超限期间不能提高预算。未设预算的范围只可设为 0。</p>}
      {editing !== null && selected?.selectable && editable ? (
        <BudgetEditor key={editing} {...props} row={selected} close={() => setEditing(null)} />
      ) : (
        <>
          {editing !== null && <p role="alert">该范围当前不可编辑，请重新核对订阅与权限。</p>}
          {rows.size === 0 ? (
            <p>{editable ? "暂无可设置的范围，请核对成员与已批准的任务卡。" : "暂无可查看的预算。订阅生效后才能设置上限。"}</p>
          ) : (
            <>
              <div className="flex flex-col gap-2 @md:flex-row">
                <NativeSelect className="min-w-0 text-base @md:w-auto" aria-label="预算范围" value={scope}
                  onChange={event => { setScope(event.target.value); setCount(pageSize); }}>
                  <option value="">全部范围</option>
                  {Object.entries(scopeNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
                </NativeSelect>
                <Input type="search" autoComplete="off" aria-label="查找预算" placeholder="查找名称或编号" value={search}
                  onChange={event => { setSearch(event.target.value); setCount(pageSize); }} />
              </div>
              {matching.length === 0 && <p>没有匹配的预算范围，请调整筛选条件。</p>}
              <ul className="grid min-w-0 gap-3">
                {matching.slice(0, count).map(row => (
                  <li key={row.key} className="grid min-w-0 gap-2 border-t pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="min-w-0 font-medium">{scopeNames[row.scope]} · {row.label}</h4>
                      {editable && row.selectable ? (
                        <Button type="button" variant="outline" size="sm" disabled={pending}
                          aria-label={`${row.budget ? "调整" : "设置"}${scopeNames[row.scope]} ${row.label} 的上限`}
                          onClick={() => setEditing(row.key)}>
                          {row.budget ? "调整上限" : "设置上限"}
                        </Button>
                      ) : <Badge variant="outline">只读</Badge>}
                    </div>
                    {row.budget ? <BudgetAmounts budget={row.budget} />
                      : <span className="text-xs text-muted-foreground">尚未设置</span>}
                  </li>
                ))}
              </ul>
              {matching.length > count && (
                <Button type="button" variant="ghost" onClick={() => setCount(count + pageSize)}>
                  查看更多（还有 {matching.length - count} 项）
                </Button>
              )}
            </>
          )}
        </>
      )}
    </Card>
  );
}
