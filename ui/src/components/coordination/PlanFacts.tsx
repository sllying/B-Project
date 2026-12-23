import { useState, type ReactNode } from "react";
import type {
  CoordinationCardDetail, CoordinationDecision, CoordinationDelivery,
  CoordinationImpact, CoordinationInput, CoordinationSpec,
} from "@paperclipai/shared";
import { formatCents } from "@/lib/utils";
import { Link } from "@/lib/router";
import { DeliveryChanges } from "./DeliveryChanges";
import { bindingName } from "./PlanFields";
import { outdatedInputs, planTime, quoteNumber, signed, spentFloor, type PlanNames } from "./plan-model";

function Fact({ label, before, children }: { label: string; before?: ReactNode; children: ReactNode }) {
  return <div className="grid min-w-0 content-start gap-1">
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="grid min-w-0 gap-1 break-all">
      {before != null && <span className="text-muted-foreground">原值 · {before}</span>}
      <div>{before != null && <strong>改为 · </strong>}{children}</div>
    </dd>
  </div>;
}

export function PlanScope({ spec, before, names, issueId }: {
  issueId: string;
  spec: CoordinationSpec;
  before?: CoordinationSpec | null;
  names: PlanNames;
}) {
  function binding(id: string | null, empty: string) {
    if (!id) return empty;
    const value = names.bindings.get(id);
    return value ? bindingName(value, names) : "岗位已失效或不可见";
  }
  const fields: [keyof CoordinationSpec, string, (s: CoordinationSpec) => ReactNode][] = [
    ["ownerUserId", "负责人", s => names.memberName(s.ownerUserId)],
    ["executorUserId", "计划执行人", s => names.memberName(s.executorUserId)],
    ["reviewerUserId", "验收人", s => names.memberName(s.reviewerUserId)],
    ["bindingId", "主岗", s => binding(s.bindingId, "执行人手动办理")],
    ["backupBindingId", "备岗", s => binding(s.backupBindingId, "未指定")],
    ["agentId", "智能体", s => s.agentId ? names.agents.get(s.agentId) || "不可见" : "无"],
    ["output", "成果与格式", s => s.output],
    ["acceptance", "验收标准", s => s.acceptance],
    ["audienceUserIds", "接收人", s => s.audienceUserIds.map(names.memberName).join("、")],
    ["nextCheckinAt", "下次检查", s => <span className="font-mono">{planTime(s.nextCheckinAt)}</span>],
    ["finalDeadlineAt", "最终交期", s => <span className="font-mono">{planTime(s.finalDeadlineAt)}</span>],
    ["budgetCents", "消耗上限（美元）", s => <span className="font-mono">{formatCents(s.budgetCents)}</span>],
  ];
  const previous = new Map(before?.inputs.map((input, i) => [input.lineId, { input, i }]));
  const next = new Set(spec.inputs.map(input => input.lineId));
  function line(row: CoordinationInput) {
    const lines = names.lines.get(issueId);
    const quote = lines?.get(row.lineId);
    const id = quote ? quoteNumber(quote.lineNo) : lines ? "原询价行不可见" : row.lineId;
    return <><span className="font-mono">{id} · 版本 {row.version}</span> · {row.evidence.source} · 证据版本 {row.evidence.version}</>;
  }
  return <div className="grid min-w-0 gap-3">
    {spec.reviewerUserId === spec.executorUserId && <p className="rounded-md bg-muted p-3">
      <strong>个人卡 · 本人复核</strong>　执行人自行签收，缺少独立核验。创建或修改须由本人以公司所有者身份明确批准。
    </p>}
    <dl className="grid min-w-0 gap-3 @lg:grid-cols-2 @3xl:grid-cols-3">
      {fields.map(([key, title, display]) =>
        <Fact key={key} label={title} before={before && JSON.stringify(before[key]) !== JSON.stringify(spec[key])
          ? display(before) : null}>{display(spec)}</Fact>)}
    </dl>
    <div className="grid min-w-0 gap-1">
      <h5 className="font-medium">输入依据 · {before && `原 ${before.inputs.length} 行，现 `}{spec.inputs.length} 行</h5>
      <ol className="grid min-w-0 gap-2 break-all">
        {spec.inputs.map((input, i) => {
          const old = previous.get(input.lineId);
          const changed = old && (input.version !== old.input.version || input.evidence.source !== old.input.evidence.source
            || input.evidence.version !== old.input.evidence.version);
          return <li key={input.lineId}>
            {changed && <div className="text-muted-foreground">原值 · {line(old.input)}</div>}
            {changed && <strong>改为 · </strong>}
            {before && !old && <strong>新增 · </strong>}
            {old && old.i !== i && <span>第 {old.i + 1} 行移至第 {i + 1} 行 · </span>}
            {line(input)}
          </li>;
        })}
        {before?.inputs.map(input => !next.has(input.lineId) &&
          <li key={input.lineId} className="text-muted-foreground">移出本次范围 · {line(input)}</li>)}
      </ol>
    </div>
  </div>;
}

function Dependencies({ ids, names }: { ids: string[]; names: PlanNames }) {
  return ids.length ? <ul className="grid gap-1 break-all">
    {ids.map((id, i) => <li key={id}>
      <Link disableIssueQuicklook className="underline" to={`/issues/${id}`}>
        {names.issues.has(id) ? names.issueName(id) : `查看关联任务 ${i + 1}`}
      </Link>
    </li>)}
  </ul> : <span>暂无可见任务</span>;
}

export function Impact({ impact, names }: { impact: CoordinationImpact; names: PlanNames }) {
  return <section className="grid min-w-0 gap-2" aria-label="申请时的影响范围">
    <h5 className="font-medium">申请时的影响范围</h5>
    <dl className="grid min-w-0 gap-3 @lg:grid-cols-2">
      <Fact label="上游阻断"><Dependencies ids={impact.blockers} names={names} /></Fact>
      <Fact label="依赖本卡的下游"><Dependencies ids={impact.dependencies} names={names} /></Fact>
      <Fact label="在途与外部影响">
        {impact.inFlight ? "仍有在途事项，须核对。" : "未发现原生在途事项。"}
        已执行工具动作 {impact.executedActions} 次，实际外部影响需单独核对。
      </Fact>
      <Fact label="已申报消耗（美元）"><span className="font-mono">{formatCents(impact.spentCents)}</span></Fact>
      <Fact label="申请时的待核冲突">{impact.hasPendingConflict ? "有，仅可作废归档并保留未解决记录" : "无"}</Fact>
      <Fact label="关联询价">
        {impact.quoteVersion == null ? "无关联询价" :
          `版本 ${impact.quoteVersion} · ${impact.quoteFinalized ? "已签收关单" : "未完成签收关单"}`}
      </Fact>
      <Fact label="目标与任务版本依据">
        <span className="font-mono">目标 {planTime(impact.goalUpdatedAt)}<br />
          任务 {planTime(impact.issueUpdatedAt)}</span>
      </Fact>
    </dl>
  </section>;
}

function conclusion(decision: CoordinationDecision, names: PlanNames) {
  return <>{decision.decision === "accept" ? "已签收" : "已退回"} · {names.memberName(decision.reviewerUserId)}
    {" · "}<span className="font-mono">{planTime(decision.decidedAt)}</span> · {decision.reason}</>;
}

function Delivery({ delivery }: { delivery: CoordinationDelivery }) {
  return <div className="grid min-w-0 gap-1 break-all">
    <p>{delivery.result}</p>
    <p>累计申报消耗 <span className="font-mono">{formatCents(delivery.spentCents)}</span> 美元</p>
    <ul className="grid gap-1">
      {delivery.evidence.map((e, i) => <li key={i}>证据 {i + 1} · {e.source} · 版本 {e.version}</li>)}
    </ul>
  </div>;
}

function DeliveryHistory({ rows, names }: { rows: CoordinationCardDetail["history"]; names: PlanNames }) {
  const [expanded, setExpanded] = useState(false);
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="cursor-pointer py-2">交付与验收历史 · {rows.length} 条</summary>
    {expanded && <ol className="grid gap-3 break-all">
      {rows.map(row => <li key={row.id} className="grid gap-1">
        <p>卡版本 {row.cardVersion} · {names.memberName(row.actorUserId)} · <span className="font-mono">{planTime(row.createdAt)}</span></p>
        {row.delivery && <Delivery delivery={row.delivery} />}
        {row.decision && <p>{conclusion(row.decision, names)}</p>}
      </li>)}
    </ol>}
  </details>;
}

export function Acceptance({ detail, names, history = false }: {
  detail: CoordinationCardDetail;
  names: PlanNames;
  history?: boolean;
}) {
  if (detail.hasPendingConflict) return <div role="status" className="grid gap-1 rounded-md bg-muted p-3">
    {detail.status === "archived"
      ? <p>本卡已作废归档。未解决的冲突已保留，归档不代表核实、签收、完成或结算。</p>
      : <p>有待核冲突，暂停恢复、交付、验收、修改和完成。仅指定复核人能处理冲突。
        如无法继续，公司所有者仅可按权限申请作废归档，不能代审。</p>}
    <p>已申报消耗合计 <span className="font-mono">{formatCents(spentFloor(detail))}</span> 美元。</p>
  </div>;
  if (detail.managementOnly) return <p role="status" className="rounded-md bg-muted p-3">
    当前仅有管理权限。若执行岗位已撤销或到期，可申请修改，重新选择有效岗位或改由人工办理，也可按权限申请取消归档。
    已申报消耗合计 <span className="font-mono">{formatCents(detail.spentBaselineCents)}</span> 美元。
  </p>;
  const task = names.issues.get(detail.issueId);
  const changed = outdatedInputs(detail.spec, detail.issueId, names);
  const lines = names.lines.get(detail.issueId);
  return <section className="grid min-w-0 gap-2 rounded-md bg-muted/40 p-3" aria-label="本次交付与阻断">
    <div className="grid min-w-0 gap-3 @lg:grid-cols-2">
      <div className="grid content-start gap-1 break-all">
        <h5 className="font-medium">本次交付 · {detail.executorUserId === detail.reviewerUserId && "本人复核 · "}
          {signed(detail) ? "已签收" : "尚未签收"}</h5>
        <p>承接累计消耗 <span className="font-mono">{formatCents(detail.spentBaselineCents)}</span> 美元</p>
        {detail.delivery && <Delivery delivery={detail.delivery} />}
        {detail.decision && <p>当前结论 · {conclusion(detail.decision, names)}</p>}
        {detail.firstDecision && <p>首次结论 · {conclusion(detail.firstDecision, names)}</p>}
      </div>
      <div className="grid content-start gap-1 break-all">
        <h5 className="font-medium">完成前检查</h5>
        <div>上游阻断 · <Dependencies ids={detail.blockers} names={names} /></div>
        {task?.quoteLines && <p>{task.quoteFinalized === true ? "关联询价已签收关单。" : "关联询价尚未关单，请先完成明细签收与整单验收。"}</p>}
        {changed.length > 0 && <p className="text-destructive">输入行已变化 · {changed.map(row => {
          const current = lines?.get(row.lineId);
          return current ? `${quoteNumber(current.lineNo)}（版本 ${row.version} → ${current.version}）` : "原询价行不可见";
        }).join("、")}。请先申请修改并重新核对交付。</p>}
        {detail.wait && <p>仍在等待 · {detail.wait.dependency}</p>}
        {detail.pausedFrom && <p>当前处于人工接管中。</p>}
        <p className="text-muted-foreground">任务标记完成不能代替签收。完成授权还须核实在途事项和关联询价关单状态。</p>
      </div>
    </div>
    {detail.delivery && <DeliveryChanges detail={detail} current={names.cards.get(detail.issueId)} />}
    {history && detail.history.length > 0 && <DeliveryHistory rows={detail.history} names={names} />}
  </section>;
}
