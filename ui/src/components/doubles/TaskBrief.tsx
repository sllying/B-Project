import { useEffect, useMemo, useReducer, useState } from "react";
import type { CoordinationBoard } from "@paperclipai/shared";
import { ChevronRight } from "lucide-react";
import { quoteNumber } from "@/components/coordination/plan-model";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { NativeSelect } from "@/components/ui/select";
import { coordinationError, useBoardContent, type useCoordinationBoard } from "@/hooks/useCoordination";
import type { TaskBriefEntry } from "./TaskBriefEntry";
import { currentBriefSource, taskBriefSource, taskBriefTargets, type BriefSource, type BriefTarget } from "./TaskBriefScope";

type Props = {
  board: CoordinationBoard;
  session: ReturnType<typeof useCoordinationBoard>;
  task: string;
  setTask: (text: string) => void;
  disabled: boolean;
  shortcut?: { initialBrief: TaskBriefEntry | null; canOpen: () => boolean };
};

const templates = [
  { name: "询价补件", text: "请逐行检查品号与规格、数量与单位、来源与版本。列出缺项、需补的材料，并把每个缺项写成一句便于答复的问题。资料不足时标为待确认，不要猜填。" },
  { name: "逐行核对", text: "请按行号核对原品号与规范品号的对应关系、数量和单位。重复行分别保留，逐行标明一致、有差异或待核及理由，最后汇总各类行数。没有依据的行列为待核。" },
  { name: "交接清单", text: "请分已完成、待接手和待确认三组列出交接清单。每个未结事项写明下一步、所需材料和复查节点，缺少的信息留待接手时确认。" },
  { name: "工作小结", text: "请用三段概括本次进展、主要阻碍和下一步安排。把已提交与已验收的成果分开统计，单列尚未确认的结果，不推算完成量。" },
];

const pageSize = 12;
const limit = 1000;
type Batch = { selected: Set<number>; page: number };

function BatchLines({ source, batch, change }: {
  source: BriefSource;
  batch: Batch;
  change: (next: Batch) => void;
}) {
  const { page, selected } = batch;
  const lines = source.rows.slice(page * pageSize, (page + 1) * pageSize);
  const pages = Math.ceil(source.rows.length / pageSize);
  function toggle(numbers: number[], include: boolean) {
    const next = new Set(selected);
    for (const number of numbers) {
      if (include) next.add(number);
      else next.delete(number);
    }
    change({ ...batch, selected: next });
  }
  const all = lines.every(row => selected.has(row.lineNo));
  return <section aria-label="选择询价行" className="grid min-w-0 gap-1">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm tabular-nums">已选 {selected.size} / {source.rows.length} 行</span>
      <Button type="button" size="sm" variant="ghost" onClick={() => toggle(lines.map(row => row.lineNo), !all)}>
        {all && "取消"}{pages > 1 ? "全选本页" : "全选"}
      </Button>
    </div>
    <div className="grid min-w-0 grid-cols-2 gap-x-2 sm:grid-cols-3">
      {lines.map(({ lineNo, version }) => <label key={lineNo}
        className="flex min-h-11 cursor-pointer items-center gap-2 text-sm wrap-anywhere">
        <Checkbox checked={selected.has(lineNo)} onCheckedChange={value => toggle([lineNo], value === true)} />
        <span><span className="font-mono">{quoteNumber(lineNo)}</span> · 版本 {version}</span>
      </label>)}
    </div>
    {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" size="sm" variant="outline" disabled={!page}
        onClick={() => change({ ...batch, page: page - 1 })}>上一页</Button>
      <span className="text-xs tabular-nums">{page + 1} / {pages}</span>
      <Button type="button" size="sm" variant="outline" disabled={page + 1 === pages}
        onClick={() => change({ ...batch, page: page + 1 })}>下一页</Button>
    </div>}
  </section>;
}

type PreviewProps = {
  task: string;
  template: string;
  apply: (text: string) => void;
  disabled?: boolean;
  source?: BriefSource;
};

function Preview({ task, template, apply, disabled, source }: PreviewProps) {
  const [batch, setBatch] = useState<Batch>(() => ({ page: 0, selected: new Set() }));
  const lines = useMemo(() => source?.rows.filter(row => batch.selected.has(row.lineNo))
    .map(row => `${quoteNumber(row.lineNo)}（版本 ${row.version}）`).join("、"), [source, batch.selected]);
  const separator = task && !task.endsWith("\n") ? "\n" : "";
  const addition = source && !lines ? "" : separator + template + (lines ? `\n仅处理 ${lines}。` : "");
  const total = task.length + addition.length;
  const overflow = total > limit;

  return <>
    {source && <BatchLines source={source} batch={batch} change={setBatch} />}
    {addition ? <div className="grid min-w-0 gap-1">
      <span className="text-xs text-muted-foreground">{task ? "待追加内容" : "待填入内容"}</span>
      <output aria-label="任务预览" className="max-h-40 overflow-y-auto rounded-md bg-muted p-2 text-sm whitespace-pre-wrap wrap-anywhere">
        {addition}
      </output>
    </div> : <p className="text-sm text-muted-foreground">请至少勾选一行，或选择「只用模板」。</p>}
    {overflow && <p role="alert" className="text-sm text-destructive">
      总长超过 {limit} 字，请精简任务{source && "或减少所选行"}后再试。
    </p>}
    <div className="flex flex-wrap items-center justify-end gap-2">
      {addition && <span className="font-mono text-xs text-muted-foreground">{total}/{limit}</span>}
      <Button type="button" variant="outline" size="sm" disabled={disabled || !addition || overflow} onClick={() => {
        if (!disabled && addition && !overflow) apply(task + addition);
      }}>{task ? "追加到任务" : "填入任务"}</Button>
    </div>
  </>;
}

function CardBrief({ session, board, task, setTask, template, target, clear }: Props & {
  template: string;
  target: BriefTarget;
  clear: () => void;
}) {
  const { detail, fetching, error } = useBoardContent(session, board, target.issue.id, false);
  const pending = fetching || session.fetching;
  const source = useMemo(() => pending || error ? null : taskBriefSource(target, detail, Date.now()),
    [target, detail, pending, error]);
  if (error) return <p role="alert">{coordinationError(error)} 请重新选择责任卡。</p>;
  if (pending) return <p role="status">正在核对可用行号和版本…</p>;
  if (!source) return <p role="status">没有可核对的当前行，请重新选择责任卡或只用模板。</p>;

  // A different input intersection, even with the same visible row numbers,
  // must start with an empty selection. Failed or suspended reads unmount it.
  return <Preview key={source.revision} source={source} task={task} template={template} apply={text => {
    if (!currentBriefSource(session, target, source)) return clear();
    setTask(text);
  }} />;
}

function BriefEditor(props: Props & { targets: BriefTarget[]; initialSelection?: string }) {
  const { targets, task, setTask } = props;
  const [template, choose] = useState<(typeof templates)[number]>();
  const [selection, select] = useState(props.initialSelection);
  const [changed, setChanged] = useState(false);
  const index = selection ? targets.findIndex(item => item.revision === selection) : -1;
  const target = targets[index];
  function clear() {
    select(undefined);
    choose(undefined);
    setChanged(true);
  }
  // Never silently downgrade a scoped preview to a generic one on refresh.
  if (selection && !target) clear();

  return <div className="grid min-w-0 gap-2">
    {target && !template && <p className="text-sm text-muted-foreground">
      已选 {target.issue.identifier || "责任卡"}。请选择模板，再勾选询价行。
    </p>}
    <div role="group" aria-label="选择工作模板" className="flex flex-wrap gap-2">
      {templates.map(item => <Button key={item.name} type="button" size="sm"
        variant={template === item ? "secondary" : "outline"} aria-pressed={template === item}
        onClick={() => { choose(item); setChanged(false); }}>{item.name}</Button>)}
    </div>
    {changed && <p role="status">可办理的范围已变化，已清空选择。请重新选择模板。</p>}
    {template && <>
      {targets.length > 0 && <label className="grid min-w-0 gap-1 text-sm">
        按责任卡选行（可选）
        <NativeSelect className="min-w-0 text-base md:text-sm" autoComplete="off" value={index + 1} disabled={props.session.fetching}
          onChange={event => select(targets[Number(event.target.value) - 1]?.revision)}>
          <option value={0}>只用模板</option>
          {targets.map(({ issue }, i) => <option key={i} value={i + 1}>
            {issue.identifier || `责任卡 ${i + 1}`}
          </option>)}
        </NativeSelect>
      </label>}
      {target
        ? <CardBrief {...props} key={target.revision} target={target} template={template.text} clear={clear} />
        : <Preview task={task} template={template.text} apply={setTask} disabled={props.session.fetching} />}
    </>}
  </div>;
}

type Panel = { state: "closed" | "offer" | "unavailable" } | { state: "open"; initialSelection?: string };

export function TaskBrief(props: Props) {
  const { board, session, disabled, shortcut } = props;
  const request = shortcut?.initialBrief;
  const [panel, setPanel] = useState<Panel>(() => ({ state: request && !props.task ? "offer" : "closed" }));
  const [tick, refresh] = useReducer(value => value + 1, 0);
  const access = board.accessExpiresAt === null ? Infinity : Date.parse(board.accessExpiresAt);
  const locked = disabled || session.checking || session.suspended || !!session.error || !(access > Date.now());
  const open = !locked && panel.state === "open" ? panel : null;
  const needed = !!open || panel.state === "offer";
  const targets = useMemo(() => needed ? taskBriefTargets(board, Date.now()) : [], [board, needed, tick]);
  // Pin the first personal projection. A later update must never turn a stale
  // location into a new suggestion, even if the same issue becomes eligible.
  const [initialRevision] = useState(() => request && targets.find(({ card }) =>
    card.issueId === request.issueId && card.version === request.version)?.revision);
  const candidate = panel.state === "offer" && initialRevision
    ? targets.find(target => target.revision === initialRevision) : undefined;
  if ((panel.state === "offer" || panel.state === "unavailable") && (!shortcut || props.task)) setPanel({ state: "closed" });
  else if (panel.state === "offer" && !candidate) setPanel({ state: "unavailable" });
  if (locked && panel.state === "open" && panel.initialSelection) setPanel({ state: "closed" });
  const deadline = targets.reduce((first, target) => Math.min(first, target.until), access);
  useEffect(() => {
    if (!needed || !Number.isFinite(deadline)) return;
    const timer = setTimeout(refresh, Math.min(2147483647, Math.max(0, deadline - Date.now())));
    return () => clearTimeout(timer);
  }, [needed, deadline, tick]);

  return <div className="grid min-w-0 gap-2">
    {panel.state === "unavailable" && !locked && <p role="status" className="text-sm text-muted-foreground">
      链接中的责任卡已更新或暂不可办理，请回协作工作台核对。
    </p>}
    {candidate && !locked && !session.fetching && <Button type="button" size="sm" variant="outline"
      className="h-auto min-h-11 max-w-full justify-self-start whitespace-normal wrap-anywhere" onClick={() => {
        setPanel(Date.now() < candidate.until && shortcut?.canOpen()
          ? { state: "open", initialSelection: candidate.revision } : { state: "unavailable" });
      }}>
      选择 {candidate.issue.identifier || "这张责任卡"} 并展开模板
    </Button>}
    <Button type="button" size="sm" variant="ghost" className="justify-self-start" aria-expanded={!!open}
      disabled={locked} onClick={() => setPanel(open ? { state: "closed" } : { state: "open" })}>
      岗位工作模板<ChevronRight aria-hidden className={open ? "rotate-90" : undefined} />
    </Button>
    {open && <BriefEditor {...props} targets={targets} initialSelection={open.initialSelection} setTask={text => {
      if (locked || !(Date.now() < access)) return refresh();
      props.setTask(text);
      setPanel({ state: "closed" });
    }} />}
  </div>;
}
