import { useState } from "react";
import type { QuoteEvidence } from "@paperclipai/shared";
import { Evidence, EvidenceFields, evidence, field } from "@/components/quotes/QuoteLineFields";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { coordinationStatusLabel } from "@/hooks/useCoordination";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { formatCents } from "@/lib/utils";
import { AssistanceAction } from "./AssistanceAction";
import { journeyTarget, recoveryTarget } from "./WorkJourneyTarget";
import {
  eligibleTransfer, isOpenRequest, recoveryFor, resumeCommand, substantive, type AssistanceContext,
} from "./assistance-rules";

type Props = { context: AssistanceContext };

export function Handoff({ context }: Props) {
  const { card, memberName, pending, run, backup, userId } = context;
  const props = { version: card.version, pending, run };
  const ref = { issueId: card.issueId, expectedVersion: card.version };
  const transfer = !context.overdue && card.actions.includes("transfer") && !card.requests.some(isOpenRequest);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {card.claimedAt && <p className="text-muted-foreground">已承接 · <time className="font-mono" dateTime={card.claimedAt}>
        {formatMonitorAbsoluteFull(card.claimedAt, { locale: "zh-CN" })}
      </time></p>}
      {card.actions.includes("claim") && (
        <AssistanceAction {...props} target={journeyTarget(card, "claim")}
          label="认领任务" confirm="确认认领" command={() => ({ action: "claim", ...ref })}>
          <p>你将按本次冻结范围负责执行，交付要求为「{card.spec.output}」。</p>
        </AssistanceAction>
      )}
      {transfer && (backup && backup.userId !== userId && eligibleTransfer(card, backup.userId) ? (
        <AssistanceAction {...props} label="申请转交" confirm="发起转交" command={data => {
          if (Date.parse(backup.expiresAt) <= Date.now()) return "备岗授权已到期，请刷新任务。";
          const reason = field(data, "reason");
          if (!substantive(reason)) return "请填写具体转交原因和交接事项。";
          return { action: "transfer", ...ref, responderUserId: backup.userId, reason };
        }}>
          <p>获批备岗 · {backup.position} · {memberName(backup.userId)}。对方明确接收前，执行责任仍由你承担。</p>
          <label className="grid gap-1">
            转交原因与待办事项
            <Input required name="reason" maxLength={500} placeholder="请引用任务中的凭据，勿转发私聊" />
          </label>
        </AssistanceAction>
      ) : <p>暂无可接收的备岗，请核对计划授权。验收人不能接棒执行。</p>)}
    </div>
  );
}

function References({ items }: { items: QuoteEvidence[] }) {
  return (
    <ul className="grid min-w-0 gap-1">
      {items.map((value, i) => <li key={i}><Evidence value={value} /></li>)}
    </ul>
  );
}

function TakeoverFields({ context }: Props) {
  const { card, lineName } = context;
  const [lineId, setLineId] = useState("");
  return (
    <>
      <p>接管期间暂停任务办理。请先核对在途动作和外部结果，暂停不会撤销已执行的操作。</p>
      <label className="grid gap-1">最后完成的节点<Input required name="lastCheckpoint" maxLength={500} /></label>
      <label className="grid min-w-0 gap-1">
        节点凭据
        <NativeSelect className="min-w-0 text-base md:text-sm" name="sourceLine" value={lineId}
          onChange={event => setLineId(event.target.value)}>
          <option value="">填写另一份凭据</option>
          {card.spec.inputs.map(row => (
            <option value={row.lineId} key={row.lineId} disabled={!context.currentLine(row.lineId, row.version)}>
              {lineName(row.lineId)} · {row.evidence.source} · 版本 {row.evidence.version}
            </option>
          ))}
        </NativeSelect>
      </label>
      {!lineId && <EvidenceFields label="节点凭据" />}
      <label className="grid gap-1">剩余工作和下一步<Input required name="remaining" maxLength={1000} /></label>
      <label className="grid gap-1">在途或结果未知的动作<Input required name="unknown" maxLength={1000} /></label>
    </>
  );
}

function TakeoverActions({ context }: Props) {
  const { card, run, pending } = context;
  const props = { version: card.version, run, pending };
  const ref = { issueId: card.issueId, expectedVersion: card.version };
  const recovery = recoveryFor(card, context.userId);
  if (recovery && card.pausedFrom) {
    const cancelling = recovery.kind === "help" || recovery.kind === "transfer";
    const subject = recovery.kind === "help" ? "求助" : "转交";
    const resumeLabel = card.wait ? "恢复等待" : "恢复办理";
    return (
      <AssistanceAction {...props}
        target={recoveryTarget(card, recovery)}
        key={cancelling ? `${recovery.cancelRequestId}:${recovery.requestVersion}` : recovery.kind}
        label={cancelling ? `中止失效${subject}` : resumeLabel}
        confirm={cancelling ? "确认中止请求" : `确认${resumeLabel}`}
        command={data => resumeCommand(card, context.userId, evidence(data), data)}>
        {cancelling ? (
          <>
            <p>{recovery.kind === "help"
              ? "保留答复和凭据，问题仍待解决。恢复后转入普通等待，执行人须另附新凭据解除等待。"
              : "保留原进度，不向备岗移交执行责任。执行人仍有权限时恢复原任务。"}</p>
            <p>若执行人已失权，任务将保持暂停。请以刷新后的状态为准。</p>
            <label className="flex items-start gap-2">
              <Checkbox required name="cancelRequest" disabled={pending} />
              我已核对在途动作和未知结果，确认中止本次失效{subject}。
            </label>
          </>
        ) : recovery.kind === "wait" && card.wait ? (
          <>
            <p>待核依赖 · {card.wait.dependency}</p>
            <p>原责任人 · {context.memberName(recovery.responsibleUserId)}</p>
            <label className="flex items-start gap-2">
              <Checkbox key={JSON.stringify([card.version, recovery.responsibleUserId, card.executorUserId])}
                name="reassignStaleWait" defaultChecked={false} disabled={pending} />
              确认将这项依赖交给现执行人 {context.memberName(card.executorUserId)} 核对
            </label>
            <p>仅在原责任人已失权时勾选。系统会核对双方权限，选择与实际不符时任务仍会暂停。</p>
            <p>恢复后仍为「等待依赖」，保留原进度。依赖解除后，执行人须另附新凭据才能继续办理。</p>
          </>
        ) : (
          <p>核对未知结果和剩余事项后，恢复到「{coordinationStatusLabel[card.pausedFrom]}」。原有等待、请求和冲突仍需单独处理。</p>
        )}
        <EvidenceFields label={cancelling ? "中止核对凭据" : "恢复核对凭据"} />
      </AssistanceAction>
    );
  }
  if (!card.actions.includes("takeover")) return null;
  return (
    <AssistanceAction {...props} target={journeyTarget(card, "takeover")} label="暂停并接管" confirm="确认接管" command={data => {
      const sourceLine = field(data, "sourceLine");
      const proof = sourceLine ? card.spec.inputs.find(row =>
        row.lineId === sourceLine && context.currentLine(row.lineId, row.version))?.evidence : evidence(data);
      const lastCheckpoint = field(data, "lastCheckpoint");
      if (!proof || ![lastCheckpoint, proof.source, proof.version].every(substantive)) {
        return "请填写最后完成的节点，并选择或提供可核对的凭据。";
      }
      return {
        action: "takeover", ...ref, takeover: {
          lastCheckpoint, evidence: [proof], remaining: field(data, "remaining"), unknown: field(data, "unknown"),
        },
      };
    }}>
      <TakeoverFields context={context} />
    </AssistanceAction>
  );
}

export function HandoffSummary({ context }: Props) {
  const { card, lineName, memberName } = context;
  const { spec, takeover, delivery } = card;
  const [showRows, setShowRows] = useState(false);
  const previous = !delivery && card.history.findLast(item => item.delivery);
  return (
    <Card className="min-w-0 gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">人工接管资料</h3>
        <span className="text-muted-foreground">任务版本 {card.version} · 负责人 {memberName(card.ownerUserId)}</span>
      </div>
      <p>应交成果 · {spec.output}</p>
      <p>验收标准 · {spec.acceptance}</p>
      <details onToggle={event => setShowRows(event.currentTarget.open)}>
        <summary className="cursor-pointer font-medium">冻结行与凭据（{spec.inputs.length} 行）</summary>
        {showRows && <ol className="grid min-w-0 gap-2 pt-2">
          {spec.inputs.map(row => (
            <li className="grid min-w-0 gap-1 @xl:grid-cols-2" key={row.lineId}>
              <span className="font-mono">
                {lineName(row.lineId)} · 行版本 {row.version}
                {!context.currentLine(row.lineId, row.version) && "（已变更或不可见）"}
              </span>
              <Evidence value={row.evidence} />
            </li>
          ))}
        </ol>}
      </details>
      {delivery ? (
        <div className="grid min-w-0 gap-1">
          <p>本次提交 · {delivery.result}</p>
          <References items={delivery.evidence} />
        </div>
      ) : <p className="text-muted-foreground">暂无本次提交的成果。</p>}
      {previous && previous.delivery && (
        <details>
          <summary className="cursor-pointer">上次可见交付 · 任务版本 {previous.cardVersion}（仅供核对）</summary>
          <p>{previous.delivery.result}</p>
          <References items={previous.delivery.evidence} />
          <p>当时累计申报 <span className="font-mono">{formatCents(previous.delivery.spentCents)}</span> 美元</p>
        </details>
      )}
      <p>申报费用（美元） · <span className="font-mono">{delivery ? formatCents(delivery.spentCents) : "未知"}</span>
        {" · "}承接累计消耗 <span className="font-mono">{formatCents(card.spentBaselineCents)}</span>
        {" · "}预算上限 <span className="font-mono">{formatCents(spec.budgetCents)}</span></p>
      {takeover ? (
        <section className="grid gap-2 rounded-md bg-muted/50 p-3">
          <h4 className="font-medium">{card.status === "paused" ? "正在接管" : "上次接管记录"}</h4>
          <p>最后完成 · {takeover.lastCheckpoint}</p>
          <References items={takeover.evidence} />
          <p>剩余工作 · {takeover.remaining}</p>
          <p>待核对动作 · {takeover.unknown}</p>
          {card.status === "paused" && (
            <ol className="grid list-decimal gap-1 pl-5">
              <li>对照冻结行和最后节点的凭据，在原工具核实每项未知结果，避免重复执行。</li>
              <li>由负责人提交新的核对凭据。请求已失效时，先核实该请求的冲突，再明确中止。</li>
              <li>若执行人已失权，请先到「计划与授权」申请修改并重新指定执行人。</li>
              <li>恢复后先核对等待和未决请求，确认依赖已解除，再从有凭据的节点续办。</li>
            </ol>
          )}
        </section>
      ) : <p className="text-muted-foreground">尚无接管记录，剩余工作与在途结果待核对。</p>}
      <div className="flex flex-wrap"><TakeoverActions context={context} /></div>
    </Card>
  );
}
