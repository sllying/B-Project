import { Component, createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useReducer, useState, type ReactNode } from "react";
import type { CoordinationBoard } from "@paperclipai/shared";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ExecutionSessionScope } from "@/hooks/useExecution";
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy";
import { useLocation } from "@/lib/router";
import { ExecutionRequests, scheduleExecutionDeadline, type ExecutionTarget } from "./ExecutionRequests";

const Session = createContext<ExecutionSessionScope | null>(null);
const Panel = lazy(() => import("./ExecutionPanel"));

export function useExecutionAccess(board: CoordinationBoard | undefined) {
  const requests = useContext(Session)?.requests;
  useLayoutEffect(() => {
    if (board) requests?.reconcile(board);
  }, [requests, board]);
}

// BrowserRouter does not fire beforeunload for links or history traversal.
// As on AgentDetail, handle Back/Forward before Router consumes the event.
// Switching tabs or selected cards leaves the same session mounted.
function useExecutionExit(requests: ExecutionRequests) {
  const location = useLocation();
  const { hasKeys } = requests;
  useLayoutEffect(() => {
    if (!hasKeys) return;
    const here = new URL(window.location.href);
    const entry = window.history.state;
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    let acceptedLink: string | undefined;
    let restoring = false;
    function leave(url: URL) {
      return requests.confirmLeave(here, url, message => window.confirm(message));
    }
    function warn(event: BeforeUnloadEvent) {
      if (!requests.prune()) return;
      event.preventDefault();
      event.returnValue = true;
    }
    function click(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const link = event.target instanceof Element && event.target.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
      if (leave(new URL(link.href, here))) {
        acceptedLink = link.href;
        window.setTimeout(() => { acceptedLink = undefined; }, 0);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    }
    // Also cover imperative in-app pushes where the browser exposes them.
    function navigate(event: Event) {
      const { destination, navigationType } = event as Event & {
        destination?: { url: string; sameDocument: boolean }; navigationType?: string;
      };
      if (!event.cancelable || event.defaultPrevented || !destination?.sameDocument
        || navigationType === "traverse" || destination.url === acceptedLink) return;
      if (!leave(new URL(destination.url, here))) event.preventDefault();
    }
    function traverse(event: PopStateEvent) {
      if (restoring) { restoring = false; return; }
      if (leave(new URL(window.location.href))) return;
      event.stopImmediatePropagation();
      const delta = entry?.idx - event.state?.idx;
      if (Number.isInteger(delta) && delta !== 0) {
        restoring = true;
        window.history.go(delta);
      } else {
        window.history.pushState(entry, "", here);
      }
    }
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", click, true);
    navigation?.addEventListener("navigate", navigate);
    window.addEventListener("popstate", traverse, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", click, true);
      navigation?.removeEventListener("navigate", navigate);
      window.removeEventListener("popstate", traverse, true);
    };
  }, [hasKeys, location, requests]);
}

export function ExecutionSession({ children, ...account }: Omit<ExecutionSessionScope, "requests"> & { children: ReactNode }) {
  const [, update] = useReducer((value: number) => value + 1, 0);
  const [requests] = useState(() => new ExecutionRequests(update));
  const count = requests.waitingCount;
  const deadline = requests.nextExpiry();
  useExecutionExit(requests);
  useEffect(() => scheduleExecutionDeadline(deadline, () => requests.prune()), [deadline, requests]);
  return (
    <Session.Provider value={{ ...account, requests }}>
      {count > 0 && <p role="status" className={`${ANALYTICS_NO_CAPTURE_CLASS} text-sm text-muted-foreground`}>
        有 {count} 项操作等待回执，请在原任务卡或「积分与名额」核对后再离开工作台。系统不会自动重发。
      </p>}
      {children}
    </Session.Provider>
  );
}

// Keep a failed chunk or render local. The app's route boundary would
// replace the entire manual task workspace and discard unrelated forms.
export class ExecutionBoundary extends Component<{ children: ReactNode; label: string }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <p role="alert" className="text-sm text-destructive">
      {this.props.label}暂时无法显示。请保存其他工作后刷新页面，人工交接仍可继续。
    </p>;
  }
}

export function ExecutionEntry({ target, disabled = false, children }: {
  target?: ExecutionTarget;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const scope = useContext(Session);
  const [open, setOpen] = useState(!target);
  const label = target ? "AI 风险建议" : "积分与名额";
  const ToggleIcon = open ? ChevronUp : ChevronDown;
  return (
    <section aria-label={label} className={`${ANALYTICS_NO_CAPTURE_CLASS} grid min-w-0 gap-3 text-sm wrap-anywhere`}>
      {target && <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {label}<ToggleIcon aria-hidden />
        </Button>
        <span className="text-muted-foreground">查看和人工交接不扣点。获批后调用平台模型才可能扣点。</span>
      </div>}
      {open && <ExecutionBoundary label={label}>
        <Suspense fallback={<p role="status">正在加载{label}…</p>}>
          {scope?.sessionId
            ? <Panel scope={scope} target={target} disabled={disabled}>{children}</Panel>
            : <p role="alert">无法核实登录会话，请重新登录。</p>}
        </Suspense>
      </ExecutionBoundary>}
    </section>
  );
}
