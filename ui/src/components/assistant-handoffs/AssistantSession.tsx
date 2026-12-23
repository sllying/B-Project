import {
  createContext, useContext, useEffect, useLayoutEffect, useRef, useState,
  type Dispatch, type ReactNode, type RefObject, type SetStateAction,
} from "react";
import type { CoordinationBoard } from "@paperclipai/shared";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { currentAttempts, isWaiting, type Attempt } from "./policy";

interface Session {
  sessionId: string;
  recheck: RefObject<(() => void) | null>;
  checkedRevision: RefObject<string | null>;
  attempts: Attempt[];
  update: Dispatch<SetStateAction<Attempt[]>>;
}

const Context = createContext<Session | null>(null);
export function useAssistantSession() {
  return useContext(Context);
}

export function useAssistantAccess(board: CoordinationBoard | undefined, denied: boolean, recheckBoard: () => void) {
  const { update, recheck } = useAssistantSession()!;
  useLayoutEffect(() => {
    recheck.current = recheckBoard;
    return () => { recheck.current = null; };
  }, [recheck, recheckBoard]);
  useLayoutEffect(() => {
    if (denied) update(items => items.length ? [] : items);
    else if (board) update(items => {
      const current = currentAttempts(items, board);
      return current.length === items.length ? items : current;
    });
  }, [board, denied, update]);
}

// The surrounding ExecutionSession is keyed by company, account and login.
// Imports enter the queue without text. Only their digest and coordinates
// survive switching cards, the usage tab, or a suspended login.
export function AssistantSession({ sessionId, suspended, children }: {
  sessionId: string; suspended?: boolean; children: ReactNode;
}) {
  const [attempts, update] = useState<Attempt[]>([]);
  const recheck = useRef<(() => void) | null>(null);
  // Rechecking access can itself detach and remount the handoff panel.
  const checkedRevision = useRef<string | null>(null);
  const pending = attempts.some(isWaiting);
  const deadline = attempts.reduce((end, item) => Math.min(end, item.until), Infinity);
  useEffect(() => scheduleExecutionDeadline(deadline, () => {
    update(items => items.filter(item => item.until > Date.now()));
  }), [deadline]);
  useEffect(() => {
    if (!pending) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);
  return (
    <Context.Provider value={{ sessionId, attempts, update, recheck, checkedRevision }}>
      {pending && !suspended && <p role="status" className={ANALYTICS_NO_CAPTURE_CLASS + " text-sm text-muted-foreground"}>
        自带助手有操作待核对。离开工作台或重载会清除原请求，请先到「任务协作」核对回执。
      </p>}
      {children}
    </Context.Provider>
  );
}
