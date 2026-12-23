import type { ExecutionCandidate, ExecutionEffect } from "@paperclipai/shared";

const risks: Record<ExecutionCandidate["risk"], string> = { low: "低", medium: "中", high: "高" };
const steps: Record<ExecutionCandidate["nextStep"], string> = {
  check_inputs: "检查输入材料是否齐全",
  resolve_blockers: "处理阻断进度的依赖",
  follow_up: "追办未决请求",
  request_help: "向有权协助的同事求助",
  review_progress: "对照交期复查进度",
  prepare_review: "准备人工验收材料",
};

export function Candidate({ effect, canReview }: { effect: ExecutionEffect; canReview: boolean }) {
  if (effect.status !== "succeeded") return null;
  const { candidate, decision } = effect;
  if (!candidate) return <p>当前没有可查看的候选建议。</p>;
  return (
    <div className="grid min-w-0 gap-2 rounded-md bg-muted p-3">
      <h4 className="font-medium">候选建议</h4>
      <dl className="flex flex-wrap gap-3">
        <div><dt className="text-muted-foreground">延期风险</dt><dd>{risks[candidate.risk]}</dd></div>
        <div><dt className="text-muted-foreground">下一步</dt><dd>{steps[candidate.nextStep]}</dd></div>
      </dl>
      <p role="status">
        {decision === "verify" ? "已核实，可作为下一步参考。"
          : decision === "return" ? "已退回本条建议。"
          : canReview ? "请对照本卡冻结行和凭据核实或退回。" : "尚未核实。当前仅可查看。"}
      </p>
      <p className="text-muted-foreground">查验只记录对建议的判断，不会修改任务、发信或签收，也不会再次调用模型。</p>
    </div>
  );
}
