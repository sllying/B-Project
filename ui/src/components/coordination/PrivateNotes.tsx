import { useMemo, useRef, useState, type FormEvent } from "react";
import { LockKeyhole } from "lucide-react";
import type { CoordinationBinding } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useBoardLabels, type CoordinationProps } from "@/hooks/useCoordination";
import { formatDateTime } from "@/lib/utils";
import { createUuid } from "@/lib/uuid";
import { activeBinding, agentLabels, bindingRoleLabel, personalBindings, privateThreads, shareTargets, validUntil } from "./people-scope";
import { PrivateShare } from "./PrivateShare";

type NotebookProps = Pick<CoordinationProps, "board" | "notes" | "detail" | "selectIssue" | "pending" | "run">;
type Channel = { binding: CoordinationBinding | null };

export function PrivateNotes({ now, ...props }: NotebookProps & { now: number }) {
  const { board, pending } = props;
  const { issueName } = useBoardLabels(board);
  const [selected, setSelected] = useState("");
  const agents = useMemo(() => agentLabels(board.agents), [board.agents]);
  const options = personalBindings(board.bindings, board.userId, now).filter(item => agents.has(item.agentId));
  const binding = options.find(item => item.id === selected) ?? null;

  return (
    <Card className="min-w-0 gap-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <LockKeyhole aria-hidden className="size-4" />
        <h3 className="font-semibold">个人会话与待定箱</h3>
        <Badge variant="secondary">仅本人可见</Badge>
      </div>
      <p className="text-muted-foreground">此处未开通模型回复。笔记只存入个人待定箱，不会唤醒智能体或创建任务。</p>
      <label className="grid min-w-0 gap-1">记录位置
        <NativeSelect className="min-w-0 text-base md:text-sm" autoComplete="off" disabled={pending}
          value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">个人笔记（无智能体）</option>
          {selected && !binding && <option value={selected} disabled>原岗位已不可用</option>}
          {options.map(item => (
            <option key={item.id} value={item.id}>
              {agents.get(item.agentId)} · {item.position} · {bindingRoleLabel[item.role]} · {item.issueId ? issueName(item.issueId) : "公司范围"}
            </option>
          ))}
        </NativeSelect>
      </label>
      {selected && !binding
        ? <p role="alert">岗位或智能体已不可用。请选择其他记录位置。</p>
        : <ThreadPicker key={JSON.stringify([selected, binding?.agentId])} {...props} binding={binding} />}
    </Card>
  );
}

function ThreadPicker({ binding, ...props }: NotebookProps & Channel) {
  const { notes, board, pending, run } = props;
  const threads = useMemo(() => privateThreads(notes, binding), [notes, binding]);
  const [conversationId, setConversationId] = useState<string>(() => threads.keys().next().value ?? createUuid());
  const current = threads.get(conversationId);
  const writable = board.roles.includes("employee");
  return (
    <>
      {threads.size > 0 && (
        <label className="grid min-w-0 gap-1">会话
          <NativeSelect className="min-w-0 text-base md:text-sm" disabled={pending} autoComplete="off"
            value={current ? conversationId : ""} onChange={event => setConversationId(event.target.value || createUuid())}>
            {writable && <option value="">新建私密会话</option>}
            {Array.from(threads, ([id, thread], index) => (
              <option key={id} value={id}>
                会话 {threads.size - index} · {formatDateTime(thread[0].createdAt)} · {thread.length} 条
              </option>
            ))}
          </NativeSelect>
        </label>
      )}
      {writable ? (
        <NoteEditor key={`editor:${conversationId}`} binding={binding} conversationId={conversationId} pending={pending} run={run} />
      ) : <p>当前权限只允许查看已保存的个人记录。</p>}
      {current?.length
        ? <Thread key={`thread:${conversationId}`} {...props} binding={binding} notes={current} />
        : <p className="text-muted-foreground">本会话还没有笔记。</p>}
    </>
  );
}

function NoteEditor({ binding, conversationId, run, pending }: Channel & Pick<CoordinationProps, "pending" | "run"> & {
  conversationId: string;
}) {
  const [content, setContent] = useState("");
  const [reminder, setReminder] = useState("");
  const [error, setError] = useState("");
  const revision = useRef(0);

  function clearDraft() {
    revision.current++;
    setContent("");
    setReminder("");
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !content.trim()) return;
    if (binding && !activeBinding(binding, Date.now())) return setError("岗位已到期，请刷新后选择其他会话。");
    const remindAt = validUntil(reminder);
    if (reminder && !remindAt) return setError("请选择未来的复查时间，或留空。");
    setError("");
    const submitted = revision.current;
    await run({
      action: "addNote", expectedVersion: 0, agentId: binding?.agentId ?? null,
      bindingId: binding?.id ?? null, conversationId, content: content.trim(), remindAt,
    }, () => {
      // A manual retry may finish after this editor already contains another draft.
      if (revision.current === submitted) clearDraft();
    });
  }

  return (
    <form className="grid min-w-0 gap-2" autoComplete="off" onSubmit={save}>
      <label className="grid min-w-0 gap-1">本人笔记
        <Textarea required maxLength={4000} rows={3} value={content} spellCheck={false} autoComplete="off" disabled={pending}
          className="max-h-60 overflow-y-auto" placeholder="记下想法或待核实的事项"
          onChange={event => { revision.current++; setContent(event.target.value); }} />
      </label>
      <label className="grid min-w-0 gap-1">个人复查时间（选填，仅作标记）
        <Input type="datetime-local" value={reminder} disabled={pending}
          onChange={event => { revision.current++; setReminder(event.target.value); }} />
      </label>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {(content || reminder) && <p className="text-muted-foreground">切换记录位置或会话会清空未保存的笔记。</p>}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={pending || (!content && !reminder)}
          onClick={clearDraft}>清空</Button>
        <Button type="submit" size="sm" disabled={pending || !content.trim()}>存入待定箱</Button>
      </div>
    </form>
  );
}

function Thread({ notes, binding, board, detail, pending, run, selectIssue }: NotebookProps & Channel) {
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [limit, setLimit] = useState(20);
  const cards = useMemo(() => shareTargets(board.cards, binding), [board.cards, binding]);
  const source = notes.find(note => note.id === sourceId);

  return (
    <>
      {!cards.length && <p className="text-muted-foreground">本会话暂无可提请核对的任务。</p>}
      <ol className="grid min-w-0 gap-3">
        {notes.slice(0, limit).map(note => (
          <li key={note.id} className="grid min-w-0 gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <time className="font-mono text-xs text-muted-foreground">{formatDateTime(note.createdAt)}</time>
              {cards.length > 0 && !source && (
                <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setSourceId(note.id)}>
                  提请核对
                </Button>
              )}
            </div>
            <p className="max-h-60 overflow-y-auto whitespace-pre-wrap">{note.content}</p>
            {note.remindAt && <p>个人复查 <time className="font-mono">{formatDateTime(note.remindAt)}</time></p>}
            {source === note && (
              <PrivateShare board={board} note={note} cards={cards} detail={detail} pending={pending} run={run}
                selectIssue={selectIssue} onClose={() => setSourceId(null)} />
            )}
          </li>
        ))}
      </ol>
      {limit < notes.length && (
        <Button type="button" variant="ghost" size="sm" onClick={() => setLimit(limit + 20)}>查看更早笔记</Button>
      )}
    </>
  );
}
