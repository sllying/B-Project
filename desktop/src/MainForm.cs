using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace BProject.Desktop
{
    internal sealed partial class MainForm : Form
    {
        private enum Step { Home, Register, Restore, Match, Activate, Ready, Choose, Preview, Result, Receipt, Failure, Halt }
        internal enum CloseIntent { None, User, System }
        private readonly System.Windows.Forms.Timer expiry = new System.Windows.Forms.Timer { Interval = 500 };
        private DevicePanel page;
        private Step step;
        private DeviceSession session;
        private CancellationTokenSource operation;
        private CloseIntent closing;
        private bool listening;

        internal MainForm()
        {
            Text = "B-Project  ·  本机 CSV 检查";
            Font = SystemFonts.MessageBoxFont;
            AutoScaleMode = AutoScaleMode.Font;
            StartPosition = FormStartPosition.CenterScreen;
            Size screen = Screen.FromPoint(Cursor.Position).WorkingArea.Size;
            MinimumSize = new Size(Math.Min(screen.Width, 38 * Font.Height), Math.Min(screen.Height, 24 * Font.Height));
            Size = new Size(Math.Min(screen.Width, 52 * Font.Height), Math.Min(screen.Height, 44 * Font.Height));
            expiry.Tick += delegate { CheckDeadline(); };
            Home("仅本人在场时操作。先在协作工作台登录，确认公司、当前执行身份和卡片。");
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            page.FocusInput();
            expiry.Start();
        }

        private void ShowStep(Step current, string title, string message)
        {
            step = current;
            var previous = page;
            page = new DevicePanel(this, title, message);
            if (previous != null) previous.Dispose();
            Controls.Add(page);
        }

        // Every click, including a modal confirmation, holds this gate. No queued
        // clicks can act on a different step or on a half-finished CapClient exchange.
        internal async void Execute(DevicePanel owner, string progress, Func<CancellationToken, Task> action)
        {
            CheckDeadline();
            if (closing != CloseIntent.None || operation != null || owner != page) return;
            operation = new CancellationTokenSource();
            try
            {
                if (progress != null) owner.Busy(true, progress);
                Program.RequireInteractiveUser();
                await action(operation.Token);
            }
            catch (LeaseEnded ended)
            {
                session.DropSource();
                if (session.ToolClosed) Halt("本机工具已关闭。请在工作台核对原任务，交人工处理。");
                else if (ended.Accepted) Ready("工作台已有本次回执。未重复提交，请在原卡片核对结果。");
                else Ready("本次租约已停止，已丢弃文件和结果。请先回工作台核对原任务。", true);
            }
            catch (Exception)
            {
                Interrupted(operation.IsCancellationRequested);
            }
            finally
            {
                operation.Dispose();
                operation = null;
                if (closing != CloseIntent.None) BeginInvoke(new Action(ResumeClose));
                else
                {
                    if (owner == page && progress != null) page.Busy(false, null);
                    CheckDeadline();
                    if (owner != page) page.FocusInput();
                }
            }
        }

        internal void StopOperation()
        {
            if (operation == null) return;
            page.Notice("正在停止并回收本机资源，请稍候。已发出的请求需核对回执。");
            operation.Cancel();
        }

        protected override bool ProcessCmdKey(ref Message message, Keys key)
        {
            if (key == Keys.Escape && operation != null)
            {
                StopOperation();
                return true;
            }
            return base.ProcessCmdKey(ref message, key);
        }

        private void Interrupted(bool cancelled)
        {
            if (closing != CloseIntent.None) return;
            if (session == null || step == Step.Home || step == Step.Restore)
            {
                Halt("本机授权或恢复失败。请核对目录、原设备、可信地址和已保存记录。无法验证时交人工处理。");
                return;
            }
            if (session.StorageFailed)
            {
                Halt("无法保存本机恢复记录，已停止本机请求。请在工作台核对原任务和回执，勿重复发起。");
                return;
            }
            if (session.WorkspaceLost)
            {
                Halt("本机授权目录已失效。请回工作台核对原任务和回执，勿重复发起。");
                return;
            }
            session.DropSource();
            if (step == Step.Register && !session.Bound)
            {
                page.Notice("配对包、地址、目录或有效期核验失败。请检查本人工作台，必要时重新授权。");
                return;
            }
            if (session.UnknownPoll)
            {
                Halt("领取结果未知，已停止领取。请回工作台查原任务，不要重复发起。");
                return;
            }
            if (session.CanCheck)
            {
                string reason = cancelled ? "已停止本机操作。云端状态需另行核对。" :
                    "文件、会话或网络核验失败，已停止操作。请先核对原回执。";
                if (session.ToolClosed) reason = "CSV 不合规或无法确认进程隔离，工具已关闭。请先核对回执并交人工处理。";
                if (session.Pending) reason = "发送结果未知。只可核对原回执，不会重做或重发。";
                Receipt(reason);
                return;
            }
            Halt(cancelled ? "已停止本机操作。请在工作台核对已发出的请求。" :
                "无法验证授权或请求结果。请回本人工作台核对，勿重复发起。");
        }

        private void CheckDeadline()
        {
            // This timer only expires idle UI. It never performs I/O on CapClient.
            if (closing != CloseIntent.None || operation != null || session == null || step == Step.Halt) return;
            if (step == Step.Register && CapWire.Now >= session.RegisterUntil)
            {
                Reset("注册包已到期，请核对原绑定后重新授权。");
            }
            else if (session.Expired)
            {
                Reset("绑定已到期。本机授权已停止，请回工作台核对后重新配对。");
            }
            else if (session.LeaseExpired && step != Step.Receipt)
            {
                session.DropSource();
                Receipt("租约已到期。已丢弃本机选择和汇总，只能查询原回执。");
            }
        }

        private void Halt(string reason)
        {
            if (!ReleaseSession()) return;
            ShowStep(Step.Halt, "已停止设备操作", reason);
            page.Explain("请由本人在协作工作台检查绑定、任务与回执，必要时取消或撤销。本机不会自动重试、转派或签收。");
            page.Local("返回起点(&B)", false, delegate { Reset("请先在工作台核对原操作，再开始新授权。"); });
        }

        private bool ReleaseSession()
        {
            var old = session;
            session = null;
            try
            {
                if (old != null) old.Dispose();
                return true;
            }
            catch (Exception error)
            {
                CleanupFailed(error);
                return false;
            }
        }

        private void CleanupFailed(Exception error)
        {
            if (closing == CloseIntent.System) return;
            // Also disarm a deferred user close if cleanup failed inside Execute.
            closing = CloseIntent.None;
            ShowStep(Step.Halt, "已停止设备操作", error is KeyRemovalFailed
                ? "无法确认设备密钥已移除。请在工作台撤销设备并核对回执，交管理员人工检查本机密钥。"
                : "本机授权无法安全清理。请在工作台核对绑定和回执，交人工处理。请勿手动删除恢复记录。");
        }

        private void Reset(string message)
        {
            if (ReleaseSession()) Home(message);
        }

        private bool Ask(string text)
        {
            bool yes = MessageBox.Show(this, text, Text, MessageBoxButtons.YesNo,
                MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
            operation.Token.ThrowIfCancellationRequested();
            Program.RequireInteractiveUser();
            return yes;
        }

        private void Disconnect()
        {
            if (!Ask("结束本机授权窗口并丢弃当前选择？已记忆的有效绑定可由本人恢复。云端撤销和取消请在工作台操作。")) return;
            Reset("本机已断开。请在工作台核对原任务，必要时撤销设备。");
        }

        private void Forget()
        {
            if (!Ask("仅清除本机记忆和对应密钥？此后无法用它恢复原任务。请先在工作台核对回执并撤销设备。")) return;
            try
            {
                if (session != null)
                {
                    var old = session;
                    session = null;
                    old.Forget();
                }
                else
                {
                    var record = RecoveryStore.Load();
                    if (record == null) { page.Notice("本机没有已记忆的设备。"); return; }
                    DeviceIdentity.ForgetSaved(record.State, RecoveryStore.Clear);
                }
            }
            catch (Exception error)
            {
                CleanupFailed(error);
                return;
            }
            Home("已清除本机记忆。云端授权状态请在工作台核对。");
        }

        private void ResumeClose()
        {
            // An intervening close may already have failed and displayed Halt.
            if (closing != CloseIntent.None && operation == null && !IsDisposed && !Disposing) Close();
        }

        // Close() raises another UserClosing even after cancellation or a system
        // event. The session belongs to the operation until it has drained.
        internal static bool TryClose(ref CloseIntent intent, bool user, bool busy, Func<bool> release)
        {
            if (!user) intent = CloseIntent.System;
            else if (intent == CloseIntent.None) intent = CloseIntent.User;
            if (busy) return false;
            if (release() || intent == CloseIntent.System) return true;
            intent = CloseIntent.None;
            return false;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            expiry.Stop();
            if (!TryClose(ref closing, e.CloseReason == CloseReason.UserClosing, operation != null, ReleaseSession))
            {
                e.Cancel = true;
                if (operation != null) StopOperation();
            }
            base.OnFormClosing(e);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            listening = WTSRegisterSessionNotification(Handle, 0);
            if (!listening) throw new InvalidOperationException();
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            if (listening) WTSUnRegisterSessionNotification(Handle);
            listening = false;
            base.OnHandleDestroyed(e);
        }

        protected override void WndProc(ref Message message)
        {
            // Disconnect, logoff, lock or suspend invalidates all local confirmations.
            int reason = unchecked((int)message.WParam.ToInt64());
            if (closing != CloseIntent.System && ((message.Msg == 0x02B1 && (reason == 2 || reason == 4 || reason == 6 || reason == 7))
                || (message.Msg == 0x0218 && reason == 4)))
            {
                bool postClose = closing == CloseIntent.None && operation == null;
                closing = CloseIntent.System;
                StopOperation();
                if (postClose) BeginInvoke(new Action(ResumeClose));
            }
            base.WndProc(ref message);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                expiry.Dispose();
                closing = CloseIntent.System;
                ReleaseSession();
            }
            base.Dispose(disposing);
        }

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("wtsapi32.dll")]
        private static extern bool WTSRegisterSessionNotification(IntPtr window, int flags);

        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        [DllImport("wtsapi32.dll")]
        private static extern bool WTSUnRegisterSessionNotification(IntPtr window);
    }
}
