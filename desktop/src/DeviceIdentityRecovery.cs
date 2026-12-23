using System;
using System.Security.Cryptography;

namespace BProject.Desktop
{
    internal sealed partial class DeviceIdentity
    {
        internal enum Recovery { Temporary, Unsaved, Saved, Uncertain }
        private Recovery recovery;
        internal bool StorageFailed { get { return recovery == Recovery.Uncertain; } }

        internal CapPairing RestoredPairing { get; private set; }
        internal CapLease RestoredLease { get; private set; }
        internal string RestoredMode { get; private set; }
        internal long RestoredTime { get; private set; }
        internal string ScopeFingerprint { get { return CapCrypto.Digest(CapCrypto.Decode(Scope, 32)); } }

        internal static DeviceIdentity CreateRemembered()
        {
            return CreateKey(true);
        }

        // Never open a path, provider or free-form key name supplied in an envelope.
        private static string KeyName(string scope)
        {
            CapCrypto.Decode(scope, 32);
            return "BProject.Desktop.cap1." + scope;
        }

        private string SignedState(CapLease active, string mode, long serverTime)
        {
            var state = new CapWire {
                { "kind", "local-recovery-v1" }, { "registeredAt", registeredAt }, { "serverTime", serverTime },
                { "pairing", CapWire.Parse(bound.SignedJson) }, { "mode", mode },
                { "lease", active == null ? null : active.Wire() }
            };
            Sign(state);
            return state.Json();
        }

        // The caller atomically seals this local record together with the workspace
        // identity under CurrentUser DPAPI and a user-only ACL. No CSV data or pairing code.
        internal void Save(CapLease active, string mode, long serverTime, Action<string> write)
        {
            lock (signer)
            {
                if (recovery == Recovery.Temporary) return;
                CapWire.Require(!disposed && !StorageFailed && bound != null && write != null && CapWire.Now < bound.ExpiresAt);
                string state = SignedState(active, mode, serverTime);
                // Even a first write can fail after publication. Keep the key for
                // authenticated recovery and never erase an uncertain checkpoint.
                recovery = Recovery.Uncertain;
                write(state);
                recovery = Recovery.Saved;
            }
        }

        private static CngKey OpenSaved(CapWire state)
        {
            state.Fields("kind", "registeredAt", "serverTime", "pairing", "mode", "lease", "signature");
            CapWire.Require(state.Text("kind") == "local-recovery-v1" && state["pairing"] is CapWire);
            var pair = (CapWire)state["pairing"];
            string name = KeyName(pair.Text("scope"));
            var key = CngKey.Open(name, CngProvider.MicrosoftSoftwareKeyStorageProvider, CngKeyOpenOptions.Silent);
            try
            {
                ValidateKey(key, name);
                byte[] raw = CapCrypto.PublicKey(key);
                CapCrypto.Verify(CapCrypto.Encode(raw), state);
                CapWire.Require(CapCrypto.Digest(raw) == pair.Text("deviceFingerprint"));
                return key;
            }
            catch
            {
                key.Dispose();
                throw;
            }
        }

        // Only accept the GUI's already unsealed local record. Re-pin the origin and server key
        // on every restart and require a fresh confirm/check before any work.
        internal static DeviceIdentity Restore(string state, string trustedOrigin, bool sshConfirmed)
        {
            CapClient.ValidateOrigin(trustedOrigin, sshConfirmed);
            var data = CapWire.Parse(state);
            using (var key = OpenSaved(data)) return new DeviceIdentity(key, data, trustedOrigin);
        }

        private DeviceIdentity(CngKey key, CapWire state, string trustedOrigin)
        {
            recovery = Recovery.Saved;
            registeredAt = state.Instant("registeredAt");
            var pair = (CapWire)state["pairing"];
            Scope = pair.Text("scope");
            DeviceFingerprint = CapCrypto.Digest(CapCrypto.PublicKey(key));
            RegistrationHash = pair.Text("registrationHash");
            reviewed = RestoredPairing = new CapPairing(pair, this, trustedOrigin, registeredAt);
            RestoredMode = state.Text("mode");
            RestoredTime = state.Instant("serverTime");
            CapWire.Require(RestoredTime >= reviewed.IssuedAt && RestoredTime < reviewed.ExpiresAt
                && RestoredTime <= CapWire.Now + CapWire.Skew);
            if (RestoredMode == "leased" || RestoredMode == "finishing")
            {
                RestoredLease = new CapLease(state["lease"] as CapWire);
                CapWire.Require(RestoredLease.ExpiresAt <= reviewed.ExpiresAt);
            }
            else CapWire.Require(state["lease"] == null && (RestoredMode == "ready" || RestoredMode == "polling"));
            signer = new ECDsaCng(key);
        }

        // Also works on expired records, after integrity and key ownership checks.
        internal static void ForgetSaved(string state, Action clear)
        {
            CapWire.Require(clear != null);
            using (var key = OpenSaved(CapWire.Parse(state)))
                ReleaseKey(Recovery.Saved, clear, key.Delete);
        }

        // A null clear keeps the saved pair. Clear validates the pinned revision
        // before removing the file. If that fails, its key must remain usable.
        internal static void ReleaseKey(Recovery state, Action clear, Action removeKey)
        {
            if (state == Recovery.Saved)
            {
                if (clear == null) return;
                clear();
            }
            else if (state != Recovery.Unsaved) return;

            try { removeKey(); }
            catch
            {
                // Deletion is uncertain. Never re-publish a possibly unusable
                // checkpoint or reopen a key by name for an automatic retry.
                throw new KeyRemovalFailed();
            }
        }

        internal void Close(Action clear)
        {
            lock (signer)
            {
                if (disposed) return;
                disposed = true;
                RegistrationJson = null;
                try { ReleaseKey(recovery, clear, signer.Key.Delete); }
                finally { signer.Dispose(); }
            }
        }
    }

    internal sealed class KeyRemovalFailed : Exception { }
}
