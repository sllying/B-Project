import { lazy, Suspense, useEffect, useRef, type ReactNode } from "react";
import type { ExecutionAction } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { useExecution, type ExecutionSessionScope } from "@/hooks/useExecution";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { ExecutionBoundary } from "./ExecutionEntry";
import { executionBlocker, executionPoints } from "./ExecutionFormat";
import type { ExecutionTarget } from "./ExecutionRequests";

const Action = lazy(() => import("./Action").then(module => ({ default: module.Action })));
const Wallet = lazy(() => import("./Wallet").then(module => ({ default: module.Wallet })));
const Limits = lazy(() => import("./Limits").then(module => ({ default: module.Limits })));

const actions: Record<ExecutionAction, string> = {
  authorize: "签发授权", approve: "批准付费", execute: "请求建议", review: "核实或退回",
  cancel: "取消授权", setBudget: "设置预算",
};

function Part({ label, children }: { label: string; children: ReactNode }) {
  return <ExecutionBoundary label={label}>
    <Suspense fallback={<p role="status">正在加载{label}…</p>}>{children}</Suspense>
  </ExecutionBoundary>;
}

export default function ExecutionPanel({ scope, target, disabled, children }: {
  scope: ExecutionSessionScope;
  target?: ExecutionTarget;
  disabled: boolean;
  children?: ReactNode;
}) {
  const state = useExecution(scope, target, disabled);
  const { controls, view, hidden, notice, waiting } = state;
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice?.error && !hidden) noticeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [notice, hidden]);
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          {state.error ? <p role="alert" className="text-destructive">{state.error}</p>
            : state.sending ? <p role="status">正在等待回执，请勿重复提交。</p>
            : hidden ? <p role="status">正在核对访问权限和最新状态…</p>
            : view && "asOf" in view ? <p className="text-muted-foreground">
              账目截至 <time className="font-mono" dateTime={view.asOf}>
                {formatMonitorAbsoluteFull(view.asOf, { locale: "zh-CN" })}
              </time>
            </p> : <h3 className="font-medium">风险级别与下一步建议</h3>}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={controls.refresh}
          disabled={state.sending || state.checking}>{target ? "刷新建议状态" : "刷新费用与名额"}</Button>
      </div>
      {view && <div hidden={hidden} inert={hidden} key={JSON.stringify([view.viewerRevision,
        "issueId" in view ? view.expectedVersion : view.canManage])}>
        <div className="grid min-w-0 gap-3">
          {notice && <div ref={noticeRef} role={notice.error ? "alert" : "status"} className="rounded-md bg-muted p-3">
            {notice.message}
            {notice.receiptId && <> 操作回执 <span className="font-mono">{notice.receiptId}</span></>}
          </div>}
          {!state.sending && waiting.map(request => {
            const { input, key } = request;
            const stopped = request.state === "stopped";
            const canStop = state.canStop(request);
            return <section key={key} className="grid min-w-0 gap-2 rounded-md border p-3">
              <h4 className="font-medium">{actions[input.action]} · {stopped ? "已停止等待，结果未确认" : "结果待核对"}</h4>
              {input.action === "setBudget" && "budgetOptions" in view && <p>
                {view.budgetOptions.find(row => row.scope === input.scope && row.scopeId === input.scopeId)?.label ?? "原预算范围"}
                {" · "}拟设上限 {executionPoints(input.limitUnits)}
              </p>}
              <p className="text-muted-foreground">请求编号 <span className="font-mono">{key}</span></p>
              <p>{stopped ? "本页仍可用原编号和原参数核对，请勿重复提交。"
                : canStop ? "已刷新当前状态，仍未查到回执。停止等待只收起提醒，原操作仍可能生效。"
                : input.action === "execute"
                  ? "调用结果未确认。授权取消或到期后，请再核对原回执和在途状态。"
                  : "请用原编号和原参数核对回执。查询不会重发操作或再次调用模型。"}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" disabled={!state.canCheck}
                  onClick={() => void state.check(request)}>只核对原回执</Button>
                {canStop && <Button type="button" variant="outline" onClick={() => state.stop(request)}>停止等待</Button>}
              </div>
            </section>;
          })}
          {"issueId" in view ? <>
            <Part label="任务建议"><Action card={view} {...controls} /></Part>
            {view.remainingUnits !== null && <p>本任务预算剩余
              {" "}<span className="font-mono">{executionPoints(view.remainingUnits)}</span>（已扣除预留和已用积分）
            </p>}
            {children}
          </> : <>
            {view.blockers.length > 0 && <p role="status" className="rounded-md bg-muted p-3">
              付费调用受限 · {view.blockers.map(executionBlocker).join("、")}。仍可查看有权访问的记录。
            </p>}
            {view.canManage ? <>
              <Part label="企业积分"><Wallet board={view} {...controls} /></Part>
              <Part label="名额与预算"><Limits board={view} {...controls} /></Part>
            </> : <p>企业账目、名额和预算仅限当前企业所有者查看。请返回协作工作台，选择有权办理的任务卡查看本次建议和费用。</p>}
          </>}
        </div>
      </div>}
    </div>
  );
}
