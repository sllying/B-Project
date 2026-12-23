import { useId, useLayoutEffect, useMemo, useState } from "react";
import type { CoordinationNote } from "@paperclipai/shared";
import { ChevronRight } from "lucide-react";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { Button } from "@/components/ui/button";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { buildLineDiff } from "@/lib/line-diff";

export type ComparisonAccess = {
  until: number;
  canOpen: (notes?: CoordinationNote[]) => boolean;
};

// Keep only the mounted disclosure's opaque ID. A filtered version, a new
// head or a suspended editor must never restore a previously opened diff.
export function useDraftComparisons(access?: ComparisonAccess, notes?: CoordinationNote[]) {
  const [active, select] = useState<string>();
  const until = access?.until;
  useLayoutEffect(() => {
    if (!active) return;
    if (until === undefined) return select(undefined);
    return scheduleExecutionDeadline(until, () => select(undefined));
  }, [active, until]);
  if (!access || !(Date.now() < access.until)) return;
  return {
    active,
    toggle(id: string) {
      select(id !== active && Date.now() < access.until && access.canOpen(notes) ? id : undefined);
    },
  };
}

type Props = {
  group: NonNullable<ReturnType<typeof useDraftComparisons>>;
  label: string;
  before: string;
  after: string;
  from: string;
  to: string;
  hint?: string;
};

export function DraftComparison({ group, label, before, after, from, to, hint }: Props) {
  const id = useId();
  const open = group.active === id;
  return <div className={`${ANALYTICS_NO_CAPTURE_CLASS} grid min-w-0 gap-2`}>
    <Button size="sm" type="button" variant="ghost" className="justify-self-start" aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => group.toggle(id)}>
      {label}<ChevronRight aria-hidden className={open ? "rotate-90" : undefined} />
    </Button>
    {open && <section id={id} aria-label="草稿差异对照" className="grid min-w-0 gap-2 text-sm">
      <h4 className="font-medium wrap-anywhere">旧 · {from} → 新 · {to}</h4>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      <Changes before={before} after={after} />
    </section>}
  </div>;
}

// The native LCS allocates (oldLines + 1) × (newLines + 1) cells. A combined
// bound of 160 lines caps it at 6,561 cells and at most 160 rendered rows.
const rowBudget = 160;
const markers = { removed: "− 删除", added: "+ 新增", context: "= 相同" };

function Changes({ before, after }: Pick<Props, "before" | "after">) {
  const rows = useMemo(() => {
    if (before === after) return [];
    if (before.length + after.length > 8000
      || before.split("\n", rowBudget).length + after.split("\n", rowBudget).length > rowBudget) return null;
    return buildLineDiff(before, after);
  }, [before, after]);

  if (!rows) return <>
    <p className="text-xs text-muted-foreground">内容较长，改为全文对照，未省略内容。</p>
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
      {[before, after].map((text, index) => <div key={index} className="grid min-w-0 content-start gap-1">
        <h5 className="text-xs font-medium">{index ? "新内容" : "旧内容"}</h5>
        <p tabIndex={0} className="max-h-64 overflow-y-auto rounded-md bg-muted p-2 whitespace-pre-wrap wrap-anywhere">{text}</p>
      </div>)}
    </div>
  </>;
  if (!rows.length) return <p className="text-muted-foreground">两份内容相同。</p>;
  return <div tabIndex={0} className="min-w-0 max-h-72 overflow-y-auto rounded-md border">
    <table aria-label="逐行变化" className="w-full table-fixed text-left leading-6">
      <thead className="sticky top-0 bg-background text-xs text-muted-foreground">
        <tr><th className="w-9 text-center">旧行</th><th className="w-9 text-center">新行</th>
          <th className="w-14">变化</th><th>正文</th></tr>
      </thead>
      <tbody>{rows.map(({ kind, oldLineNumber, newLineNumber, text }, index) =>
        <tr key={index} className={kind === "removed" ? "bg-destructive/10" : kind === "added" ? "bg-primary/10" : undefined}>
          <td className="text-center align-top font-mono text-xs leading-6 text-muted-foreground">{oldLineNumber}</td>
          <td className="text-center align-top font-mono text-xs leading-6 text-muted-foreground">{newLineNumber}</td>
          <td className="align-top text-xs leading-6">{markers[kind]}</td>
          <td className="min-w-0 pr-2 align-top whitespace-pre-wrap wrap-anywhere">{text}</td>
        </tr>)}</tbody>
    </table>
  </div>;
}
