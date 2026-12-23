import { Component, lazy, Suspense, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Quote } from "@paperclipai/shared";
import { ClipboardCheck } from "lucide-react";
import { errorStatus } from "@/api/errors";
import { healthApi } from "@/api/health";
import { currentAccess } from "@/api/knowledge";
import { isTemporaryApiError } from "@/api/response";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";
import { KnowledgeWaiting } from "./KnowledgeWaiting";
import { knowledgeRequests, type KnowledgeScope } from "./recovery";

const KnowledgePanel = lazy(() => import("./KnowledgePanel"));

class KnowledgeBoundary extends Component<{ children: ReactNode; scope: KnowledgeScope }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    return this.state.failed
      ? <>
        <p role="alert" className="text-sm">采购承诺前核对暂不可用，请稍后重新打开询价。其他办理不受影响。</p>
        <KnowledgeWaiting scope={this.props.scope} />
      </>
      : this.props.children;
  }
}

export function KnowledgeEntry({ quote, userId, suspended: parentSuspended = false }: {
  quote: Quote; userId: string; suspended?: boolean;
}) {
  const app = useQueryClient();
  const scope = { companyId: quote.companyId, quoteId: quote.id, userId };
  const [open, setOpen] = useState(() => !!knowledgeRequests(app).get(scope));
  const health = useQuery({
    queryKey: queryKeys.health, queryFn: healthApi.get, enabled: !parentSuspended, refetchOnMount: "always", retry: false,
  });
  // Only join the already authorized SKU and unit. No customer, source text,
  // pricing, corrections or supplementary material enters the rule workspace.
  const lines = useMemo(() => open ? new Map(quote.lines
    .filter(line => line.status === "accepted" || line.status === "corrected")
    .map(({ id, lineNo, version, sku, quantity, unit }) =>
      [id, { lineNo, version, sku, quantity, unit }] as const)) : null, [open, quote.lines]);

  const panelKey = JSON.stringify([
    quote.companyId, userId, quote.id, quote.issueId, quote.version, quote.capabilities, quote.accessExpiresAt,
  ]);
  const [verifiedPanel, setVerifiedPanel] = useState<string | null>(null);
  // A failed refetch counts as fetched after mount and can still carry another
  // visit's cached health. Only retain a panel this visit actually opened.
  const rejected = [health.error, health.failureReason].some(error => error != null
    && ([401, 403].includes(errorStatus(error) ?? 0) || !isTemporaryApiError(error)));
  const eligible = health.isFetchedAfterMount && health.data?.deploymentMode === "authenticated"
    && health.data.authReady !== false && health.data.bprojectCompanyControls === true
    && quote.status === "finalized" && quote.capabilities.read && quote.capabilities.finalize && currentAccess(quote)
    && userId !== "local-board" && !rejected;
  const ready = eligible && health.isSuccess && health.data.status === "ok"
    && health.fetchStatus === "idle" && health.failureReason == null;
  const suspended = parentSuspended || !ready;
  const mountedPanel = eligible && open && (!suspended || verifiedPanel === panelKey) ? panelKey : null;
  useLayoutEffect(() => { setVerifiedPanel(mountedPanel); }, [mountedPanel]);

  const waiting = !parentSuspended && !ready
    ? <KnowledgeWaiting scope={scope} showHealthError={mountedPanel !== null && health.error != null}
        retry={health.isFetching ? undefined : () => void health.refetch({ cancelRefetch: false })} /> : null;
  if (!ready && !mountedPanel) return waiting;
  return <>
    <section aria-label="采购承诺前核对" hidden={suspended} inert={suspended} className="min-w-0 text-sm">
      {!lines ? <Button className="h-11" variant="outline" disabled={suspended} aria-expanded={false} onClick={() => setOpen(true)}>
        <ClipboardCheck aria-hidden />采购承诺前核对
      </Button> : <KnowledgeBoundary scope={scope} key={panelKey}>
        <Suspense fallback={suspended ? null : <><p role="status">正在加载采购核对…</p><KnowledgeWaiting scope={scope} /></>}>
          <KnowledgePanel suspended={suspended} companyId={quote.companyId} userId={userId} quoteId={quote.id}
            issueId={quote.issueId} quoteVersion={quote.version} owner={quote.capabilities.grant}
            lines={lines} close={() => { if (!knowledgeRequests(app).get(scope)) setOpen(false); }} />
        </Suspense>
      </KnowledgeBoundary>}
    </section>
    {waiting}
  </>;
}
