import { useMemo, useState } from "react";
import type { CoordinationBoard, CoordinationCardDetail } from "@paperclipai/shared";
import { quoteNumber } from "@/components/coordination/plan-model";

type Lines = CoordinationBoard["issues"][number]["quoteLines"];

function EvidenceVersions({ detail, lines }: { detail: CoordinationCardDetail; lines: Lines }) {
  const byId = useMemo(() => new Map(lines?.map(line => [line.id, line])), [lines]);
  return <ol className="grid min-w-0 gap-1">
    {detail.spec.inputs.map((input, index) => {
      const line = byId.get(input.lineId);
      return <li key={input.lineId} className="font-mono">
        {line ? quoteNumber(line.lineNo) : `第 ${index + 1} 项`} · 行版本 {input.version} · 证据版本 {input.evidence.version}
        {line?.version !== input.version && "（已变更或当前行不可见）"}
      </li>;
    })}
  </ol>;
}

// Local P2 references only. The model preview and the command body never
// receive these rows, evidence labels or the human takeover record.
export function ExecutionHandoff({ detail, lines }: { detail: CoordinationCardDetail; lines: Lines }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section aria-label="人工接管核对" className="grid min-w-0 gap-2">
      <details onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer font-medium">
          人工核对 · 任务版本 {detail.version} · 冻结 {detail.spec.inputs.length} 行（证据版本不发送给模型）
        </summary>
        {expanded && <EvidenceVersions detail={detail} lines={lines} />}
      </details>
      <p className="text-muted-foreground">
        {detail.takeover ? "已有接管记录，请对照最后完成节点和未决动作。" : "尚无接管记录。"}
        {detail.actions.includes("takeover") ? "可在「任务协作」的「人工接管资料」中暂停并接管。"
          : detail.actions.includes("resume") ? "请在「任务协作」中核实在途结果，再决定是否恢复办理。"
          : "可在「任务协作」中查看人工接管资料。"}
        暂停任务不会撤回已发出的调用。
      </p>
    </section>
  );
}
