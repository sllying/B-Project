import { useEffect, useState } from "react";
import { deviceOriginSchema, type DeviceCommand } from "@paperclipai/shared";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime } from "@/lib/utils";
import type { DeviceCard } from "./actions";
import { inspectRegistration, type PairingReview, type RegistrationPreview } from "./pairing";

export function DeviceTime({ value }: { value: string | number }) {
  const date = new Date(value);
  return <time className="font-mono" dateTime={date.toISOString()}>
    {formatDateTime(date, { includeSeconds: true, includeTimeZone: true })}
  </time>;
}

function CheckValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid min-w-0 gap-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="select-all font-mono break-all" dir="ltr">{value}</dd>
    </div>
  );
}

export function RegisterDevice({ card, disabled, run }: {
  card: DeviceCard;
  disabled: boolean;
  run: (command: DeviceCommand) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState<RegistrationPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const origin = window.location.origin;
  const ssh = origin === "http://127.0.0.1:17127";
  useEffect(() => {
    if (!preview) return;
    return scheduleExecutionDeadline(preview.cutoff, () => {
      setPreview(null);
      setConfirmed(false);
      setError("注册包已过期。请在原机重新生成。");
    });
  }, [preview]);

  async function inspect(text: string) {
    setChecking(true);
    setError("");
    setConfirmed(false);
    const result = await inspectRegistration(text).catch(() => null);
    if (!result) setError("无法核实注册包。请检查设备时间和签名，并粘贴原机最近 10 分钟内生成的完整注册包。");
    setPreview(result);
    setChecking(false);
  }

  if (!globalThis.crypto?.subtle || (!ssh && typeof URL.parse !== "function") || !deviceOriginSchema.safeParse(origin).success) {
    return <p role="alert">当前浏览器或地址无法安全配对。请使用原可信工作台入口，人工交接仍可继续。</p>;
  }
  if (!editing) {
    return <div><Button type="button" size="sm" variant="outline" disabled={disabled}
      onClick={() => setEditing(true)}>配对 Windows 设备</Button></div>;
  }
  return (
    <section aria-label="配对 Windows 设备" className="grid min-w-0 gap-3 border-t pt-3">
      <p>仅限本次登录及所选任务版本。绑定最长 24 小时，受任务、授权和登录期限限制。换人、撤权或版本变更后立即停用。</p>
      <p>在本人 Windows 客户端选择授权目录，生成一次性注册包。请私下传递，勿发到聊天或保存到共享位置。</p>
      {!preview ? (
        <label className="grid min-w-0 gap-1">
          粘贴一次性注册包
          <Textarea autoComplete="off" autoCorrect="off" spellCheck={false} autoCapitalize="off"
            value="" onChange={() => {}} disabled={checking || disabled}
            onPaste={event => {
              event.preventDefault();
              event.stopPropagation();
              void inspect(event.clipboardData.getData("text/plain"));
            }}
            placeholder="只接收桌面客户端的注册包 JSON，粘贴后不回显" />
        </label>
      ) : (
        <>
          <dl className="grid min-w-0 gap-2">
            <CheckValue label="工作台根地址" value={origin} />
            <CheckValue label="设备公钥指纹" value={preview.deviceFingerprint} />
            <CheckValue label="目录代号摘要" value={preview.scopeFingerprint} />
            <CheckValue label="原注册摘要" value={preview.registrationHash} />
          </dl>
          <p>注册包有效至 <DeviceTime value={preview.cutoff} />。仅允许 <code>cap/1 · inspect_csv@1</code>。</p>
          <label className="flex items-start gap-2">
            <Checkbox checked={confirmed} disabled={disabled} onCheckedChange={value => setConfirmed(value === true)} />
            <span>我已核对公司、本人身份、任务版本及原机显示的全部指纹和摘要。
              {ssh && "我确认此地址是本人的私密 SSH 同端口转发。"}仅授权此目录内的单文件只读检查。</span>
          </label>
        </>
      )}
      {checking && <p role="status">正在本地核对注册包和签名…</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" disabled={checking} onClick={() => {
          setEditing(false);
          setPreview(null);
          setConfirmed(false);
          setError("");
        }}>取消配对</Button>
        <Button type="button" disabled={!preview || !confirmed || disabled} onClick={() => {
          if (!preview || !confirmed) return;
          run({ action: "pair", issueId: card.issueId, expectedVersion: card.version, registration: preview.registration });
          setPreview(null);
          setConfirmed(false);
          setEditing(false);
        }}>确认配对范围</Button>
      </div>
    </section>
  );
}

export function ConfirmOnDevice({ review, dismiss }: { review: PairingReview; dismiss: () => void }) {
  const [show, setShow] = useState(false);
  const { packet, serverFingerprint, scopeFingerprint } = review;
  return (
    <section aria-label="原机私密核对" className="grid min-w-0 gap-3 rounded-md border p-3">
      <h4 className="font-medium">待本人在原机确认 · 第 {packet.generation} 代</h4>
      <p>请对照此页，在原机单独输入可信根地址、公司 ID、原注册摘要和服务器公钥指纹。逐项核实后才可确认服务器签名密钥。
        {packet.origin.startsWith("http:") && "还须在原机确认本人的私密 SSH 转发。"}任何一项不符，请停止并撤销绑定。</p>
      <dl className="grid min-w-0 gap-2">
        <CheckValue label="可信根地址" value={packet.origin} />
        <CheckValue label="公司 ID" value={packet.companyId} />
        <CheckValue label="原注册摘要" value={packet.registrationHash} />
        <CheckValue label="服务器公钥指纹" value={serverFingerprint} />
        <CheckValue label="设备公钥指纹" value={packet.deviceFingerprint} />
        <CheckValue label="目录代号摘要" value={scopeFingerprint} />
        <CheckValue label="绑定 ID" value={packet.bindingId} />
      </dl>
      <p>绑定有效至 <DeviceTime value={packet.expiresAt} />。恢复时仍需公司 ID、原注册摘要和服务器公钥指纹，请本人私密保留这三项。工作台只在本页内存中临时显示。</p>
      {show && <label className="grid min-w-0 gap-1">
        单份签名配对包 · 仅手动复制到原机，使用后清除剪贴板
        <Textarea readOnly autoComplete="off" spellCheck={false} className="h-24 font-mono break-all"
          value={JSON.stringify(packet)} onFocus={event => event.currentTarget.select()} />
      </label>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" onClick={dismiss}>清除此页配对包</Button>
        <Button type="button" variant="outline" aria-expanded={show} onClick={() => setShow(!show)}>
          {show ? "隐藏签名配对包" : "显示签名配对包"}
        </Button>
      </div>
    </section>
  );
}
