using System;
using System.Threading;
using System.Threading.Tasks;

namespace BProject.Desktop
{
    internal sealed partial class MainForm
    {
        private void BindingInfo()
        {
            var p = session.Pairing;
            page.Value("工作台", p.Origin);
            page.Value("公司 ID    ·    设备代次 " + p.Generation, p.CompanyId);
            page.Explain("绑定截止  " + LocalTime(p.ExpiresAt));
        }

        private void TaskInfo()
        {
            var lease = session.Lease;
            BindingInfo();
            page.Value("任务卡 ID    ·    版本 " + lease.CardVersion, lease.IssueId);
            page.Value("本次设备任务 ID", lease.JobId);
            page.Explain("本次租约截止  " + LocalTime(lease.ExpiresAt));
        }

        private void Ready(string message, bool requireNewAction = false)
        {
            ShowStep(Step.Ready, requireNewAction ? "本次任务已停止" : "设备已确认  ·  手动领取", message);
            BindingInfo();
            page.Value("设备绑定 ID", session.Pairing.BindingId);
            page.Value("本机授权目录", session.DirectoryPath);
            page.Explain("每次只领取一项。请在工作台原卡片查看回执、取消或重试，撤销设备也在工作台操作。");
            var fresh = requireNewAction ? page.Choice("已在原工作台核对并明确发起新任务或重试(&Y)") : null;
            page.Local("断开(&B)", false, Disconnect);
            if (session.Remember) page.Local("忘记本机记忆(&F)", false, Forget);
            page.Action("领取一项任务(&P)", true, "正在核验当前权限并领取一项任务…", async token =>
            {
                if (await session.PollAsync(token)) Choose();
                else Ready("本次没有待领任务。请先在工作台确认已向此设备发起任务。");
            }, fresh);
        }

        private void Receipt(string message)
        {
            ShowStep(Step.Receipt, "等待核对原回执", message);
            TaskInfo();
            page.Explain("核对只查询这次租约，不会重新领取、读取文件或补发结果。无法核实请在工作台交人工处理。");
            page.Local("断开(&B)", false, Disconnect);
            page.Action("核对原回执(&C)", true, "正在核对原租约和回执…", async token =>
            {
                await session.CheckAsync(token);
                if (session.ToolClosed) ReportFailure();
                else Choose();
            });
        }

        private void Choose()
        {
            ShowStep(Step.Choose, "指定本次 CSV", "租约已确认。请核对工作台的公司、卡片和版本。你可以拒绝本次任务。");
            TaskInfo();
            page.Value("本机授权目录", session.DirectoryPath);
            var file = page.Field("输入文件名（含 .csv），或从资源管理器粘贴该目录中一个文件的完整地址", 249);
            page.Explain("仅支持非空 UTF-8 文件，最大 10 MiB。下一步锁定只读文件，确认前不读正文。");
            page.Local("断开(&B)", false, Disconnect);
            Refusal();
            page.Action("核对所选文件(&N)", true, "正在复核租约、目录和文件…", async token =>
            {
                string name = DeviceSession.CsvName(session.DirectoryPath, file.Text);
                if (name == null)
                {
                    page.Notice("请只输入直属目录中的单个 CSV 文件名，包含 .csv 扩展名。");
                    return;
                }
                await session.SelectAsync(name, token);
                Preview();
            });
        }

        private void Preview()
        {
            ShowStep(Step.Preview, "本人确认  ·  仅检查这一次", "请逐项核对。确认后在本机断网、只读检查，结束后再决定是否发送。");
            TaskInfo();
            page.Value("本机授权目录", session.DirectoryPath);
            page.Value("本次所选 CSV", session.SelectedName);
            page.Explain("inspect_csv@1    检查 UTF-8 和列数一致性。最多 10 MiB、100000 行（含表头）、4096 列。");
            page.Explain(OutputScope + " 无模型、扣费、业务写入或签收。");
            var consent = page.Choice("我已核对任务卡、授权目录和文件，同意本次只读检查(&Y)");
            page.Local("重新选择(&B)", false, delegate { session.DropSource(); Choose(); });
            Refusal();
            page.Action("同意本次检查(&I)", true, "正在隔离检查，并持续核验授权。按 Esc 可停止。", async token =>
            {
                if (!consent.Checked) return;
                consent.Checked = false;
                await session.InspectAsync(token);
                Result();
            }, consent);
        }

        private void Result()
        {
            ShowStep(Step.Result, "检查完成  ·  尚未发送", "本次检查通过。请核对即将发给原工作台的汇总。");
            TaskInfo();
            var summary = session.Summary;
            page.Explain("检查通过    ·    " + summary.Bytes + " 字节    ·    " + summary.Rows +
                " 逻辑行（含表头）    ·    " + summary.Columns + " 列");
            page.Value("SHA-256", summary.Sha256);
            page.Explain(OutputScope + " 拒绝时仅发送拒绝状态。");
            page.Local("丢弃并断开(&B)", false, Disconnect);
            Refusal();
            page.Action("发送本次汇总(&U)", true, "等待本人确认发送…", async token =>
            {
                if (!Ask("仅向原工作台发送本次检查状态、字节数、SHA-256、逻辑行数和列数？"))
                {
                    page.Notice("已取消发送。汇总只留在当前窗口，租约到期自动丢弃。");
                    return;
                }
                page.Notice("正在复核授权并提交本次汇总…");
                await Send(token);
            });
        }

        private void ReportFailure()
        {
            ShowStep(Step.Failure, "本机工具已关闭", "CSV 格式或隔离校验未通过，请交人工处理。");
            TaskInfo();
            page.Explain("可选择只报告失败状态，不含文件、路径、错误详情或摘要。");
            page.Local("断开(&B)", false, Disconnect);
            page.Action("仅报告失败状态(&U)", true, "正在复核并报告失败状态…", Send);
        }

        private async Task Send(CancellationToken token)
        {
            await session.CompleteAsync(false, token);
            if (session.ToolClosed) Halt("工作台已接收失败状态。工具保持关闭，请交人工处理。");
            else Ready("工作台已接收本次检查汇总。请在原任务查看回执，业务仍需另行签收。");
        }

        private void Refusal()
        {
            page.Action("拒绝并回报(&D)", false, "正在确认是否拒绝…", async token =>
            {
                if (!Ask("拒绝这次设备任务并仅向工作台发送拒绝状态？所选文件和汇总都不会发送。"))
                {
                    page.Notice("已取消拒绝操作，未发送。");
                    return;
                }
                session.DropSource();
                page.Notice("正在复核租约并发送拒绝状态…");
                await session.CompleteAsync(true, token);
                Ready("工作台已接收拒绝状态，未发送文件或汇总。");
            });
        }
    }
}
