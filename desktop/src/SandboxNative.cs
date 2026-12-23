using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal static partial class CsvSandbox
    {
        private const uint FileTypeDisk = 1, FileTypePipe = 3;

        // x64 only. Keep the layouts of the unneeded native fields implicit.
        [StructLayout(LayoutKind.Explicit, Size = 52)]
        private struct FileInfoByHandle
        {
            [FieldOffset(0)] internal FileAttributes Attributes;
            [FieldOffset(40)] internal uint Links;
        }

        [StructLayout(LayoutKind.Explicit, Size = 144)]
        private struct JobLimits
        {
            [FieldOffset(0)] internal long ProcessTime;
            [FieldOffset(8)] internal long JobTime;
            [FieldOffset(16)] internal uint Flags;
            [FieldOffset(40)] internal uint MaxProcesses;
            // JOBOBJECT_BASIC_LIMIT_INFORMATION (64) followed by IO_COUNTERS (48)
            [FieldOffset(112)] internal ulong ProcessMemory;
            [FieldOffset(120)] internal ulong JobMemory;
        }

        [StructLayout(LayoutKind.Explicit, Size = 112)]
        private struct Startup
        {
            [FieldOffset(0)] internal int Size;
            [FieldOffset(60)] internal uint Flags;
            [FieldOffset(80)] internal IntPtr Input;
            [FieldOffset(88)] internal IntPtr Output;
            [FieldOffset(96)] internal IntPtr Error;
            [FieldOffset(104)] internal IntPtr Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo
        {
            internal IntPtr Process, Thread;
            internal uint ProcessId, ThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityCapabilities
        {
            internal IntPtr AppContainerSid, Capabilities;
            internal uint Count, Reserved;
        }

        private const string Kernel = "kernel32.dll";
        private const string Security = "advapi32.dll";

        [DllImport(Kernel)]
        private static extern IntPtr GetCurrentProcess();

        [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetDriveTypeW(string root);

        [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share,
            IntPtr attributes, FileMode mode, uint flags, IntPtr template);

        [DllImport(Kernel)]
        private static extern uint GetFileType(SafeFileHandle file);

        [DllImport(Kernel)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoByHandle info);

        [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path,
            int capacity, uint flags);

        [DllImport(Security)]
        private static extern uint GetSecurityInfo(SafeFileHandle file, int type, uint requested,
            IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);

        [DllImport(Security)]
        private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);

        [DllImport(Kernel)]
        private static extern IntPtr LocalFree(IntPtr memory);

        [DllImport(Kernel)]
        private static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write,
            IntPtr attributes, int size);

        [DllImport(Kernel)]
        private static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);

        [DllImport(Kernel)]
        private static extern bool GetHandleInformation(SafeFileHandle handle, out uint flags);

        [DllImport(Kernel)]
        private static extern bool WriteFile(SafeFileHandle input, byte[] buffer,
            int length, out int sent, IntPtr overlapped);

        [DllImport(Kernel)]
        private static extern bool PeekNamedPipe(SafeFileHandle output, IntPtr data,
            int length, IntPtr read, out int available, IntPtr left);

        [DllImport(Kernel)]
        private static extern bool ReadFile(SafeFileHandle output, [Out] byte[] buffer,
            int length, out int read, IntPtr overlapped);

        [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern SafeFileHandle CreateJobObjectW(IntPtr attributes, string name);

        [DllImport(Kernel)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, uint kind,
            ref JobLimits limits, int length);

        [DllImport(Kernel)]
        private static extern bool QueryInformationJobObject(SafeFileHandle job, uint kind,
            out JobLimits limits, int length, out int returned);

        [DllImport(Kernel)]
        private static extern bool IsProcessInJob(IntPtr process, SafeFileHandle job, out bool member);

        [DllImport(Kernel)]
        private static extern bool TerminateJobObject(SafeFileHandle job, uint exit);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
        private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);

        [DllImport(Security)]
        private static extern IntPtr FreeSid(IntPtr sid);

        [DllImport(Kernel, SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count,
            uint flags, ref IntPtr bytes);

        [DllImport(Kernel)]
        private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags,
            IntPtr key, IntPtr value, IntPtr length, IntPtr previous, IntPtr returned);

        [DllImport(Kernel)]
        private static extern void DeleteProcThreadAttributeList(IntPtr list);

        [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern bool CreateProcessW(string application, StringBuilder command,
            IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags,
            string environment, string directory, ref Startup startup, out ProcessInfo child);

        [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags,
            StringBuilder path, ref int length);

        [DllImport(Security)]
        private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeFileHandle token);

        [DllImport(Security)]
        private static extern bool GetTokenInformation(SafeFileHandle token, TokenInfo field,
            out int data, int length, out int returned);

        [DllImport(Security)]
        private static extern bool GetTokenInformation(SafeFileHandle token, TokenInfo field,
            IntPtr data, int length, out int returned);

        [DllImport(Kernel)]
        private static extern bool GetProcessMitigationPolicy(IntPtr process, int policy,
            out uint flags, IntPtr length);

        [DllImport(Kernel)]
        private static extern uint ResumeThread(IntPtr thread);

        [DllImport(Kernel)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport(Kernel)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint exit);

        [DllImport(Kernel)]
        private static extern bool TerminateProcess(IntPtr process, uint exit);

        [DllImport(Kernel)]
        private static extern bool CloseHandle(IntPtr handle);
    }
}
