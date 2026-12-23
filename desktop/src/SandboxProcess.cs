using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal static partial class CsvSandbox
    {
        private const uint WaitSignaled = 0;
        private const uint JobExtendedLimits = 9;
        // PROCESS_TIME | JOB_TIME | ACTIVE_PROCESS | PROCESS_MEMORY | JOB_MEMORY |
        // DIE_ON_UNHANDLED_EXCEPTION | KILL_ON_JOB_CLOSE. No breakaway.
        private const uint JobFlags = 0x0000270e;
        private const ulong MemoryBytes = 128UL * 1024 * 1024;
        private const long ProcessTicks = 5 * TimeSpan.TicksPerSecond;
        private const long JobTicks = 7 * TimeSpan.TicksPerSecond;

        private static CsvSummary Run(Package package, FileStream source, long size,
            Stopwatch clock, CancellationToken stop)
        {
            stop.ThrowIfCancellationRequested();
            using (var job = CreateJobObjectW(IntPtr.Zero, null))
            using (var input = new Pipe())
            using (var output = new Pipe())
            using (var attributes = new LaunchAttributes())
            {
                var limits = new JobLimits
                {
                    Flags = JobFlags,
                    MaxProcesses = 1,
                    ProcessMemory = MemoryBytes,
                    JobMemory = MemoryBytes,
                    ProcessTime = ProcessTicks,
                    JobTime = JobTicks
                };
                Require(!job.IsInvalid && SetInformationJobObject(job, JobExtendedLimits,
                    ref limits, Marshal.SizeOf(limits)));

                attributes.Initialize(job, input.Read, output.Write);
                ProcessInfo child;
                var startup = new Startup
                {
                    Size = Marshal.SizeOf(typeof(Startup)),
                    Flags = 0x100, // STARTF_USESTDHANDLES
                    Input = input.Read.DangerousGetHandle(),
                    Output = output.Write.DangerousGetHandle(),
                    Error = output.Write.DangerousGetHandle(),
                    Attributes = attributes.List
                };
                const uint CreateSuspended = 4, UnicodeEnvironment = 0x400, ExtendedStartup = 0x80000,
                    DefaultErrorMode = 0x04000000, NoWindow = 0x08000000;
                string system = Environment.SystemDirectory;
                string environment = "SystemRoot=" + Path.GetDirectoryName(system) + "\0\0";
                stop.ThrowIfCancellationRequested();
                Require(CreateProcessW(package.Worker, new StringBuilder("\"" + package.Worker + "\""),
                    IntPtr.Zero, IntPtr.Zero, true, CreateSuspended | UnicodeEnvironment |
                    ExtendedStartup | DefaultErrorMode | NoWindow, environment, system, ref startup, out child));
                try
                {
                    input.Read.Dispose();
                    output.Write.Dispose();
                    // The job list is applied atomically at creation. There is no
                    // unowned child if the client exits before ResumeThread.
                    CheckJob(job, child.Process);
                    package.CheckWorker(child.Process);
                    VerifyIsolation(child.Process, attributes.Sid);
                    using (stop.Register(delegate { Stop(job, child.Process); }))
                    {
                        stop.ThrowIfCancellationRequested();
                        Require(clock.ElapsedMilliseconds < DeadlineMs && ResumeThread(child.Thread) == 1);
                        string digest;
                        using (input.Write)
                        {
                            digest = Send(source, size, input.Write, stop);
                        }
                        long remaining = DeadlineMs - clock.ElapsedMilliseconds;
                        Require(remaining > 0 && WaitForSingleObject(child.Process, (uint)remaining) == WaitSignaled);
                        stop.ThrowIfCancellationRequested();
                        uint exit;
                        Require(GetExitCodeProcess(child.Process, out exit) && exit == 0);
                        return Receive(output.Read, size, digest);
                    }
                }
                finally
                {
                    try
                    {
                        if (WaitForSingleObject(child.Process, 0) != WaitSignaled)
                        {
                            Stop(job, child.Process);
                            Require(WaitForSingleObject(child.Process, 2000) == WaitSignaled);
                        }
                    }
                    finally
                    {
                        CloseHandle(child.Thread);
                        CloseHandle(child.Process);
                    }
                }
            }
        }

        private static void Stop(SafeFileHandle job, IntPtr process)
        {
            // Termination releases the opposite pipe endpoint even during a blocking
            // write. Keep kill-on-close armed until the last process handle is reaped.
            TerminateJobObject(job, 1);
            // A successful call on an empty job would not stop a process whose
            // membership could not be verified during startup.
            TerminateProcess(process, 1);
        }

        private static void CheckJob(SafeFileHandle job, IntPtr process)
        {
            bool member;
            Require(IsProcessInJob(process, job, out member) && member);
            JobLimits limits;
            int size = Marshal.SizeOf(typeof(JobLimits));
            int read;
            Require(QueryInformationJobObject(job, JobExtendedLimits, out limits, size, out read) && read == size);
            Require(limits.Flags == JobFlags && limits.MaxProcesses == 1 &&
                limits.ProcessMemory == MemoryBytes && limits.JobMemory == MemoryBytes &&
                limits.ProcessTime > 0 && limits.ProcessTime <= ProcessTicks &&
                limits.JobTime > 0 && limits.JobTime <= JobTicks);
        }

        private sealed class Pipe : IDisposable
        {
            internal readonly SafeFileHandle Read;
            internal readonly SafeFileHandle Write;

            internal Pipe()
            {
                Require(CreatePipe(out Read, out Write, IntPtr.Zero, 4096));
            }

            public void Dispose()
            {
                Read.Dispose();
                Write.Dispose();
            }
        }

        // All attribute values must outlive CreateProcess, including the SID and
        // arrays of handles. Only the two child pipe ends are inheritable.
        private sealed class LaunchAttributes : IDisposable
        {
            private const int Count = 6;
            private readonly GCHandle[] pins = new GCHandle[Count];
            private int count;
            private bool initialized;
            internal IntPtr List;
            internal IntPtr Sid;

            internal void Initialize(SafeFileHandle job, SafeFileHandle read, SafeFileHandle write)
            {
                // A fresh LPAC SID for each run. Derivation creates no profile, ACL
                // grants, storage, network capabilities or loopback exemptions.
                Require(DeriveAppContainerSidFromAppContainerName(
                    "BProject.Csv." + Guid.NewGuid().ToString("N"), out Sid) == 0 && Sid != IntPtr.Zero);
                IntPtr bytes = IntPtr.Zero;
                Require(!InitializeProcThreadAttributeList(IntPtr.Zero, Count, 0, ref bytes) &&
                    Marshal.GetLastWin32Error() == 122 && bytes.ToInt64() > 0);
                List = Marshal.AllocHGlobal(bytes);
                initialized = InitializeProcThreadAttributeList(List, Count, 0, ref bytes);
                Require(initialized);

                Require(SetHandleInformation(read, 1, 1) && SetHandleInformation(write, 1, 1));
                CheckHandle(read, true, FileTypePipe);
                CheckHandle(write, true, FileTypePipe);

                Add(0x20002, new[] { read.DangerousGetHandle(), write.DangerousGetHandle() }, 2 * IntPtr.Size);
                Add(0x20009, new SecurityCapabilities { AppContainerSid = Sid },
                    Marshal.SizeOf(typeof(SecurityCapabilities)));
                Add(0x2000d, new[] { job.DangerousGetHandle() }, IntPtr.Size); // JOB_LIST
                Add(0x2000e, 1u, sizeof(uint)); // CHILD_PROCESS_RESTRICTED
                Add(0x2000f, 1u, sizeof(uint)); // ALL_APPLICATION_PACKAGES_OPT_OUT (LPAC)
                // Disable win32k, extension points and dynamic code. Block non-Microsoft
                // DLLs and remote/low-integrity images, prefer System32.
                const ulong policy = (1UL << 28) | (1UL << 32) | (1UL << 36) | (1UL << 44) |
                    (1UL << 52) | (1UL << 56) | (1UL << 60);
                Add(0x20007, policy, sizeof(ulong));
            }

            private void Add(int key, object data, int bytes)
            {
                var pin = GCHandle.Alloc(data, GCHandleType.Pinned);
                pins[count++] = pin;
                Require(UpdateProcThreadAttribute(List, 0, new IntPtr(key), pin.AddrOfPinnedObject(),
                    new IntPtr(bytes), IntPtr.Zero, IntPtr.Zero));
            }

            public void Dispose()
            {
                if (initialized) DeleteProcThreadAttributeList(List);
                if (List != IntPtr.Zero) Marshal.FreeHGlobal(List);
                for (int i = 0; i < count; ++i) pins[i].Free();
                if (Sid != IntPtr.Zero) FreeSid(Sid);
            }
        }
    }
}
