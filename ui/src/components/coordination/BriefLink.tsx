import { useMemo, useState, type MouseEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BoardBootstrapSession, CoordinationBoard, CoordinationCardDetail } from "@paperclipai/shared";
import { ArrowUpRight } from "lucide-react";
import { healthApi, type HealthStatus } from "@/api/health";
import { isPuqiWorkspace } from "@/components/CloudAccessGate";
import { activeDoubles, personalDoubles, sameGrant } from "@/components/doubles/access";
import { taskBriefPath } from "@/components/doubles/TaskBriefEntry";
import { taskBriefSource, taskBriefTargets } from "@/components/doubles/TaskBriefScope";
import { Button } from "@/components/ui/button";
import { useCompany } from "@/context/CompanyContext";
import { isSessionRecovering } from "@/lib/live-query-recovery";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { loginState } from "./receiptLogin";

type Props = { board: CoordinationBoard; card: CoordinationCardDetail };

// BoardTabs already owns both reads. Never fetch a second card or copy its
// inputs to the application cache to make a navigation decision.
function destination(board: CoordinationBoard, card: CoordinationCardDetail, now: number) {
  const [grant] = personalDoubles(board, activeDoubles(board, now));
  const to = grant && taskBriefPath(card);
  if (!to) return null;
  const target = taskBriefTargets(board, now).find(row => row.issue.id === card.issueId);
  if (!target) return null;
  const source = taskBriefSource(target, card, now);
  const until = Math.min(target.until, Date.parse(grant.expiresAt),
    card.accessExpiresAt === null ? Infinity : Date.parse(card.accessExpiresAt));
  return source ? { to, grant, until, revision: source.revision } : null;
}

export function BriefLink({ board, card }: Props) {
  const app = useQueryClient();
  const { selectedCompany, loading, companyListUnavailable } = useCompany();
  const { companyPrefix } = useParams();
  const health = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get, enabled: false });
  const ready = health.isSuccess && health.data.status === "ok" && isPuqiWorkspace(health.data)
    && !loading && !companyListUnavailable && selectedCompany?.status === "active"
    && selectedCompany.id === board.companyId && selectedCompany.issuePrefix.toUpperCase() === companyPrefix?.toUpperCase();
  const link = useMemo(() => ready ? destination(board, card, Date.now()) : null, [ready, board, card]);
  const [sessionId] = useState(() => app.getQueryData<BoardBootstrapSession>(queryKeys.auth.session)?.session?.id);

  function current() {
    const login = app.getQueryState<BoardBootstrapSession | null>(queryKeys.auth.session);
    const state = app.getQueryState<HealthStatus>(queryKeys.health);
    return !isSessionRecovering(app) && loginState(login, sessionId ?? "", board.userId) === "current"
      && state?.status === "success" && !state.isInvalidated && state.data === health.data;
  }
  if (!link || !(link.until > Date.now()) || !current()) return null;
  const guard = (event: MouseEvent<HTMLAnchorElement>) => {
    const now = Date.now();
    if (!current() || !sameGrant(board, link.grant, board, now)
      || destination(board, card, now)?.revision !== link.revision) event.preventDefault();
  };
  return <Button asChild size="sm" variant="ghost" className="min-h-11 @lg:min-h-9">
    <Link to={link.to} target="_blank" rel="noopener noreferrer" onClick={guard} onAuxClick={guard} onContextMenu={guard}>
      用岗位模板准备<ArrowUpRight aria-hidden /><span className="sr-only">（新标签页）</span>
    </Link>
  </Button>;
}
