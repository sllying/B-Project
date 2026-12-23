import { useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { knowledgeRequests, type KnowledgeScope } from "./recovery";

// Also used when the detail or the panel is unavailable. Neither the action
// nor any previous board, notice or command content is safe to show here.
export function KnowledgeWaiting({ scope, retry, showHealthError = false }: {
  scope: KnowledgeScope; retry?: () => void; showHealthError?: boolean;
}) {
  const requests = knowledgeRequests(useQueryClient());
  const waiting = useSyncExternalStore(requests.subscribe, () => requests.get(scope));
  if (!waiting && !showHealthError) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted p-3 text-sm">
      <p role="status">{waiting
        ? "采购核对结果待确认，原操作仍可能生效，请勿重复办理。权限和依据核实后可查询原回执，不会重发。"
        : "采购核对暂不可用，请稍后重新核实。仅查询状态，不会提交操作。"}</p>
      {waiting && requests.canStop(waiting) && <Button size="sm" type="button" variant="ghost"
        onClick={() => requests.stop(waiting)}>停止等待</Button>}
      {retry && <Button size="sm" type="button" variant="outline" onClick={retry}>重新核实</Button>}
    </div>
  );
}
