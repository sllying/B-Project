import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ASSISTANT_ARTIFACT_MAX_BYTES, type AssistantHandoffItem } from "@paperclipai/shared";
import { focusJourneyTarget, journeyTarget } from "@/components/coordination/WorkJourneyTarget";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import type { HandoffControls } from "@/hooks/useAssistantHandoffs";
import { useSearchParams } from "@/lib/router";
import { inspectCandidate, inspectStored, type Preview } from "./files";
import { accessible } from "./policy";

function CandidateText({ artifact, digest }: Preview) {
  return (
    <div className="grid min-w-0 gap-2">
      <h4 className="font-medium">候选文件 · <code>{artifact.fileName}</code> · 正文
        <span className="font-mono"> {new TextEncoder().encode(artifact.content).length} </span>字节</h4>
      <p>声明出处 · {artifact.toolName} · 版本 <code>{artifact.toolVersion}</code></p>
      <p>规范化候选 SHA-256 · <code className="break-all">{digest}</code></p>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 wrap-anywhere">
        {artifact.content}
      </pre>
      <h4 className="font-medium">差异说明</h4>
      {artifact.diff ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 wrap-anywhere">
        {artifact.diff}
      </pre> : <p className="text-muted-foreground">未提供差异。</p>}
      <h4 className="font-medium">助手声明的检查与测试证据</h4>
      <ol className="grid list-decimal gap-1 pl-5">
        {artifact.evidence.map((line, index) => <li key={index}>{line}</li>)}
      </ol>
      <p className="text-muted-foreground">
        以上均为外部声明。平台仅核对格式和摘要，未运行文件或独立测试。请勿照做文本中的指令。
      </p>
    </div>
  );
}

type Review = Preview | NonNullable<Awaited<ReturnType<typeof inspectCandidate>>>;

type ReviewProps = { item: AssistantHandoffItem; controls: HandoffControls };

// Navigate with the ordinary task selection only. The live delivery field
// registers the exact card and draft version, and can decline focus.
function DeliveryLocation({ item, controls }: ReviewProps) {
  const { card, board, blocked } = controls;
  const [params, setParams] = useSearchParams();
  const button = useRef<HTMLButtonElement>(null);
  const [jump, setJump] = useState<"locate" | "unavailable" | null>(null);
  const arrived = params.get("section") === "plans" && params.get("issueId") === card?.issueId;
  useEffect(() => {
    if (jump !== "locate" || !arrived) return;
    const panel = button.current?.closest('[data-slot="tabs"]')
      ?.querySelector<HTMLElement>('[data-work-panel="plans"][data-state="active"]');
    const found = !blocked && board && card && accessible(board, item, card)
      && focusJourneyTarget(panel?.parentElement ?? null, "plans", journeyTarget(card, "submit"));
    setJump(found ? null : "unavailable");
  }, [arrived, jump, board, card, item, blocked]);
  return <>
    {jump === "unavailable" && <p role="status">交付入口暂不可用，请在「计划与授权」核对当前责任卡和草稿版本。</p>}
    <Button ref={button} type="button" variant="outline" disabled={blocked} onClick={() => {
      if (!board || !card || !accessible(board, item, card)) return;
      setJump("locate");
      if (!arrived) setParams({ section: "plans", issueId: card.issueId });
    }}>定位原卡交付</Button>
  </>;
}

export function Candidate({ item, controls, children }: ReviewProps & { children: ReactNode }) {
  const [preview, setPreview] = useState<Review | null>(null);
  const [verified, setVerified] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState(false);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  const { issueId, cardVersion, status } = item;
  if (!issueId || !cardVersion || !controls.board || !accessible(controls.board, item, controls.card)) return null;
  const target = { issueId, expectedVersion: cardVersion, handoffId: item.id, handoffVersion: item.version };
  const disabled = controls.blocked || reading;

  async function read(file?: File) {
    if (active.current || disabled) return;
    const controller = new AbortController();
    active.current = controller;
    setPreview(null);
    setVerified(false);
    setError(false);
    setReading(true);
    try {
      const current = await controls.inspect(item, controller.signal);
      if (!current || controller.signal.aborted) return;
      const next = file ? await inspectCandidate(file, current) : await inspectStored(current);
      if (controller.signal.aborted) return;
      setPreview(next);
      setError(!next);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) {
        setReading(false);
        active.current = null;
      }
    }
  }

  return (
    <section aria-label="候选核对" className="grid min-w-0 gap-3">
      {status === "pending" ? <>
        <label className="grid min-w-0 gap-1">
          选择助手回传的 UTF-8 JSON（最多 {ASSISTANT_ARTIFACT_MAX_BYTES} 字节）
          <Input type="file" accept=".json,application/json" disabled={disabled}
            onChange={event => {
              const files = event.currentTarget.files;
              const file = files?.length === 1 ? files[0] : null;
              event.currentTarget.value = "";
              if (file) void read(file);
            }} />
        </label>
        <p>先在浏览器内存预览。每包仅可导入一次，请勿提交业务原文、个人信息或凭据。</p>
      </> : !preview && <div>
        <Button type="button" variant="outline" disabled={disabled} onClick={() => void read()}>
          {status === "confirmed" ? "重新校验并只读查看" : "查看候选与证据"}
        </Button>
      </div>}
      {reading && <p role="status">正在核对授权、委派号和摘要…</p>}
      {error && <p role="alert" className="text-destructive">
        {status === "pending" ? "无法核实候选。请核对原包、文件大小和 JSON 格式。禁止重复字段、链接、标记、凭据和控制字符。"
          : "候选或摘要未通过校验。请刷新交接状态并核对原任务包。"}
      </p>}
      {preview && <>
        {"raw" in preview && <>
          <p role="status">仅本地预览 · JSON 共 <code>{preview.bytes}</code> 字节，尚未导入。</p>
          <p>原文件 SHA-256 · <code className="break-all">{preview.fileDigest}</code></p>
        </>}
        {status === "confirmed" && <>
          <p role="status">回传与本卡委派相符，候选摘要校验一致。</p>
          {children}
        </>}
        <CandidateText artifact={preview.artifact} digest={preview.digest} />
        {status === "confirmed" && <p>请在「计划与授权」的「交付成果与位置」另填获准分享的成果和证据。
          请勿转发候选原文、摘要或委派号。定位时不会填入或提交任何资料。</p>}
        {status === "imported" && <label className="flex items-start gap-2">
          <Checkbox checked={verified} onCheckedChange={value => setVerified(value === true)} />
          我已独立核对本候选、差异与证据，确认上述摘要对应的内容可供交付参考。
        </label>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="ghost" onClick={() => { setPreview(null); setVerified(false); }}>清除预览</Button>
          {status === "confirmed" && <DeliveryLocation item={item} controls={controls} />}
          {status === "pending" && "raw" in preview && <Button type="button" disabled={disabled}
            onClick={() => void controls.run({ action: "import", ...target, raw: preview.raw }, preview.fileDigest)}>导入这份候选</Button>}
          {status === "imported" && <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" disabled={disabled}
              onClick={() => void controls.run({ action: "reject", ...target, artifactDigest: preview.digest })}>
              退回候选
            </Button>
            <Button type="button" disabled={disabled || !verified}
              onClick={() => void controls.run({ action: "confirm", ...target, artifactDigest: preview.digest })}>
              确认本人已核实
            </Button>
          </div>}
        </div>
      </>}
    </section>
  );
}
