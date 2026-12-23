import { useMemo, useState } from "react";
import type { CoordinationFollowUp } from "@paperclipai/shared";
import { toDateTimeLocalValue } from "@/components/issue-properties/helpers";
import { Evidence, EvidenceFields, evidence, field } from "@/components/quotes/QuoteLineFields";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { AssistanceAction } from "./AssistanceAction";
import { journeyTarget } from "./WorkJourneyTarget";
import {
  checkinTime, followUpHistory, followUpTargets, isOpenRequest, reusedEvidence, substantive, type AssistanceContext,
} from "./assistance-rules";

type Props = { context: AssistanceContext; now: number };
const levels: Record<CoordinationFollowUp["level"], string> = {
  primary: "当前办理人", owner: "负责人", backup: "备岗", reviewer: "验收人",
};

function Wait({ context, now }: Props) {
  const { card, participants, pending, run, memberName } = context;
  const limit = card.spec.nextCheckinAt;
  if (Date.parse(limit) <= now) return <p>获准的检查点已到。需要延期时，请先申请修改计划。</p>;
  return (
    <AssistanceAction version={card.version} pending={pending} run={run} label="登记等待" command={data => {
      const next = field(data, "nextCheckinAt");
      const nextCheckinAt = checkinTime(next || limit, limit, Date.now());
      const dependency = field(data, "dependency");
      const responsibleUserId = field(data, "responsibleUserId");
      const proof = evidence(data);
      if (!nextCheckinAt) return "请选择将来的复查时间，最迟为获准的检查点。调整交期需先申请修改。";
      if (!participants.some(person => person.userId === responsibleUserId)) return "请重新选择依赖责任人。";
      if (![dependency, proof.source, proof.version].every(substantive)) return "请填写具体依赖和可核对的依据。";
      return {
        action: "wait", issueId: card.issueId, expectedVersion: card.version,
        wait: { dependency, responsibleUserId, evidence: proof, nextCheckinAt, finalDeadlineAt: card.spec.finalDeadlineAt },
      };
    }}>
      <label className="grid gap-1">
        等待哪项依赖
        <Input required name="dependency" maxLength={500} placeholder="请说明当前阻碍和解除条件" />
      </label>
      <div className="grid min-w-0 gap-3 @xl:grid-cols-2">
        <label className="grid min-w-0 gap-1">
          依赖责任人
          <NativeSelect key={card.version} className="min-w-0 text-base md:text-sm" required defaultValue="" name="responsibleUserId">
            <option value="" disabled>选择本任务参与人</option>
            {participants.map(member => <option key={member.userId} value={member.userId}>{memberName(member.userId)}</option>)}
          </NativeSelect>
        </label>
        <label className="grid min-w-0 gap-1">
          提前复查（本地时间，选填）
          <Input name="nextCheckinAt" type="datetime-local" max={toDateTimeLocalValue(limit)} />
        </label>
      </div>
      <p>留空沿用获准的检查点，最终交期保持不变。</p>
      <EvidenceFields label="等待依据" />
    </AssistanceAction>
  );
}

function FollowUp({ context, now }: Props) {
  const { card, backup, memberName, pending, run } = context;
  const [recipient, setRecipient] = useState("");
  const [purpose, setPurpose] = useState("");
  const targets = useMemo(() => followUpTargets(card, backup?.userId), [card, backup?.userId]);
  const duplicate = useMemo(() => followUpHistory(card.followUps, card.version), [card.followUps, card.version]);
  if (now < Date.parse(card.nextCheckinAt)) return <p className="text-muted-foreground">到复查时间后可手动登记追办。</p>;
  if (targets.length === 0) return null;
  const fixed = card.status === "submitted" ? targets[0] : null;
  const target = fixed ?? targets.find(item => item.recipientUserId === recipient);
  const repeated = target && duplicate(target, purpose);
  return (
    <AssistanceAction version={card.version} pending={pending} run={run} label="登记追办"
      blockedReason={repeated ? "本检查点已向此人登记相同事由，请查看追办记录。" : undefined}
      onClose={() => {
        setRecipient("");
        setPurpose("");
      }}
      command={() => {
        if (!target || (target.level === "backup" && (!backup || Date.parse(backup.expiresAt) <= Date.now()))) {
          return "该接收人不可用，请刷新后核对。";
        }
        if (!substantive(purpose)) return "请说明要核对的具体事项。";
        return {
          action: "followUp", issueId: card.issueId, expectedVersion: card.version,
          checkpointVersion: card.version, ...target, purpose: purpose.trim(),
        };
      }}>
      {fixed ? <p>{levels[fixed.level]} · {memberName(fixed.recipientUserId)}</p> : (
        <label className="grid min-w-0 gap-1">
          追办对象
          <NativeSelect className="min-w-0 text-base md:text-sm" required value={target?.recipientUserId ?? ""}
            onChange={event => setRecipient(event.target.value)}>
            <option value="" disabled>选择办理人或升级对象</option>
            {targets.map(target => (
              <option value={target.recipientUserId} key={target.recipientUserId}>
                {levels[target.level]} · {memberName(target.recipientUserId)}
              </option>
            ))}
          </NativeSelect>
        </label>
      )}
      <label className="grid gap-1">追办事由
        <Input required maxLength={200} value={purpose} onChange={event => setPurpose(event.target.value)} />
      </label>
      <p>只登记本次追办，不自动发送消息，不延长交期。同一检查点请勿重复登记相同事由。</p>
    </AssistanceAction>
  );
}

export function AssistanceCheckpoint({ context, now }: Props) {
  const { card, memberName, pending, run } = context;
  const { actions, wait, followUps } = card;
  return (
    <Card className="min-w-0 gap-3 p-4">
      <h3 className="font-semibold">等待与追办</h3>
      {wait && (
        <div className="grid gap-1">
          <p>等待 {memberName(wait.responsibleUserId)} · {wait.dependency}</p>
          <p>依据 · <Evidence value={wait.evidence} /></p>
          <p>依赖解除后，由执行人 {memberName(card.executorUserId)} 提供新凭据恢复办理。</p>
          {actions.includes("takeover") && wait.responsibleUserId !== card.executorUserId &&
            !card.requests.some(isOpenRequest) && (
              <p>若依赖责任人已失权，请在「人工接管资料」暂停并接管，恢复等待时选择交给现执行人核对。</p>
            )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {actions.includes("wait") && !card.requests.some(isOpenRequest) && <Wait context={context} now={now} />}
        {wait && actions.includes("resumeWait") && (
          <AssistanceAction version={card.version} pending={pending} run={run}
            target={journeyTarget(card, "resumeWait")}
            label="解除等待" confirm="确认解除" command={data => {
              const proof = evidence(data);
              if (!substantive(proof.source) || !substantive(proof.version) || reusedEvidence(proof, wait.evidence) ||
                card.requests.some(request => request.status === "cancelled" && request.evidence &&
                  reusedEvidence(proof, request.evidence))) {
                return "请提供解除阻碍的新依据和版本。";
              }
              return { action: "resumeWait", issueId: card.issueId, expectedVersion: card.version, evidence: proof };
            }}>
            <p>请核对依赖已解除，并填写新的核实依据。</p>
            <EvidenceFields label="解除等待凭据" />
          </AssistanceAction>
        )}
        {actions.includes("followUp") && <FollowUp context={context} now={now} />}
      </div>
      {followUps.length ? (
        <details>
          <summary className="cursor-pointer">追办记录（{followUps.length}）</summary>
          <ol className="grid gap-2 pt-2">
            {followUps.map((entry, index) => (
              <li key={index}>
                <p>{levels[entry.level]} · {memberName(entry.recipientUserId)} · {entry.purpose}</p>
                <p className="font-mono text-xs text-muted-foreground">
                  检查点版本 {entry.checkpointVersion} · {formatMonitorAbsoluteFull(entry.createdAt, { locale: "zh-CN" })}
                </p>
              </li>
            ))}
          </ol>
        </details>
      ) : <p className="text-muted-foreground">暂无追办记录。</p>}
    </Card>
  );
}
