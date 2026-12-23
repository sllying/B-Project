import type { CoordinationRequest } from "@paperclipai/shared";
import { Evidence, EvidenceFields, evidence, field } from "@/components/quotes/QuoteLineFields";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { formatMonitorAbsoluteFull } from "@/lib/issue-monitor";
import { AssistanceAction } from "./AssistanceAction";
import { journeyTarget } from "./WorkJourneyTarget";
import { isOpenRequest, requestActionsFor, reusedEvidence, substantive, type AssistanceContext } from "./assistance-rules";

type Props = { context: AssistanceContext };
type RequestProps = Props & { request: CoordinationRequest };

export function AskForHelp({ context }: Props) {
  const { card, participants, userId, pending, run, currentLine } = context;
  const others = participants.filter(member => member.userId !== userId);
  if (!others.length) return <p>暂无其他可选答复人，请在计划中核对任务参与人。</p>;
  if (!card.spec.inputs.some(row => currentLine(row.lineId, row.version))) {
    return <p>冻结行已变更或不可见，请核对计划后再求助。</p>;
  }
  return (
    <div>
      <AssistanceAction label="按行求助" confirm="发起求助" version={card.version} pending={pending} run={run}
        target={journeyTarget(card, "ask")}
        command={data => {
          const lineId = field(data, "lineId");
          const row = card.spec.inputs.find(input => input.lineId === lineId);
          const responderUserId = field(data, "responderUserId");
          const question = field(data, "question");
          if (!row || !currentLine(lineId, row.version) || !others.some(member => member.userId === responderUserId)) {
            return "请重新选择有效冻结行和答复人。";
          }
          if (!substantive(question)) return "请说明该行缺少什么资料，需要对方提供什么依据。";
          return {
            action: "ask", issueId: card.issueId, expectedVersion: card.version,
            lineId: row.lineId, lineVersion: row.version, responderUserId, question,
          };
        }}>
        <p>仅补充所选行的资料，执行责任仍由你承担。只填写本任务可共享的事实。</p>
        <HelpOptions context={context} others={others} />
        <label className="grid gap-1">
          问题和所需依据
          <Input name="question" required maxLength={500} placeholder="请说明缺少的资料和可核对的来源" />
        </label>
      </AssistanceAction>
    </div>
  );
}

function HelpOptions({ context, others }: Props & { others: AssistanceContext["participants"] }) {
  const { card, lineName, currentLine, memberName } = context;
  return (
    <div className="grid min-w-0 gap-3 @xl:grid-cols-2">
      <label className="grid min-w-0 gap-1">
        冻结行
        <NativeSelect key={card.version} className="min-w-0 text-base md:text-sm" name="lineId" defaultValue="" required>
          <option value="" disabled>选择要补充的行</option>
          {card.spec.inputs.map(row => {
            const current = currentLine(row.lineId, row.version);
            return (
              <option key={row.lineId} value={row.lineId} disabled={!current}>
                {lineName(row.lineId)} · 版本 {row.version}{current ? "" : "（已变更）"} · {row.evidence.source}
              </option>
            );
          })}
        </NativeSelect>
      </label>
      <label className="grid min-w-0 gap-1">
        指定答复人
        <NativeSelect key={card.version} className="min-w-0 text-base md:text-sm" name="responderUserId" defaultValue="" required>
          <option value="" disabled>选择本任务参与人</option>
          {others.map(member => <option key={member.userId} value={member.userId}>{memberName(member.userId)}</option>)}
        </NativeSelect>
      </label>
    </div>
  );
}

const requestStatus: Record<CoordinationRequest["status"], string> = {
  pending: "待答复", accepted: "已接收", declined: "已拒绝", answered: "已答复，待核实", verified: "已核实，待恢复", resumed: "已恢复",
  cancelled: "已中止",
};

export function RequestRow({ context, request }: RequestProps) {
  const { memberName, card } = context;
  const transfer = request.kind === "transfer";
  const open = isOpenRequest(request);
  const stale = open && !transfer && (!request.lineId || !request.lineVersion ||
    !context.currentLine(request.lineId, request.lineVersion));
  const status = transfer && request.status === "pending" ? "待接收" : requestStatus[request.status];
  const actions = stale ? [] : requestActionsFor(card, request, context.overdue);
  return (
    <article className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="font-medium">
          {transfer ? "转交执行责任" : <>求助 · {request.lineId && context.lineName(request.lineId)} · 行版本 {request.lineVersion}</>}
        </h4>
        <Badge variant={actions.length ? "default" : "outline"}>
          {request.hasPendingConflict ? "冲突待核" : request.canCancel ? "请求已失效" : status}
        </Badge>
        {open && card.status === "paused" && <span>接管期间暂停</span>}
      </div>
      <p className="text-muted-foreground">
        {memberName(request.requesterUserId)} → {memberName(request.responderUserId)}
        {" · "}<time dateTime={request.createdAt} className="font-mono">{formatMonitorAbsoluteFull(request.createdAt, { locale: "zh-CN" })}</time>
      </p>
      <p>{request.question}</p>
      {transfer && open && <p>对方接收前，{memberName(card.executorUserId)} 仍负责执行。</p>}
      {request.answer && <p>{transfer ? "拒绝原因" : "答复"} · {request.answer}</p>}
      {request.evidence && <p>答复凭据 · <Evidence value={request.evidence} /></p>}
      {request.status === "cancelled" && <p>{transfer
        ? "该转交已中止，未移交执行责任。"
        : "该求助已中止。原记录保留，中止不代表问题已解决。"}</p>}
      {request.hasPendingConflict && (
        <p role="alert">该请求有迟到答复待核。指定复核人核实或退回前，不能确认答复、恢复此行或中止请求。</p>
      )}
      {stale && <p role="alert">原行已变更或不可见，请先核对计划与行版本。</p>}
      {open && request.canCancel && card.actions.includes("resume") && (
        <p>请在「人工接管资料」核对未知结果，附新凭据明确中止本次{transfer ? "转交" : "求助"}。</p>
      )}
      {open && context.overdue && !request.canCancel && <p>已过最终交期，请负责人核对失效请求或申请修改计划。</p>}
      {actions.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <RequestActions context={context} request={request} actions={actions} />
        </div>
      )}
    </article>
  );
}

function RequestActions({ context, request, actions }: RequestProps & { actions: CoordinationRequest["actions"] }) {
  const { card, pending, run, userId } = context;
  const props = { pending, run, version: card.version };
  const ref = {
    issueId: card.issueId, expectedVersion: card.version, requestId: request.id, requestVersion: request.version,
  };
  const { lineId, lineVersion } = request;
  if (request.kind === "transfer") {
    if (userId !== request.responderUserId) return null;
    return (
      <>
        {actions.includes("acceptTransfer") && (
          <AssistanceAction {...props} target={journeyTarget(card, "transfer", request, "acceptTransfer")}
            label="接收转交" confirm="确认接收" command={() => ({ action: "acceptTransfer", ...ref })}>
            <p>确认接收后，你将承担本任务的执行责任。请先核对下方冻结范围、凭据和交期。</p>
          </AssistanceAction>
        )}
        {actions.includes("declineTransfer") && (
          <AssistanceAction {...props} target={journeyTarget(card, "transfer", request, "declineTransfer")} label="拒绝转交" command={data => {
            const reason = field(data, "reason");
            if (!substantive(reason)) return "请说明无法接收的原因。";
            return { action: "declineTransfer", ...ref, reason };
          }}>
            <label className="grid gap-1">拒绝原因<Input name="reason" required maxLength={500} /></label>
          </AssistanceAction>
        )}
      </>
    );
  }
  if (!lineId || !lineVersion) return <p role="alert">缺少冻结行或版本，请刷新任务。</p>;
  const line = { ...ref, lineId, lineVersion };
  if (actions.includes("answer") && userId === request.responderUserId) {
    return (
      <AssistanceAction {...props} target={journeyTarget(card, "answer", request)} label="答复求助" confirm="提交答复与凭据" command={data => {
        const answer = field(data, "answer");
        const proof = evidence(data);
        const row = card.spec.inputs.find(input => input.lineId === lineId && input.version === lineVersion);
        if (!row) return "冻结行已变化，请刷新后核对请求。";
        if (!substantive(answer) || !substantive(proof.source) || !substantive(proof.version)) {
          return "请补充具体答复及有效凭据，仅回复“收到”无法推进。";
        }
        const content = answer.normalize("NFKC");
        if (request.question.includes("型号") && !/[a-z0-9]/i.test(content)) return "请填写含字母或数字的型号。";
        if (request.question.includes("数量") && !/[0-9]/.test(content)) return "请写明具体数量。";
        if (reusedEvidence(proof, row.evidence)) return "这份凭据与冻结行相同，请提供新增依据或新版本。";
        return { action: "answer", ...line, answer, evidence: proof };
      }}>
        <label className="grid gap-1">该行的具体答复<Input name="answer" required maxLength={500} /></label>
        <EvidenceFields label="答复凭据" />
        <p>仅填写允许共享的事实和凭据位置。重复凭据和“收到”不计进展，答复后仍需核实。</p>
      </AssistanceAction>
    );
  }
  if (userId !== request.requesterUserId || !request.answer || !request.evidence) return null;
  if (actions.includes("verify")) {
    return (
      <AssistanceAction {...props} target={journeyTarget(card, "verify", request)}
        label="核实答复" confirm="确认已核实" command={() => ({ action: "verify", ...line })}>
        <p>请核对答复人、行号、版本和原件。核实后还需单独恢复此行。</p>
      </AssistanceAction>
    );
  }
  if (actions.includes("resumeHelp")) {
    return (
      <AssistanceAction {...props} target={journeyTarget(card, "resumeHelp", request)}
        label="恢复此行" confirm="确认恢复" command={() => ({ action: "resumeHelp", ...line })}>
        <p>仅解除本次求助，继续办理 {context.lineName(lineId)}。业务签收仍须单独完成。</p>
      </AssistanceAction>
    );
  }
  return null;
}
