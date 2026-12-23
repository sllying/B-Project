import { useState } from "react";
import { isUuidLike, type CoordinationCard, type CoordinationCardDetail, type CoordinationNote } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { factScope, proposeFact } from "./people-facts";
import { quoteNumber } from "./plan-model";

type ShareProps = Pick<CoordinationProps, "board" | "selectIssue" | "detail" | "pending" | "run"> & {
  cards: CoordinationCard[];
  note: CoordinationNote;
  onClose: () => void;
};

export function lineName(scope: ReturnType<typeof factScope>, lineId: string) {
  const quote = scope.quotes.get(lineId);
  if (quote) return quoteNumber(quote.lineNo);
  return isUuidLike(lineId) ? `明细 · ${lineId.slice(0, 8)}` : lineId;
}

export function PrivateShare({ board, cards, selectIssue, detail, note, pending, run, onClose }: ShareProps) {
  const { issueName } = useBoardLabels(board);
  const [target, setTarget] = useState<{ issueId: string; version: number } | null>(null);
  const [fact, setFact] = useState("");
  const card = cards.find(item => item.issueId === target?.issueId);
  const changed = target && (!card || card.version !== target.version);
  if (target && !card) {
    setTarget(null);
    setFact("");
  }
  function choose(id: string) {
    const next = cards.find(item => item.issueId === id);
    if (target?.issueId !== id) setFact("");
    setTarget(next ? { issueId: next.issueId, version: next.version } : null);
    selectIssue(next?.issueId ?? null);
  }

  return (
    <section className="grid min-w-0 gap-3 rounded-md bg-muted/50 p-3" aria-label="从笔记提请核对">
      <h4 className="font-medium">提请核对一项事实</h4>
      <p className="text-muted-foreground">只分享下方另写的事实。请勿包含私聊原文、底价或其他受限信息。</p>
      <label className="grid min-w-0 gap-1">目标任务与版本
        <NativeSelect className="min-w-0 text-base md:text-sm" autoComplete="off" disabled={pending}
          value={changed ? "" : target?.issueId ?? ""} onChange={event => choose(event.target.value)}>
          <option value="">选择要核对的任务</option>
          {cards.map(item => (
            <option key={item.id} value={item.issueId}>{issueName(item.issueId)} · 版本 {item.version}</option>
          ))}
        </NativeSelect>
      </label>
      {changed && <p role="alert">任务或权限已变化，请重新选择并核对版本。</p>}
      {card && !changed && detail && detail.issueId === card.issueId && detail.version === card.version
        && detail.actions.includes("proposeFact") ? (
        <ShareFields key={`${card.id}:${card.version}`} board={board} detail={detail} note={note}
          fact={fact} setFact={setFact} pending={pending} run={run} onClose={onClose} />
      ) : (
        <>
          {card && !changed && (pending ? <p role="status">正在核对任务权限…</p> :
            <Button type="button" size="sm" variant="outline" onClick={() => choose(card.issueId)}>重新核对目标任务</Button>)}
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>取消</Button>
        </>
      )}
    </section>
  );
}

function ShareFields({ board, detail, note, fact, setFact, pending, run, onClose }: Pick<ShareProps,
  "board" | "note" | "pending" | "run" | "onClose"> & {
    detail: CoordinationCardDetail;
    fact: string;
    setFact: (value: string) => void;
  }) {
  const { memberName, issueName } = useBoardLabels(board);
  const scope = factScope(board, detail);
  const [selected, setSelected] = useState<{ lineId: string; version: number } | null>(null);
  const [audience, setAudience] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const lineId = selected?.lineId ?? "";
  const line = scope.lines.get(lineId);
  const available = scope.recipientIds.has(scope.reviewer);
  if ([...audience].some(id => !scope.recipientIds.has(id))) {
    setAudience(new Set());
    setPreview(false);
    setConfirmed(false);
    setError("部分成员已无权查看此任务，请重新选择分享对象。");
  }
  const input = {
    issueId: detail.issueId, expectedVersion: detail.version, lineId, lineVersion: selected?.version ?? 0,
    audienceUserIds: [...audience], fact,
  };
  const command = proposeFact(note, detail, scope, input);

  async function confirm() {
    if (pending) return;
    // A selected binding can expire while the confirmation is open.
    const checked = proposeFact(note, detail, factScope(board, detail), input);
    if (typeof checked === "string") {
      setPreview(false);
      setConfirmed(false);
      setError(checked);
      return;
    }
    setError("");
    if (!preview) {
      setConfirmed(false);
      setPreview(true);
    } else if (confirmed && await run(checked)) onClose();
  }

  if (!available) return (
    <>
      <p role="alert">当前没有可独立复核的成员，请先核对任务负责人和验收人。</p>
      <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onClose}>取消</Button>
    </>
  );

  return (
    <>
      {preview ? (
        <div className="grid min-w-0 gap-2">
          <h4 className="font-medium">请确认分享范围</h4>
          <p>{issueName(detail.issueId)} · 任务版本 {detail.version}</p>
          <p>{lineName(scope, lineId)} · 行版本 {selected?.version}</p>
          <p>分享给 {[...audience].map(memberName).join("、")}</p>
          <p>复核人 {memberName(scope.reviewer)}</p>
          <p className="font-medium">{fact.trim()}</p>
          <p>仅生成待核变更，不修改数量、不签收、不外发。</p>
          <label className="flex items-center gap-2">
            <Checkbox disabled={pending} checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} />
            已核对事实、任务、行号、版本和分享对象
          </label>
          {typeof command === "string" && <p role="alert">{command}</p>}
        </div>
      ) : (
        <>
          <label className="grid min-w-0 gap-1">稳定行与版本
            <NativeSelect className="min-w-0 text-base md:text-sm" value={lineId} autoComplete="off" disabled={pending}
              onChange={event => { setSelected(scope.lines.get(event.target.value) ?? null); setError(""); }}>
              <option value="">选择本次核对的行</option>
              {detail.spec.inputs.map(row => {
                const current = scope.matches(row.lineId, row.version);
                return (
                  <option key={row.lineId} value={row.lineId} disabled={!current}>
                    {lineName(scope, row.lineId)} · 版本 {row.version}{!current && "（已变更）"}
                  </option>
                );
              })}
            </NativeSelect>
          </label>
          {line && <p>依据 {line.evidence.source} · 版本 {line.evidence.version}</p>}
          <fieldset className="grid min-w-0 gap-2" disabled={pending}>
            <legend>分享对象（需勾选复核人）</legend>
            {scope.recipients.map(({ userId }) => (
              <label key={userId} className="flex min-w-0 items-center gap-2">
                <Checkbox checked={audience.has(userId)} onCheckedChange={checked => {
                  setError("");
                  const next = new Set(audience);
                  if (checked === true) next.add(userId);
                  else next.delete(userId);
                  setAudience(next);
                }} />
                {memberName(userId)}{userId === scope.reviewer && "（复核人）"}
              </label>
            ))}
          </fieldset>
          <label className="grid min-w-0 gap-1">必要事实
            <Input required maxLength={500} autoComplete="off" spellCheck={false} value={fact} disabled={pending}
              placeholder="另写需核对的内容和依据" onChange={event => { setFact(event.target.value); setError(""); }} />
          </label>
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => preview ? setPreview(false) : onClose()}>
          {preview ? "返回修改" : "取消"}
        </Button>
        <Button type="button" size="sm" disabled={pending || (preview && (!confirmed || typeof command === "string"))} onClick={confirm}>
          {preview ? "确认并提请核对" : "预览分享范围"}
        </Button>
      </div>
    </>
  );
}
