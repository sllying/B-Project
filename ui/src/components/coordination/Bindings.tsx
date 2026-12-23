import { useMemo, useState, type FormEvent } from "react";
import { UsersRound } from "lucide-react";
import { coordinationBindingRoleSchema, type CoordinationBinding } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { formatDateTime } from "@/lib/utils";
import { activeBinding, agentLabels, bindingIssueLabels, bindingRoleLabel, validUntil } from "./people-scope";

type BindingProps = Pick<CoordinationProps, "board" | "pending" | "run"> & { now: number };

export function Bindings({ board, pending, run, now }: BindingProps) {
  const { memberName, issueName } = useBoardLabels(board);
  const agents = useMemo(() => agentLabels(board.agents), [board.agents]);
  const issues = useMemo(() => bindingIssueLabels(board), [board]);
  const [form, setForm] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<CoordinationBinding | null>(null);
  const active = board.bindings.filter(binding => activeBinding(binding, now));
  const canAddBackup = (binding: CoordinationBinding) => board.canBind && (binding.role === "primary" || binding.role === "use")
    && (!binding.issueId || issues.has(binding.issueId)) && (!binding.agentId || agents.has(binding.agentId));
  const creating = board.canBind && (form === "new" || active.some(binding => binding.id === form && canAddBackup(binding)));

  return (
    <Card className="min-w-0 gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <UsersRound aria-hidden className="size-4" />部门与岗位
        </h3>
        {board.canBind && !creating && (
          <Button type="button" size="sm" disabled={pending} onClick={() => { setRevoking(null); setForm("new"); }}>
            新增岗位绑定
          </Button>
        )}
      </div>
      <p className="text-muted-foreground">
        替岗需在计划中指定同岗位、同智能体且范围有效的备岗，由本人接收转交。绑定不会自动接管任务。
      </p>
      {board.canBind && form === "new" && (
        <BindingForm board={board} issues={issues} agents={agents} run={run} pending={pending} onClose={() => setForm(null)} />
      )}
      {!active.length && <p>当前没有可见的有效岗位。{board.canBind && "可先绑定真人，稍后再配置智能体。"}</p>}
      <ul className="grid min-w-0 gap-3 @3xl:grid-cols-2">
        {active.map(binding => {
          const confirm = revoking?.id === binding.id && revoking.version === binding.version;
          return (
            <li key={binding.id} className="grid min-w-0 content-start gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="font-medium">{binding.position}</strong>
                <Badge variant="outline">{bindingRoleLabel[binding.role]}</Badge>
                {binding.userId === board.userId && <Badge variant="secondary">本人</Badge>}
              </div>
              <p>{memberName(binding.userId)} · {binding.agentId ? agents.get(binding.agentId) || "智能体不可用" : "真人协作"}</p>
              <p>{binding.issueId ? issues.get(binding.issueId) ?? issueName(binding.issueId) : "公司范围，仍需任务权限"}</p>
              <p className="text-muted-foreground">
                到期于 <time className="font-mono">{formatDateTime(binding.expiresAt)}</time>
                {" · "}版本 {binding.version}
              </p>
              {!creating && !confirm && (
                <div className="flex flex-wrap gap-2">
                  {canAddBackup(binding) && (
                    <Button type="button" variant="outline" size="sm" disabled={pending}
                      onClick={() => { setRevoking(null); setForm(binding.id); }}>添加同岗备岗</Button>
                  )}
                  {binding.canRevoke && (
                    <Button type="button" variant="ghost" size="sm" disabled={pending}
                      onClick={() => setRevoking(binding)}>撤销绑定</Button>
                  )}
                </div>
              )}
              {creating && form === binding.id && (
                <BindingForm primary={binding} board={board} issues={issues} agents={agents} run={run} pending={pending} onClose={() => setForm(null)} />
              )}
              {binding.canRevoke && confirm && (
                <>
                  <p>撤销后，此人将失去该岗位绑定。未完成的任务仍需另行交接。</p>
                  <div className="flex items-center justify-between gap-2">
                    <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setRevoking(null)}>取消</Button>
                    <Button type="button" size="sm" variant="destructive" disabled={pending} onClick={async () => {
                      if (await run({ action: "revokeBinding", bindingId: binding.id, expectedVersion: binding.version })) setRevoking(null);
                    }}>确认撤销</Button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

function BindingForm({ board, pending, run, issues, agents, primary, onClose }: Omit<BindingProps, "now"> & {
  issues: Map<string, string>;
  agents: Map<string, string>;
  primary?: CoordinationBinding;
  onClose: () => void;
}) {
  const { memberName } = useBoardLabels(board);
  const [error, setError] = useState("");
  const [target, setTarget] = useState("");
  const [agent, setAgent] = useState(primary?.agentId ?? "");
  const [scope, setScope] = useState(primary ? primary.issueId ?? "company" : "");
  const choices = board.members.filter(member => member.userId !== primary?.userId);
  if (scope && scope !== "company" && !issues.has(scope)) {
    setScope("");
    setError("原任务已不在可绑定范围内，请重新选择。");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const role = coordinationBindingRoleSchema.safeParse(primary ? "backup" : field("role"));
    const department = field("department");
    const position = field("position");
    const name = primary?.position ?? `${department} / ${position}`;
    const expiresAt = validUntil(field("expiresAt"));
    if (!role.success || (!primary && (!department || !position || name.length > 100))) {
      return setError("请选定职责，部门和岗位名称合计不超过 97 个字符。");
    }
    if (!expiresAt) return setError("请选择未来的到期时间。");
    if (!choices.some(item => item.userId === target) || (primary && !activeBinding(primary, Date.now()))
      || (agent && !agents.has(agent))
      || (scope !== "company" && !issues.has(scope))) {
      return setError("成员、智能体或任务已不可用，请重新选择。");
    }
    setError("");
    if (await run({
      action: "bind", expectedVersion: 0, position: name, role: role.data, userId: target,
      agentId: agent || null, issueId: scope === "company" ? null : scope, expiresAt,
    })) onClose();
  }

  return (
    <form className="@container grid min-w-0 gap-3" autoComplete="off" onSubmit={submit}>
      <fieldset disabled={pending} className="grid min-w-0 gap-3 @lg:grid-cols-2">
        <legend className="sr-only">新增岗位绑定</legend>
        {primary ? (
          <p className="@lg:col-span-2">沿用该岗位的智能体和适用范围。请另选一位成员并设置备岗期限。</p>
        ) : <>
          <label className="grid min-w-0 gap-1">部门<Input required name="department" maxLength={96} /></label>
          <label className="grid min-w-0 gap-1">岗位<Input required name="position" maxLength={96} /></label>
        </>}
        <label className="grid min-w-0 gap-1">{primary ? "备岗成员" : "成员"}
          <NativeSelect className="min-w-0 text-base md:text-sm" required value={target} onChange={event => setTarget(event.target.value)}>
            <option value="">选择在职成员</option>
            {choices.map(m => <option key={m.userId} value={m.userId}>{memberName(m.userId)}</option>)}
          </NativeSelect>
        </label>
        {!primary && <>
          <label className="grid min-w-0 gap-1">职责
            <NativeSelect className="min-w-0 text-base md:text-sm" name="role" required defaultValue="">
              <option value="">选择职责</option>
              {coordinationBindingRoleSchema.options.map(role => <option key={role} value={role}>{bindingRoleLabel[role]}</option>)}
            </NativeSelect>
          </label>
          <label className="grid min-w-0 gap-1">适用范围
            <NativeSelect className="min-w-0 text-base md:text-sm" required value={scope} onChange={event => setScope(event.target.value)}>
              <option value="">选择任务或公司范围</option>
              {Array.from(issues, ([id, label]) => <option key={id} value={id}>{label}</option>)}
              <option value="company">公司范围（仍需逐项核权）</option>
            </NativeSelect>
          </label>
          <label className="grid min-w-0 gap-1">智能体（可选）
            <NativeSelect className="min-w-0 text-base md:text-sm" value={agent} onChange={event => setAgent(event.target.value)}>
              <option value="">仅真人协作</option>
              {board.agents.map(item => <option key={item.id} value={item.id}>{agents.get(item.id)}</option>)}
            </NativeSelect>
          </label>
        </>}
        <label className="grid min-w-0 gap-1">到期时间（本地时间）
          <Input name="expiresAt" type="datetime-local" required />
        </label>
      </fieldset>
      {!choices.length && <p>当前没有可选的在职成员。</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>取消</Button>
        <Button type="submit" disabled={pending || !choices.length}>{primary ? "确认添加备岗" : "确认绑定"}</Button>
      </div>
    </form>
  );
}
