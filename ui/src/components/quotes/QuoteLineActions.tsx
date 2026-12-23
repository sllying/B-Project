import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  quoteCommandSchema, quoteRequirementSchema,
  type QuoteCapabilities, type QuoteCommand, type QuoteDecision, type QuoteGrant, type QuoteLine, type QuoteRequirement,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { quoteQueryOptions, type QuoteScope } from "@/hooks/useQuotes";
import { buildCompanyUserLabelMap } from "@/lib/company-members";
import { EvidenceFields, PricingFields, evidence, field, priceCommand } from "./QuoteLineFields";

export const decisions: Record<QuoteDecision, string> = {
  accept: "直接采用", correct: "修正采用", return: "退回重找", request: "要求补件",
};
export const requirements: Record<QuoteRequirement, string> = {
  model: "型号", quantity: "实际数量", document: "文件",
};
const actions = { ...decisions, price: "核价", supplement: "答复补件", quantity: "改量重开" };
type Action = keyof typeof actions;
type ActionLine = Pick<QuoteLine,
  "id" | "lineNo" | "version" | "status" | "quantity" | "unit" | "pricingValidUntil" | "requirement" | "responderUserId"
>;

export function signed(line: ActionLine) {
  return line.status === "accepted" || line.status === "corrected";
}

export function validPrice(line: ActionLine, now: number) {
  return line.quantity !== null && line.pricingValidUntil !== null && Date.parse(line.pricingValidUntil) > now;
}

function availableActions(
  lines: ActionLine[], capabilities: QuoteCapabilities, batch: boolean, userId: string, now: number,
) {
  const available: Action[] = [];
  if (capabilities.decide && lines.every(line => !signed(line))) {
    if (lines.every(line => line.status === "priced" && validPrice(line, now))) {
      available.push("accept", "correct");
    }
    if (lines.every(line => line.status !== "requested")) available.push("return");
    available.push("request");
  }
  if (batch) return available;

  const line = lines[0];
  if (line.status === "requested") {
    if (capabilities.supplement && userId && userId === line.responderUserId && line.requirement) {
      available.unshift("supplement");
    }
  } else {
    if (capabilities.price && line.quantity && (!signed(line) || !validPrice(line, now))) available.unshift("price");
    if (capabilities.quantity) available.push("quantity");
  }
  return available;
}

type ResponderScope = QuoteScope & { grants?: QuoteGrant[] };

export function Responder({ companyId, userId, grants, responderId }: ResponderScope & { responderId?: string }) {
  const directory = useQuery({
    ...quoteQueryOptions,
    queryKey: ["quotes", companyId, userId, "directory"],
    queryFn: ({ signal }) => accessApi.listUserDirectory(companyId, { signal, fresh: true, cache: "no-store" }),
  });
  const users = directory.isError ? [] : directory.data?.users ?? [];
  const labels = buildCompanyUserLabelMap(users);
  if (responderId) return <span>{labels.get(responderId) ?? responderId}</span>;
  if (directory.isError) {
    return (
      <div role="alert">
        未能读取公司成员。
        <Button type="button" variant="link" onClick={() => void directory.refetch()}>重试</Button>
      </div>
    );
  }
  // Only owners have a grant list. The service rechecks both task and quote access.
  const authorized = new Set(grants?.filter(grant =>
    grant.permissions.includes("supplement") && grant.expiresAt && Date.parse(grant.expiresAt) > Date.now(),
  ).map(grant => grant.userId));
  const candidates = users.filter(member => member.user && member.status === "active" && (
    member.membershipRole === "owner" ||
    ((member.membershipRole === "admin" || member.membershipRole === "operator" || member.membershipRole === "member")
      && (!grants || authorized.has(member.principalId)))
  ));
  return (
    <label className="grid min-w-0 gap-1">
      指定答复人
      <NativeSelect className="text-base md:text-sm" required name="responderUserId" defaultValue="">
        <option value="" disabled>{directory.isPending ? "正在读取成员…" : "选择有本单补件权限的同事"}</option>
        {candidates.map(({ principalId, user }) => (
          <option key={principalId} value={principalId}>
            {labels.get(principalId)}{user?.name && user.email ? " · " + user.email : ""}
          </option>
        ))}
      </NativeSelect>
      {!directory.isPending && !candidates.length && <span role="alert">暂无可选同事，请核对本单补件授权。</span>}
    </label>
  );
}

function commandFor(action: Action, lines: ActionLine[], data: FormData): QuoteCommand | string {
  const line = lines[0];
  const refs = lines.map(({ id, version }) => ({ lineId: id, version }));
  const reason = field(data, "reason");
  switch (action) {
    case "price":
      return priceCommand(line, data);
    case "quantity": {
      const raw = field(data, "quantity");
      if (!/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > 2147483647) return "请输入有效的正整数数量。";
      if (Number(raw) === line.quantity) {
        return signed(line) && !validPrice(line, Date.now())
          ? "数量未变，请按当前数量重新核价后再签收。"
          : "新数量与当前数量相同，无需重开。";
      }
      return { action, ...refs[0], quantity: Number(raw), reason, evidence: evidence(data) };
    }
    case "supplement": {
      const value = field(data, "value");
      const content = value.normalize("NFKC").replace(/[\p{P}\p{Z}\p{Cf}\s]/gu, "");
      if (!/[\p{L}\p{N}]/u.test(content) || /^(已?收到[了啦]?|好的?|知道了?|明白了?|ok|received)$/i.test(content)) {
        return "请填写所需资料和凭据，仅回复“收到”无法完成补件。";
      }
      if (line.requirement === "model" && !/[a-z\d]/i.test(content)) return "请填写含字母或数字的实际型号。";
      if (line.requirement === "quantity" && (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647)) {
        return "请用正整数填写实际数量。";
      }
      return { action, ...refs[0], value, evidence: evidence(data) };
    }
    case "accept":
      return { action: "decide", lines: refs.map(ref => ({ ...ref, decision: action })) };
    case "correct": {
      const correction = field(data, "correction");
      return { action: "decide", lines: refs.map(ref => ({ ...ref, decision: action, reason, correction })) };
    }
    case "return":
      return { action: "decide", lines: refs.map(ref => ({ ...ref, decision: action, reason })) };
    case "request": {
      const requirement = quoteRequirementSchema.safeParse(field(data, "requirement"));
      const responderUserId = field(data, "responderUserId");
      if (!requirement.success || !responderUserId) return "请选择补件类型及答复人。";
      return {
        action: "decide",
        lines: refs.map(ref => ({ ...ref, decision: action, reason, requirement: requirement.data, responderUserId })),
      };
    }
  }
}

function Fields({ action, line, ...scope }: ResponderScope & { action: Action; line: ActionLine }) {
  if (action === "price" && line.quantity) return <PricingFields quantity={line.quantity} unit={line.unit} />;
  if (action === "accept") return <p>请核对需求、数量和凭据。确认后将签收所列明细。</p>;
  return (
    <>
      <p className="text-muted-foreground">以下内容对本单读者可见，请勿填写金额、供应商或其他受限信息。</p>
      {action === "request" && (
        <div className="grid gap-2 @lg:grid-cols-2">
          <label className="grid gap-1">
            补件类型
            <NativeSelect className="text-base md:text-sm" required name="requirement" defaultValue="">
              <option value="" disabled>选择缺少的资料</option>
              {Object.entries(requirements).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
            </NativeSelect>
          </label>
          <Responder {...scope} />
        </div>
      )}
      {action === "correct" && (
        <label className="grid gap-1">
          修正内容
          <Input name="correction" required maxLength={500} />
        </label>
      )}
      {action === "quantity" && (
        <>
          <p>改量只重开本行，原签收和核价失效。无需先按原数量核价。请按新数量核对阶梯价和整票运费，重新核价后再签收。</p>
          <label className="grid gap-1">
            新数量（{line.unit}）
            <Input required name="quantity" inputMode="numeric" maxLength={10} />
          </label>
        </>
      )}
      {action === "supplement" ? (
        <label className="grid gap-1">
          {line.requirement && requirements[line.requirement]}答复
          <Input name="value" required maxLength={500} inputMode={line.requirement === "quantity" ? "numeric" : "text"} />
          <span className="text-muted-foreground">答复仅补充证据，需重新核实。变更订购数量须另行办理。</span>
        </label>
      ) : (
        <label className="grid gap-1">
          {action === "request" ? "需要同事答复的具体问题" : "原因"}
          <Input name="reason" required maxLength={500} />
        </label>
      )}
      {(action === "supplement" || action === "quantity") && <EvidenceFields label={action === "quantity" ? "变更" : "补件"} />}
    </>
  );
}

export function QuoteLineActions({
  companyId, capabilities, lines, batch = false, userId, grants, now, pending, onCommand, onDismissError,
}: ResponderScope & {
  capabilities: QuoteCapabilities;
  lines: ActionLine[];
  batch?: boolean;
  now: number;
  pending: boolean;
  onCommand: (command: QuoteCommand) => Promise<boolean>;
  onDismissError?: () => void;
}) {
  const [action, setAction] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    // A batch form replaces a sticky action bar, possibly above the viewport.
    if (action) form.current?.scrollIntoView?.({ block: "nearest" });
  }, [action]);
  const available = availableActions(lines, capabilities, batch, userId, now);
  if (!available.length) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || pending) return;
    if (!availableActions(lines, capabilities, batch, userId, Date.now()).includes(action)) {
      setError("当前操作已失效，请刷新后核对行状态。");
      return;
    }
    const input = commandFor(action, lines, new FormData(event.currentTarget));
    if (typeof input === "string") return setError(input);
    const parsed = quoteCommandSchema.safeParse(input);
    if (!parsed.success) return setError(action === "price"
      ? "请检查核价口径、金额范围及凭据版本。"
      : "请检查必填内容和长度，不能只填空格。");
    setError("");
    if (await onCommand(parsed.data)) setAction(null);
    else setError("请查看页面上方的提交提示，核对处理结果。");
  }

  if (!action || !available.includes(action)) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {available.map(option => (
          <Button key={option} type="button" size="sm" variant="outline" disabled={pending}
            onClick={() => { onDismissError?.(); setError(""); setAction(option); }}>
            {option === "price" && signed(lines[0]) ? "重新核价" : actions[option]}
          </Button>
        ))}
        {batch && !available.includes("accept") && (
          <span className="text-xs text-muted-foreground">
            {available.includes("return") ? "仅待签收行可批量采用或修正。" : "所选行中有待补件项，只能重新要求补件。"}
          </span>
        )}
      </div>
    );
  }

  return (
    <form ref={form} key={action} onSubmit={submit} autoComplete="off" spellCheck={false}
      className="grid min-w-0 scroll-mt-(--sz-60px) gap-3 text-sm md:scroll-mt-0">
      <fieldset disabled={pending} className="grid min-w-0 gap-3">
        <legend className="pb-2 font-medium">
          {actions[action]} · {batch ? `以下信息将应用到所选的 ${lines.length} 行` : `第 ${lines[0].lineNo} 行`}
        </legend>
        <Fields action={action} line={lines[0]} companyId={companyId} userId={userId} grants={grants} />
      </fieldset>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" disabled={pending}
          onClick={() => { onDismissError?.(); setError(""); setAction(null); }}>取消</Button>
        <Button type="submit" disabled={pending}>{pending ? "提交中…" : "确认" + actions[action]}</Button>
      </div>
    </form>
  );
}
