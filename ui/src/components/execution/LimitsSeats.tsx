import { useMemo, useState } from "react";
import type { ExecutionSubscription } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { NavLink } from "@/lib/router";
import { seatLists, type Seat } from "./limits-model";

interface SeatListProps {
  name: string;
  seats: Seat[];
  count: number;
  limit: number;
}

function SeatList({ name, seats, count, limit }: SeatListProps) {
  const [kept, setKept] = useState<Set<string>>(() => new Set());
  const [search, setSearch] = useState("");
  const [size, setSize] = useState(6);
  const selected = useMemo(() => seats.filter(seat => kept.has(seat.id)).length, [seats, kept]);
  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const seat of seats) {
      const name = seat.name.trim();
      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
    }
    return duplicates;
  }, [seats]);
  const matches = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query ? seats.filter(seat => seat.name.toLowerCase().includes(query) || seat.id.toLowerCase().includes(query)) : seats;
  }, [search, seats]);

  if (!count && !seats.length) return null;
  return (
    <section className="grid min-w-0 content-start gap-2" aria-label={`${name}名额`}>
      <h4 className="font-medium">{name} · 拟保留 <span className="font-mono">{selected} / {limit}</span></h4>
      {seats.length !== count && <p className="text-muted-foreground">可见名单与占用数不一致，请刷新核对后再调整。</p>}
      {(seats.length > 6 || search) && (
        <Input type="search" aria-label={`查找${name}`} placeholder="查找名称或编号" autoComplete="off"
          value={search} onChange={event => { setSearch(event.target.value); setSize(6); }} />
      )}
      {!matches.length && <p className="text-muted-foreground">没有匹配的可见对象。</p>}
      {matches.slice(0, size).map(seat => (
        <label key={seat.id} className="flex min-w-0 items-center gap-2 py-1">
          <Checkbox checked={kept.has(seat.id)} disabled={!kept.has(seat.id) && selected >= limit}
            onCheckedChange={checked => setKept(previous => {
              const next = new Set(previous);
              if (checked === true) next.add(seat.id);
              else next.delete(seat.id);
              return next;
            })} />
          <span className="grid min-w-0 gap-1">
            <span>{seat.name.trim() || seat.id}</span>
            {seat.name.trim() && duplicateNames.has(seat.name.trim()) && (
              <span className="font-mono text-xs text-muted-foreground">{seat.id}</span>
            )}
            <Badge variant={seat.handoff === "pending" ? "secondary" : "outline"}>
              {seat.handoff === "pending" ? "有可见在途事项" : "交接状态待核实"}
            </Badge>
          </span>
        </label>
      ))}
      {matches.length > size && (
        <Button type="button" variant="ghost" onClick={() => setSize(size + 6)}>查看更多{name}</Button>
      )}
      {selected > 0 && (
        <Button type="button" variant="outline" onClick={() => setKept(new Set())}>清除{name}勾选</Button>
      )}
    </section>
  );
}

export function LimitsSeats({ options, sub, over }: {
  options: Seat[]; sub: ExecutionSubscription; over: boolean;
}) {
  const { loaded, hidden } = useHiddenSettings();
  const lists = useMemo(() => seatLists(options), [options]);
  if (!over && !options.length && !sub.memberCount && !sub.agentCount) return null;
  return (
    <div className="grid min-w-0 gap-2">
      {over && <p role="alert" className="text-destructive">名额超限，暂停扩容。请先确定保留的成员和常驻 AI。</p>}
      <details open={over}>
        <summary className="cursor-pointer font-medium">核对名额与在途交接</summary>
        <div className="grid min-w-0 gap-3 pt-2">
          <p>勾选拟保留的对象，仅供本页核对。离开后选择会清空，不会自动停用或移交。</p>
          <div className="grid min-w-0 gap-4 @2xl:grid-cols-2">
            <SeatList name="成员" seats={lists.member} count={sub.memberCount} limit={sub.memberLimit} />
            <SeatList name="常驻 AI" seats={lists.agent} count={sub.agentCount} limit={sub.agentLimit} />
          </div>
          <p>请在协作工作台确认接收人已接手，再调整名额。结果未明的调用先核对回执，避免重复执行。</p>
          <nav className="flex flex-wrap gap-3" aria-label="名额与任务移交">
            <NavLink className="underline" to="/coordination">核对任务</NavLink>
            {loaded && !hidden.has("company.members") && (
              <NavLink className="underline" to="/company/settings/members">管理成员</NavLink>
            )}
            <NavLink className="underline" to="/agents/all">查看常驻 AI</NavLink>
          </nav>
        </div>
      </details>
    </div>
  );
}
