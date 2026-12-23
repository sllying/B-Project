using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;

namespace BProject.Desktop
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length != 0) return 1;
            try
            {
                string user = RequireInteractiveUser();
                // One recovery writer per Windows user, including other logon sessions.
                bool first;
                using (var instance = new Mutex(false, @"Global\BProject.Desktop.cap1." + user, out first))
                {
                    if (!first)
                    {
                        MessageBox.Show("本机已有此账号的设备窗口。请回到原窗口核对。", "B-Project");
                        return 1;
                    }
                    Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (var form = new MainForm()) Application.Run(form);
                }
                return 0;
            }
            catch (Exception)
            {
                // Never pass paths, packet text or exception details to the default error dialog.
                if (Environment.UserInteractive)
                    MessageBox.Show("本机检查已关闭。请用普通用户在交互桌面启动，或回工作台人工核对。",
                        "B-Project", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 1;
            }
        }

        internal static string RequireInteractiveUser()
        {
            if (!Environment.Is64BitProcess || !Environment.UserInteractive) throw new InvalidOperationException();
            using (var impersonation = WindowsIdentity.GetCurrent(true))
            using (var identity = WindowsIdentity.GetCurrent())
            {
                var principal = new WindowsPrincipal(identity);
                if (impersonation != null || !identity.IsAuthenticated || identity.IsSystem || identity.IsAnonymous ||
                    principal.IsInRole(WindowsBuiltInRole.Administrator) ||
                    !principal.IsInRole(new SecurityIdentifier(WellKnownSidType.InteractiveSid, null)) ||
                    principal.IsInRole(new SecurityIdentifier(WellKnownSidType.ServiceSid, null)) ||
                    principal.IsInRole(new SecurityIdentifier(WellKnownSidType.BatchSid, null)) ||
                    TokenValue(identity.Token, 12) <= 0 || TokenValue(identity.Token, 20) != 0 || // Session, elevation
                    TokenValue(identity.Token, 26) != 0 || TokenValue(identity.Token, 29) != 0 || // UIAccess, AppContainer
                    !IsMediumIntegrity(identity.Token))
                    throw new InvalidOperationException();

                var desktop = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS
                if (desktop == IntPtr.Zero || !CloseDesktop(desktop)) throw new InvalidOperationException();
                return identity.User.Value;
            }
        }

        private static int TokenValue(IntPtr token, int field)
        {
            int value, size;
            if (!GetTokenInformation(token, field, out value, sizeof(int), out size) || size != sizeof(int))
                throw new InvalidOperationException();
            return value;
        }

        private static bool IsMediumIntegrity(IntPtr token)
        {
            const int capacity = 256;
            IntPtr label = Marshal.AllocHGlobal(capacity);
            try
            {
                int size;
                if (!GetTokenInformation(token, 25, label, capacity, out size) ||
                    size < IntPtr.Size || size > capacity) return false;
                IntPtr sid = Marshal.ReadIntPtr(label);
                return sid != IntPtr.Zero && new SecurityIdentifier(sid).Value == "S-1-16-8192";
            }
            finally { Marshal.FreeHGlobal(label); }
        }

        [DllImport("advapi32.dll")]
        private static extern bool GetTokenInformation(IntPtr token, int field, IntPtr value, int length, out int size);

        [DllImport("advapi32.dll")]
        private static extern bool GetTokenInformation(IntPtr token, int field, out int value, int length, out int size);

        [DllImport("user32.dll")]
        private static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);

        [DllImport("user32.dll")]
        private static extern bool CloseDesktop(IntPtr desktop);
    }
}
