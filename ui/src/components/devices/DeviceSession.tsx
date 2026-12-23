import {
  createContext, useContext, useEffect, useLayoutEffect, useRef, useState,
  type Dispatch, type ReactNode, type RefObject, type SetStateAction,
} from "react";
import type { CoordinationBoard } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { isTemporaryApiError } from "@/api/response";
import { scheduleExecutionDeadline } from "@/components/execution/ExecutionRequests";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { authorizedAttempts, deviceFailure, type TrackedAttempt } from "./actions";

interface Session {
  sessionId: string;
  recheck: RefObject<(() => void) | null>;
  attempts: TrackedAttempt[];
  update: Dispatch<SetStateAction<TrackedAttempt[]>>;
}

const Context = createContext<Session | null>(null);
export function useDeviceSession() {
  return useContext(Context);
}

// A failed first read after returning from Usage has no cached board.
// Only an explicit denial invalidates both session queues.
export function boardAccessDenied(error: unknown): error is ApiError {
  return error instanceof ApiError && deviceFailure("board", error.status, isTemporaryApiError(error)) === "access";
}

export function useDeviceAccess(board: CoordinationBoard | undefined, denied: boolean, recheckBoard: () => void) {
  const { update, recheck } = useDeviceSession()!;
  useLayoutEffect(() => {
    recheck.current = recheckBoard;
    return () => { recheck.current = null; };
  }, [recheck, recheckBoard]);
  useLayoutEffect(() => {
    if (denied) update(items => items.length ? [] : items);
    else if (board) update(items => {
      const current = authorizedAttempts(items, board);
      return current.length === items.length ? items : current;
    });
  }, [board, denied, update]);
}

// Mounted inside the account/company/session key of ExecutionSession. Keep
// uncertain commands across card and tab changes, including the usage tab.
// Only an authorized /receipt lookup may recover the original signed packet.
export function DeviceSession({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const [attempts, update] = useState<TrackedAttempt[]>([]);
  const recheck = useRef<(() => void) | null>(null);
  const deadline = attempts.reduce((end, item) => Math.min(end, item.until ?? Infinity), Infinity);
  useEffect(() => scheduleExecutionDeadline(deadline, () => {
    update(items => items.filter(item => (item.until ?? Infinity) > Date.now()));
  }), [deadline]);
  useEffect(() => {
    if (!attempts.length) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [attempts.length]);
  return (
    <Context.Provider value={{ sessionId, attempts, update, recheck }}>
      {attempts.some(item => !item.stopped) && <p role="status" className={`${ANALYTICS_NO_CAPTURE_CLASS} text-sm text-muted-foreground`}>
        桌面设备有操作等待回执。离开工作台或重载会清除核对信息，请先在「任务协作」的「桌面设备」核对。
      </p>}
      {children}
    </Context.Provider>
  );
}
