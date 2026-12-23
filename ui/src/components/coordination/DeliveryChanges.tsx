import { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { CoordinationCard, CoordinationCardDetail, QuoteEvidence } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { formatCents } from "@/lib/utils";
import { deliveryPair, evidenceChanges } from "./DeliveryChangesModel";

type Pair = NonNullable<ReturnType<typeof deliveryPair>>;

function Comparison({ pair }: { pair: Pair }) {
  const { previous, delivery, reason, returnedVersion, submittedVersion } = pair;
  const difference = delivery.spentCents - previous.spentCents;
  const { added, removed, kept, changed } = useMemo(() => evidenceChanges(pair.before, pair.after), [pair]);
  const groups: [string, (QuoteEvidence & { previousVersion?: string })[]][] = [
    ["换版", changed], ["新增", added], ["删减", removed], ["保留", kept],
  ];
  return <section aria-label="交付变更对照" className="grid min-w-0 gap-3 break-all pt-3">
    <div className="grid min-w-0 gap-1">
      <h5 className="flex flex-wrap gap-2 font-medium">
        <span>历史退回 · <span className="font-mono">卡版本 {returnedVersion}</span></span>
        <span>本次提交 · <span className="font-mono">卡版本 {submittedVersion}</span></span>
      </h5>
      <p>当时的退回理由 · {reason}</p>
    </div>
    {previous.result === delivery.result ? <p>成果说明未修改</p> :
      <div className="grid min-w-0 gap-1">
        <h5 className="font-medium">成果说明已修改</h5>
        <p className="text-muted-foreground">退回时 · {previous.result}</p>
        <p>本次 · {delivery.result}</p>
      </div>}
    <p className="flex flex-wrap gap-2">
      <span>累计申报消耗（美元）</span>
      <span className="font-mono">{formatCents(previous.spentCents)} → {formatCents(delivery.spentCents)}</span>
      <span>差额 <span className="font-mono">{difference > 0 && "+"}{formatCents(difference)}</span></span>
    </p>
    <dl className="grid min-w-0 gap-2 @lg:grid-cols-2">
      {groups.map(([label, items]) => items.length > 0 && <div key={label} className="grid min-w-0 content-start gap-1">
        <dt className="font-medium">证据{label} · {items.length} 项</dt>
        <dd>
          <ul className="grid min-w-0 gap-1">
            {items.map((item, index) => <li key={index}>{item.source} · 版本 <span className="font-mono">
              {item.previousVersion && `${item.previousVersion} → `}{item.version}
            </span></li>)}
          </ul>
        </dd>
      </div>)}
    </dl>
    <p className="text-muted-foreground">仅对照这两条可见记录。请按验收标准核对成果和证据原件。</p>
  </section>;
}

function Disclosure({ pair, expiresAt }: { pair: Pair; expiresAt: string | null }) {
  const [open, setOpen] = useState(false);
  if (expiresAt !== null && !(Date.parse(expiresAt) > Date.now())) return null;
  return <Collapsible open={open} onOpenChange={setOpen} className="min-w-0">
    <CollapsibleTrigger asChild>
      <Button type="button" variant="outline" className="group h-auto min-h-10 max-w-full whitespace-normal">
        对照退回与本次交付
        <ChevronDown aria-hidden className="group-aria-expanded:rotate-180" />
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent>{open && <Comparison pair={pair} />}</CollapsibleContent>
  </Collapsible>;
}

export function DeliveryChanges({ detail, current }: {
  detail: CoordinationCardDetail;
  current?: CoordinationCard;
}) {
  const visible = !!current && current.id === detail.id && current.issueId === detail.issueId && current.managementOnly === false
    && current.version === detail.version && current.status === detail.status
    && current.executorUserId === detail.executorUserId && current.reviewerUserId === detail.reviewerUserId;
  const pair = useMemo(() => visible ? deliveryPair(detail) : null, [visible, detail]);
  return pair && <Disclosure key={`${detail.id}-${detail.version}-${pair.returnedVersion}-${detail.accessExpiresAt}`}
    pair={pair} expiresAt={detail.accessExpiresAt} />;
}
