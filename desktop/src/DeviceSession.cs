using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.ExceptionServices;
using System.Threading;
using System.Threading.Tasks;

namespace BProject.Desktop
{
    // One foreground binding, one outstanding request and at most one open source.
    // The form owns the operation until all asynchronous cleanup has finished.
    internal sealed partial class DeviceSession : IDisposable
    {
        private Workspace workspace;
        private string restoredDirectory;
        private CapClient client;
        private FileStream source;
        private bool activated;
        private long signedAt;
        private Stopwatch elapsed;
        internal DeviceIdentity Identity { get; private set; }
        internal CapPairing Pairing { get; private set; }
        internal string DirectoryPath { get { return workspace.DirectoryPath; } }
        internal string SelectedName { get; private set; }
        internal CsvSummary Summary { get; private set; }
        internal bool Remember { get; private set; }
        private bool WriteUncertain { get { return Identity != null && Identity.StorageFailed; } }
        internal bool StorageFailed { get { return WriteUncertain || Bound && client.StorageFailed; } }
        internal bool ToolClosed { get; private set; }
        internal bool Bound { get { return client != null; } }
        internal bool UnknownPoll { get { return Bound && client.PollUnknown; } }
        internal bool Pending { get { return Bound && client.CompletionPending; } }
        internal CapLease Lease { get { return Bound ? client.ActiveLease : null; } }
        internal bool WorkspaceLost { get { return workspace == null || workspace.IsClosed; } }
        internal bool CanCheck { get { return activated && !WorkspaceLost && !StorageFailed && !UnknownPoll && Lease != null && !Expired; } }
        internal bool Expired { get { return Pairing != null && Remaining(Pairing.ExpiresAt) <= 0; } }
        internal bool LeaseExpired { get { return Lease != null && Remaining(Lease.ExpiresAt) <= 0; } }
        internal long RegisterUntil { get; private set; }

        private DeviceSession() { }

        internal static DeviceSession Register(string directory, bool remember)
        {
            Program.RequireInteractiveUser();
            if (remember && RecoveryStore.Load() != null) return null;
            var session = new DeviceSession { Remember = remember };
            try
            {
                session.workspace = Workspace.Open(directory);
                session.RegisterUntil = CapWire.Now + CapWire.RegistrationLifetime;
                session.Identity = remember ? DeviceIdentity.CreateRemembered() : DeviceIdentity.Create();
                return session;
            }
            catch
            {
                session.Dispose();
                throw;
            }
        }

        internal static DeviceSession Restore(RecoveryRecord record, string origin, bool ssh)
        {
            Program.RequireInteractiveUser();
            Require(record != null && record.ExpiresAt > CapWire.Now);
            var session = new DeviceSession { restoredDirectory = record.DirectoryPath, Remember = true };
            try
            {
                session.Identity = DeviceIdentity.Restore(record.State, origin, ssh);
                Require(record.ExpiresAt == session.Identity.RestoredPairing.ExpiresAt);
                session.workspace = Workspace.Reopen(record.DirectoryPath, record.WorkspaceIdentity);
                session.Pairing = session.Identity.RestoredPairing;
                return session;
            }
            catch
            {
                session.Dispose();
                throw;
            }
        }

        internal void Review(string json, string origin, bool ssh)
        {
            Program.RequireInteractiveUser();
            workspace.Verify();
            Pairing = Identity.Review(json, origin, ssh);
        }

        internal bool Matches(string company, string digest, string fingerprint)
        {
            return Pairing != null && !Expired && Pairing.CompanyId == company &&
                Pairing.RegistrationHash == digest && Pairing.ServerFingerprint == fingerprint;
        }

        internal async Task<bool> ActivateAsync(string company, string digest, string fingerprint, CancellationToken token)
        {
            Verify(token);
            Require(!Bound && Matches(company, digest, fingerprint));
            client = Identity.Bind(Pairing, digest, fingerprint);
            if (Remember) client.SaveRecovery = Save;
            if (UnknownPoll) return false;
            var clock = Stopwatch.StartNew();
            CapReply reply = await client.ConfirmAsync(token);
            Observe(reply, clock);
            activated = reply.Status == "confirmed";
            Verify(token);
            return activated;
        }

        // CapClient may call this on a pool thread. No UI, CSV data or selected name here.
        private void Save(string state)
        {
            // RecoveryStore compares paths verbatim. Keep the original drive
            // casing for older checkpoints, even when the workspace normalized it.
            RecoveryStore.Save(new RecoveryRecord {
                State = state, DirectoryPath = restoredDirectory ?? DirectoryPath, WorkspaceIdentity = workspace.Identity,
                ExpiresAt = Pairing.ExpiresAt
            });
        }

        private void Observe(CapReply reply, Stopwatch clock)
        {
            // Include the entire round trip. A local clock rollback cannot extend a signed lease.
            signedAt = reply.IssuedAt;
            elapsed = clock;
        }

        private long Remaining(long until)
        {
            return TimeLeft(until, CapWire.Now, signedAt, elapsed == null ? 0 : elapsed.ElapsedMilliseconds);
        }

        internal static long TimeLeft(long until, long localNow, long serverAt, long elapsedMs)
        {
            return until - Math.Max(localNow, serverAt + elapsedMs);
        }

        private static void Require(bool allowed)
        {
            if (!allowed) throw new InvalidOperationException();
        }

        private void Verify(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Program.RequireInteractiveUser();
            Require(!StorageFailed && !Expired);
            workspace.Verify();
        }

        internal async Task<bool> PollAsync(CancellationToken token)
        {
            Require(activated && !UnknownPoll && !Pending && Lease == null && !ToolClosed);
            Verify(token);
            var clock = Stopwatch.StartNew();
            CapReply reply = await client.PollAsync(token);
            Observe(reply, clock);
            Verify(token);
            Require(reply.Status == "idle" || reply.Status == "leased" && Lease != null && !LeaseExpired);
            return reply.Status == "leased";
        }

        // A receipt lookup may acknowledge an expired lease. Only a fresh "leased"
        // reply for the exact current lease can authorize any subsequent step.
        internal async Task CheckAsync(CancellationToken token)
        {
            Require(CanCheck);
            Verify(token);
            CapLease original = Lease;
            var clock = Stopwatch.StartNew();
            CapReply reply = await client.CheckAsync(original, token);
            Observe(reply, clock);
            if (reply.Status != "leased") throw new LeaseEnded(reply.Status == "accepted");
            Verify(token);
            Require(!Pending && Lease == original && !LeaseExpired);
        }

        // Explorer's "Copy as path" encloses the literal path in quotes.
        internal static string Unquote(string value)
        {
            return value.Length >= 2 && value[0] == '"' && value[value.Length - 1] == '"'
                ? value.Substring(1, value.Length - 2) : value;
        }

        // Accept a single literal child. No shell namespace, network browsing, MRU or previews.
        internal static string CsvName(string directory, string selection)
        {
            if (String.IsNullOrEmpty(selection) || String.IsNullOrEmpty(directory)) return null;
            string name = Workspace.NormalizeDrive(Unquote(selection));
            string prefix = Workspace.NormalizeDrive(directory) + "\\";
            if (name.StartsWith(prefix, StringComparison.Ordinal)) name = name.Substring(prefix.Length);
            if (name.Length <= 4 || prefix.Length + name.Length >= 248 ||
                name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name.Trim() != name ||
                !name.EndsWith(".csv", StringComparison.OrdinalIgnoreCase)) return null;
            return name;
        }

        internal async Task SelectAsync(string name, CancellationToken token)
        {
            Require(!ToolClosed && name != null && CsvName(DirectoryPath, name) == name && source == null);
            await CheckAsync(token);
            source = workspace.OpenCsv(DirectoryPath + "\\" + name);
            SelectedName = name;
            Verify(token);
            Require(!LeaseExpired);
        }

        internal async Task InspectAsync(CancellationToken token)
        {
            Require(!ToolClosed && source != null && Summary == null);
            await CheckAsync(token);
            using (var guard = CancellationTokenSource.CreateLinkedTokenSource(token))
            {
                ArmWatchdog(guard);
                try
                {
                    Summary = await WatchAsync(CsvSandbox.InspectAsync(source, guard.Token), guard, async stop =>
                    {
                        await CheckAsync(stop);
                        ArmWatchdog(guard);
                    });
                }
                catch
                {
                    if (!guard.IsCancellationRequested) ToolClosed = true;
                    throw;
                }
            }
            await CheckAsync(token);
        }

        // No timer callbacks or competing requests. If a check fails, cancel and
        // drain the worker before disposing its input, preserving the original cause.
        internal static async Task<CsvSummary> WatchAsync(Task<CsvSummary> worker, CancellationTokenSource guard,
            Func<CancellationToken, Task> check)
        {
            ExceptionDispatchInfo interrupted = null;
            try
            {
                while (!worker.IsCompleted)
                {
                    if (await Task.WhenAny(worker, Task.Delay(750, guard.Token)) == worker) break;
                    guard.Token.ThrowIfCancellationRequested();
                    await check(guard.Token);
                }
            }
            catch (Exception error)
            {
                interrupted = ExceptionDispatchInfo.Capture(error);
                guard.Cancel();
            }
            CsvSummary summary;
            try { summary = await worker; }
            catch
            {
                if (interrupted != null) interrupted.Throw();
                throw;
            }
            if (interrupted != null) interrupted.Throw();
            guard.Token.ThrowIfCancellationRequested();
            return summary;
        }

        private void ArmWatchdog(CancellationTokenSource guard)
        {
            guard.Token.ThrowIfCancellationRequested();
            long left = Remaining(Lease.ExpiresAt);
            Require(left > 0);
            guard.CancelAfter((int)Math.Min(left, 3000));
        }

        internal async Task CompleteAsync(bool decline, CancellationToken token)
        {
            CapResult result;
            if (decline) result = CapResult.Declined();
            else if (ToolClosed) result = CapResult.Failed();
            else
            {
                Require(source != null && Summary != null);
                result = CapResult.Success(Summary.Bytes, Summary.Sha256, Summary.Rows, Summary.Columns);
            }
            await CheckAsync(token);
            var clock = Stopwatch.StartNew();
            CapReply reply = await client.CompleteAsync(Lease, result, token);
            Observe(reply, clock);
            if (reply.Status != "accepted") throw new LeaseEnded(false);
            DropSource();
        }

        internal void DropSource()
        {
            Summary = null;
            SelectedName = null;
            if (source != null) source.Dispose();
            source = null;
        }

        internal void Forget()
        {
            Close(true);
        }

        public void Dispose()
        {
            Close(Expired);
        }

        private void Close(bool forget)
        {
            Action clear = null;
            try
            {
                try { DropSource(); }
                finally
                {
                    if (client != null) client.Dispose();
                    client = null;
                }
                // A failed signature stops exchanges, but only an uncertain write
                // prevents normal expiry or explicit removal of the saved pair.
                Require(!WriteUncertain);
                if (forget) clear = RecoveryStore.Clear;
            }
            finally
            {
                try { if (Identity != null) Identity.Close(clear); }
                finally
                {
                    Identity = null;
                    if (workspace != null) workspace.Dispose();
                    workspace = null;
                }
            }
        }
    }

    internal sealed class LeaseEnded : Exception
    {
        internal readonly bool Accepted;
        internal LeaseEnded(bool accepted) { Accepted = accepted; }
    }
}
