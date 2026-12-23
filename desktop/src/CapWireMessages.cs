using System;

namespace BProject.Desktop
{
    internal sealed class CapPairing
    {
        internal string Origin { get; private set; }
        internal string CompanyId { get; private set; }
        internal string BindingId { get; private set; }
        internal string Scope { get; private set; }
        internal int Generation { get; private set; }
        internal string DeviceFingerprint { get; private set; }
        internal string RegistrationHash { get; private set; }
        internal string ServerFingerprint { get; private set; }
        internal string ServerPublicKey { get; private set; }
        internal long IssuedAt { get; private set; }
        internal long ExpiresAt { get; private set; }
        internal string SignedJson { get; private set; }

        internal CapPairing(CapWire message, DeviceIdentity owner, string trustedOrigin, long registeredAt)
        {
            message.Fields("kind", "protocol", "capability", "scope", "companyId", "bindingId", "generation",
                "deviceFingerprint", "registrationHash", "serverPublicKey", "origin", "issuedAt", "expiresAt", "signature");
            CapWire.Require(message.Text("kind") == "pair" && message.Text("protocol") == CapWire.Protocol
                && message.Text("capability") == CapWire.Capability && message.Text("scope") == owner.Scope
                && message.Text("deviceFingerprint") == owner.DeviceFingerprint
                && CapWire.IsDigest(owner.RegistrationHash)
                && message.Text("registrationHash") == owner.RegistrationHash && message.Text("origin") == trustedOrigin);

            Origin = trustedOrigin;
            RegistrationHash = owner.RegistrationHash;
            DeviceFingerprint = owner.DeviceFingerprint;
            Scope = owner.Scope;
            CompanyId = message.Id("companyId");
            BindingId = message.Id("bindingId");
            Generation = message.Version("generation");
            IssuedAt = message.Instant("issuedAt");
            ExpiresAt = message.Instant("expiresAt");
            long now = CapWire.Now;
            CapWire.Require(IssuedAt >= registeredAt - CapWire.Skew && IssuedAt < registeredAt + CapWire.RegistrationLifetime
                && IssuedAt <= now + CapWire.Skew && now < ExpiresAt && IssuedAt < ExpiresAt
                && ExpiresAt - IssuedAt <= CapWire.BindingLifetime);
            ServerPublicKey = message.Text("serverPublicKey");
            ServerFingerprint = CapCrypto.Digest(CapCrypto.Decode(ServerPublicKey, 64));
            CapWire.Require(ServerFingerprint != DeviceFingerprint);
            // This verifies integrity only. Bind also requires the independently confirmed fingerprint.
            CapCrypto.Verify(ServerPublicKey, message);
            SignedJson = message.Json();
        }
    }

    internal sealed class CapLease
    {
        internal string JobId { get; private set; }
        internal string IssueId { get; private set; }
        internal int CardVersion { get; private set; }
        internal int FencingToken { get; private set; }
        internal string Nonce { get; private set; }
        internal long ExpiresAt { get; private set; }

        internal CapLease(CapWire value)
        {
            CapWire.Require(value != null);
            value.Fields("jobId", "issueId", "cardVersion", "fencingToken", "nonce", "expiresAt");
            JobId = value.Id("jobId");
            IssueId = value.Id("issueId");
            CardVersion = value.Version("cardVersion");
            FencingToken = value.Version("fencingToken");
            Nonce = value.Text("nonce");
            CapCrypto.Decode(Nonce, 32);
            ExpiresAt = value.Instant("expiresAt");
        }

        internal CapWire Wire()
        {
            return new CapWire {
                { "jobId", JobId }, { "issueId", IssueId }, { "cardVersion", CardVersion },
                { "fencingToken", FencingToken }, { "nonce", Nonce }, { "expiresAt", ExpiresAt }
            };
        }
    }

    internal sealed class CapResult
    {
        private readonly string status;
        private readonly long bytes;
        private readonly string sha256;
        private readonly int rows;
        private readonly int columns;

        private CapResult(string status, long bytes = 0, string sha256 = null, int rows = 0, int columns = 0)
        {
            this.status = status;
            this.bytes = bytes;
            this.sha256 = sha256;
            this.rows = rows;
            this.columns = columns;
        }

        internal static CapResult Success(long bytes, string sha256, int rows, int columns)
        {
            CapWire.Require(bytes >= 1 && bytes <= 10 * 1024 * 1024 && CapWire.IsDigest(sha256)
                && rows >= 1 && rows <= 100000 && columns >= 1 && columns <= 4096
                && rows <= bytes && (long)rows * columns <= bytes + 1);
            return new CapResult("succeeded", bytes, sha256, rows, columns);
        }

        internal static CapResult Failed() { return new CapResult("failed"); }
        internal static CapResult Declined() { return new CapResult("declined"); }

        internal CapWire Wire()
        {
            var result = new CapWire { { "status", status } };
            if (status == "succeeded")
            {
                result.Add("bytes", bytes);
                result.Add("sha256", sha256);
                result.Add("rows", rows);
                result.Add("columns", columns);
            }
            return result;
        }
    }

    internal sealed class CapReply
    {
        internal string Status { get; private set; }
        internal CapLease Lease { get; private set; }
        internal long IssuedAt { get; private set; }

        internal CapReply(string json, CapPairing pairing, CapWire request, CapLease original)
        {
            CapWire message = CapWire.Parse(json);
            message.Fields("kind", "protocol", "capability", "scope", "companyId", "bindingId", "generation",
                "deviceFingerprint", "requestId", "requestHash", "issuedAt", "status", "lease", "signature");
            CapWire.Require(message.Text("kind") == "response" && message.Text("protocol") == CapWire.Protocol
                && message.Text("capability") == CapWire.Capability && message.Text("scope") == pairing.Scope
                && message.Text("companyId") == pairing.CompanyId && message.Text("bindingId") == pairing.BindingId
                && message.Version("generation") == pairing.Generation
                && message.Text("deviceFingerprint") == pairing.DeviceFingerprint
                && message.Text("requestId") == request.Text("requestId")
                && message.Text("requestHash") == CapCrypto.Digest(request.SigningBytes()));
            CapCrypto.Verify(pairing.ServerPublicKey, message);
            IssuedAt = message.Instant("issuedAt");
            long now = CapWire.Now;
            CapWire.Require(IssuedAt >= pairing.IssuedAt && IssuedAt < pairing.ExpiresAt && now < pairing.ExpiresAt
                && Math.Abs(now - IssuedAt) <= CapWire.Skew && IssuedAt >= request.Instant("issuedAt") - CapWire.Skew);

            string action = request.Text("action");
            Status = message.Text("status");
            CapWire.Require(Status == "stopped" || action == "confirm" && Status == "confirmed"
                || action == "poll" && (Status == "idle" || Status == "leased")
                || action == "check" && (Status == "leased" || Status == "accepted")
                || action == "complete" && Status == "accepted");
            if (Status != "leased" && Status != "accepted")
            {
                CapWire.Require(message["lease"] == null);
                return;
            }

            var returned = new CapLease(message["lease"] as CapWire);
            CapWire.Require(returned.ExpiresAt <= pairing.ExpiresAt);
            if (action == "poll")
            {
                CapWire.Require(returned.ExpiresAt - IssuedAt <= CapWire.LeaseLifetime);
                Lease = returned;
            }
            else
            {
                // Check and completion must echo all six fields, including the original expiry.
                CapWire.Require(original != null && returned.Wire().Json() == original.Wire().Json());
                Lease = original;
            }
            // A completion must be acknowledged before expiry, but its receipt may arrive later.
            // A check can look up an existing receipt even after expiry.
            if (Status == "leased" || action == "complete")
                CapWire.Require(Lease.ExpiresAt > IssuedAt);
            if (Status == "leased")
                CapWire.Require(Lease.ExpiresAt > now);
        }
    }
}
