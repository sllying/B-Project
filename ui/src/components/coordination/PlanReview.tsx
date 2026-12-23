import { useRef, useState, type FormEvent } from "react";
import type { CoordinationCardDetail, CoordinationCommand, CoordinationProposal } from "@paperclipai/shared";
import { evidence, EvidenceFields, field } from "@/components/quotes/QuoteLineFields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { CoordinationProps } from "@/hooks/useCoordination";
import { formatCents } from "@/lib/utils";
import { Acceptance, Impact, PlanScope } from "./PlanFacts";
import { journeyAnchor, journeyTarget, type JourneyTarget } from "./WorkJourneyTarget";
import { substantive } from "./assistance-rules";
import {
  cents, conflictArchiveRisk, deliveryError, operation, planTime,
  proposalBlocks, proposalReview, risk, spentFloor, validReviewActors, type PlanNames,
} from "./plan-model";

type Actions = Pick<CoordinationProps, "pending" | "run">;

function Decision({ accept, canReturn, version, decide, disabled, pending, run, conflictArchive, target }: Actions & {
  accept: string | null;
  target?: JourneyTarget;
  conflictArchive?: boolean;
  canReturn: boolean;
  version: number;
  disabled?: boolean;
  decide: (yes: boolean, reason: string) => CoordinationCommand | null;
}) {
  const [choice, setChoice] = useState<{ yes: boolean; version: number } | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const busy = useRef(false);
  if (choice && !(choice.yes ? accept : canReturn)) {
    setChoice(null);
    setError("");
    setReason("");
  }

  async function commit() {
    if (!choice || choice.version !== version || busy.current || pending || (choice.yes ? !accept || disabled : !canReturn)) return;
    if (conflictArchive && choice.yes && !substantive(reason)) return setError("请说明批准作废的具体依据，请勿填写冲突内容。");
    if (!reason.trim()) return setError(choice.yes ? "请说明决定依据。" : "请填写退回理由和需要补充的内容。");
    const command = decide(choice.yes, reason.trim());
    if (!command) return setError("授权已失效，请刷新后核对。");
    busy.current = true;
    setError("");
    try {
      if (await run(command)) {
        setChoice(null);
        setReason("");
      }
    } finally {
      busy.current = false;
    }
  }

  const anchor = journeyAnchor(pending || (choice && (choice.version !== version || (choice.yes && disabled))) ? undefined : target);
  return choice ? <div {...anchor} className="grid min-w-0 gap-2">
    <label className="grid min-w-0 gap-1">
      {choice.yes ? `${accept}的依据` : "退回理由与补充要求"}
      {conflictArchive && <span className="text-muted-foreground">请勿填写冲突内容。</span>}
      <Input required maxLength={500} autoComplete="off" disabled={pending}
        value={reason} onChange={event => setReason(event.target.value)} />
    </label>
    {choice.version !== version && <p role="alert">版本已更新，请取消后重新核对。</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" variant="ghost" disabled={pending} onClick={() => {
        setChoice(null);
        setError("");
        setReason("");
      }}>取消</Button>
      <Button type="button" disabled={pending || choice.version !== version || (choice.yes && disabled)}
        onClick={() => void commit()}>{choice.yes ? `确认${accept}` : "确认退回"}</Button>
    </div>
  </div> : <div {...anchor} className="flex flex-wrap items-center justify-between gap-2">
    {canReturn && <Button type="button" variant="outline" disabled={pending}
      onClick={() => setChoice({ yes: false, version })}>退回</Button>}
    {accept && <Button type="button" disabled={pending || disabled}
      onClick={() => setChoice({ yes: true, version })}>{accept}</Button>}
  </div>;
}

const statusLabel = {
  pending: "待授权", approved: "已授权", returned: "已退回", expired: "已过期", superseded: "已失效",
};

export function PlanReview({ proposal: p, names, detail, selectIssue, pending, run, userId }: Actions &
  Pick<CoordinationProps, "detail" | "selectIssue" | "userId"> & { proposal: CoordinationProposal; names: PlanNames }) {
  const [expanded, setExpanded] = useState(false);
  const now = Date.now();
  const occupied = proposalBlocks(p, now);
  const conflictArchive = p.kind === "delete" && p.impact.hasPendingConflict;
  const title = conflictArchive ? "作废归档并保留未决冲突" : operation[p.kind];
  const { status, current, selected, mine, checkDelivery, problem, canApprove, blocked, canAccept, sendBack, action } =
    proposalReview(p, names, detail, userId, now);
  const spec = p.spec ?? p.beforeSpec;
  const target = selected && !pending && action ? journeyTarget(selected, action, p, p.digest) : undefined;
  return <Card className="@container min-w-0 gap-3 p-4 text-sm">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <h4 className="min-w-0 break-all font-medium">{title} · {names.issueName(p.issueId)}</h4>
      <Badge variant={mine ? "default" : "secondary"}>
        {canAccept ? "待我授权" : canApprove && !selected ? "待核对签收依据" :
          sendBack ? "仅可退回" : status === "superseded" && occupied ? "待退回" : statusLabel[status]}
      </Badge>
    </div>
    <p className="break-all">
      目标 {names.goalName(p.goalId)} · 申请人 {names.memberName(p.proposerUserId)} · 审批人 {names.memberName(p.approverUserId)}
    </p>
    <p className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
      <span>任务版本 {p.issueVersion}</span><span>卡版本 {p.expectedVersion}</span><span>申请版本 {p.version}</span>
      <span>失效 {planTime(p.expiresAt)}</span>
      {spec && <span>上限 {formatCents(spec.budgetCents)} 美元</span>}
    </p>
    {p.decisionReason && <p className="break-all">决定理由 · {p.decisionReason}
      {p.decidedAt && <span className="font-mono"> · {planTime(p.decidedAt)}</span>}</p>}
    {status === "superseded" && <p>原申请已失效，不能批准。
      {occupied ? (sendBack ? "请退回后再按最新依据申请。" : "请联系指定审批人退回，或等申请到期后重提。")
        : "可按最新依据重新申请，无需等待退回。"}</p>}
    <Button {...journeyAnchor(expanded ? undefined : target)}
      type="button" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "收起申请" : p.kind === "modify" ? "核对前后差异与影响" : "核对范围与风险"}
    </Button>
    {expanded && <>
      <p className="break-all">申请原因 · {p.reason}</p>
      {spec && <PlanScope issueId={p.issueId} names={names} spec={spec} before={p.kind === "modify" ? p.beforeSpec : null} />}
      <Impact impact={p.impact} names={names} />
      {p.kind === "modify" && status === "pending" && <p>
        批准后，执行人将看到并承接累计消耗 <strong className="font-mono">{formatCents(p.impact.spentCents)}</strong> 美元。
        换人后继续累计，旧交付仍按原权限查看。
      </p>}
      {checkDelivery && (selected ? <Acceptance detail={selected} names={names} />
        : <Button type="button" variant="outline" disabled={pending || !current}
          onClick={() => selectIssue(p.issueId)}>查看签收依据与阻断项后授权</Button>)}
      {conflictArchive ? <p className="rounded-md bg-muted p-3 font-medium">{conflictArchiveRisk}</p>
        : <p className="text-muted-foreground">{risk[p.kind]}</p>}
      {problem && <p role="alert" className="text-destructive">{problem}请退回后重新申请。</p>}
      {(canApprove || sendBack) && <Decision key={p.digest} version={p.version} pending={pending} run={run} target={target}
        disabled={blocked} canReturn={sendBack} conflictArchive={conflictArchive}
        accept={canApprove ? conflictArchive ? "批准作废归档" : `授权${title}` : null}
        decide={(yes, reason) => {
          const rights = proposalReview(p, names, detail, userId, Date.now());
          if (yes ? !rights.canAccept : !rights.sendBack) return null;
          return {
            action: "decideProposal", proposalId: p.id, expectedVersion: p.version, digest: p.digest,
            decision: yes ? "approve" : "return", reason,
          };
        }} />}
    </>}
  </Card>;
}

function SubmitDelivery({ card, pending, run }: Actions & { card: CoordinationCardDetail }) {
  const [version, setVersion] = useState(card.version);
  const [keys, setKeys] = useState([0]);
  const [error, setError] = useState("");
  const busy = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || pending || version !== card.version) return;
    const data = new FormData(event.currentTarget);
    const spentCents = cents(field(data, "spent"));
    const delivery = { result: field(data, "result"), spentCents, evidence: keys.map(key => evidence(data, `ref${key}`)) };
    const problem = deliveryError(card, delivery);
    if (problem) return setError(problem);
    busy.current = true;
    setError("");
    try {
      await run({ action: "submit", issueId: card.issueId, expectedVersion: version, delivery });
    } finally {
      busy.current = false;
    }
  }
  return <form autoComplete="off" onSubmit={submit}>
    <fieldset disabled={pending} className="grid min-w-0 gap-3">
      {card.decision?.decision === "return" && <p>请根据退回理由修改成果或补充新证据。仅调整金额无法重新提交。</p>}
      <label className="grid min-w-0 gap-1">交付成果与位置
        <Input {...journeyAnchor(!pending && version === card.version ? journeyTarget(card, "submit") : undefined)}
          required name="result" maxLength={2000} />
      </label>
      <label className="grid min-w-0 gap-1">累计申报消耗（美元，含承接金额）
        <span className="text-muted-foreground">已累计 {formatCents(spentFloor(card))}，上限 {formatCents(card.spec.budgetCents)}。请填总额。</span>
        <Input required name="spent" inputMode="decimal" maxLength={14} className="font-mono" />
      </label>
      {keys.map((key, index) => <div key={key} className="grid min-w-0 gap-1">
        <EvidenceFields name={`ref${key}`} label={`证据 ${index + 1} `} />
        {keys.length > 1 && <Button type="button" variant="ghost" size="sm"
          onClick={() => setKeys(keys.filter(k => k !== key))}>移除证据 {index + 1}</Button>}
      </div>)}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {version !== card.version && <p role="alert">卡版本已变化，请核对新范围与交付内容。
        <Button type="button" variant="outline" onClick={() => setVersion(card.version)}>已核对版本 {card.version}</Button>
      </p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="outline" onClick={() => setKeys([...keys, keys[keys.length - 1] + 1])}>
          添加证据
        </Button>
        <Button type="submit" disabled={version !== card.version}>提交验收</Button>
      </div>
    </fieldset>
  </form>;
}

export function DeliveryActions({ card, userId, pending, run, stale, isOwner }: Actions & {
  card: CoordinationCardDetail;
  userId: string;
  stale: boolean;
  isOwner: boolean;
}) {
  if (card.managementOnly || card.hasPendingConflict) return null;
  const personal = card.executorUserId === card.reviewerUserId;
  const invalidReviewer = !validReviewActors(card) || (personal && !isOwner);
  const blocked = stale || invalidReviewer;
  if (card.actions.includes("submit") && card.executorUserId === userId && card.status === "active" && card.claimedAt) {
    if (invalidReviewer) return <p role="alert">执行人和验收人冲突，请先申请调整责任范围。</p>;
    return <SubmitDelivery card={card} pending={pending || blocked} run={run} />;
  }
  if (card.actions.includes("review") && card.reviewerUserId === userId && card.status === "submitted" && card.delivery) {
    return <Decision version={card.version} pending={pending} run={run} canReturn
      target={journeyTarget(card, blocked ? "returnDelivery" : "review")}
      accept={blocked ? null : personal ? "本人复核并签收" : "签收本次交付"}
      decide={(yes, reason) => ({ action: "review", issueId: card.issueId, expectedVersion: card.version,
        decision: yes ? "accept" : "return", reason })} />;
  }
  return null;
}
