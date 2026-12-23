using System;
using System.Globalization;
using System.Windows.Forms;

namespace BProject.Desktop
{
    internal sealed partial class MainForm
    {
        private const string OutputScope = "仅上传状态、字节数、SHA-256、逻辑行数（含表头）和列数。目录、文件名、表头和正文留在本机。";

        private static string LocalTime(long milliseconds)
        {
            return DateTimeOffset.FromUnixTimeMilliseconds(milliseconds).ToLocalTime()
                .ToString("yyyy-MM-dd HH:mm:ss zzz", CultureInfo.InvariantCulture);
        }

        private void Home(string message)
        {
            ShowStep(Step.Home, "1 / 4    授权本机目录", message);
            page.Explain("每次由你指定一个 CSV，确认后在断网的受限进程中只读检查。检查后由你决定是否发送汇总。");
            page.Explain(OutputScope + " 无模型调用、扣费或业务签收。");
            var directory = page.Field("本机目录的完整路径（仅限本地固定磁盘中的普通文件夹）", 249);
            page.Explain("可在资源管理器中对文件夹使用“复制文件地址”。仅限直属文件，不含子目录、链接和云占位文件。");
            var remember = page.Choice("记住这次绑定，允许本人在此电脑恢复(&M)");
            page.Explain("默认退出即断开。勾选后由 Windows 保护设备密钥、目录和未决状态，最长 24 小时。不会记住 CSV 或自动连接。");
            page.Local("恢复绑定(&R)", false, delegate { PairingPage(true); });
            page.Local("忘记本机记忆(&F)", false, Forget);
            page.Local("授权并生成注册包(&N)", true, delegate
            {
                if (directory.TextLength == 0) { page.Notice("请先输入本人获准使用的本机目录。"); return; }
                session = DeviceSession.Register(DeviceSession.Unquote(directory.Text), remember.Checked);
                if (session == null)
                {
                    page.Notice("已有本机记忆。请恢复原绑定，或先核对回执并忘记旧绑定，不能覆盖。");
                    return;
                }
                PairingPage(false);
            });
        }

        private void PairingPage(bool restore)
        {
            ShowStep(restore ? Step.Restore : Step.Register, restore ? "恢复原机绑定" : "2 / 4    在协作工作台配对",
                restore ? "仅使用本机记忆。请重新核对工作台来源，恢复后仍需本人确认。" :
                "请在 " + LocalTime(session.RegisterUntil) + " 前完成配对。仅在私密环境手动复制，切勿转发或同步剪贴板。");
            if (!restore)
            {
                var id = session.Identity;
                var show = page.Choice("在此私密窗口显示一次性注册包(&V)");
                var registration = page.Field("在框内按 Ctrl+A、Ctrl+C，粘贴到本人工作台。用后请清除剪贴板。", CapWire.Limit, 4, "");
                registration.Enabled = false;
                show.CheckedChanged += delegate
                {
                    registration.Text = show.Checked ? id.RegistrationJson : "";
                    registration.Enabled = show.Checked;
                };
                page.Value("设备公钥指纹", id.DeviceFingerprint);
                page.Value("目录代号摘要", id.ScopeFingerprint);
                page.Value("注册摘要", id.RegistrationHash);
            }

            var origin = page.Field("本人可信工作台根地址（从地址栏独立取得，仅协议、主机和必要端口）", 300);
            page.Explain("正式入口须使用 HTTPS，不含路径和末尾斜杠。仅私密 SSH 可用 http://127.0.0.1:17127。");
            var ssh = page.Choice("仅限上述回环地址，我已独立确认本人私密 SSH 隧道(&S)");
            ssh.Enabled = false;
            origin.TextChanged += delegate
            {
                ssh.Checked = false;
                ssh.Enabled = origin.Text == "http://127.0.0.1:17127";
            };
            TextBox packet = null;
            if (!restore) packet = page.Field("工作台审核后的配对响应包（请勿粘贴账号、口令或令牌）", CapWire.Limit, 4);
            page.Local("返回(&B)", false, delegate { Reset("已返回。若已在工作台登记，请先核对原绑定。"); });
            page.Local(restore ? "核验本机记忆(&N)" : "核验配对包(&N)", true, delegate
            {
                if (ssh.Enabled && !ssh.Checked)
                {
                    page.Notice("请先确认私密 SSH 隧道。不能确认时，请停止配对。");
                    return;
                }
                if (restore)
                {
                    var record = RecoveryStore.Load();
                    if (record == null) { page.Notice("未找到本机记忆，请返回授权目录。"); return; }
                    if (record.ExpiresAt <= CapWire.Now)
                    {
                        page.Notice("原绑定已到期，请返回选择“忘记本机记忆”，再重新授权。");
                        return;
                    }
                    session = DeviceSession.Restore(record, origin.Text, ssh.Checked);
                }
                else session.Review(packet.Text, origin.Text, ssh.Checked);
                MatchPage();
            });
        }

        private void MatchPage()
        {
            ShowStep(Step.Match, "3 / 4    独立核对绑定", "请从本人可信工作台逐项取得核对值。恢复时也可使用配对时本人私密保留的核对值。");
            page.Explain("不要从导入包取值。任何一项不符都请停止操作，回工作台核实。");
            page.Value("本次连接地址", session.Pairing.Origin);
            page.Value("本机设备公钥指纹", session.Identity.DeviceFingerprint);
            var company = page.Field("公司 ID", 36);
            var digest = page.Field("注册摘要（64 位小写十六进制）", 64);
            var server = page.Field("服务器签名公钥指纹（64 位小写十六进制）", 64);
            page.Local("结束配对(&B)", false, Disconnect);
            page.Local("比对三项信息(&N)", true, delegate
            {
                if (!session.Matches(company.Text, digest.Text, server.Text))
                {
                    page.Notice("公司、注册摘要或服务器指纹不匹配，未连接。请检查本人工作台来源和完整核对值。");
                    return;
                }
                ActivatePage(company.Text, digest.Text, server.Text);
            });
        }

        private void ActivatePage(string company, string digest, string fingerprint)
        {
            var p = session.Pairing;
            ShowStep(Step.Activate, "4 / 4    确认设备授权", "三项信息一致。请确认工作台当前是本人会话，并核对授权范围和期限。");
            page.Value("工作台", p.Origin);
            page.Value("公司 ID", company);
            page.Value("设备绑定 ID    ·    代次 " + p.Generation, p.BindingId);
            page.Value("本机目录（仅在此电脑显示）", session.DirectoryPath);
            page.Value("目录代号摘要", session.Identity.ScopeFingerprint);
            page.Value("设备公钥指纹", p.DeviceFingerprint);
            page.Value("注册摘要", digest);
            page.Value("服务器签名公钥指纹", fingerprint);
            page.Explain("授权截止  " + LocalTime(p.ExpiresAt) + "。本人会话、权限或任务版本变化可提前失效。");
            page.Explain("仅 cap/1  ·  inspect_csv@1，逐次同意。确认只连接原工作台，随后由你领取或查回执。");
            page.Explain(session.Remember ? "已选择本机记忆，请私密保留三项核对值供恢复使用。" : "临时绑定，退出后本机无法恢复。");
            var approved = page.Choice("已核实本人、公司、服务器签名密钥和目录授权(&Y)");
            page.Local("返回核对(&B)", false, MatchPage);
            page.Local("结束配对(&E)", false, Disconnect);
            page.Action("确认签名密钥并连接(&N)", true, "正在核对原会话和设备授权…", async token =>
            {
                if (!approved.Checked) return;
                bool active = await session.ActivateAsync(company, digest, fingerprint, token);
                if (session.UnknownPoll) Halt("上一次领取结果未知。请回工作台核对，勿重新领取。");
                else if (!active) Halt("工作台未确认此绑定，请检查会话、权限和有效期。");
                else if (session.Lease != null)
                    Receipt(session.Pending ? "上次发送结果未知，只能查原回执。" : "发现上次租约，请先核对原回执。");
                else Ready("已确认绑定。请在本人工作台发起本机 CSV 任务，随后手动领取。");
            }, approved);
        }
    }
}
