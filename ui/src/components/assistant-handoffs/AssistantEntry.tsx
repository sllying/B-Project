import { useMemo, useState } from "react";
import {
  ASSISTANT_TEMPLATES, type AssistantHandoffBoard, type AssistantHandoffItem, type CoordinationSpec,
} from "@paperclipai/shared";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { ExecutionBoundary } from "@/components/execution/ExecutionEntry";
import { expired } from "@/components/execution/ExecutionRequests";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useCompany } from "@/context/CompanyContext";
import { useAssistantHandoffs, type HandoffControls } from "@/hooks/useAssistantHandoffs";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { useAssistantSession } from "./AssistantSession";
import { Candidate } from "./Candidate";
import { IssuePackage, Scope } from "./IssuePackage";
import { accessible, actionLabels, isWaiting, mayRevoke, packageLocks, type Attempt, type Detail, type Viewer } from "./policy";

type CurrentCard = Detail & { spec: Pick<CoordinationSpec, "output" | "acceptance"> };

interface Props {
  viewer: Viewer;
  detail: CurrentCard | null;
  available: boolean;
  disabled: boolean;
  issueName: (id: string) => string;
  selectIssue: (id: string) => void;
}

const statuses = {
  pending: "待回传", imported: "待本人核实", confirmed: "本人已核实", rejected: "已退回",
  revoked: "已撤回", expired: "已到期", invalid: "当前无办理权限",
} satisfies Record<AssistantHandoffItem["status"], string>;

function Timestamp({ value }: { value: string }) {
  return <time dateTime={value} className="font-mono">{formatMonitorAbsoluteFull(value, { locale: "zh-CN" })}</time>;
}

export function AssistantEntry(props: Props) {
  const session = useAssistantSession();
  const { selectedCompany } = useCompany();
  if (!session?.sessionId || props.viewer.userId === "local-board" || selectedCompany?.id !== props.viewer.companyId) return null;
  return <ExecutionBoundary label="自带助手"><Panel {...props} /></ExecutionBoundary>;
}

function Panel({ viewer, detail, available, disabled, issueName, selectIssue }: Props) {
  const [open, setOpen] = useState(false);
  const controls = useAssistantHandoffs(viewer, detail, open && available, disabled);
  const { board, card, notice, waiting, error, sending, blocked } = controls;
  const pending = waiting.filter(isWaiting).length;
  const versions = useMemo(() => new Map(board?.handoffs.map(row => [row.id, row.version])), [board]);
  const Toggle = open ? ChevronUp : ChevronDown;
  if (!available) return null;
  return (
    <section aria-label="自带助手" className={ANALYTICS_NO_CAPTURE_CLASS + " grid min-w-0 gap-3 text-sm wrap-anywhere"}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          自带助手<Toggle aria-hidden />
        </Button>
        {pending > 0 && (!open || board) && <Badge variant="outline">待核对 {pending}</Badge>}
        {open && board && <Badge variant="secondary">{board.enabled ? "手动交接" : "未开通"}</Badge>}
        {open && <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新助手交接状态"
          disabled={sending || disabled} onClick={controls.refresh}><RefreshCw aria-hidden /></Button>}
      </div>
      {open && <>
        {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-destructive" : ""}>
          {notice.message}
        </p>}
        {error ? <p role="alert" className="text-destructive">{error}</p> :
          !board && <p role="status">正在核对当前会话和交接权限…</p>}
        {sending && <p role="status">正在核对操作回执…</p>}
        {controls.hiddenWithdrawals.length > 0 && <section aria-label="暂时不可见的撤回" className="grid gap-2">
          <p>交接记录不可见，无法确认撤回是否生效。请先刷新工作台核对权限。停止等待只关闭本次提醒，
            不会取消或重发撤回。恢复访问后仍可在本页核对原回执。</p>
          {controls.hiddenWithdrawals.map(attempt => (
            <div key={attempt.key} className="flex flex-wrap items-center justify-between gap-2">
              <span>撤回请求 <code>{attempt.key.slice(0, 8)}</code></span>
              <Button type="button" variant="outline" disabled={controls.busy}
                onClick={() => controls.stop(attempt)}>我已知晓结果未确认，停止等待</Button>
            </div>
          ))}
        </section>}
        {board && <>
          <p>由本人下载匿名任务包，自行选择助手并承担费用。平台不外发、不调用模型、不扣积分。
            候选不会自动应用或发布，核实后仍需在「计划与授权」单独提交交付并由验收人签收。</p>
          {waiting.length > 0 && !sending && (
            <section aria-label="待核对的助手交接" className="grid gap-2 rounded-md border p-3">
              <p>只查询原编号，不重发。未查到回执仍可能已提交，离开工作台或重载会清除查询信息。</p>
              {waiting.map(attempt => {
                const { input, key } = attempt;
                return (
                  <div key={key} className="grid gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{actionLabels[input.action]} · 请求 <code>{key.slice(0, 8)}</code>
                        {"issueId" in input && <> · {issueName(input.issueId)} v{input.expectedVersion}</>}
                        {"handoffId" in input && <> · 原包 <code>{input.handoffId.slice(0, 8)}</code> v{input.handoffVersion}</>}
                        {attempt.stopped && " · 已停止等待，结果未确认"}
                      </span>
                      {"issueId" in input && card?.issueId !== input.issueId
                        ? <Button type="button" variant="outline" disabled={blocked}
                          onClick={() => selectIssue(input.issueId)}>返回原任务</Button>
                        : input.action === "import" ? <label className="grid min-w-0 gap-1">
                          未保留导入原文。请选择当时的 JSON 原件核对回执，文件须完全一致。
                          <Input type="file" accept=".json,application/json" disabled={blocked}
                            onChange={event => {
                              const file = event.currentTarget.files?.[0];
                              event.currentTarget.value = "";
                              if (file) void controls.lookup(attempt, file);
                            }} />
                        </label> : <Button type="button" variant="outline" disabled={blocked}
                          onClick={() => void controls.lookup(attempt)}>核对原回执</Button>}
                    </div>
                    {input.action === "import" && !attempt.stopped && card?.issueId === input.issueId
                      && (versions.get(input.handoffId) ?? 0) > input.handoffVersion
                      && controls.review?.attempt !== attempt && <div>
                        <Button type="button" variant="outline" disabled={blocked}
                          onClick={() => controls.lostFile(attempt)}>原件已丢失，仅核对当前版本</Button>
                      </div>}
                    {controls.review?.attempt === attempt && <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="min-w-0 flex-1">
                        {controls.review.row ? <>
                          当前记录 <code>{controls.review.row.id.slice(0, 8)}</code> v{controls.review.row.version} · {statuses[controls.review.row.status]}。
                        </> : "当前列表未显示原包，可能只列出了部分记录。"}
                        {input.action === "revoke"
                          ? "原撤回结果未确认，仍可能生效。若仍需撤回，请核对当前版本后另行确认。"
                          : "原操作可能已提交，当前记录无法证明是哪次请求生效。请先核对新版。旧版请求无法再改变新版。"}
                        停止等待不会取消或重发原操作。
                      </p>
                      <Button type="button" variant="outline" disabled={blocked}
                        onClick={() => controls.stop(attempt)}>已核对，停止等待</Button>
                    </div>}
                  </div>
                );
              })}
            </section>
          )}
          {!board.enabled ? <p>当前未开放助手交接。仍可查看状态、撤回任务包并继续人工办理。</p>
            : !globalThis.crypto?.subtle ? <p role="alert">无法核对摘要，请使用可信安全入口。仍可撤回任务包。</p>
              : !card ? <p>请选择本人已认领、仍在期限内且可提交交付的责任卡。等待期间不能交接。</p>
                : <>
                  <p className="font-medium">{issueName(card.issueId)} · v{card.version} · 截止 <Timestamp value={card.finalDeadlineAt} /></p>
                  <IssuePackage key={card.id + ":" + card.version} controls={controls} board={board} card={card} />
                </>}
          <Records key={JSON.stringify([board.companyId, board.userId, board.viewerRevision, card?.id, card?.version])}
            board={board} controls={controls} detail={detail} issueName={issueName} selectIssue={selectIssue} />
        </>}
      </>}
    </section>
  );
}

function Records({ board, controls, detail, issueName, selectIssue }: Pick<Props, "detail" | "issueName" | "selectIssue"> & {
  board: AssistantHandoffBoard; controls: HandoffControls;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const locks = packageLocks(controls.waiting);
  const awaitingIssue = controls.waiting.some(({ input }) => input.action === "issue" && input.issueId === controls.card?.issueId);
  if (!board.handoffs.length) return <p className="text-muted-foreground">暂无交接记录。</p>;
  return (
    <section aria-label="助手交接记录" className="grid min-w-0 gap-2">
      <h3 className="font-medium">交接记录 · {board.handoffs.length}</h3>
      <ul className="divide-y">
        {board.handoffs.map(item => {
          const key = item.id + ":" + item.version;
          const live = item.status === "pending" || item.status === "imported" || item.status === "confirmed";
          const mine = live && board.enabled && item.mine && !!item.issueId && !!item.selection && !expired(item.expiresAt);
          const chosen = mine && accessible(board, item, controls.card) && !!globalThis.crypto?.subtle;
          const locked = awaitingIssue || locks.locked(item.id, item.version);
          const show = expanded === key && chosen && !locked;
          const withdrawingNow = revoking === key;
          return (
            <li key={key} className="grid min-w-0 gap-3 py-3">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="grid min-w-0 gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">{statuses[item.status]}</Badge>
                    {mine ? <span>{ASSISTANT_TEMPLATES[item.selection!.template].title} · {issueName(item.issueId!)}</span>
                      : <span>{item.mine ? "本人" : "其他成员"} · 脱敏记录</span>}
                    <code>{item.id.slice(0, 8)}</code>
                  </div>
                  <p className="text-muted-foreground">到期 <Timestamp value={item.expiresAt} /></p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {mayRevoke(board, item) && !withdrawingNow && <Button type="button" size="sm" variant="ghost"
                    disabled={controls.blocked || locks.withdrawing(item.id, item.version)} onClick={() => setRevoking(key)}>撤回</Button>}
                  {chosen ? <Button type="button" size="sm" variant="outline" aria-expanded={show}
                    disabled={controls.blocked || locked} onClick={() => setExpanded(show ? null : key)}>
                    {locked ? "待核对回执" : show ? "收起" : item.status === "pending" ? "下载与回传"
                      : item.status === "confirmed" ? "复看已核实候选" : "核对候选"}
                  </Button> : mine && item.issueId !== controls.card?.issueId &&
                    <Button type="button" size="sm" variant="outline" disabled={controls.blocked}
                      onClick={() => selectIssue(item.issueId!)}>选择原任务</Button>}
                </div>
              </div>
              {withdrawingNow && mayRevoke(board, item) ? <>
                <p>撤回后不能再下载、回传或核实。已下载的副本无法远程收回，请自行通知助手停止处理并删除副本。</p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button type="button" variant="ghost" onClick={() => setRevoking(null)}>取消</Button>
                  <Button type="button" variant="destructive" disabled={controls.blocked || locks.withdrawing(item.id, item.version)}
                    onClick={() => void controls.run({ action: "revoke", handoffId: item.id, handoffVersion: item.version })}>
                    确认撤回
                  </Button>
                </div>
              </> : show && detail && <PackageReview
                key={JSON.stringify([item.status, item.expiresAt, item.delegationId, item.packageDigest, item.artifactDigest])}
                item={item} controls={controls} card={detail} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function PackageReview({ item, controls, card }: {
  item: AssistantHandoffItem; controls: HandoffControls; card: CurrentCard;
}) {
  const [checked, setChecked] = useState(false);
  const original: Attempt | undefined = controls.issued.get(item.id);
  if (!item.selection) return null;
  const source = <>
    <Scope selection={item.selection} />
    <p>匿名委派号 · <code>{item.delegationId}</code> · 包版本 <code>1</code></p>
    <p>任务包 SHA-256 · <code className="break-all">{item.packageDigest}</code></p>
  </>;
  return (
    <div className="grid min-w-0 gap-3">
      {item.status === "confirmed" ? <p>当前责任卡 <code>v{card.version}</code> · 仅本人可复看。核实候选不等于业务签收。</p> : source}
      {item.status === "pending" && (original ? <>
        <label className="flex items-start gap-2">
          <Checkbox checked={checked} onCheckedChange={value => setChecked(value === true)} />
          我已核对委派号、范围和有效期。仅将本包手动交给自选助手，不附加任何私人或业务资料。
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 text-muted-foreground">离开工作台或重载会丢失下载所需的原签发键。</p>
          <Button type="button" disabled={!checked || controls.blocked}
            onClick={() => { if (checked) void controls.download(original); }}>下载 UTF-8 JSON</Button>
        </div>
      </> : <p>本页没有原签发回执，无法重新下载。可使用已保存的包，或撤回后重新授权。</p>)}
      <Candidate item={item} controls={controls}>
        <div className="grid min-w-0 gap-1">
          <p>本卡成果与格式 · {card.spec.output}</p>
          <p>本卡验收标准 · {card.spec.acceptance}</p>
          <details>
            <summary className="cursor-pointer">核对原任务包范围、委派号与摘要</summary>
            <div className="grid min-w-0 gap-2">{source}</div>
          </details>
        </div>
      </Candidate>
    </div>
  );
}
