import { useState } from "react";
import type { CoordinationBoard, CoordinationCardDetail } from "@paperclipai/shared";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { ExecutionBoundary } from "@/components/execution/ExecutionEntry";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/context/CompanyContext";
import { useDevices } from "@/hooks/useDevices";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { deviceActionNames, eligibleCard, sameCard, type TrackedAttempt } from "./actions";
import { DeviceBindings } from "./DeviceBindings";
import { useDeviceSession } from "./DeviceSession";
import { ConfirmOnDevice, DeviceTime, RegisterDevice } from "./DevicePairing";

interface Props {
  viewer: CoordinationBoard;
  detail: CoordinationCardDetail | null;
  memberName: string;
  issueName: (id: string) => string;
  selectIssue: (id: string) => void;
  available: boolean;
  disabled: boolean;
}

export function DeviceEntry(props: Props) {
  const session = useDeviceSession();
  if (!session?.sessionId || props.viewer.userId === "local-board" || !props.viewer.roles.includes("employee")) return null;
  return <ExecutionBoundary label="桌面设备"><Panel {...props} /></ExecutionBoundary>;
}

function waitingHint(item: TrackedAttempt, canStop: boolean, incomplete: boolean) {
  if (canStop && typeof item.missing === "number") {
    return `同一检查已更新至 v${item.missing}。请在原机核对最新状态。停止等待旧版回执后，原操作结果仍未确认。`;
  }
  if (canStop) return "请先在原机确认没有仍在运行的检查。停止等待会再次在线核对，不会取消原操作。";
  if (incomplete) return "当前列表不足以核实原绑定状态。请继续核对原回执，暂时无法停止等待。";
  if (item.jobPrecondition) return "请先核对原回执。同一检查已有更新版本，或原绑定已结束且没有在途检查时，才能停止等待。";
  return item.input.action === "pair"
    ? "发起配对满 10 分 30 秒后，请再核对原回执。若有新增绑定，须先确认绑定已撤销或过期，且没有在途检查。"
    : "请先核实原机已停止。原绑定撤销或过期且没有在途检查后，请再核对原回执。";
}

function Panel({ viewer, detail, memberName, issueName, selectIssue, available, disabled }: Props) {
  const [open, setOpen] = useState(false);
  const { selectedCompany } = useCompany();
  const enabled = open && available && selectedCompany?.id === viewer.companyId;
  const current = enabled && detail && !detail.wait && !detail.pausedFrom && !detail.hasPendingConflict
    && viewer.cards.some(row => row.id === detail.id && row.issueId === detail.issueId && row.version === detail.version
      && eligibleCard(viewer, { ...row, accessExpiresAt: detail.accessExpiresAt }));
  const controls = useDevices(viewer, current ? detail : null, enabled, disabled);
  const { board, card, notice, sending, waiting, error, review } = controls;
  const target = review && board?.bindings.find(b => b.id === review.packet.bindingId);
  const Toggle = open ? ChevronUp : ChevronDown;
  const pending = waiting.filter(item => !item.stopped);
  const pendingCard = pending.some(item => "issueId" in item.input && item.input.issueId === card?.issueId);
  const bindingIds = new Set(board?.bindings.map(binding => binding.id));
  if (!available || !selectedCompany || selectedCompany.id !== viewer.companyId) return null;
  return (
    <section aria-label="桌面设备" className={`${ANALYTICS_NO_CAPTURE_CLASS} grid min-w-0 gap-3 text-sm wrap-anywhere`}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          桌面设备<Toggle aria-hidden />
        </Button>
        {pending.length > 0 && (!open || board) && <Badge variant="outline">待核对 {pending.length}</Badge>}
        {open && board && <Badge variant="secondary">{board.enabled ? "本机 CSV 检查" : "未开通"}</Badge>}
        {open && <Button type="button" variant="ghost" size={error ? "sm" : "icon-sm"}
          aria-label={error ? "重新核对设备权限" : "刷新设备状态"} disabled={sending || disabled} onClick={controls.refresh}>
          <RefreshCw aria-hidden />{error && "重新核对设备权限"}
        </Button>}
      </div>
      {open && <>
        {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-destructive" : ""}>
          {notice.message}
        </p>}
        {error ? <p role="alert" className="text-destructive">{error}</p> :
          !board && <p role="status">正在核对设备和本人权限…</p>}
        {sending && <p role="status">正在核对设备操作回执…</p>}
        {board && <>
          <div className="flex flex-wrap items-center gap-2">
            <span>公司 {selectedCompany.name} · <code>{viewer.companyId}</code></span>
            <span>本人 {memberName} · <code>{viewer.userId}</code></span>
          </div>
          {waiting.length > 0 && !sending && (
            <section aria-label="设备操作回执" className="grid gap-3 rounded-md border p-3">
              <p>只查询原编号，不重发、不重新签名。未查到回执也可能已提交。</p>
              {waiting.map(item => {
                const canStop = controls.canStop(item);
                const incomplete = item.binding ? !bindingIds.has(item.binding.id) : board.bindings.length >= 100;
                return <div key={item.key} className="grid min-w-0 gap-2">
                  <p className="font-medium">{deviceActionNames[item.input.action]}
                    {"issueId" in item.input && <> · {issueName(item.input.issueId)} v{item.input.expectedVersion}</>}
                    {item.binding && <> · 绑定 <code>{item.binding.id.slice(0, 8)}</code></>}
                    {"jobId" in item.input && <> · 检查 <code>{item.input.jobId.slice(0, 8)}</code> v{item.input.jobVersion}</>}
                    {" · "}{item.stopped ? "已停止等待，结果未确认" : "待核对"}
                  </p>
                  <p className="text-muted-foreground">请求 <code>{item.key}</code></p>
                  {!item.stopped && <p>{waitingHint(item, canStop, incomplete)}</p>}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button type="button" variant="outline" size="sm" disabled={controls.blocked || (!!review && item.input.action === "pair")}
                      onClick={() => void controls.lookup(item)}>核对原回执</Button>
                    {canStop && <Button type="button" size="sm" disabled={controls.blocked}
                      onClick={() => void controls.stop(item)}>已核实原机，停止等待</Button>}
                  </div>
                </div>;
              })}
            </section>
          )}
          {!board.enabled ? <p>当前未开放桌面检查。已有绑定仍可核对和撤销，其他工作可继续。</p>
            : !card ? <p>请选择本人已认领、仍在期限内且可提交交付的责任卡。仅当前获权执行者可配对和发起检查。</p>
              : <>
                <p className="font-medium">{issueName(card.issueId)} · v{card.version} · 截止 <DeviceTime value={card.finalDeadlineAt} /></p>
                <p>每次均须本人在原机确认，选择授权目录中一个不超过 10 MiB 的 UTF-8 CSV。离线只读检查只回传状态、字节数、SHA-256、逻辑行数和列数。路径、文件名和内容留在本机。</p>
                <p className="text-muted-foreground">设备离线时等待原机，其他工作继续。重连先核对回执，不自动转派。检查不调用模型、不扣点，也不改变业务验收状态。</p>
                {!review && !pendingCard && <RegisterDevice key={card.issueId + ":" + card.version} card={card}
                  disabled={controls.blocked} run={controls.run} />}
              </>}
          {review && target && (sameCard(target, card)
            ? <ConfirmOnDevice key={target.id} review={review} dismiss={controls.dismissReview} />
            : target.issueId && <div className="flex flex-wrap items-center gap-2">
              <span>{issueName(target.issueId)} v{target.cardVersion} 有待原机确认的配对包。</span>
              <Button type="button" variant="outline" size="sm" disabled={disabled}
                onClick={() => selectIssue(target.issueId!)}>返回配对任务</Button>
            </div>)}
          <DeviceBindings key={detail?.id} board={board} owner={viewer.roles.includes("owner")} controls={controls} />
        </>}
      </>}
    </section>
  );
}
