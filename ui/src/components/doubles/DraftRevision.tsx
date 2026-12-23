import { useRef, useState } from "react";
import { Check, Copy, Save, WandSparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { editRequest, type EditInput } from "@/lib/puqi-model-prompt";
import { useCopyAction } from "@/lib/use-copy-action";
import { DraftComparison, useDraftComparisons, type ComparisonAccess } from "./DraftComparison";

export type Draft = {
  text: string;
  conversationId: string;
  previousNoteId: string | null;
  versions?: { source: number; latest: number };
  key: string;
  status: "new" | "uncertain" | "saved" | "conflict" | "abandoned";
};

export type Revision = { start: number; end: number; request: string; proposal?: string };

export function revisionInput(text: string, revision: Revision): EditInput {
  return { mode: "edit", command: revision.request.trim(), original: text.slice(revision.start, revision.end) };
}

export function revisionTask(text: string, revision: Revision) {
  return editRequest(revisionInput(text, revision));
}

function numbersChanged(source: string, proposal: string) {
  // Compare in order as written. Parsing as numbers would lose precision,
  // signs, significant trailing zeros and leading zeros in identifiers.
  const numericToken = /(?:[+＋−－-][ \t]*)?(?:\p{Nd}+(?:[.．]\p{Nd}+)?|[.．]\p{Nd}+)(?:[eE][+＋−－-]?\p{Nd}+)?[%％‰]?/gu;
  const before = source.match(numericToken) ?? [];
  const after = proposal.match(numericToken) ?? [];
  return before.length !== after.length || before.some((value, index) => value !== after[index]);
}

function qualifierChanges(source: string, proposal: string) {
  // Match longer phrases first. Avoid fragments in 安全部门, 所有权 and calendar expressions like 每一年.
  const terms = /不得不|不超过|不少于|不低于|不高于|(?<!安)全部|所有(?!权)|部分|仅限|至少|至多|最少|最多|超过|少于|低于|高于|每一(?![年月周日天]|季度)|必须|不得|禁止|严禁/gu;
  const counts = new Map<string, number>();
  for (const word of source.match(terms) ?? []) counts.set(word, (counts.get(word) ?? 0) - 1);
  for (const word of proposal.match(terms) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);

  const changed = [...counts].filter(([, delta]) => delta !== 0);
  const limit = 4;
  const labels = changed.slice(0, limit).map(([word, delta]) =>
    `“${word}”${delta < 0 ? "少" : "多"}了 ${Math.abs(delta)} 次`);
  if (changed.length > limit) labels.push(`另有 ${changed.length - limit} 个词的出现次数有变`);
  return labels.join("，");
}

type Props = {
  draft: Draft;
  revision?: Revision;
  comparison?: ComparisonAccess;
  busy: boolean;
  saving: boolean;
  retry: boolean;
  edit: (text: string) => void;
  changeRevision: (revision?: Revision) => void;
  requestRevision: () => void;
  discard: () => void;
  fork: () => void;
  save: () => void;
};

export function DraftRevision({ draft, revision, comparison, busy, saving, retry, edit, changeRevision,
  requestRevision, discard, fork, save }: Props) {
  const { copy, copied, failed } = useCopyAction();
  const field = useRef<HTMLTextAreaElement>(null);
  const [missingSelection, setMissingSelection] = useState(false);
  const { text, versions, status } = draft;
  const saved = status === "saved";
  const uncertain = status === "uncertain";
  const needsBase = status === "conflict" || status === "abandoned";
  const locked = busy || saved || uncertain;

  function choose(selection: boolean) {
    if (locked || revision || !field.current) return;
    const start = selection ? field.current.selectionStart : 0;
    const end = selection ? field.current.selectionEnd : text.length;
    if (!text.slice(start, end).trim()) return setMissingSelection(true);
    setMissingSelection(false);
    changeRevision({ start, end, request: "" });
  }

  return <section className="grid min-w-0 gap-2 border-t pt-3" aria-label="生成结果">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">草稿</h3>
      <Button size="sm" variant="ghost" disabled={!text} onClick={() => void copy(text)}>
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}{copied ? "已复制" : "复制"}
      </Button>
    </div>
    {status === "new" && versions && <p className="text-xs text-muted-foreground">
      正在编辑第 {versions.source} 版。保存后追加到第 {versions.latest} 版之后，保留所有旧版。
    </p>}
    <Textarea ref={field} aria-label="草稿正文" className="max-h-96 min-h-32 overflow-y-auto leading-relaxed"
      value={text} onChange={event => {
        if (!locked && !revision) edit(event.target.value);
      }} readOnly={locked || !!revision} autoComplete="off" spellCheck={false} />
    {failed && <p role="alert">复制失败，请选中正文手动复制。</p>}
    {uncertain && !saving && <p role="alert">
      保存结果未确认。重试将沿用原请求，系统不会自动重发。如需停止重试，请先在下方刷新记录并核对。
    </p>}
    {status === "conflict" && <p role="alert" className="text-destructive">
      其他设备可能已更新会话。已保留本机修改，请在下方核对最新版后继续修改，或另存为新会话。
    </p>}
    {status === "abandoned" && <p role="status">
      已停止重试，原请求可能已保存。本机草稿仍保留，请核对最新版后继续，或转为新会话再手动保存。
    </p>}
    {revision ? <RevisionRequest text={text} revision={revision} busy={busy} retry={retry}
      comparison={status === "new" && !busy ? comparison : undefined}
      change={changeRevision} generate={requestRevision} apply={replacement => {
        edit(text.slice(0, revision.start) + replacement + text.slice(revision.end));
        changeRevision();
      }} /> : <>
      {status === "new" && <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">本地 AI 修改</span>
        <Button size="sm" variant="outline" disabled={busy || !text.trim()} onClick={() => choose(false)}>使用全文</Button>
        <Button size="sm" variant="outline" disabled={busy || !text.trim()} onClick={() => choose(true)}>使用选段</Button>
        {missingSelection && <span role="alert">请先在正文中选中需要修改的文字。</span>}
      </div>}
      {text.length > 4000 ? <p role="alert" className="text-destructive">请精简至 4000 字以内再保存。</p>
        : <p className="text-xs text-muted-foreground">
          {saved ? "可从本人记录选择已保存的版本继续编辑。" : "仅保存草稿正文，任务输入留在本地。"}
        </p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {!saved && !uncertain && <Button size="sm" variant="ghost" disabled={busy} onClick={discard}>放弃编辑</Button>}
          {(draft.previousNoteId || needsBase) && !saved && !uncertain &&
            <Button size="sm" variant="outline" disabled={busy} onClick={fork}>转为新会话</Button>}
        </div>
        <Button size="sm" onClick={save} disabled={busy || saved || needsBase || !text.trim() || text.length > 4000}>
          {saved ? <Check aria-hidden /> : <Save aria-hidden />}
          {saved ? "已保存" : saving ? "保存中…" : uncertain ? "用原请求重试保存"
            : draft.previousNoteId ? "保存为新版本" : "保存到本人记录"}
        </Button>
      </div>
    </>}
  </section>;
}

function RevisionRequest({ text, revision, comparison, busy, retry, change, generate, apply }: {
  text: string;
  revision: Revision;
  comparison?: ComparisonAccess;
  busy: boolean;
  retry: boolean;
  change: (revision?: Revision) => void;
  generate: () => void;
  apply: (replacement: string) => void;
}) {
  const { start, end, request, proposal } = revision;
  const length = revisionTask(text, revision).length;
  const comparisons = useDraftComparisons(proposal ? comparison : undefined);
  const source = text.slice(start, end);
  const changes = proposal && proposal !== source && qualifierChanges(source, proposal);
  return <section className="grid min-w-0 gap-2" aria-label="本地 AI 修改">
    <h4 className="font-medium">{proposal ? "修改建议" : "交给本地 AI 的原文"}</h4>
    <p className="max-h-40 overflow-y-auto whitespace-pre-wrap wrap-anywhere">{proposal ?? source}</p>
    {proposal && (proposal === source
      ? <p role="status" className="text-muted-foreground">修改建议与原文相同。</p>
      : <>
        {numbersChanged(source, proposal) && <p role="alert" className="font-medium text-destructive">
          数字、正负号或顺序有变化，请逐项核对。
        </p>}
        {changes && <p role="status" className="font-medium wrap-anywhere">建议中{changes}。</p>}
        <p className="text-xs text-muted-foreground">采纳前请核对事实、动作和否定表述是否符合原意。</p>
      </>)}
    {comparisons && proposal && <DraftComparison group={comparisons} label="对照修改建议"
      from={start === 0 && end === text.length ? "原文全文" : "原文选段"} to="AI 修改建议"
      before={source} after={proposal} />}
    {!proposal && <>
      <label className="grid min-w-0 gap-2">
        <span className="flex flex-wrap items-center justify-between gap-2">
          修改要求
          <span className="font-mono text-xs text-muted-foreground">含原文和指令 {length}/1000</span>
        </span>
        <Textarea value={request} disabled={busy} aria-label="修改要求" className="max-h-40 overflow-y-auto"
          autoComplete="off" spellCheck={false} onChange={event => change({ ...revision, request: event.target.value })} />
      </label>
      {length > 1000 && <p role="alert" className="text-destructive">
        已超过 1000 字，请缩短要求或取消后选取更短的原文。
      </p>}
    </>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => change()}>{proposal ? "保留原文" : "取消修改"}</Button>
      {proposal ? <Button size="sm" disabled={busy} onClick={() => apply(proposal)}>采纳修改</Button>
        : <Button size="sm" disabled={busy || !request.trim() || length > 1000} onClick={generate}>
          <WandSparkles aria-hidden />{retry ? "重试修改" : "生成修改建议"}
        </Button>}
    </div>
  </section>;
}
