import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { BoardBootstrapSession, CoordinationBoard, CoordinationNote } from "@paperclipai/shared";
import { Bot, ChevronRight, LoaderCircle, Square, WandSparkles } from "lucide-react";
import { ApiError } from "@/api/client";
import { coordinationApi } from "@/api/coordination";
import { isTemporaryApiError } from "@/api/response";
import { uncertainWrite } from "@/components/coordination/BoardAttempts";
import { loginState } from "@/components/coordination/receiptLogin";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { coordinationError, type CoordinationProps, type useCoordinationBoard } from "@/hooks/useCoordination";
import { isSessionRecovering } from "@/lib/live-query-recovery";
import { generateDraft } from "@/lib/puqi-model";
import { editRequest } from "@/lib/puqi-model-prompt";
import { queryKeys } from "@/lib/queryKeys";
import { formatDateTime } from "@/lib/utils";
import { createUuid } from "@/lib/uuid";
import { draftNote, sameGrant, type DoubleBinding } from "./access";
import { DraftHistory } from "./DraftHistory";
import { DraftRevision, revisionInput, type Draft, type Revision } from "./DraftRevision";

type Props = Pick<CoordinationProps, "board" | "pending"> & {
  session: ReturnType<typeof useCoordinationBoard>;
  grant: DoubleBinding;
  interrupted: boolean;
  renderTaskTools?: (args: { task: string; setTask: (text: string) => void; disabled: boolean }) => ReactNode;
  renderNoteActions?: (note: CoordinationNote, disabled: boolean) => ReactNode;
  onDraftStateChange?: (state: "clean" | "dirty" | "locked") => void;
};
type Phase = "核对岗位权限" | "加载本地模型" | "生成草稿" | "保存草稿" | "刷新本人记录";
type Action = "generate" | "revise" | "save" | "check";
const boardKey = ["board"] as const;

// addNote replays a committed receipt before checking the channel and head.
// Only these two exact domain conflicts settle a previously uncertain POST.
function noteConflict(reason: unknown) {
  return reason instanceof ApiError && reason.status === 409
    && (reason.code === "会话笔记版本不一致，请刷新核对后再保存" || reason.code === "会话的岗位或智能体已变化，请新建会话");
}

export function DraftWorkspace(props: Props) {
  const { board, grant } = props;
  if (!sameGrant(board, grant, board, Date.now())) return null;
  const scope = [board.companyId, board.userId, board.viewerRevision, board.accessExpiresAt, board.roles,
    board.canBind, grant.id, grant.version, grant.agentId, grant.position, grant.expiresAt, grant.double];
  return <Editor key={JSON.stringify(scope)} {...props} />;
}

function Editor({ session, board, grant, pending, interrupted, renderTaskTools, renderNoteActions, onDraftStateChange }: Props) {
  const app = useQueryClient();
  const [sessionId] = useState(() => app.getQueryData<BoardBootstrapSession>(queryKeys.auth.session)?.session.id);
  const [task, setTask] = useState("");
  const [draft, setDraft] = useState<Draft>();
  const [revision, setRevision] = useState<Revision>();
  const [forgotten, setForgotten] = useState(false);
  const [phase, setPhase] = useState<Phase>();
  const [checkedRevision, setCheckedRevision] = useState<number>();
  const [progress, setProgress] = useState(0);
  const [stream, setStream] = useState("");
  const [error, setError] = useState<{ action: Action; message: string }>();
  const active = useRef<AbortController | null>(null);
  const editor = useRef<HTMLDivElement>(null);
  const saving = phase === "保存草稿";
  const checking = phase === "刷新本人记录";
  const generating = !!phase && !saving && !checking;
  const busy = pending || interrupted || !!phase;
  const uncertain = draft?.status === "uncertain";
  const needsBase = draft?.status === "conflict" || draft?.status === "abandoned";
  const locked = busy || uncertain || !!revision;
  const editing = !!draft && draft.status !== "saved";
  const resuming = editing && !!draft.previousNoteId;
  const taskDisabled = locked || needsBase || resuming;
  const draftState = phase || uncertain ? "locked" : editing || task ? "dirty" : "clean";

  const stateListener = useRef(onDraftStateChange);
  useLayoutEffect(() => {
    stateListener.current = onDraftStateChange;
    onDraftStateChange?.(draftState);
  }, [onDraftStateChange, draftState]);
  useLayoutEffect(() => () => stateListener.current?.("clean"), []);
  useEffect(() => {
    if (draftState === "clean") return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draftState]);

  function forget() {
    stop();
    setForgotten(true);
    setCheckedRevision(undefined);
    setTask("");
    setDraft(undefined);
    setRevision(undefined);
    setError(undefined);
    session.reset();
  }

  function stop() {
    active.current?.abort();
    active.current = null;
    setPhase(undefined);
    setProgress(0);
    setStream("");
  }
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!interrupted) return;
    setCheckedRevision(undefined);
    if (!active.current) return;
    stop();
    if (checking) return;
    if (!saving) setError({ action: revision ? "revise" : "generate", message: "核对权限时已停止生成，请重试。" });
    else if (draft?.status === "new") setError({ action: "save", message: "尚未提交草稿，请重新保存。" });
  }, [interrupted, saving, checking, draft?.status, revision]);

  // The private board observer already follows revocations while running.
  // Also require a fresh projection at both ends of a potentially long local
  // download/generation and before a manual save can send any text.
  async function verify(signal: AbortSignal) {
    await session.client.refetchQueries({ queryKey: boardKey, exact: true, type: "active" }, { throwOnError: true });
    signal.throwIfAborted();
    if (!currentAccess()) throw new Error("岗位授权已变化");
  }

  function currentAccess() {
    const account = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    const login = loginState(account, sessionId ?? "", board.userId);
    const state = session.client.getQueryState<CoordinationBoard>(boardKey);
    const authorized = state?.data && sameGrant(board, grant, state.data, Date.now());
    // The refetch can resolve before the board observer unmounts this grant.
    // Never redisplay an earlier draft in that gap after a failed save check.
    if (login === "lost" || !authorized) {
      forget();
      return false;
    }
    return !isSessionRecovering(app) && login === "current"
      && state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated;
  }

  const notesKey = ["notes", board.viewerRevision, true] as const;
  function currentNotes() {
    const state = session.client.getQueryState<CoordinationNote[]>(notesKey);
    return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated ? state : undefined;
  }

  // Only a completed read after the user's request opens the local exit.
  // Even an identical note on the server is not proof of a receipt.
  async function checkNotes(signal: AbortSignal) {
    const before = session.client.getQueryState(notesKey)?.dataUpdateCount ?? 0;
    await session.client.refetchQueries({ queryKey: notesKey, exact: true, type: "active" }, { throwOnError: true });
    signal.throwIfAborted();
    const read = currentNotes();
    if (!currentAccess() || !read?.data || read.dataUpdateCount <= before) throw new Error("本人记录未刷新");
    setCheckedRevision(read.dataUpdateCount);
  }

  function isFresh(notes: CoordinationNote[]) {
    const read = currentNotes();
    return !!read && read.dataUpdateCount === checkedRevision && read.data === notes;
  }

  function abandon(notes: CoordinationNote[]) {
    if (busy || active.current || draft?.status !== "uncertain" || !currentAccess() || !isFresh(notes)) return;
    if (!window.confirm("原请求可能已保存。停止重试只解除本机锁定，保留草稿，不会撤销保存或自动另存。确认停止重试？")) return;
    // Both access and the displayed read can expire while the dialog is open.
    setCheckedRevision(undefined);
    if (!currentAccess()) return;
    if (!isFresh(notes)) {
      setError({ action: "check", message: "记录或授权已变化，请重新刷新核对。" });
      return;
    }
    setError(undefined);
    setDraft({ ...draft, status: "abandoned" });
  }

  // The generic notebook's picker requires an ordinary agent. Dedicated
  // agents instead use the verified binding and the same scoped command API.
  async function saveDraft(current: Draft, signal: AbortSignal) {
    const note = draftNote(grant, current.conversationId, current.text, current.previousNoteId);
    if (!note) return setError({ action: "save", message: "请核对草稿内容，删除无效字符后再保存。" });
    // Aborting a POST cannot prove it was not committed. Keep this exact
    // payload and key until a definitive result or explicit local release.
    setDraft({ ...current, status: "uncertain" });
    try {
      const requestSignal = typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : signal;
      const result = await coordinationApi.command(board, note, current.key, requestSignal);
      if (signal.aborted) return;
      if (!sameGrant(board, grant, result.board, Date.now())) return forget();
      setDraft({ ...current, status: "saved" });
      session.refresh();
    } catch (reason) {
      if (signal.aborted) return;
      const status = reason instanceof ApiError ? reason.status : 0;
      if ([401, 403, 404, 412].includes(status)) return forget();
      if (uncertainWrite(status, isTemporaryApiError(reason))) return session.refresh();
      const knownConflict = noteConflict(reason);
      if (knownConflict || (status === 409 && current.status !== "uncertain")) {
        setDraft({ ...current, status: "conflict" });
        if (knownConflict) setError({ action: "save", message: coordinationError(reason) });
      } else if (current.status === "uncertain") {
        // A rejected replay cannot disprove the original commit.
        setError({ action: "save", message: "本次重试未获确认，原请求仍可能已保存。" });
      } else {
        setDraft({ ...current, key: createUuid() });
        setError({ action: "save", message: coordinationError(reason) });
        return;
      }
      session.refresh();
    }
  }

  async function start(action: Action) {
    if (active.current || busy || needsBase) return;
    if (action === "check" && !uncertain) return;
    if (action === "save" && (!editing || revision)) return;
    if (action === "generate" && (taskDisabled || !task.trim() || task.length > 1000)) return;
    const edit = action === "revise" && revision && draft ? revisionInput(draft.text, revision) : undefined;
    if (action === "revise" && (!editing || uncertain || revision?.proposal
      || !edit?.command || editRequest(edit).length > 1000)) return;
    if (action === "generate" && editing && !window.confirm("重新生成将替换未保存的草稿，是否继续？")) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setCheckedRevision(undefined);
    setPhase(action === "save" ? "保存草稿" : action === "check" ? "刷新本人记录" : "核对岗位权限");
    setProgress(0);
    setStream("");
    setError(undefined);
    let generatingLocally = false;
    try {
      await verify(signal);
      signal.throwIfAborted();
      if (action === "check") {
        await checkNotes(signal);
        return;
      }
      if (action === "save") {
        if (draft) await saveDraft(draft, signal);
        return;
      }

      setPhase("加载本地模型");
      generatingLocally = true;
      const input = edit ?? {
        position: grant.position, name: grant.double.name, instructions: grant.double.instructions, task: task.trim(),
      };
      const result = await generateDraft({
        ...input, signal,
        onProgress: ratio => {
          if (signal.aborted) return;
          setProgress(Math.round(ratio * 100));
          if (ratio >= 1) setPhase("生成草稿");
        },
        onText: text => {
          if (signal.aborted) return;
          setPhase("生成草稿");
          setStream(text);
        },
      });
      signal.throwIfAborted();
      if (!result.trim()) return setError({ action, message: edit
        ? "未生成修改建议，请补充修改要求后重试。" : "未生成草稿，请补充任务要求后重试。" });
      setPhase("核对岗位权限");
      generatingLocally = false;
      await verify(signal);
      signal.throwIfAborted();
      const text = result.trim().replace(/\r\n?/g, "\n");
      if (action === "revise" && revision) setRevision({ ...revision, proposal: text });
      else setDraft({ text, conversationId: createUuid(), previousNoteId: null, key: createUuid(), status: "new" });
    } catch (reason) {
      if (signal.aborted) return;
      if (reason instanceof ApiError && [401, 403, 404, 412].includes(reason.status)) return forget();
      const message = action === "check" ? "刷新未完成，原请求仍保留，请重新核对。"
        : !generatingLocally ? "无法确认岗位权限，请刷新替身后重试。"
        : reason instanceof Error && !(reason instanceof DOMException) ? reason.message
        : "本地模型加载失败，请检查网络和浏览器可用存储空间后重试。";
      setError({ action, message });
    } finally {
      if (active.current === controller) stop();
    }
  }

  function updateTask(text: string) {
    if (taskDisabled || active.current) return;
    setTask(text);
    if (error?.action === "generate") setError(undefined);
  }

  function applyTask(text: string) {
    if (taskDisabled || editing || active.current) return;
    if (task.trim() && !text.includes(task) && !window.confirm("替换当前未保存的工作任务？")) return;
    updateTask(text);
  }

  if (forgotten) return <div role="alert" className="flex flex-wrap items-center justify-between gap-2">
    已清空本机未保存的内容，请重新核对岗位权限。
    <Button size="sm" variant="outline" onClick={() => { session.recheck(); setForgotten(false); }}>重新核对</Button>
  </div>;
  const comparison = !busy && !uncertain && !session.suspended && !session.checking && !session.fetching && !session.error
    && !isSessionRecovering(app)
    && loginState(app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session), sessionId ?? "", board.userId) === "current"
    ? {
      until: Math.min(Date.parse(grant.expiresAt), board.accessExpiresAt === null ? Infinity : Date.parse(board.accessExpiresAt)),
      canOpen: (notes?: CoordinationNote[]) => currentAccess() && (!notes || currentNotes()?.data === notes),
    } : undefined;
  return <>
    <section className="grid min-w-0 gap-2" aria-label="当前岗位">
      <div className="flex flex-wrap items-center gap-2">
        <Bot aria-hidden className="size-5 text-muted-foreground" />
        <h2 className="min-w-0 text-base font-semibold">{grant.double.name}</h2>
        <Badge variant="secondary" className="max-w-full shrink whitespace-normal">{grant.position}</Badge>
      </div>
      <details className="group min-w-0 text-muted-foreground">
        <summary className="flex cursor-pointer flex-wrap items-center gap-1 text-xs">
          岗位职责<ChevronRight aria-hidden className="size-3 group-open:rotate-90" />
          <time className="font-mono" dateTime={grant.expiresAt}>{formatDateTime(grant.expiresAt)}</time> 到期
        </summary>
        <p className="pt-2 leading-relaxed whitespace-pre-wrap">{grant.double.instructions}</p>
      </details>
    </section>
    <Card ref={editor} tabIndex={-1} className="min-w-0 gap-3 p-4">
      <div className={resuming ? "hidden" : "grid min-w-0 gap-3"}>
        {renderTaskTools?.({ task, setTask: applyTask, disabled: taskDisabled || editing })}
        <label className="grid min-w-0 gap-2">
          <span className="flex items-center justify-between gap-2">
            <span className="font-medium">工作任务</span>
            <span aria-hidden className="font-mono text-xs text-muted-foreground">{task.length}/1000</span>
          </span>
          <Textarea value={task} disabled={taskDisabled} onChange={event => updateTask(event.target.value)}
            autoComplete="off" spellCheck={false} className="max-h-60 min-h-28 overflow-y-auto"
            placeholder="写下任务、必要背景和期望的输出格式。" />
        </label>
        {task.length > 1000 && <p role="alert" className="text-destructive">请将任务精简至 1000 字以内。</p>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="grid min-w-0 gap-1 text-xs leading-relaxed text-muted-foreground">
          <span>首次使用下载约 397 MB。无痕模式或空间不足时可能重复下载。</span>
          <span>浏览器本地生成，仅手动保存。草稿不会自动发送，请核对后使用。</span>
        </p>
        {generating
          ? <Button size="sm" variant="outline" onClick={stop}><Square aria-hidden />停止生成</Button>
          : !resuming && <Button size="sm" onClick={() => void start("generate")} disabled={taskDisabled || !task.trim() || task.length > 1000}>
            <WandSparkles aria-hidden />{error?.action === "generate" ? "重试生成" : draft ? "重新生成" : "生成草稿"}
          </Button>}
      </div>
      {generating && <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />正在{phase === "生成草稿" && revision ? "生成修改建议" : phase}
        {phase === "加载本地模型" && <span className="font-mono">{progress}%</span>}
      </div>}
      {error && <p role="alert" className="text-destructive">{error.message}</p>}
      {phase === "生成草稿" && stream && <p className="border-t pt-3 leading-relaxed whitespace-pre-wrap">{stream}</p>}
      {!generating && draft && <DraftRevision key={draft.key} draft={draft} revision={revision}
        busy={busy} saving={saving} retry={error?.action === "revise"} comparison={comparison}
        changeRevision={next => {
          if (busy || uncertain) return;
          setRevision(next);
          setError(undefined);
        }}
        requestRevision={() => void start("revise")}
        edit={text => {
          if (busy || uncertain || !editing) return;
          setDraft({ ...draft, text });
          setError(undefined);
        }}
        discard={() => {
          if (locked || !window.confirm("放弃本机未保存的编辑？已保存的版本会保留。")) return;
          setDraft(undefined);
          setError(undefined);
        }}
        fork={() => {
          if (locked || !editing) return;
          setDraft({ text: draft.text, conversationId: createUuid(), previousNoteId: null, key: createUuid(), status: "new" });
          setError(undefined);
        }}
        save={() => void start("save")} />}
    </Card>
    <DraftHistory board={board} grant={grant} session={session} disabled={busy || !!revision} onDenied={forget} comparison={comparison}
      review={needsBase || (uncertain && !saving) ? draft : undefined}
      recovery={uncertain && !saving ? { checking, refresh: () => void start("check"), isFresh, abandon } : undefined}
      renderNoteActions={renderNoteActions}
      onSelect={({ latest, count }, { note, version }, keepEdits) => {
        if (locked || active.current) return;
        if (needsBase && (latest.conversationId !== draft.conversationId
          || (draft.status === "conflict" && latest.id === draft.previousNoteId) || !currentAccess())) return;
        if (!keepEdits && draftState === "dirty" && !window.confirm("切换版本将清空本机未保存的任务和草稿，是否继续？")) return;
        editor.current?.focus();
        setTask("");
        setError(undefined);
        // Freeze the displayed head at the person's decision. Refetching the
        // list may show a newer version but never changes this write target.
        setDraft({
          text: keepEdits && draft ? draft.text : note.content.replace(/\r\n?/g, "\n"),
          conversationId: latest.conversationId, previousNoteId: latest.id,
          versions: { source: keepEdits ? draft?.versions?.source ?? version : version, latest: count },
          key: createUuid(), status: "new",
        });
      }} />
  </>;
}
