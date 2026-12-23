using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal static partial class CsvSandbox
    {
        private enum TokenInfo
        {
            User = 1, Session = 12, Elevation = 20, Integrity = 25, UiAccess = 26,
            AppContainer = 29, Capabilities = 30, AppContainerSid = 31, LessPrivileged = 46
        }

        private static SafeFileHandle OpenToken(IntPtr process)
        {
            SafeFileHandle token;
            Require(OpenProcessToken(process, 8, out token)); // TOKEN_QUERY
            return token;
        }

        private static int TokenValue(SafeFileHandle token, TokenInfo field)
        {
            int value, returned;
            Require(GetTokenInformation(token, field, out value, sizeof(int), out returned) &&
                returned == sizeof(int));
            return value;
        }

        private static SecurityIdentifier TokenSid(SafeFileHandle token, TokenInfo field)
        {
            // TOKEN_USER, TOKEN_MANDATORY_LABEL and TOKEN_APPCONTAINER_INFORMATION
            // all start with a SID pointer into the returned buffer.
            const int size = 256;
            IntPtr data = Marshal.AllocHGlobal(size);
            try
            {
                int returned;
                Require(GetTokenInformation(token, field, data, size, out returned) &&
                    returned >= IntPtr.Size && returned <= size);
                IntPtr value = Marshal.ReadIntPtr(data);
                Require(value != IntPtr.Zero);
                return new SecurityIdentifier(value);
            }
            finally { Marshal.FreeHGlobal(data); }
        }

        private static void VerifyCaller()
        {
            Require(Environment.Is64BitProcess && Environment.UserInteractive);
            using (var impersonation = WindowsIdentity.GetCurrent(true)) Require(impersonation == null);
            using (var identity = WindowsIdentity.GetCurrent())
            using (var token = OpenToken(GetCurrentProcess()))
            {
                var principal = new WindowsPrincipal(identity);
                Require(identity.IsAuthenticated && !identity.IsSystem && !identity.IsAnonymous &&
                    !principal.IsInRole(WindowsBuiltInRole.Administrator) &&
                    principal.IsInRole(new SecurityIdentifier(WellKnownSidType.InteractiveSid, null)) &&
                    !principal.IsInRole(new SecurityIdentifier(WellKnownSidType.ServiceSid, null)) &&
                    !principal.IsInRole(new SecurityIdentifier(WellKnownSidType.BatchSid, null)) &&
                    TokenValue(token, TokenInfo.Session) > 0 &&
                    TokenValue(token, TokenInfo.AppContainer) == 0 &&
                    TokenValue(token, TokenInfo.Elevation) == 0 &&
                    TokenValue(token, TokenInfo.UiAccess) == 0 &&
                    TokenSid(token, TokenInfo.Integrity).Value == "S-1-16-8192");
            }
        }

        private static void VerifyIsolation(IntPtr process, IntPtr expectedSid)
        {
            using (var parent = OpenToken(GetCurrentProcess()))
            using (var token = OpenToken(process))
            {
                Require(TokenValue(token, TokenInfo.AppContainer) == 1 &&
                    TokenValue(token, TokenInfo.LessPrivileged) == 1 &&
                    TokenValue(token, TokenInfo.Elevation) == 0 &&
                    TokenValue(token, TokenInfo.UiAccess) == 0 &&
                    TokenValue(token, TokenInfo.Session) == TokenValue(parent, TokenInfo.Session) &&
                    TokenSid(token, TokenInfo.User).Equals(TokenSid(parent, TokenInfo.User)) &&
                    TokenSid(token, TokenInfo.AppContainerSid).Equals(new SecurityIdentifier(expectedSid)));
                var integrity = TokenSid(token, TokenInfo.Integrity).Value;
                Require(integrity == "S-1-16-4096" || integrity == "S-1-16-0");

                // TOKEN_GROUPS.GroupCount must be zero, including networking and
                // private-network capabilities. Reject unsupported token queries.
                IntPtr groups = Marshal.AllocHGlobal(24);
                try
                {
                    int returned;
                    Require(GetTokenInformation(token, TokenInfo.Capabilities, groups, 24, out returned) &&
                        returned >= 4 && returned <= 24 && Marshal.ReadInt32(groups) == 0);
                }
                finally { Marshal.FreeHGlobal(groups); }
            }

            // Query the actual suspended process, not just the requested flags.
            Require((Mitigation(process, 2) & 7) == 1 && // dynamic code, no opt-out
                (Mitigation(process, 4) & 1) == 1 &&     // win32k
                (Mitigation(process, 6) & 1) == 1 &&     // extension points
                (Mitigation(process, 8) & 1) == 1 &&     // Microsoft-signed DLLs
                (Mitigation(process, 10) & 7) == 7 &&    // image load policy
                (Mitigation(process, 13) & 5) == 1);     // no children, no secure exception
        }

        private static uint Mitigation(IntPtr process, int policy)
        {
            uint flags;
            Require(GetProcessMitigationPolicy(process, policy, out flags, new IntPtr(sizeof(uint))));
            return flags;
        }
    }
}
