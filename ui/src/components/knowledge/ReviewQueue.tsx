import { useMemo, type ReactNode } from "react";
import { currentAccess } from "@/api/knowledge";
import { CollectionToolbar } from "@/components/CollectionToolbar";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { formatNumber } from "@/lib/utils";
import { reviewRows, reviewStates, rowLabel, type Index, type Row } from "./model";

export type ReviewFilter = { query: string; state: "all" | keyof typeof reviewStates };
export const allRows: ReviewFilter = { query: "", state: "all" };

export function ReviewQueue({ index, row, filter, onFilter, onSelect, disabled, children }: {
  index: Index; row?: Row; filter: ReviewFilter; onFilter: (filter: ReviewFilter) => void;
  onSelect: (id: string) => void; disabled: boolean; children: ReactNode;
}) {
  const { board } = index;
  const rows = useMemo(() => reviewRows(index), [index]);
  const multiple = board.canManage && rows.length > 1;
  const { query, state } = multiple ? filter : allRows;
  const { matches, counts, options } = useMemo(() => {
    const text = query.trim().normalize("NFC").toLowerCase();
    const number = /^r?\d+$/.test(text) ? Number(text.replace(/^r/, "")) : null;
    const counts = { changed: 0, visible: 0, missing: 0, incomplete: 0, all: 0 };
    const matches = rows.filter(item => {
      if (text && item.row.lineNo !== number && !item.sku.includes(text)) return false;
      counts.all++;
      if (item.state) counts[item.state]++;
      return state === "all" || state === item.state;
    });
    const options = matches.map(({ row: line, state: status }) =>
      <option key={line.lineId} value={line.lineId}>
        {rowLabel(line)}{status && " · " + reviewStates[status]} · {line.sku} · {formatNumber(line.quantity)} {line.unit}
      </option>);
    return { matches, counts, options };
  }, [rows, query, state]);
  // Filtering never changes the active editor. After a successful write its
  // row may leave this filter, so continue from its place in signed-line order.
  const { current, included, following } = useMemo(() => {
    const current = rows.find(item => item.row.lineId === row?.lineId);
    const following = matches.find(item => item.position > (current?.position ?? -1));
    return { current, included: !!current && matches.includes(current), following };
  }, [rows, matches, row]);
  if (!currentAccess(board)) return null;
  const next = following ?? matches[0];
  const filtered = query !== "" || state !== "all";
  return <>
    <fieldset disabled={disabled} className="grid min-w-0 gap-2">
      {multiple && <CollectionToolbar ariaLabel="筛选签验行"
        search={<ToolbarSearch label="查找签验行" placeholder="行号或 SKU" clearLabel="清除查找内容"
          query={query} onQueryChange={value => onFilter({ ...filter, query: value })} />}
        controls={<NativeSelect aria-label="按留档状态筛选" className="h-11 w-auto max-w-full text-base md:text-sm"
          value={state} onChange={event => onFilter({ ...filter, state: event.target.value as ReviewFilter["state"] })}>
          <option value="all">全部状态 {counts.all}</option>
          {Object.entries(reviewStates).map(([key, label]) =>
            <option key={key} value={key}>{label} {counts[key as keyof typeof reviewStates]}</option>)}
        </NativeSelect>} />}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <NativeSelect aria-label="已验收明细" className="h-11 min-w-0 flex-1 text-base md:text-sm"
          value={included ? row?.lineId : ""} disabled={disabled || !matches.length}
          onChange={event => onSelect(event.target.value)}>
          <option value="" disabled>选择签验行</option>
          {options}
        </NativeSelect>
        {multiple && <Button type="button" className="h-11" variant="outline"
          disabled={disabled || !next || next === current} onClick={() => onSelect(next.row.lineId)}>
          {next && !following && next !== current ? "回到首行" : "下一行"}
        </Button>}
      </div>
      {multiple && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span role="status">{matches.length ? `匹配 ${matches.length} / ${rows.length} 行` : "没有匹配的签验行"}
          {current && !included && ` · ${rowLabel(current.row)} 在筛选范围外`}</span>
        {filtered && <Button type="button" size="xs" variant="link" onClick={() => onFilter(allRows)}>清除筛选</Button>}
      </div>}
    </fieldset>
    {board.canManage && <p className="text-xs text-muted-foreground">
      {included && current?.reason}
      {board.moreDecisions && "仅显示部分历史，未见留档的行可能已有记录。"}
      最新可见留档的回看结果不能替代当下核对。
    </p>}
    <fieldset className="min-w-0" hidden={!included} inert={!included} disabled={!included}>{children}</fieldset>
  </>;
}
