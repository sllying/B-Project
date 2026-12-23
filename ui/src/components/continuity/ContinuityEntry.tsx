import {
  CONTINUITY_MAX_BYTES, CONTINUITY_MAX_FILES, CONTINUITY_MAX_ITEMS,
  type ContinuityBoard, type ContinuityKind, type ContinuityLedgerSummary, type CoordinationBoard,
} from "@paperclipai/shared";
import { ChevronDown, ChevronUp, Download, RefreshCw } from "lucide-react";
import { ExecutionBoundary } from "@/components/execution/ExecutionEntry";
import { executionPoints } from "@/components/execution/ExecutionFormat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { useCompany } from "@/context/CompanyContext";
import type { useContinuity } from "@/hooks/useContinuity";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { Link } from "@/lib/router";

type Props = {
  viewer: CoordinationBoard;
  controls: ReturnType<typeof useContinuity>;
};

function Stamp({ value }: { value: string }) {
  return <time className="font-mono" dateTime={value}>{formatMonitorAbsoluteFull(value, { locale: "zh-CN" })}</time>;
}

function Policy({ board, deadline }: { board: ContinuityBoard; deadline: number }) {
  const { policy } = board;
  return (
    <section className="grid gap-2" aria-label="服务与留存">
      {policy.state === "active" ? <p>服务期内按授权人工查阅和签收。积分用尽、模型停用或消息渠道解绑不影响人工办理。</p> : <>
        <p>未到期的增购积分待按原约人工核对。</p>
        <dl className="grid gap-2 @2xl:grid-cols-2">
          {[
            ["只读生效", policy.effectiveAt], ["只读截止", policy.readOnlyUntil],
            ["业务资料保留至", policy.retainUntil], ["备份轮换", policy.backupRotateAt],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd><Stamp value={value} /></dd>
            </div>
          ))}
        </dl>
      </>}
      {Number.isFinite(deadline) && <p>本页最早授权截止 <Stamp value={new Date(deadline).toISOString()} /></p>}
      {!board.canExport && <p>你可以按现有权限查阅工作台。企业对账和导出仅向获权的公司所有者开放。</p>}
    </section>
  );
}

function Ledger({ ledger, asOf }: { ledger: ContinuityLedgerSummary; asOf: string }) {
  return (
    <section className="grid gap-2" aria-label="企业积分对账">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="font-medium">企业积分对账</h3>
        <span className="text-xs text-muted-foreground">截至 <Stamp value={asOf} /></span>
      </div>
      {!ledger.opened ? <p>尚未开通积分钱包。</p> : <>
        <dl className="grid grid-cols-2 gap-3 @2xl:grid-cols-5">
          {[
            ["可用", ledger.availableUnits], ["已预留", ledger.heldUnits], ["净消耗", ledger.spentUnits],
            ["已过期", ledger.expiredUnits], ["累计发放", ledger.issuedUnits],
          ].map(([label, units]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="font-mono tabular-nums">{executionPoints(units)}</dd>
            </div>
          ))}
        </dl>
        <p>流水 <span className="font-mono">{ledger.entryCount}</span> 笔 · 待核对的预留动作 <span className="font-mono">{ledger.pendingCount}</span> 项</p>
        {ledger.pendingCount !== "0" && <p>请按原回执核对未决事项，避免重复办理。</p>}
      </>}
    </section>
  );
}

const kinds: { kind: ContinuityKind; label: string }[] = [
  { kind: "issue", label: "任务与附件" },
  { kind: "skill", label: "企业技能版本" },
  { kind: "ledger", label: "积分流水" },
];

function Volumes({ controls }: { controls: ReturnType<typeof useContinuity> }) {
  const { view, browse, toggle, download } = controls;
  const { catalog, selected, page } = view;
  const disabled = controls.disabled || !!view.busy;
  const supported = !!globalThis.crypto?.subtle;
  return (
    <section className="grid min-w-0 gap-3" aria-label="分卷导出">
      <h3 className="font-medium">分卷导出</h3>
      <p>仅包含本人获权的企业资料。任务卷按权限包含表格、事件、附件和验收记录，不含私聊、受限字段、平台或外部技能。</p>
      <p className="text-muted-foreground">
        每卷在当前页选择同类最多 {CONTINUITY_MAX_ITEMS} 项，最多 {CONTINUITY_MAX_FILES} 个数据文件、{CONTINUITY_MAX_BYTES / 1024 / 1024} MiB。
        换类或翻页会清空选择。ZIP 含清单及 SHA-256 校验值，请妥善保管下载文件。
      </p>
      <div className="flex flex-wrap gap-2" role="group" aria-label="选择导出类别">
        {kinds.map(({ kind, label }) => (
          <Button type="button" key={kind} aria-pressed={catalog?.kind === kind} disabled={disabled}
            variant={catalog?.kind === kind ? "secondary" : "outline"} onClick={() => browse({ kind })}>{label}</Button>
        ))}
      </div>
      {catalog && <>
        {catalog.kind === "issue" && <p className="text-muted-foreground">
          附件原件限可核验的直接上传文本、CSV、TSV 和 Markdown。未能取得的公开附件请核对卷内 attachments.json。
        </p>}
        {!catalog.items.length ? <p>{catalog.nextCursor ? "本页没有可导出项，请继续翻页。" : "本页暂无可导出项。"}</p> :
          <ul className="divide-y">
            {catalog.items.map(item => {
              const checked = selected.some(row => row.id === item.id);
              return (
                <li key={item.id}>
                  <label className="flex min-h-11 items-center gap-3 py-2">
                    <Checkbox checked={checked} disabled={disabled || (!checked && selected.length >= CONTINUITY_MAX_ITEMS)}
                      onCheckedChange={() => toggle(item)} />
                    <span className="min-w-0">{item.label} <span className="font-mono text-xs text-muted-foreground">
                      版本 {item.version.slice(0, 10)}
                    </span></span>
                  </label>
                </li>
              );
            })}
          </ul>}
        {!supported && <p role="alert">当前浏览器无法校验文件，请在支持安全连接和 SHA-256 的浏览器中打开。</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {page?.cursor && <Button type="button" variant="ghost" disabled={disabled}
              onClick={() => browse({ kind: catalog.kind })}>回到首页</Button>}
            {catalog.nextCursor ? <Button type="button" variant="outline" disabled={disabled}
              onClick={() => browse({ kind: catalog.kind, cursor: catalog.nextCursor! })}>下一页</Button>
              : <span className="text-muted-foreground">已到末页</span>}
          </div>
          <Button type="button" disabled={!supported || disabled || !selected.length} onClick={download}>
            <Download aria-hidden />校验并下载本卷（{selected.length} 项）
          </Button>
        </div>
      </>}
    </section>
  );
}

function Panel({ viewer, controls }: Props) {
  const { companies } = useCompany();
  const { open, view, deadline, enabled, readOnly } = controls;
  const { board, busy } = view;
  const Icon = open ? ChevronUp : ChevronDown;
  if (!enabled) return null;
  return (
    <section aria-label="服务、对账与导出" className={ANALYTICS_NO_CAPTURE_CLASS + " grid min-w-0 gap-3 text-sm wrap-anywhere"}>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" aria-expanded={open} disabled={!open && controls.disabled} onClick={controls.expand}>
          服务、对账与导出<Icon aria-hidden />
        </Button>
        {(readOnly || board) && <Badge variant="secondary">{readOnly ? "合同已终止 · 只读" : "服务期内"}</Badge>}
        {open && <Button type="button" variant="ghost" size="icon-sm" aria-label="重新核对授权与账目"
          disabled={controls.disabled || !!busy} onClick={controls.refresh}><RefreshCw aria-hidden /></Button>}
      </div>
      {readOnly && <p role="status" className="rounded-md bg-muted p-3">
        合同已终止，仅可按授权查阅、核对回执、对账和导出。不能签收、派单、修改预算或办理其他业务。
        {Number.isFinite(deadline) && <> 本页授权截止 <Stamp value={new Date(deadline).toISOString()} /></>}
      </p>}
      {open && <Card className="@container min-w-0 gap-4 p-4">
        {companies.some(company => company.id !== viewer.companyId && company.status === "archived") &&
          <p>查看其他归档企业，请先在<Link className="underline" to="/companies">公司列表</Link>选择该企业，再打开协作工作台。</p>}
        {board && <>
          <Policy board={board} deadline={deadline} />
          {board.canExport && board.ledger && <>
            <Ledger ledger={board.ledger} asOf={board.asOf} />
            <Volumes controls={controls} />
          </>}
        </>}
        {busy && <p role="status">{busy === "download" ? "正在核对本卷授权、清单和文件…" : "正在核对授权与资料…"}</p>}
        {view.error && <p role="alert" className="text-destructive">{view.error}</p>}
        {view.notice && <p role="status">{view.notice}</p>}
      </Card>}
    </section>
  );
}

export function ContinuityEntry(props: Props) {
  return <ExecutionBoundary label="服务、对账与导出"><Panel {...props} /></ExecutionBoundary>;
}
