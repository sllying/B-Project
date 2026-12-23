using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace BProject.Desktop
{
    internal sealed partial class Workspace
    {
        // No directory handles. Verify must close the grant before any native walk.
        internal static Workspace WithoutPins(string directory)
        {
            return new Workspace(directory) { Identity = "unverified" };
        }
    }

    // State only. No signer or transport is constructed for these snapshots.
    internal sealed partial class DeviceIdentity
    {
        internal DeviceIdentity(Recovery state) { recovery = state; }
    }

    internal sealed partial class CapClient
    {
        internal CapClient(CapLease lease, bool checkpointFailed)
        {
            active = lease;
            completionSent = true;
            storageFailed = checkpointFailed;
        }
    }

    internal sealed partial class DeviceSession
    {
        internal DeviceSession(Workspace workspace, DeviceIdentity identity, CapClient client)
        {
            this.workspace = workspace;
            Identity = identity;
            this.client = client;
            activated = true;
        }
    }

    // Compile with src/*.cs and /main:BProject.Desktop.DeviceSessionOffline.
    // Pure boundaries only. No UI, files, keys, HTTP handler or subprocess.
    internal static class DeviceSessionOffline
    {
        private static int assertions;

        private static void Assert(bool valid)
        {
            if (!valid) throw new InvalidOperationException("Device boundary assertion failed");
            Interlocked.Increment(ref assertions);
        }

        private static void Selection()
        {
            const string root = @"X:\folder";
            using (var workspace = Workspace.WithoutPins(@"x:\folder"))
            {
                Assert(workspace.DirectoryPath == root && !workspace.IsClosed);
                try { workspace.Verify(); Assert(false); }
                catch (IOException) { Assert(workspace.IsClosed && workspace.Identity == null); }
            }
            Assert(DeviceSession.Unquote("\"" + root + "\"") == root);
            Assert(DeviceSession.CsvName(root, "一.CSV") == "一.CSV");
            Assert(DeviceSession.CsvName(root, "\"X:\\folder\\一.csv\"") == "一.csv");
            Assert(DeviceSession.CsvName(@"x:\folder", "\"X:\\folder\\一.csv\"") == "一.csv");
            Assert(DeviceSession.CsvName(root, @"x:\folder\File.CSV") == "File.CSV");
            Assert(DeviceSession.CsvName(root, "file.csv") == "file.csv");
            foreach (var selection in new[] {
                null, "", ".csv", "x.csv ", "x.csv.exe", "x:stream.csv", "x*.csv",
                "..\\x.csv", "../x.csv", @"X:\folder\child\x.csv", @"X:\folder2\x.csv",
                @"x:\Folder\x.csv", @"Y:\folder\x.csv", @"x:\folder\..\x.csv",
                @"\\host\share\x.csv", "x.csv\ry.csv", new string('x', 240) + ".csv"
            }) Assert(DeviceSession.CsvName(root, selection) == null);
        }

        private static async Task Watch()
        {
            int calls = 0;
            using (var guard = new CancellationTokenSource())
            {
                var ready = Task.FromResult<CsvSummary>(null);
                await DeviceSession.WatchAsync(ready, guard, delegate { ++calls; return ready; });
                Assert(calls == 0 && !guard.IsCancellationRequested);

                var slow = new TaskCompletionSource<CsvSummary>();
                Task watch = DeviceSession.WatchAsync(slow.Task, guard, delegate { ++calls; return ready; });
                guard.Cancel();
                Assert(!watch.IsCompleted);
                slow.SetResult(null);
                try { await watch; Assert(false); }
                catch (OperationCanceledException) { Assert(calls == 0); }
            }

            // Revocation wins over a late worker result. The failed check must
            // signal cancellation, wait for teardown and preserve the signed stop.
            using (var guard = new CancellationTokenSource())
            {
                var worker = new TaskCompletionSource<CsvSummary>();
                var stopping = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                using (guard.Token.Register(delegate { stopping.TrySetResult(true); }))
                {
                    Task watch = DeviceSession.WatchAsync(worker.Task, guard, delegate
                    {
                        ++calls;
                        throw new LeaseEnded(false);
                    });
                    await stopping.Task;
                    Assert(calls == 1 && guard.IsCancellationRequested && !watch.IsCompleted);
                    worker.SetResult(null);
                    try { await watch; Assert(false); }
                    catch (LeaseEnded ended) { Assert(!ended.Accepted && calls == 1); }
                }
            }
        }

        private static async Task Disconnect()
        {
            // A worker finishing during a slow request must not bypass that request.
            using (var guard = new CancellationTokenSource())
            {
                var worker = new TaskCompletionSource<CsvSummary>();
                var check = new TaskCompletionSource<bool>();
                var started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                Task watch = DeviceSession.WatchAsync(worker.Task, guard, delegate
                {
                    started.SetResult(true);
                    return check.Task;
                });
                await started.Task;
                worker.SetResult(null);
                Assert(!watch.IsCompleted);
                check.SetException(new TimeoutException());
                try { await watch; Assert(false); }
                catch (TimeoutException) { Assert(guard.IsCancellationRequested); }
            }
        }

        private static void Closing()
        {
            int calls = 0;
            Func<bool> fail = delegate { ++calls; return false; };
            Func<bool> release = delegate { ++calls; return true; };
            var intent = MainForm.CloseIntent.None;
            Assert(!MainForm.TryClose(ref intent, true, true, fail));
            Assert(!MainForm.TryClose(ref intent, true, true, fail));
            Assert(intent == MainForm.CloseIntent.User && calls == 0);
            // Cancellation has drained. A failed release must leave the halt
            // visible, with no pending Close() from the previous request.
            Assert(!MainForm.TryClose(ref intent, true, false, fail));
            Assert(intent == MainForm.CloseIntent.None && calls == 1);
            Assert(!MainForm.TryClose(ref intent, true, false, fail));
            Assert(intent == MainForm.CloseIntent.None && calls == 2);
            Assert(!MainForm.TryClose(ref intent, true, true, release));
            Assert(MainForm.TryClose(ref intent, true, false, release) && calls == 3);

            // A lock or shutdown can supersede an in-flight user close.
            intent = MainForm.CloseIntent.User;
            Assert(!MainForm.TryClose(ref intent, false, true, fail));
            Assert(intent == MainForm.CloseIntent.System && calls == 3);
            Assert(MainForm.TryClose(ref intent, true, false, fail) && calls == 4);
            intent = MainForm.CloseIntent.None;
            Assert(MainForm.TryClose(ref intent, false, false, fail) && calls == 5);
        }

        private static void ReceiptAfterInterruption(bool expired)
        {
            var lease = new CapLease(new CapWire {
                { "jobId", Guid.NewGuid().ToString("D") }, { "issueId", Guid.NewGuid().ToString("D") },
                { "cardVersion", 1L }, { "fencingToken", 1L }, { "nonce", new string('A', 43) },
                { "expiresAt", expired ? 1L : CapWire.Now + CapWire.LeaseLifetime }
            });
            using (var workspace = Workspace.WithoutPins(@"X:\folder"))
            {
                var saved = new DeviceIdentity(DeviceIdentity.Recovery.Saved);
                var pending = new DeviceSession(workspace, saved, new CapClient(lease, false));
                Assert(pending.Pending && pending.LeaseExpired == expired && pending.CanCheck);

                // SignedState can fail before the prior saved record is touched.
                var failed = new DeviceSession(workspace, saved, new CapClient(lease, true));
                Assert(!saved.StorageFailed && failed.Pending && failed.StorageFailed && !failed.CanCheck);

                var uncertain = new DeviceIdentity(DeviceIdentity.Recovery.Uncertain);
                var interrupted = new DeviceSession(workspace, uncertain, new CapClient(lease, true));
                Assert(uncertain.StorageFailed && interrupted.StorageFailed && !interrupted.CanCheck);
            }
        }

        private static void RecoveryCleanup()
        {
            string calls = "";
            Action clear = delegate { calls += "C"; };
            Action remove = delegate { calls += "K"; };
            var saved = DeviceIdentity.Recovery.Saved;
            DeviceIdentity.ReleaseKey(DeviceIdentity.Recovery.Temporary, clear, remove);
            DeviceIdentity.ReleaseKey(DeviceIdentity.Recovery.Uncertain, clear, remove);
            DeviceIdentity.ReleaseKey(DeviceIdentity.Recovery.Uncertain, null, remove);
            Assert(calls == "");
            DeviceIdentity.ReleaseKey(DeviceIdentity.Recovery.Unsaved, clear, remove);
            Assert(calls == "K");

            calls = "";
            // A live pair stays intact even if teardown spans the last millisecond.
            Action decision = DeviceSession.TimeLeft(100, 99, 90, 9) <= 0 ? clear : null;
            Assert(DeviceSession.TimeLeft(100, 100, 90, 10) == 0);
            DeviceIdentity.ReleaseKey(saved, decision, remove);
            Assert(calls == "");
            // The signed clock can expire the pair before the local clock.
            decision = DeviceSession.TimeLeft(100, 50, 90, 10) <= 0 ? clear : null;
            DeviceIdentity.ReleaseKey(saved, decision, remove);
            Assert(calls == "CK");

            calls = "";
            try
            {
                DeviceIdentity.ReleaseKey(saved, delegate { clear(); throw new IOException(); }, remove);
                Assert(false);
            }
            catch (IOException) { Assert(calls == "C"); }
            // Only a new, verified attempt may retry an unchanged record.
            DeviceIdentity.ReleaseKey(saved, clear, remove);
            Assert(calls == "CCK");
            calls = "";
            try
            {
                DeviceIdentity.ReleaseKey(saved, clear, delegate { remove(); throw new IOException(); });
                Assert(false);
            }
            catch (KeyRemovalFailed) { Assert(calls == "CK"); }
        }

        private static int Main()
        {
            Selection();
            Closing();
            ReceiptAfterInterruption(false);
            ReceiptAfterInterruption(true);
            RecoveryCleanup();
            Assert(DeviceSession.TimeLeft(100, 95, 90, 2) == 5);
            Assert(DeviceSession.TimeLeft(100, 50, 90, 9) == 1);
            Assert(DeviceSession.TimeLeft(100, 35, 90, 10) == 0);
            Assert(DeviceSession.TimeLeft(100, 101, 90, 2) < 0);
            if (!Task.WhenAll(Watch(), Disconnect()).Wait(5000)) throw new TimeoutException();
            Console.WriteLine("Passed {0} desktop boundary assertions.", assertions);
            return 0;
        }
    }
}
