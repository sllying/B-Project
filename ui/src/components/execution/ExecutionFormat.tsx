import { EXECUTION_UNITS_PER_POINT, type ExecutionBlockReason } from "@paperclipai/shared";

export function executionPoints(units: string) {
  const amount = BigInt(units);
  const whole = (amount / EXECUTION_UNITS_PER_POINT).toLocaleString("zh-CN");
  const fraction = (amount % EXECUTION_UNITS_PER_POINT).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${fraction ? "." + fraction : ""} 点`;
}

const reasons: Record<ExecutionBlockReason, string> = {
  disabled: "平台模型调用已关闭",
  subscription: "缺少有效的正式订阅",
  connection: "暂无获准的模型连接",
  route: "处理路径尚未获准",
  rate: "暂无可核验的有效费率",
  wallet: "钱包不可用或可用积分不足",
  budget: "积分预算不足或尚未配置",
  native_budget: "原生运行预算未通过检查",
  risk: "平台成本风险检查未通过",
  seats: "可用名额不足",
  member: "当前成员资格不满足要求",
  card: "当前任务状态不允许调用",
  permission: "缺少本次操作权限",
  expired: "本次授权已到期",
  changed: "任务或授权依据已变更，请重新核对",
  pending: "已有操作在处理中",
  unknown: "上次调用结果待核对，请勿重复发起",
};

export function executionBlocker(reason: ExecutionBlockReason) {
  return reasons[reason];
}
