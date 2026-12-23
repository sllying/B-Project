using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal sealed class RecoveryRecord
    {
        internal string DirectoryPath { get; set; }
        internal string WorkspaceIdentity { get; set; }
        internal string State { get; set; }
        internal long ExpiresAt { get; set; }
    }

    // One opt-in slot, not a source of authority. Only DeviceIdentity can authenticate
    // State and only Workspace.Reopen can re-admit the directory. Neither the origin
    // nor a selected CSV is a setting in this store.
    internal static partial class RecoveryStore
    {
        private const string Format = "BProject.Desktop.cap1/recovery/1";
        private const string FileName = "recovery.bin";
        private const string Pending = "recovery.pending";
        private const int MaxFile = 16384;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private static readonly object Gate = new object();
        // Compare with the last successful Load/Save before replacing or clearing.
        // Never cache a plaintext record or accept an unexpected existing binding.
        private static string revision;

        internal static RecoveryRecord Load()
        {
            return Access(null, false);
        }

        internal static void Save(RecoveryRecord record)
        {
            Require(record != null);
            Access(record, false);
        }

        internal static void Clear()
        {
            Access(null, true);
        }

        private static RecoveryRecord Access(RecoveryRecord next, bool clear)
        {
            lock (Gate)
            {
                try
                {
                    bool save = next != null;
                    if (save) Validate(next, true);
                    using (var slot = new Slot())
                    {
                        bool exists = slot.Open(save && revision == null);
                        string current = null;
                        RecoveryRecord previous = null;
                        using (var file = exists ? slot.OpenRecord(clear) : null)
                        {
                            if (file != null)
                            {
                                byte[] entropy = slot.Entropy(file, FileName);
                                byte[] envelope = Read(file);
                                previous = Decode(ProtectedData.Unprotect(Unframe(envelope),
                                    entropy, DataProtectionScope.CurrentUser));
                                current = Digest(envelope);
                            }
                            if (!save && !clear)
                            {
                                // Expired, authenticated records are needed for offline
                                // ForgetSaved. Restore separately rejects them before use.
                                revision = current;
                                return previous;
                            }

                            Require(current == revision);
                            if (clear)
                            {
                                // Clear the pinned record before removing its device key.
                                if (file != null) Delete(file);
                                revision = null;
                                return null;
                            }
                            if (previous != null) RequireSameGrant(previous, next);
                            revision = slot.Publish(next, file);
                        }
                        return null;
                    }
                }
                catch (Exception)
                {
                    // In particular, access denied, corruption and uncertain writes are
                    // never "no record". Keep the old checkpoint for manual reconciliation.
                    throw Failure();
                }
            }
        }

        private static void RequireSameGrant(RecoveryRecord prior, RecoveryRecord next)
        {
            Require(prior.WorkspaceIdentity == next.WorkspaceIdentity &&
                prior.DirectoryPath == next.DirectoryPath && prior.ExpiresAt == next.ExpiresAt);
            CapWire a = CapWire.Parse(prior.State), b = CapWire.Parse(next.State);
            Require(((CapWire)a["pairing"]).Json() == ((CapWire)b["pairing"]).Json() &&
                a.Instant("registeredAt") == b.Instant("registeredAt") &&
                a.Instant("serverTime") <= b.Instant("serverTime"));
        }

        // Restrict the storage boundary to the exact local wire format. Do not select
        // a transport, resolve an address or open a key while decoding a file.
        private static void Validate(RecoveryRecord record, bool saving)
        {
            ValidatePath(record.DirectoryPath);
            Require(record.WorkspaceIdentity != null &&
                Regex.IsMatch(record.WorkspaceIdentity, @"\A[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\z"));
            CapWire state = CapWire.Parse(record.State);
            state.Fields("kind", "registeredAt", "serverTime", "pairing", "mode", "lease", "signature");
            Require(state.Text("kind") == "local-recovery-v1" && state.Json() == record.State);
            var pair = state["pairing"] as CapWire;
            Require(pair != null);
            pair.Fields("kind", "protocol", "capability", "companyId", "bindingId", "generation",
                "scope", "deviceFingerprint", "registrationHash", "serverPublicKey", "origin",
                "issuedAt", "expiresAt", "signature");
            Require(pair.Text("kind") == "pair" && pair.Text("protocol") == CapWire.Protocol &&
                pair.Text("capability") == CapWire.Capability && pair.Instant("expiresAt") == record.ExpiresAt);
            long start = pair.Instant("issuedAt"), server = state.Instant("serverTime");
            long registered = state.Instant("registeredAt");
            Require(start >= registered - CapWire.Skew && start < registered + CapWire.RegistrationLifetime &&
                start <= server && server < record.ExpiresAt &&
                record.ExpiresAt - start <= CapWire.BindingLifetime);
            if (saving)
            {
                long now = CapWire.Now;
                Require(now < record.ExpiresAt && server <= now + CapWire.Skew);
            }
            string mode = state.Text("mode");
            if (mode == "leased" || mode == "finishing")
            {
                var lease = state["lease"] as CapWire;
                Require(lease != null);
                lease.Fields("jobId", "issueId", "cardVersion", "fencingToken", "nonce", "expiresAt");
                Require(lease.Instant("expiresAt") <= record.ExpiresAt);
            }
            else Require((mode == "ready" || mode == "polling") && state["lease"] == null);
        }

        // The expiry is already inside the signed state. The outer record is a
        // bounded, versioned tuple with no extensible fields or generic deserializer.
        private static byte[] Encode(RecoveryRecord record)
        {
            Validate(record, true);
            return Utf8.GetBytes(String.Join("\n", Format, record.DirectoryPath,
                record.WorkspaceIdentity, record.State));
        }

        private static RecoveryRecord Decode(byte[] plain)
        {
            try
            {
                Require(plain.Length <= 8192);
                string[] fields = Utf8.GetString(plain).Split('\n');
                Require(fields.Length == 4 && fields[0] == Format);
                var state = CapWire.Parse(fields[3]);
                Require(state.ContainsKey("pairing") && state["pairing"] is CapWire);
                var record = new RecoveryRecord {
                    DirectoryPath = fields[1], WorkspaceIdentity = fields[2], State = fields[3],
                    ExpiresAt = ((CapWire)state["pairing"]).Instant("expiresAt")
                };
                Validate(record, false);
                return record;
            }
            finally { Array.Clear(plain, 0, plain.Length); }
        }

        private static byte[] Frame(byte[] blob)
        {
            Require(blob.Length > 0 && blob.Length <= MaxFile - 4);
            var bytes = new byte[4 + blob.Length];
            BitConverter.GetBytes(blob.Length).CopyTo(bytes, 0);
            blob.CopyTo(bytes, 4);
            return bytes;
        }

        private static byte[] Unframe(byte[] bytes)
        {
            Require(bytes.Length > 4 && bytes.Length <= MaxFile &&
                BitConverter.ToInt32(bytes, 0) == bytes.Length - 4);
            var blob = new byte[bytes.Length - 4];
            Buffer.BlockCopy(bytes, 4, blob, 0, blob.Length);
            return blob;
        }

        private static string Digest(byte[] bytes)
        {
            using (var hash = SHA256.Create()) return Convert.ToBase64String(hash.ComputeHash(bytes));
        }

        private sealed partial class Slot
        {
            internal string Publish(RecoveryRecord record, SafeFileHandle previous)
            {
                // A fixed CREATE_NEW staging name doubles as a crash indicator.
                // Never load, promote or erase an orphaned partial checkpoint.
                using (SafeFileHandle temp = CreatePending())
                {
                    bool published = false;
                    try
                    {
                        byte[] entropy = Entropy(temp, Pending);
                        byte[] plain = Encode(record);
                        byte[] bytes;
                        try { bytes = Frame(ProtectedData.Protect(plain, entropy, DataProtectionScope.CurrentUser)); }
                        finally { Array.Clear(plain, 0, plain.Length); }
                        string written = Digest(bytes);
                        WriteAndFlush(temp, bytes);
                        Require(Digest(Read(temp)) == written);
                        Require(record.ExpiresAt > CapWire.Now);
                        Rename(temp, previous);
                        published = true;
                        // Verify the same pinned object is now the sole named record.
                        Require(Digest(Entropy(temp, FileName)) == Digest(entropy));
                        return written;
                    }
                    finally
                    {
                        if (!published) Delete(temp);
                    }
                }
            }
        }

        private static void Require(bool valid)
        {
            if (!valid) throw Failure();
        }

        private static IOException Failure()
        {
            return new IOException("无法安全核验本机恢复记录。已停止，请回协作工作台人工核对。");
        }
    }
}
