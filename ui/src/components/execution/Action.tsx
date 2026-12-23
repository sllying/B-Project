import { useRef, useState } from "react";
import type { ExecutionEffect, ExecutionSettlement, ExecutionStatus } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { ExecutionActionProps } from "@/hooks/useExecution";
import { ActionPreview, ActionTime, Estimate } from "./ActionPreview";
import { Candidate } from "./Candidate";
import { executionBlocker, executionPoints } from "./ExecutionFormat";
import { actionModel, type ActionModel, type CardCommand } from "./action-model";

const status: Record<ExecutionStatus, string> = {
  requested: "已申请，等待企业所有者批准付费",
  approved: "已批准付费，等待获权执行人请求建议",
  running: "正在等待模型结果，请勿重复发起",
  unknown: "外部结果未知，请先核对原调用，勿重新发起",
  succeeded: "模型已返回结果",
  failed: "本次调用失败，请转人工办理并核对积分记录",
  cancelled: "授权已取消",
  expired: "授权已到期",
};
const settlement: Record<ExecutionSettlement, string> = {
  none: "尚无结算记录", held: "已预留，待结算或释放", settled: "已结算", released: "预留已释放", reversed: "已冲正",
};

function RecordSummary({ effect, model, now }: { effect: ExecutionEffect; model: ActionModel; now: number }) {
  const { chargedUnits, reconcileBy } = effect;
  const waiting = effect.status === "running" || effect.status === "unknown" || effect.settlement === "held";
  const lapsed = (effect.status === "requested" || effect.status === "approved") && Date.parse(effect.expiresAt) <= now;
  return (
    <div className="grid min-w-0 gap-2">
      <p className="font-medium" role="status">
        {!model.grant && model.preview && "上次请求 · "}
        {lapsed ? status.expired : model.admitting ? "执行请求已记录，正在确认是否发出，请勿重复提交" : status[effect.status]}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{settlement[effect.settlement]}</Badge>
        {chargedUnits === null ? <span>暂无已确认扣点</span> : (
          <span>{effect.settlement === "reversed" ? "冲正后净扣" : "实扣"} <span className="font-mono">{executionPoints(chargedUnits)}</span></span>
        )}
      </div>
      {!model.grant && <Estimate preview={effect.preview} />}
      {waiting && reconcileBy && (
        <p role="status">核对截止 <ActionTime value={reconcileBy} />
          {Date.parse(reconcileBy) <= now && "。核对期已到，请刷新查看处理结果，以实际流水为准。"}
        </p>
      )}
      {effect.settlement === "released" && <p>过期部分不会恢复可用，迟到账单不再扣点。</p>}
      <details>
        <summary className="cursor-pointer font-medium">核对动作与积分流水</summary>
        <div className="grid min-w-0 gap-2 pt-2">
          <p>申请时间 <ActionTime value={effect.createdAt} /></p>
          <p>授权截止 <ActionTime value={effect.expiresAt} /></p>
          {!waiting && reconcileBy && <p>核对截止 <ActionTime value={reconcileBy} /></p>}
          <p>动作编号 <span className="font-mono">{effect.id}</span></p>
          <p>回执编号 <span className="font-mono">{effect.receiptId}</span></p>
          {effect.invocationId && <p>调用编号 <span className="font-mono">{effect.invocationId}</span></p>}
          <p className="text-muted-foreground">企业所有者可按编号核对积分流水。服务商成本另行记账。</p>
          {!model.grant && <ActionPreview preview={effect.preview} />}
        </div>
      </details>
      <Candidate effect={effect} canReview={model.primary?.action === "review"} />
    </div>
  );
}

const decisions = {
  authorize: ["签发一次授权", "本人仅授权本公司这张任务卡按以上输入、路径和费用上限请求一次建议。仍需企业所有者批准付费。"],
  approve: ["批准本次付费", "我代表本公司批准上述单次费用上限。获权执行人仍需单独发起调用。"],
  execute: ["请求一次建议", "确认后将发送以上七项数据，按获批价卡预留积分并按实际用量结算。"],
  cancel: ["取消本次授权", "取消后不能再使用这份授权。已发出的调用无法通过取消撤回。"],
  verify: ["核实建议", "将本条建议标为已核实，仅供下一步参考。任务仍需另行办理和签收。"],
  return: ["退回建议", "仅退回这条建议，不会退回任务、再次推理或自动退款。"],
};

function decision(command: CardCommand) {
  return decisions[command.action === "review" ? command.decision : command.action];
}

function ActionControls({ card, run, pending, refresh, model }: ExecutionActionProps & { model: ActionModel }) {
  const [choice, setChoice] = useState<"primary" | "secondary" | null>(null);
  const submitting = useRef(false);
  const selected = choice && model[choice];

  async function confirm() {
    if (pending || submitting.current || !choice) return;
    setChoice(null);
    const latest = actionModel(card, Date.now());
    if (!latest || latest.key !== model.key) {
      refresh();
      return;
    }
    const command = latest[choice];
    if (!command) return;
    submitting.current = true;
    try {
      // The session owns the original request key and any uncertain receipt.
      await run(command);
    } finally {
      submitting.current = false;
    }
  }

  return (
    <div className="grid min-w-0 gap-2">
      {selected && <p role="status">{decision(selected)[1]}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {selected ? (
          <>
            <Button key="back" type="button" size="sm" variant="ghost" onClick={() => setChoice(null)}>返回</Button>
            <Button key="confirm" type="button" size="sm" disabled={pending} onClick={() => void confirm()}>
              确认{decision(selected)[0]}
            </Button>
          </>
        ) : (
          <>
            {model.secondary && (
              <Button key="secondary" type="button" size="sm" variant="outline" disabled={pending}
                onClick={() => setChoice("secondary")}>{decision(model.secondary)[0]}</Button>
            )}
            {model.primary && (
              <Button key="primary" type="button" size="sm" disabled={pending} className="ms-auto"
                onClick={() => setChoice("primary")}>{decision(model.primary)[0]}</Button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function Action(props: ExecutionActionProps) {
  const { card } = props;
  const now = Date.now();
  const model = actionModel(card, now);
  if (!model) return <p role="alert">访问已到期，请刷新任务并重新核对权限。</p>;
  const { preview, grant, expired, primary, secondary } = model;
  const reasons = card.blockers.filter(reason => {
    if (reason === "pending") return !model.admitting && card.effect?.status !== "running";
    if (reason === "unknown") return card.effect?.status !== "unknown";
    return true;
  });
  return (
    <div className="@container grid min-w-0 gap-3 wrap-anywhere">
      {reasons.length > 0 && (
        <p role="status" className="rounded-md bg-muted p-3">
          当前操作受限 · {reasons.map(reason => reason === "expired" && !grant ? "任务办理期限已过" : executionBlocker(reason)).join("、")}。
          {reasons.some(reason => reason === "permission" || reason === "changed" || reason === "member")
            && "换岗、撤权或任务变更后，请刷新工作台重新核对，勿沿用原授权。"}
        </p>
      )}
      {card.effect && <RecordSummary effect={card.effect} model={model} now={now} />}
      {preview ? (
        <div className="grid min-w-0 gap-2">
          <h4 className="font-medium">{grant ? "已签发的授权" : "本次授权预览"} · 任务版本 {card.expectedVersion}</h4>
          <ActionPreview preview={preview} />
          <Estimate preview={preview} />
          <p>授权截止 <ActionTime value={grant?.expiresAt ?? preview.expiresAt} /></p>
          {grant && grant.expiresAt !== preview.expiresAt && <p>预览截止 <ActionTime value={preview.expiresAt} /></p>}
          <p>建议仅供申请人和本事项有权审批人核对，不会自动修改任务、发信或签收。</p>
          {expired && <p role="alert">预览或授权已到期，无法发起调用。请刷新后重新核对。</p>}
        </div>
      ) : !card.effect && <p>当前没有可用的建议预览。</p>}
      {(primary || secondary) && <ActionControls key={model.key} {...props} model={model} />}
      <p className="text-muted-foreground">
        可按现有权限在「任务协作」中继续人工交接。外部助手和设备操作不扣平台模型点。
      </p>
    </div>
  );
}
