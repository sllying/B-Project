import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import type { CoordinationBoard, CoordinationNote } from "@paperclipai/shared";
import { ChevronRight, History } from "lucide-react";
import { ApiError } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useBoardContent, type useCoordinationBoard } from "@/hooks/useCoordination";
import { formatDateTime } from "@/lib/utils";
import { draftHistory, type DoubleBinding, type DraftThread } from "./access";
import { DraftComparison, useDraftComparisons, type ComparisonAccess } from "./DraftComparison";
import type { Draft } from "./DraftRevision";

type Props = {
  session: ReturnType<typeof useCoordinationBoard>;
  board: CoordinationBoard;
  grant: DoubleBinding;
  disabled: boolean;
  onDenied: () => void;
  review?: Pick<Draft, "conversationId" | "previousNoteId" | "status" | "text">;
  comparison?: ComparisonAccess;
  recovery?: {
    checking: boolean;
    refresh: () => void;
    isFresh: (notes: CoordinationNote[]) => boolean;
    abandon: (notes: CoordinationNote[]) => void;
  };
  onSelect: (thread: DraftThread, version: DraftThread["matches"][number], keepEdits: boolean) => void;
  renderNoteActions?: (note: CoordinationNote, disabled: boolean) => ReactNode;
};

export function DraftHistory({ session, board, grant, disabled, review, recovery, comparison,
  onSelect, onDenied, renderNoteActions }: Props) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(10);
  const visible = open || !!review;
  const { notes, error, fetching } = useBoardContent(session, board, null, visible);
  const refreshing = fetching || recovery?.checking;
  const comparisons = useDraftComparisons(
    visible && notes && !disabled && !recovery && !refreshing && !error ? comparison : undefined, notes,
  );
  const denied = error instanceof ApiError && [401, 403, 404, 412].includes(error.status);
  useLayoutEffect(() => { if (denied) onDenied(); }, [denied, onDenied]);

  // A conflict or missing receipt must be reviewable even if a previous
  // search or pagination would hide this conversation.
  const reviewing = review?.conversationId;
  const history = useMemo(() => {
    if (!visible || !notes) return [];
    const threads = draftHistory(notes, grant, reviewing ? "" : search);
    return reviewing ? threads.filter(thread => thread.latest.conversationId === reviewing) : threads;
  }, [visible, notes, grant, reviewing, search]);

  return <section className="grid min-w-0 gap-2" aria-label="本人草稿记录">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button type="button" size="sm" variant="ghost" aria-expanded={visible}
        disabled={!!review} onClick={() => setOpen(!open)}>
        <History aria-hidden />本人记录
        <ChevronRight aria-hidden className={visible ? "rotate-90" : undefined} />
      </Button>
      {visible && <Button size="sm" variant="link" disabled={refreshing || disabled} onClick={recovery?.refresh ?? session.refresh}>
        {refreshing ? "刷新中…" : "刷新记录"}
      </Button>}
    </div>
    {visible && (error ? <p role="alert">个人记录加载失败，请刷新记录后重试。</p>
      : !notes ? <p role="status" className="text-muted-foreground">正在读取本人记录…</p>
      : <>
        {review ? <p className="text-muted-foreground">仅显示本次保存所在的会话。</p>
          : <Input type="search" aria-label="搜索本人草稿" placeholder="搜索当前替身的已保存正文"
            autoComplete="off" spellCheck={false} value={search} onChange={event => {
              setSearch(event.target.value);
              setLimit(10);
            }} />}
        {!history.length ? <p className="text-muted-foreground">
          {review ? "尚未查到本会话的记录。" : search.trim() ? "没有匹配的草稿，请换个关键词。" : "当前替身还没有保存的记录。"}
        </p> : <ol className="grid min-w-0 divide-y">
          {history.slice(0, limit).map(thread => <HistoryThread key={thread.latest.conversationId}
            thread={thread} searching={!review && !!search.trim()}
            disabled={disabled || !!recovery || (!!review && (fetching || session.fetching))}
            review={review} comparisons={comparisons} onSelect={onSelect} renderNoteActions={renderNoteActions} />)}
        </ol>}
        {history.length > limit && <Button size="sm" variant="ghost" onClick={() => setLimit(limit + 10)}>
          查看更早记录
        </Button>}
        {recovery && !disabled && !refreshing && !session.fetching && recovery.isFresh(notes) &&
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="text-sm text-muted-foreground">
              已刷新本人记录。列表可能不完整，即使未找到，原请求也可能已保存。
            </p>
            <Button size="sm" variant="outline" onClick={() => recovery.abandon(notes)}>已核对，停止重试</Button>
          </div>}
      </>)}
  </section>;
}

function HistoryThread({ thread, searching, disabled, review, comparisons, onSelect, renderNoteActions }:
  Pick<Props, "disabled" | "review" | "onSelect" | "renderNoteActions"> & {
    thread: DraftThread; searching: boolean; comparisons: ReturnType<typeof useDraftComparisons>;
  }) {
  const [older, setOlder] = useState(0);
  const { latest, matches } = thread;
  const limit = 1 + older + (searching ? 5 : 0);
  return <li className="grid min-w-0 gap-3 py-3">
    {matches.slice(0, limit).map(entry => {
      const { note, version } = entry;
      const isLatest = note.id === latest.id;
      const canRebase = review && isLatest && (review.status === "abandoned" || latest.id !== review.previousNoteId);
      return <article key={note.id} className="grid min-w-0 gap-2">
        <header className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium">第 {version} 版{isLatest && " · 最新"}</h3>
          <time className="font-mono text-xs text-muted-foreground" dateTime={note.createdAt}>
            {formatDateTime(note.createdAt)}
          </time>
        </header>
        <p className="max-h-60 overflow-y-auto leading-relaxed whitespace-pre-wrap wrap-anywhere">{note.content}</p>
        {comparisons && !isLatest && <DraftComparison key={latest.id} group={comparisons} label="与最新版对照"
          from={`第 ${version} 版`} to={`最新版（第 ${thread.count} 版）`} before={note.content} after={latest.content} />}
        {comparisons && isLatest && review && review.conversationId === latest.conversationId
          && (review.status === "conflict" || review.status === "abandoned") &&
          <DraftComparison group={comparisons} label="对照本机修改" from={`已保存最新版（第 ${version} 版）`}
            to="本机编辑" before={latest.content} after={review.text}
            hint="保留本机修改不会自动合并。标为删除的内容不会带入本机稿，已保存版本仍会保留。" />}
        <div className="flex flex-wrap items-center gap-2">
          {canRebase && !disabled && <Button size="sm" variant="outline" onClick={() => onSelect(thread, entry, true)}>
            已核对，保留我的修改
          </Button>}
          {(!review || isLatest) && <Button size="sm" variant="outline" disabled={disabled || (!!review && !canRebase)}
            onClick={() => onSelect(thread, entry, false)}>
            {review ? "从最新版重新修改" : isLatest ? "继续编辑" : "基于此版编辑"}
          </Button>}
        </div>
        {renderNoteActions?.(note, disabled || !!review)}
      </article>;
    })}
    {matches.length > limit && <Button size="sm" variant="ghost" className="justify-self-start"
      onClick={() => setOlder(older + 5)}>查看更早版本</Button>}
  </li>;
}
