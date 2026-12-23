import type { ExecutionInput, ExecutionPreview } from "@paperclipai/shared";
import { coordinationStatusLabel } from "@/hooks/useCoordination";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { executionPoints } from "./ExecutionFormat";

const deadline: Record<ExecutionInput["nextCheckin"], string> = {
  overdue: "已到期", within_day: "24 小时内", within_week: "超过 24 小时，7 天内", later: "7 天后",
};

export function ActionTime({ value }: { value: string }) {
  return <time className="font-mono" dateTime={value}>{formatMonitorAbsoluteFull(value, { locale: "zh-CN" })}</time>;
}

export function Estimate({ preview }: { preview: ExecutionPreview }) {
  return (
    <p className="flex flex-wrap items-baseline gap-2">
      <span>预计 <span className="font-mono">{executionPoints(preview.estimatedUnits)}</span></span>
      <strong className="font-medium">单次上限 <span className="font-mono">{executionPoints(preview.maxUnits)}</span></strong>
      <span className="text-muted-foreground">价卡版本 <span className="font-mono">{preview.rateVersion}</span></span>
    </p>
  );
}

export function ActionPreview({ preview }: { preview: ExecutionPreview }) {
  const { input, recipient, processingLocation, provider, model, reconciliationSeconds } = preview;
  return (
    <div className="grid min-w-0 gap-2">
      <p className="font-medium">仅用以下七项判断延期风险，生成下一步建议</p>
      <dl className="grid min-w-0 gap-2 @sm:grid-cols-2 @2xl:grid-cols-3">
        <div><dt className="text-muted-foreground">任务状态</dt><dd>{coordinationStatusLabel[input.status]}</dd></div>
        <div><dt className="text-muted-foreground">输入行数</dt><dd className="font-mono">{input.inputCount}</dd></div>
        <div><dt className="text-muted-foreground">本卡阻断</dt><dd className="font-mono">{input.blockerCount}</dd></div>
        <div><dt className="text-muted-foreground">未恢复求助</dt><dd className="font-mono">{input.pendingHelpCount}</dd></div>
        <div><dt className="text-muted-foreground">追办次数</dt><dd className="font-mono">{input.followUpCount}</dd></div>
        <div><dt className="text-muted-foreground">下次复查</dt><dd>{deadline[input.nextCheckin]}</dd></div>
        <div><dt className="text-muted-foreground">最终交期</dt><dd>{deadline[input.finalDeadline]}</dd></div>
      </dl>
      <p className="text-muted-foreground">
        证据版本只供人工核对。模型不会收到原文、文件、底价、私聊或人员、客户和供应商信息。
      </p>
      <dl className="grid min-w-0 gap-2 @lg:grid-cols-2">
        <div><dt className="text-muted-foreground">接收方</dt><dd><bdi>{recipient}</bdi></dd></div>
        <div><dt className="text-muted-foreground">处理地点</dt><dd><bdi>{processingLocation}</bdi></dd></div>
        <div><dt className="text-muted-foreground">服务商</dt><dd><bdi>{provider}</bdi></dd></div>
        <div><dt className="text-muted-foreground">模型</dt><dd className="font-mono"><bdi>{model}</bdi></dd></div>
      </dl>
      <p>结果未知时，核对期为 <span className="font-mono">{reconciliationSeconds}</span> 秒。
        期间请勿重复发起，超期释放预留，迟到账单不再扣点。</p>
    </div>
  );
}
