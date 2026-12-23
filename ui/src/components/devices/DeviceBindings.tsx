import { useMemo, useState } from "react";
import {
  DEVICE_CSV_MAX_BYTES, DEVICE_CSV_MAX_COLUMNS, DEVICE_CSV_MAX_ROWS, coordinationRevisionSchema,
  type DeviceBinding, type DeviceBoard, type DeviceCommand, type DeviceJob, type DeviceResult,
} from "@paperclipai/shared";
import { expired } from "@/components/execution/ExecutionRequests";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { useDevices } from "@/hooks/useDevices";
import { formatNumber } from "@/lib/utils";
import { bindingActions, deviceActionNames, deviceJobs, sameCard } from "./actions";
import { DeviceTime } from "./DevicePairing";

type Controls = Pick<ReturnType<typeof useDevices>, "card" | "blocked" | "run" | "conflicts">;
type Action = Exclude<DeviceCommand, { action: "pair" }>;

const status = {
  pending: "待原机确认", active: "已绑定", revoked: "已撤销", invalid: "授权失效", expired: "已过期",
  waiting: "等待原机领取", leased: "原机已领取", succeeded: "检查成功", failed: "检查失败",
  declined: "本人已拒绝", cancelled: "已取消",
};
const warning = {
  revoke: "撤销后旧授权立即失效，在途检查将取消。再次使用需本人重新配对。",
  cancel: "取消后停止等待，迟到结果不会被接收。请在原机核实停止状态。",
  retry: "请先核对原机和云端记录，确认没有未核实的结果。仅由原机重新领取，本人须再次确认选取文件。",
  start: "仅向此设备发起一次只读检查。请在原机核对任务并亲自选取一个 CSV。",
};

function ConfirmAction({ input, controls }: { input: Action; controls: Controls }) {
  const [confirming, setConfirming] = useState(false);
  const { action } = input;
  const label = deviceActionNames[action];
  const disabled = controls.blocked || controls.conflicts(input);
  if (!confirming) return <Button type="button" size="sm" variant="outline" disabled={disabled}
    onClick={() => setConfirming(true)}>{label}</Button>;
  return (
    <div className="grid min-w-0 gap-2 rounded-md bg-muted p-3">
      <p>{warning[action]}</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>返回</Button>
        <Button type="button" size="sm" disabled={disabled}
          variant={action === "revoke" || action === "cancel" ? "destructive" : "default"}
          onClick={() => {
            setConfirming(false);
            void controls.run(input);
          }}>确认{label}</Button>
      </div>
    </div>
  );
}

const counts = [
  { field: "columns", label: "列数", max: DEVICE_CSV_MAX_COLUMNS },
  { field: "rows", label: "逻辑行数（含表头）", max: DEVICE_CSV_MAX_ROWS },
  { field: "bytes", label: "字节数", max: DEVICE_CSV_MAX_BYTES },
] as const;
const emptyValues = { sha256: "", columns: "", rows: "", bytes: "" };
type Success = Extract<DeviceResult, { status: "succeeded" }>;

// Keep the draft inside the expanded receipt. No field names, persistence or
// command callbacks: only the already projected four values can be compared.
function CsvComparison({ result, disabled }: { result: Success; disabled: boolean }) {
  const [values, setValues] = useState(emptyValues);
  const [compared, setCompared] = useState(false);
  function edit(field: keyof typeof values, value: string) {
    setCompared(false);
    setValues(previous => ({ ...previous, [field]: value }));
  }
  const digest = values.sha256.trim().toLowerCase();
  const badHash = compared && !coordinationRevisionSchema.safeParse(digest).success;
  const fields = counts.map(({ field, label, max }) => {
    const text = values[field].trim();
    const invalid = compared && !!text && (!/^[1-9]\d*$/.test(text) || Number(text) > max);
    return { field, label, max, invalid, matches: text ? Number(text) === result[field] : null };
  });
  const invalid = badHash || fields.some(field => field.invalid);
  const matches = digest === result.sha256 && fields.every(field => field.matches !== false);
  return (
    <form className="@container grid min-w-0 gap-2" aria-label="本地比对 CSV 回执" autoComplete="off" noValidate
      onSubmit={event => {
        event.preventDefault();
        if (!disabled) setCompared(true);
      }}>
      <p>请对照原始凭据填写预期值。仅在本页比对，不读取文件、不上传输入，也不核验 CSV 内容或代替签收。</p>
      <label className="grid min-w-0 gap-1">
        预期 SHA-256
        <Input dir="ltr" className="font-mono" autoCapitalize="off" autoCorrect="off" spellCheck={false}
          required maxLength={65} aria-invalid={badHash} value={values.sha256} placeholder="粘贴 64 位十六进制摘要"
          onPaste={event => {
            event.preventDefault();
            event.stopPropagation();
            // Validate the full pasted text before a single-line input can strip embedded newlines.
            const text = event.clipboardData.getData("text/plain").trim().toLowerCase();
            const valid = coordinationRevisionSchema.safeParse(text).success;
            edit("sha256", valid ? text : "");
            if (!valid) setCompared(true);
          }}
          onChange={event => edit("sha256", event.currentTarget.value)} />
        {badHash && <span className="text-destructive">请填写完整的 64 位十六进制摘要。</span>}
      </label>
      <div className="grid min-w-0 gap-2 @lg:grid-cols-3">
        {fields.map(({ field, label, max, invalid }) => <label key={field} className="grid min-w-0 content-start gap-1">
          预期{label}
          <Input className="font-mono" inputMode="numeric" maxLength={16} placeholder="选填" value={values[field]} aria-invalid={invalid}
            onChange={event => edit(field, event.currentTarget.value)} />
          {invalid && <span className="text-destructive">请填写 1 至 {max} 的整数。</span>}
        </label>)}
      </div>
      {compared && (invalid ? <p role="alert" className="text-destructive">请修正输入后重新比对。</p> :
        <div role="status" className="grid gap-1">
          <ul className="flex flex-wrap gap-2">
            {[{ label: "SHA-256", matches: digest === result.sha256 }, ...fields].map(item =>
              <li key={item.label} className={item.matches === false ? "text-destructive" : ""}>
                {item.label} · {item.matches === null ? "未比对" : item.matches ? "一致" : "不一致"}
              </li>)}
          </ul>
          <p>{matches ? "已填项与回执一致。请另行核对原件内容和责任卡验收要求。"
            : "存在差异。请核对预期值和原机所选文件，必要时重新发起检查。"}</p>
        </div>)}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => { setValues(emptyValues); setCompared(false); }}>
          清除比对
        </Button>
        <Button type="submit" size="sm" disabled={disabled}>仅在本页比对</Button>
      </div>
    </form>
  );
}

function CsvReceipt({ result, cardVersion, disabled }: { result: Success; cardVersion: number; disabled: boolean }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer">查看校验摘要与本地比对</summary>
      {expanded && <div className="grid min-w-0 gap-2 pt-2">
        <p>检查对应当前责任卡 <code>v{cardVersion}</code>，版本一致。</p>
        <p className="font-mono">{formatNumber(result.bytes)} 字节 · {formatNumber(result.rows)} 逻辑行（含表头） · {formatNumber(result.columns)} 列</p>
        <p className="break-all font-mono" dir="ltr">SHA-256 {result.sha256}</p>
        <CsvComparison result={result} disabled={disabled} />
      </div>}
    </details>
  );
}

function Job({ job, actions, controls, canCompare }: {
  job: DeviceJob; actions: ReturnType<typeof bindingActions>; controls: Controls; canCompare: boolean;
}) {
  const input = { jobId: job.id, jobVersion: job.version, issueId: job.issueId, expectedVersion: job.cardVersion };
  const result = job.result;
  return (
    <li className="grid min-w-0 gap-2 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span>检查 <code>{job.id.slice(0, 8)}</code></span>
        <Badge variant="outline">{job.status === "expired" ? "租约已过期" : status[job.status]}</Badge>
        <DeviceTime value={job.createdAt} />
      </div>
      {job.leaseExpiresAt && <p>租约截止 <DeviceTime value={job.leaseExpiresAt} />，超时结果不接收。</p>}
      {job.status === "expired" && <p>请先在原机核对回执。确认已停止后，可明确取消或重试。</p>}
      {canCompare && job.status === "succeeded" && result?.status === "succeeded" && (
        <CsvReceipt key={JSON.stringify([result.sha256, result.columns, result.rows, result.bytes])}
          result={result} cardVersion={job.cardVersion} disabled={controls.blocked} />
      )}
      {(actions.cancel(job) || actions.retry(job)) && <div className="flex flex-wrap items-center gap-2">
        {actions.cancel(job) && <ConfirmAction controls={controls} input={{ action: "cancel", ...input }} />}
        {actions.retry(job) && <ConfirmAction controls={controls} input={{ action: "retry", ...input }} />}
      </div>}
    </li>
  );
}

function Binding({ board, binding, jobs, controls }: {
  board: DeviceBoard; binding: DeviceBinding; jobs: DeviceJob[]; controls: Controls;
}) {
  const { card } = controls;
  const [expanded, setExpanded] = useState(false);
  const actions = bindingActions(board, binding, card, jobs);
  const target = { bindingId: binding.id, generation: binding.generation };
  const canCompare = board.enabled && !expired(board.accessExpiresAt) && binding.status === "active"
    && !expired(binding.expiresAt) && sameCard(binding, card) && !!card && card.executorUserId === board.userId
    && !expired(card.accessExpiresAt) && !expired(card.finalDeadlineAt)
    && !controls.conflicts({ action: "start", ...target, issueId: card.issueId, expectedVersion: card.version });
  return (
    <li className="grid min-w-0 gap-2 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span>绑定 <code>{binding.id.slice(0, 8)}</code> · 第 {binding.generation} 代</span>
        <Badge variant="secondary">{status[binding.status]}</Badge>
        <span>到期 <DeviceTime value={binding.expiresAt} /></span>
      </div>
      <details onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer">设备指纹 <code>{binding.deviceFingerprint.slice(0, 12)}…</code></summary>
        {expanded && <>
          <p className="break-all font-mono">{binding.deviceFingerprint}</p>
          <p>绑定 ID <code>{binding.id}</code></p>
        </>}
      </details>
      {binding.mine && binding.status === "pending" && (
        <p className="text-muted-foreground">请在原机导入配对包。若配对包已丢失，先核对原回执，仍无法恢复时请撤销此绑定后重新配对。</p>
      )}
      {board.enabled && binding.mine && card && binding.issueId === card.issueId && binding.cardVersion !== card.version &&
        <p>绑定对应 <code>v{binding.cardVersion}</code>，与当前责任卡 <code>v{card.version}</code> 不符。请改用当前版本的绑定，必要时重新配对。</p>}
      {(actions.revoke || actions.start) && <div className="flex flex-wrap items-center gap-2">
        {actions.start && card && <ConfirmAction controls={controls}
          input={{ action: "start", ...target, issueId: card.issueId, expectedVersion: card.version }} />}
        {actions.revoke && <ConfirmAction controls={controls} input={{ action: "revoke", ...target }} />}
      </div>}
      {jobs.length > 0 && <ul className="divide-y border-l pl-3">
        {jobs.map(job => <Job key={job.id + ":" + job.version} job={job} actions={actions} controls={controls}
          canCompare={canCompare && job.issueId === binding.issueId && job.cardVersion === binding.cardVersion} />)}
      </ul>}
    </li>
  );
}

export function DeviceBindings({ board, owner, controls }: { board: DeviceBoard; owner: boolean; controls: Controls }) {
  const grouped = useMemo(() => deviceJobs(board.jobs), [board.jobs]);
  const selected = board.bindings.filter(b => sameCard(b, controls.card));
  const other = board.bindings.filter(b => b.mine && !sameCard(b, controls.card));
  const managed = owner && board.canManage ? board.bindings.filter(b => !b.mine) : [];
  function list(items: DeviceBinding[], showJobs: boolean) {
    return <ul className="min-w-0 divide-y">
      {items.map(binding => <Binding key={JSON.stringify([board.companyId, board.userId, board.viewerRevision,
        binding.id, binding.generation, binding.issueId, binding.cardVersion])} board={board} binding={binding}
        jobs={showJobs ? grouped.get(binding.id) ?? [] : []} controls={controls} />)}
    </ul>;
  }
  return (
    <>
      {selected.length ? list(selected, true) : controls.card && board.enabled
        ? <p className="text-muted-foreground">此任务版本尚无本次登录的绑定。请在原机选择授权目录后配对。</p> : null}
      {other.length > 0 && <details>
        <summary className="cursor-pointer">本次登录的其他绑定 · {other.length}</summary>
        <p className="text-muted-foreground">可按指纹撤销。要查看检查记录，请先选择对应版本的责任卡。</p>
        {list(other, false)}
      </details>}
      {managed.length > 0 && <details>
        <summary className="cursor-pointer">公司所有者撤权 · 其他会话的绑定 {managed.length}</summary>
        <p className="text-muted-foreground">仅供核对指纹和撤销。无法使用对方设备或查看其任务及结果。</p>
        {list(managed, false)}
      </details>}
    </>
  );
}
