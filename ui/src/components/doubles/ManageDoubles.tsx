import { useState, type FormEvent } from "react";
import { ChevronRight, UsersRound } from "lucide-react";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { formatDateTime } from "@/lib/utils";
import { activeBinding, validUntil } from "../coordination/people-scope";
import type { DoubleBinding } from "./access";

type Props = Pick<CoordinationProps, "board" | "pending" | "run">;
const instructions = "根据岗位职责和用户提供的信息整理要点，起草可直接修改的中文文本。信息不足时列出待确认的问题，不编造事实或承诺。";

function nextYear() {
  const date = new Date();
  const month = date.getMonth();
  date.setFullYear(date.getFullYear() + 1);
  if (date.getMonth() !== month) date.setDate(0);
  return toDateTimeLocalValue(date.toISOString());
}

export function CreateDouble({ board, pending, run, onClose }: Props & { onClose: () => void }) {
  const { memberName } = useBoardLabels(board);
  const [expires] = useState(nextYear);
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const available = board.members.some(item => item.userId === target);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !board.canBind) return;
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const position = field("position");
    const double = { name: field("name"), instructions: field("instructions") };
    const expiresAt = validUntil(field("expiresAt"));
    if (!available) return setError("请选择当前企业的在职成员。");
    if (!position || !double.name || !double.instructions) return setError("请填写岗位、替身名称和职责。");
    if (!expiresAt || toDateTimeLocalValue(expiresAt) !== field("expiresAt")) return setError("请选择未来的到期时间。");
    setError("");
    await run({
      action: "bind", expectedVersion: 0, userId: target, position, role: "primary",
      agentId: null, issueId: null, expiresAt, double,
    }, onClose);
  }

  return <Card className="min-w-0 gap-3 p-4">
    <h2 className="font-semibold">新建替身</h2>
    <form className="grid min-w-0 gap-4" autoComplete="off" onSubmit={submit}>
      <fieldset disabled={pending} className="grid min-w-0 gap-3 @lg:grid-cols-2">
        <legend className="sr-only">替身授权</legend>
        <label className="grid min-w-0 gap-1.5">企业成员
          <NativeSelect className="min-w-0 text-base md:text-sm" required value={available ? target : ""}
            onChange={event => setTarget(event.target.value)}>
            <option value="">选择成员</option>
            {board.members.map(member => <option key={member.userId} value={member.userId}>
              {memberName(member.userId)}{member.userId === board.userId && "（本人）"}
            </option>)}
          </NativeSelect>
        </label>
        <label className="grid min-w-0 gap-1.5">岗位
          <Input name="position" required maxLength={100} placeholder="填写成员的实际岗位" />
        </label>
        <label className="grid min-w-0 gap-1.5">替身名称
          <Input name="name" required maxLength={64} placeholder="给替身取个名字" />
        </label>
        <label className="grid min-w-0 gap-1.5">到期时间（本地时间）
          <Input type="datetime-local" name="expiresAt" required defaultValue={expires} />
        </label>
        <label className="grid min-w-0 gap-1.5 @lg:col-span-2">岗位职责
          <Textarea name="instructions" required defaultValue={instructions} maxLength={1200} spellCheck={false}
            className="max-h-60 min-h-24 overflow-y-auto" />
          <span className="text-xs text-muted-foreground">请描述工作范围和输出要求，勿填写密码、客户资料等机密信息。</span>
        </label>
      </fieldset>
      {!board.members.length && <p>当前企业没有可选成员，请先邀请员工加入。</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex items-center justify-between gap-2">
        <Button size="sm" type="button" variant="ghost" disabled={pending} onClick={onClose}>取消</Button>
        <Button size="sm" type="submit" disabled={pending || !available}>创建替身</Button>
      </div>
    </form>
  </Card>;
}

export function CompanyDoubles({ board, pending, run, doubles }: Props & { doubles: DoubleBinding[] }) {
  const { memberName } = useBoardLabels(board);
  const [confirm, setConfirm] = useState<DoubleBinding | null>(null);
  return <details className="group min-w-0 border-t pt-4" onToggle={event => {
    if (!event.currentTarget.open) setConfirm(null);
  }}>
    <summary className="flex cursor-pointer items-center gap-2 font-medium">
      <UsersRound aria-hidden className="size-4" />企业替身
      <span className="font-mono text-xs text-muted-foreground">{doubles.length}</span>
      <ChevronRight aria-hidden className="size-4 text-muted-foreground group-open:rotate-90" />
    </summary>
    <ul className="grid min-w-0 divide-y">
      {doubles.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="grid min-w-0 gap-1">
          <p className="font-medium">{item.double.name} · {item.position}</p>
          <p className="text-xs text-muted-foreground">{memberName(item.userId)}{item.userId === board.userId && "（本人）"}
            {" · "}<time className="font-mono" dateTime={item.expiresAt}>{formatDateTime(item.expiresAt)}</time> 到期
          </p>
        </div>
        {item.canRevoke && (confirm?.id === item.id && confirm.version === item.version
          ? <div className="flex flex-wrap items-center gap-2">
            <span>撤销后该成员将立即失去使用权限。</span>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirm(null)}>取消</Button>
            <Button size="sm" variant="destructive" disabled={pending} onClick={() => {
              if (!activeBinding(item, Date.now())) return setConfirm(null);
              void run({ action: "revokeBinding", bindingId: item.id, expectedVersion: item.version }, () => setConfirm(null));
            }}>确认撤销</Button>
          </div>
          : <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirm(item)}>撤销</Button>)}
      </li>)}
    </ul>
  </details>;
}
