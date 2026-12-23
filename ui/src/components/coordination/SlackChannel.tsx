import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type FormEvent } from "react";
import { Hash, RefreshCw } from "lucide-react";
import {
  slackChannelCommandSchema, type SlackChannelBinding, type SlackChannelCommand, type SlackChannelGroup,
} from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import type { CoordinationProps } from "@/hooks/useCoordination";
import { useSlackChannel } from "@/hooks/useSlackChannel";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { NavLink } from "@/lib/router";
import { formatDateTime } from "@/lib/utils";
import { memberLabels } from "./BoardModel";
import { validUntil } from "./people-scope";
import {
  activeGroup, canIssue, canResumeGrant, grantDraft, grantLimit, groupBindings, type BindingCode, type GrantDraft,
} from "./slack-channel";

type Controls = Pick<ReturnType<typeof useSlackChannel>, "blocked" | "run">;
const states = { active: "有效", pending: "待核对", bound: "已绑定", expired: "已过期", invalid: "已失效" };

export function SlackChannel({ board, pending }: Pick<CoordinationProps, "board" | "pending">) {
  const [draft, setDraft] = useState<GrantDraft | null>(null);
  const close = useCallback(() => setDraft(null), []);
  const {
    panel, board: channel, blocked, writable, run, refresh, checking, sending, notice, error,
    code, clearCode, reveal, revealed, hide, canCopy, unconfirmed, checkReceipt, forgetReceipt,
  } = useSlackChannel(board, pending, close);
  const members = useMemo(() => memberLabels(board.members), [board.members]);
  const groups = useMemo(() => groupBindings(channel?.bindings ?? []), [channel?.bindings]);
  const owner = channel?.canManage && board.roles.includes("owner");
  const installation = channel?.enabled ? channel.installationRevision : null;
  const installationExpiresAt = owner && installation ? channel?.installationExpiresAt : null;
  const now = Date.now();
  // Don't mount inputs against an old projection. Keep the draft in this
  // viewer's component until the same grant is verified or access ends.
  const editor = draft && board.roles.includes("owner") && canResumeGrant(draft, channel, members, now) ? draft : null;
  useLayoutEffect(() => {
    if (draft && !editor) close();
  }, [draft, editor, close]);
  useEffect(() => scheduleExecutionDeadline(editor?.deadline ?? Infinity, close), [editor?.deadline, close]);
  const controls = { blocked, run };
  const fields = { setDraft, close, locked: sending || unconfirmed };
  const status = error ? "暂不可用" : !channel ? (checking ? "核对中" : "待核对") : installation ? "已开通" : "未开通";

  return (
    <Card ref={panel} className={`${ANALYTICS_NO_CAPTURE_CLASS} min-w-0 gap-3 p-4`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="flex items-center gap-2 font-semibold"><Hash aria-hidden className="size-4" />Slack 群命令</h3>
          <Badge variant="secondary">{status}</Badge>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新渠道状态"
            disabled={pending || sending || (checking && !channel)} onClick={refresh}><RefreshCw aria-hidden /></Button>
        </div>
        <Button size="sm" variant="outline" asChild><NavLink to="/coordination">返回「我的工作」人工处理</NavLink></Button>
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-destructive" : ""}>{notice.message}</p>}
      {sending && <p role="status">正在核对操作回执…</p>}
      {unconfirmed && <div className="grid gap-2">
        <p role="status">操作结果未确认，请勿重复提交。仅本页可只读查询原回执，不会重发操作或绑定码。清除记录不会撤销原操作。</p>
        {channel && <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={checking} onClick={forgetReceipt}>清除本页核对记录</Button>
          <Button type="button" size="sm" variant="outline" disabled={checking} onClick={checkReceipt}>只读查询原回执</Button>
        </div>}
      </div>}
      {channel && <>
        {!installation ? (
          <p className="text-muted-foreground">
            当前账号未开通 Slack 群命令，请在工作台办理。{writable && channel.groups.length > 0 && "已有许可仍可撤销。"}
          </p>
        ) : (
          <p className="text-muted-foreground">
            仅接收获准群内本人发起的斜杠命令。绑定后输入 <code>/bproject todo</code>，只在原群向本人临时提示登录。
            群命令前后不得有空格。不读取群聊记录，不发送任务内容。
          </p>
        )}
        {owner && installation && <p className="text-muted-foreground">
          群和成员授权均不得超过安装有效期{installationExpiresAt
            ? <>，最晚至 <time className="font-mono" dateTime={installationExpiresAt}>
              {formatDateTime(installationExpiresAt, { includeSeconds: true, includeTimeZone: true })}
            </time></>
            : "，请先向安装管理员核对期限"}。
        </p>}
        {owner && installation && (editor && !editor.groupId ? (
          <Grant key={installation} installation={installation} installationExpiresAt={installationExpiresAt}
            members={members} draft={editor} {...fields} {...controls} />
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={blocked} onClick={() => setDraft(grantDraft(channel))}>授权群</Button>
            <span className="text-muted-foreground">要更换账号或调整期限、限频，请先撤销原许可再授权。</span>
          </div>
        ))}
        {installation && !writable && <p>当前账号只有查看权限。</p>}
        {installation && writable && !channel.groups.length && (
          <p>{owner ? "尚未授权群。请先授权群，再为群内成员指定账号。" : "你还没有群许可。请联系公司所有者授权。"}</p>
        )}
        {channel.groups.map(group => {
          const bindings = groups.get(group.id) ?? [];
          const active = activeGroup(group, now);
          const editing = editor?.groupId === group.id ? editor : null;
          return (
            <section key={group.id} className="grid min-w-0 gap-3 border-t pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="font-medium">群 <code>{group.channelHint}</code></h4>
                <Badge variant="outline">{states[group.status]}</Badge>
                <span>每小时最多 {group.hourlyLimit} 次</span>
                <Expiry value={group.expiresAt} />
              </div>
              {owner && <div className="flex flex-wrap items-center gap-2">
                {installation && active && !editing && (
                  <Button type="button" size="sm" variant="outline" disabled={blocked || !members.size}
                    onClick={() => setDraft(grantDraft(channel, group))}>授权成员</Button>
                )}
                <Revoke key={group.version} input={{ action: "revokeGroup", groupId: group.id, expectedVersion: group.version }}
                  {...controls} />
              </div>}
              {owner && active && installation && editing && (
                <Grant key={`${installation}-${group.version}`} group={group} members={members}
                  installation={installation} installationExpiresAt={installationExpiresAt} draft={editing} {...fields} {...controls} />
              )}
              {owner && active && installation && !bindings.length && !editing && <p className="text-muted-foreground">
                {members.size ? "这个群尚未授权成员。" : "当前没有可授权的在职成员。"}
              </p>}
              <ul className="grid min-w-0 gap-3 @3xl:grid-cols-2">
                {bindings.map(binding => (
                  <li key={binding.id} className="grid min-w-0 content-start gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-medium">{binding.mine ? "本人" : members.get(binding.userId) ?? "原成员"}</strong>
                      <code>{binding.userHint}</code>
                      <Badge variant="outline">{states[binding.status]}</Badge>
                      <Expiry value={binding.expiresAt} />
                    </div>
                    {binding.mine && <Receipt binding={binding} />}
                    {writable && installation && active && canIssue(binding, board.userId, now) && (
                      code?.bindingId === binding.id
                        ? <Code key={code.version} code={code} clear={clearCode}
                            blocked={blocked} revealed={revealed} reveal={reveal} hide={hide} canCopy={canCopy} />
                        : <div><Button type="button" size="sm" disabled={blocked} onClick={() => void run({
                          action: "issueNonce", bindingId: binding.id, expectedVersion: binding.version, installationRevision: installation,
                        })}>{binding.nonceExpiresAt ? "重新申请并作废旧码" : "申请本人绑定码"}</Button></div>
                    )}
                    {writable && (owner || binding.mine) && <div>
                      <Revoke key={binding.version}
                        input={{ action: "revokeMember", bindingId: binding.id, expectedVersion: binding.version }} {...controls} />
                    </div>}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </>}
    </Card>
  );
}

function Expiry({ value }: { value: string }) {
  return <span className="text-muted-foreground">到期 <time className="font-mono" dateTime={value}>{formatDateTime(value)}</time></span>;
}

function Receipt({ binding }: { binding: SlackChannelBinding }) {
  if (!binding.lastReceivedAt || !binding.receipt) return <p className="text-muted-foreground">暂无可见收件记录</p>;
  return <p className="text-muted-foreground">
    最近收件 <time className="font-mono" dateTime={binding.lastReceivedAt}>{formatDateTime(binding.lastReceivedAt)}</time>
    {" · "}已受理，送达情况未知
  </p>;
}

type CodeControls = Pick<ReturnType<typeof useSlackChannel>, "blocked" | "revealed" | "reveal" | "hide" | "canCopy">;

function Code({ code, clear, blocked, revealed, reveal, hide, canCopy }: CodeControls & {
  code: BindingCode; clear: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil((code.deadline - now) / 1000);
  if (seconds <= 0 || Date.now() >= code.deadline) return null;
  const shown = revealed && !blocked;
  const command = `/bproject bind ${code.value}`;
  async function copy() {
    if (!canCopy()) return;
    // Keep the command inside the no-capture surface. Never create an
    // off-panel textarea or retry a clipboard write after losing focus.
    try {
      if (!window.isSecureContext || !navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(command);
      setFeedback("已复制整行命令，使用后请清理剪贴板。");
    } catch {
      setFeedback("剪贴板不可用，请选中整行命令手动复制。");
    }
  }
  return (
    <div className={`${ANALYTICS_NO_CAPTURE_CLASS} grid min-w-0 gap-2 rounded-md bg-muted p-3`}>
      <p>请复制整行命令到上方指定群，仅本人可用一次。剩余 <span className="font-mono">{seconds}</span> 秒，请勿转发。</p>
      {shown && <>
        <p>可选中整行手动复制。命令前后不得有空格。</p>
        <code className="min-w-0 select-all wrap-anywhere" translate="no" dir="ltr">{command}</code>
        {feedback && <p role="status">{feedback}</p>}
      </>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={clear}>清除本页绑定码</Button>
        <Button type="button" size="sm" variant="outline" disabled={blocked} aria-expanded={shown}
          onClick={shown ? hide : reveal}>{shown ? "隐藏绑定码" : "核对并显示绑定码"}</Button>
        {shown && <Button type="button" size="sm" onClick={copy}>复制整行命令</Button>}
      </div>
    </div>
  );
}

type Removal = Extract<SlackChannelCommand, { action: "revokeGroup" | "revokeMember" }>;

function Revoke({ input, blocked, run }: Controls & { input: Removal }) {
  const [confirm, setConfirm] = useState(false);
  const group = input.action === "revokeGroup";
  if (!confirm) return (
    <Button type="button" size="sm" variant="ghost" disabled={blocked}
      onClick={() => setConfirm(true)}>{group ? "撤销群许可" : "撤销成员许可"}</Button>
  );
  return (
    <div className="grid min-w-0 gap-2">
      <p>{group ? "撤销后，群内所有成员的绑定与绑定码立即失效。" : "撤销后，此成员在该群的绑定与绑定码立即失效。"}</p>
      <div className="flex items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={blocked} onClick={() => setConfirm(false)}>取消</Button>
        <Button type="button" size="sm" variant="destructive" disabled={blocked} onClick={() => void run(input)}>确认撤销</Button>
      </div>
    </div>
  );
}

function Grant({ installation, installationExpiresAt, group, members, draft, setDraft, close, locked, blocked, run }: Controls & {
  installation: string;
  installationExpiresAt?: string | null;
  group?: SlackChannelGroup;
  members: Map<string, string>;
  draft: GrantDraft;
  setDraft: (value: GrantDraft) => void;
  locked: boolean;
  close: () => void;
}) {
  const [error, setError] = useState("");
  const { userId } = draft;
  const limit = grantLimit(installationExpiresAt, group);
  const max = Number.isFinite(limit)
    ? new Date(limit - new Date(limit).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
    : undefined;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    const expiresAt = validUntil(draft.expiresAt);
    if (!expiresAt || Date.parse(expiresAt) > limit) {
      return setError("请选择未来的到期时间，不能超过安装有效期或群许可期限。");
    }
    if (group && !members.has(userId)) return setError("请重新选择在职成员。");
    const common = { installationRevision: installation, expiresAt };
    const input = slackChannelCommandSchema.safeParse(group ? {
      ...common, action: "grantMember", groupId: group.id, expectedVersion: group.version,
      userId, slackUserId: draft.externalId.trim(),
    } : {
      ...common, action: "grantGroup", channelId: draft.externalId.trim(), hourlyLimit: Number(draft.hourlyLimit),
      direction: "inbound_ephemeral", messageType: "slash_command",
    });
    if (!input.success) return setError(group ? "请核对 Slack 成员 ID，须以 U 或 W 开头。" : "请核对群 ID 和每小时命令上限。");
    setError("");
    void run(input.data);
  }
  return (
    <form className="@container grid min-w-0 gap-3" autoComplete="off" onSubmit={submit}>
      <fieldset disabled={locked} className="grid min-w-0 gap-3 @lg:grid-cols-2">
        <legend className="sr-only">{group ? "授权成员" : "授权群"}</legend>
        {group && <label className="grid min-w-0 gap-1">公司成员
          <NativeSelect className="min-w-0 text-base md:text-sm" required value={userId}
            onChange={event => setDraft({ ...draft, userId: event.target.value })}>
            <option value="">选择在职成员</option>
            {Array.from(members, ([id, label]) => <option key={id} value={id}>{label}</option>)}
          </NativeSelect>
        </label>}
        <label className="grid min-w-0 gap-1">{group ? "Slack 成员 ID（U 或 W 开头）" : "Slack 群 ID（C 或 G 开头）"}
          <Input name="externalId" required maxLength={32} spellCheck={false} autoCapitalize="off"
            value={draft.externalId} onChange={event => setDraft({ ...draft, externalId: event.target.value })} />
        </label>
        {!group && <label className="grid min-w-0 gap-1">每小时命令上限（1–120 次）
          <Input name="hourlyLimit" type="number" required min={1} max={120} step={1}
            value={draft.hourlyLimit} onChange={event => setDraft({ ...draft, hourlyLimit: event.target.value })} />
        </label>}
        <label className="grid min-w-0 gap-1">到期时间（本地时间）
          <Input name="expiresAt" type="datetime-local" max={max} required
            value={draft.expiresAt} onChange={event => setDraft({ ...draft, expiresAt: event.target.value })} />
          {group && <span className="text-muted-foreground">成员授权还须在群许可到期前或同时结束。</span>}
        </label>
      </fieldset>
      <p className="text-muted-foreground">
        {group ? "请本人在工作台申请绑定码并在该群核对账号。" : "方向为 Slack 群到本公司工作台，仅允许斜杠命令，回复限原群本人可见。"}
      </p>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" disabled={blocked} onClick={close}>取消</Button>
        <Button type="submit" disabled={blocked}>{group ? "确认授权成员" : "确认授权群"}</Button>
      </div>
    </form>
  );
}
