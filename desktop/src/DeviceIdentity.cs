using System;
using System.Security.Cryptography;

namespace BProject.Desktop
{
    internal static class CapCrypto
    {
        // BCRYPT_ECCKEY_BLOB: BCRYPT_ECDSA_PUBLIC_P256_MAGIC, cbKey = 32.
        private static readonly byte[] Header = { 0x45, 0x43, 0x53, 0x31, 32, 0, 0, 0 };

        internal static string Encode(byte[] data)
        {
            return Convert.ToBase64String(data).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        }

        internal static byte[] Decode(string text, int length)
        {
            CapWire.Require(text != null && text.Length == (length * 8 + 5) / 6);
            byte[] data = Convert.FromBase64String(text.Replace('-', '+').Replace('_', '/')
                .PadRight((text.Length + 3) / 4 * 4, '='));
            // Round-trip also excludes nonzero unused bits, whitespace and alternate alphabets.
            CapWire.Require(data.Length == length && Encode(data) == text);
            return data;
        }

        internal static string RandomToken()
        {
            var bytes = new byte[32];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
            return Encode(bytes);
        }

        internal static byte[] Hash(byte[] bytes)
        {
            using (var sha = SHA256.Create()) return sha.ComputeHash(bytes);
        }

        internal static string Digest(byte[] bytes)
        {
            return BitConverter.ToString(Hash(bytes)).Replace("-", "").ToLowerInvariant();
        }

        internal static byte[] PublicKey(CngKey key)
        {
            byte[] blob = key.Export(CngKeyBlobFormat.EccPublicBlob);
            CapWire.Require(blob.Length == Header.Length + 64);
            for (int i = 0; i < Header.Length; i++) CapWire.Require(blob[i] == Header[i]);
            var raw = new byte[64];
            Buffer.BlockCopy(blob, Header.Length, raw, 0, raw.Length);
            return raw;
        }

        internal static void Verify(string publicKey, CapWire message)
        {
            byte[] raw = Decode(publicKey, 64);
            byte[] signature = Decode(message.Text("signature"), 64);
            var blob = new byte[Header.Length + raw.Length];
            Header.CopyTo(blob, 0);
            raw.CopyTo(blob, Header.Length);
            using (var key = CngKey.Import(blob, CngKeyBlobFormat.EccPublicBlob))
            using (var verifier = new ECDsaCng(key))
                CapWire.Require(verifier.VerifyHash(Hash(message.SigningBytes()), signature));
        }
    }

    // Each authorization owns one user key. Only explicit opt-in enables restart recovery.
    internal sealed partial class DeviceIdentity : IDisposable
    {
        private readonly ECDsaCng signer;
        private readonly long registeredAt;
        private CapPairing reviewed;
        private CapPairing bound;
        private bool disposed;

        internal string RegistrationJson { get; private set; }
        internal string RegistrationHash { get; private set; }
        internal string DeviceFingerprint { get; private set; }
        internal string Scope { get; private set; }

        internal static DeviceIdentity Create()
        {
            return CreateKey(false);
        }

        private static DeviceIdentity CreateKey(bool remember)
        {
            string scope = CapCrypto.RandomToken();
            string name = remember ? KeyName(scope) : null;
            var options = new CngKeyCreationParameters
            {
                Provider = CngProvider.MicrosoftSoftwareKeyStorageProvider,
                ExportPolicy = CngExportPolicies.None,
                KeyUsage = CngKeyUsages.Signing,
                KeyCreationOptions = CngKeyCreationOptions.None
            };
            using (var key = CngKey.Create(CngAlgorithm.ECDsaP256, name, options))
            {
                try
                {
                    ValidateKey(key, name);
                    return new DeviceIdentity(key, scope, remember);
                }
                catch
                {
                    if (remember) key.Delete();
                    throw;
                }
            }
        }

        private static void ValidateKey(CngKey key, string name)
        {
            CapWire.Require(key.IsEphemeral == (name == null) && (name == null || key.KeyName == name)
                && !key.IsMachineKey && key.Algorithm == CngAlgorithm.ECDsaP256 && key.KeySize == 256
                && key.KeyUsage == CngKeyUsages.Signing && key.ExportPolicy == CngExportPolicies.None);
        }

        private DeviceIdentity(CngKey key, string scope, bool remember)
        {
            recovery = remember ? Recovery.Unsaved : Recovery.Temporary;
            signer = new ECDsaCng(key);
            try
            {
                byte[] raw = CapCrypto.PublicKey(key);
                Scope = scope;
                DeviceFingerprint = CapCrypto.Digest(raw);
                registeredAt = CapWire.Now;
                var registration = new CapWire {
                    { "kind", "register" }, { "protocol", CapWire.Protocol }, { "capability", CapWire.Capability },
                    { "scope", Scope }, { "pairingCode", CapCrypto.RandomToken() },
                    { "devicePublicKey", CapCrypto.Encode(raw) }, { "issuedAt", registeredAt }
                };
                RegistrationHash = CapCrypto.Digest(registration.SigningBytes());
                Sign(registration);
                RegistrationJson = registration.Json();
            }
            catch
            {
                signer.Dispose();
                throw;
            }
        }

        private void Sign(CapWire message)
        {
            byte[] signature = signer.SignHash(CapCrypto.Hash(message.SigningBytes()));
            CapWire.Require(signature.Length == 64);
            message.Add("signature", CapCrypto.Encode(signature));
        }

        internal CapPairing Review(string pairingJson, string trustedOrigin, bool sshConfirmed)
        {
            lock (signer)
            {
                CapWire.Require(!disposed && bound == null && RestoredPairing == null);
                reviewed = null;
                // The destination is chosen independently, before the untrusted envelope is read.
                CapClient.ValidateOrigin(trustedOrigin, sshConfirmed);
                reviewed = new CapPairing(CapWire.Parse(pairingJson), this, trustedOrigin, registeredAt);
                return reviewed;
            }
        }

        internal CapClient Bind(CapPairing pairing, string expectedRegistrationHash, string expectedServerFingerprint)
        {
            lock (signer)
            {
                CapWire.Require(!disposed && bound == null && pairing != null && reviewed == pairing
                    && expectedRegistrationHash == RegistrationHash
                    && expectedServerFingerprint == pairing.ServerFingerprint
                    && CapWire.Now < pairing.ExpiresAt);
                var client = new CapClient(this, pairing);
                bound = pairing;
                reviewed = null;
                RegistrationJson = null;
                return client;
            }
        }

        internal CapWire Request(CapPairing pairing, string action, CapLease lease, CapResult result)
        {
            lock (signer)
            {
                long now = CapWire.Now;
                CapWire.Require(!disposed && pairing != null && pairing == bound
                    && now >= pairing.IssuedAt - CapWire.Skew && now < pairing.ExpiresAt);
                CapWire.Require((action == "confirm" || action == "poll") && lease == null && result == null
                    || action == "check" && lease != null && result == null
                    || action == "complete" && lease != null && now < lease.ExpiresAt && result != null);
                var request = new CapWire {
                    { "kind", "request" }, { "protocol", CapWire.Protocol }, { "capability", CapWire.Capability },
                    { "companyId", pairing.CompanyId }, { "bindingId", pairing.BindingId },
                    { "generation", pairing.Generation }, { "scope", Scope }, { "deviceFingerprint", DeviceFingerprint },
                    { "requestId", Guid.NewGuid().ToString("D") }, { "issuedAt", now }, { "action", action },
                    { "lease", lease == null ? null : lease.Wire() }, { "result", result == null ? null : result.Wire() }
                };
                Sign(request);
                return request;
            }
        }

        public void Dispose()
        {
            // Only DeviceSession decides expiry, including its signed clock.
            Close(null);
        }
    }
}
