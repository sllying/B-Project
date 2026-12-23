import type { ExecutionBoard, ExecutionSubscription } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import type { ExecutionBoardProps } from "@/hooks/useExecution";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { BudgetLimits } from "./BudgetLimits";
import { LimitsSeats } from "./LimitsSeats";
import { activeSubscription, budgetContext, canReadLimits, overSeats } from "./limits-model";

const statusNames: Record<ExecutionSubscription["status"], string> = {
  active: "生效中", scheduled: "待生效", suspended: "已暂停", expired: "已到期",
};

function Seats({ name, count, limit }: { name: string; count: number; limit: number }) {
  const spare = limit - count;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <dt>{name}</dt>
      <dd className="flex flex-wrap items-center gap-2">
        <span className="font-mono">{count} / {limit}</span>
        <Badge variant={spare < 0 ? "destructive" : "outline"}>
          {spare < 0 ? `超出 ${-spare} 个` : spare === 0 ? "名额已满" : `剩余 ${spare} 个`}
        </Badge>
      </dd>
    </div>
  );
}

function Subscription({ board }: { board: ExecutionBoard }) {
  const sub = board.subscription;
  const active = activeSubscription(board, Date.now());
  const over = overSeats(board);
  const closed = !active || over || board.blockers.length > 0;
  const pathBlocked = board.blockers.some(reason => ["disabled", "connection", "route", "rate", "risk"].includes(reason));
  return (
    <Card className="min-w-0 gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">订阅与名额</h3>
        <Badge variant="secondary">
          {!sub ? "未开通" : sub.status === "active" && !active ? "当前不可用" : statusNames[sub.status]}
        </Badge>
      </div>
      {!sub ? (
        <p>尚未绑定正式订阅。请联系运营核对合同与生效日期，开通后可设置积分预算。</p>
      ) : (
        <>
          <p className="font-medium">{sub.plan} <span className="font-mono text-muted-foreground">v{sub.version}</span></p>
          <div className="flex flex-wrap items-baseline gap-2 text-xs text-muted-foreground">
            <time className="font-mono" dateTime={sub.validFrom}>{formatMonitorAbsoluteFull(sub.validFrom, { locale: "zh-CN" })}</time>
            至
            <time className="font-mono" dateTime={sub.expiresAt}>{formatMonitorAbsoluteFull(sub.expiresAt, { locale: "zh-CN" })}</time>
          </div>
          <dl className="grid gap-3 @2xl:grid-cols-2">
            <Seats name="有效成员" count={sub.memberCount} limit={sub.memberLimit} />
            <Seats name="启用的常驻 AI" count={sub.agentCount} limit={sub.agentLimit} />
          </dl>
          <p className="text-xs text-muted-foreground">
            成员与常驻 AI 分别去重。多次绑定、临时分支、设备和群不另占名额。停用前请先移交在途任务。
          </p>
          <LimitsSeats key={budgetContext(board)} options={board.seatOptions} sub={sub} over={over} />
        </>
      )}
      <p className="text-muted-foreground">
        {closed ? "暂不能发起新的付费建议，可按权限查账、安排人工交接。" : "付费建议仍须逐卡授权并由企业所有者批准。"}
        {active && (pathBlocked
          ? "请联系运营核对调用开关、获准连接、处理路径、费率和成本风险。调高积分预算不会解除这些限制。"
          : "调用前请在任务卡预览中核对接收方、处理路径、费率版本与费用上限。")}
      </p>
    </Card>
  );
}

export function Limits(props: ExecutionBoardProps) {
  const { board } = props;
  if (!canReadLimits(board, Date.now())) return null;
  return (
    <section aria-label="企业权益与预算" className={`${ANALYTICS_NO_CAPTURE_CLASS} @container grid min-w-0 gap-4 text-sm wrap-anywhere`}>
      <Subscription board={board} />
      <BudgetLimits key={budgetContext(board)} {...props} />
    </section>
  );
}
