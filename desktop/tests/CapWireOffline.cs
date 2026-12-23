using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;

namespace BProject.Desktop
{
    internal sealed partial class DeviceIdentity
    {
        internal string SignInMemory(CapWire message)
        {
            CapWire.Require(signer.Key.IsEphemeral);
            Sign(message);
            return message.Json();
        }

        // Exercise the same signed local record without opening a named key or touching a profile.
        internal DeviceIdentity ResumeInMemory(CapLease lease, string mode, long serverTime)
        {
            var state = CapWire.Parse(SignedState(lease, mode, serverTime));
            CapWire.Require(signer.Key.IsEphemeral);
            CapCrypto.Verify(CapCrypto.Encode(CapCrypto.PublicKey(signer.Key)), state);
            return new DeviceIdentity(signer.Key, state, bound.Origin);
        }
    }

    // Compile only with the five cap/1 sources, outside src. No transport hooks in the deployed client.
    internal sealed partial class CapClient
    {
        private const string Origin = "https://work.example";
        private static readonly CancellationToken TestToken = CancellationToken.None;

        private static void Reject(Action action)
        {
            try { action(); }
            catch (InvalidDataException) { return; }
            throw new Exception("Invalid input accepted");
        }

        private sealed class Pipe : HttpMessageHandler
        {
            protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, CancellationToken token)
            {
                CapWire.Require(req.Method == HttpMethod.Post && req.RequestUri.AbsoluteUri == Origin + Path
                    && req.Headers.Authorization == null && !req.Headers.Contains("Cookie"));
                Console.WriteLine(await req.Content.ReadAsStringAsync());
                var response = new HttpResponseMessage(HttpStatusCode.OK) { RequestMessage = req };
                response.Content = new StringContent(Console.ReadLine(), System.Text.Encoding.UTF8, "application/json");
                return response;
            }
        }

        private CapClient(CapClient approved) : this(approved.identity, approved.pairing)
        {
            http.Dispose();
            http = CreateHttpClient(new Pipe());
        }

        private static void ReceiptTiming()
        {
            using (var device = DeviceIdentity.Create())
            using (var peer = DeviceIdentity.Create())
            {
                // Place expiry in the recent past to model transit time without sleeping.
                long expiry = CapWire.Now - 1000;
                var pair = new CapWire {
                    { "kind", "pair" }, { "protocol", CapWire.Protocol }, { "capability", CapWire.Capability },
                    { "scope", device.Scope }, { "companyId", Guid.NewGuid().ToString("D") },
                    { "bindingId", Guid.NewGuid().ToString("D") }, { "generation", 1 },
                    { "deviceFingerprint", device.DeviceFingerprint }, { "registrationHash", device.RegistrationHash },
                    { "serverPublicKey", CapWire.Parse(peer.RegistrationJson).Text("devicePublicKey") },
                    { "origin", Origin }, { "issuedAt", expiry - 2000 }, { "expiresAt", expiry + 60000 }
                };
                var p = device.Review(peer.SignInMemory(pair), Origin, false);
                using (device.Bind(p, device.RegistrationHash, peer.DeviceFingerprint))
                {
                    var lease = new CapLease(new CapWire {
                        { "jobId", Guid.NewGuid().ToString("D") }, { "issueId", Guid.NewGuid().ToString("D") },
                        { "cardVersion", 1L }, { "fencingToken", 1L },
                        { "nonce", CapCrypto.RandomToken() }, { "expiresAt", expiry }
                    });
                    Reject(() => device.Request(p, "complete", lease, CapResult.Failed()));
                    var check = device.Request(p, "check", lease, null);
                    // The receipt binds the earlier request's digest, which excludes its signature.
                    var complete = CapWire.Parse(check.Json(true));
                    complete["requestId"] = Guid.NewGuid().ToString("D");
                    complete["issuedAt"] = expiry - 1000;
                    complete["action"] = "complete";
                    complete["result"] = CapResult.Failed().Wire();

                    Func<CapWire, string, long, CapReply> receive = (request, status, issuedAt) =>
                    {
                        var response = new CapWire {
                            { "kind", "response" }, { "protocol", CapWire.Protocol }, { "capability", CapWire.Capability },
                            { "scope", p.Scope }, { "companyId", p.CompanyId }, { "bindingId", p.BindingId },
                            { "generation", p.Generation }, { "deviceFingerprint", p.DeviceFingerprint },
                            { "requestId", request.Text("requestId") }, { "requestHash", CapCrypto.Digest(request.SigningBytes()) },
                            { "issuedAt", issuedAt }, { "status", status }, { "lease", lease.Wire() }
                        };
                        return new CapReply(peer.SignInMemory(response), p, request, lease);
                    };
                    CapWire.Require(receive(complete, "accepted", expiry - 1).Lease == lease);
                    Reject(() => receive(complete, "accepted", expiry));
                    Reject(() => receive(complete, "accepted", expiry + 1));
                    Reject(() => receive(check, "leased", expiry - 1));
                    CapWire.Require(receive(check, "accepted", expiry + 1).Lease == lease);
                }
            }
        }

        private static void Main()
        {
            CapWire.Require(Console.IsInputRedirected && Console.IsOutputRedirected);
            ReceiptTiming();
            foreach (string input in new[] {
                "{\"x\":1,\"x\":2}", "{\"l\":{\"x\":1,\"x\":2}}", "{\"x\":1e2}", "{\"x\":1.0}",
                "{\"x\":01}", "{\"x\":-1}", "{\"x\":true}", "{\"x\":[]}", "{\"x\":\"\\u0041\"}",
                "{\"x\":{\"y\":{\"z\":1}}}", "{\"x\":1} {}", "{\"x\":\"非\"}", new string(' ', 4097)
            }) Reject(() => CapWire.Parse(input));
            Reject(() => CapWire.Parse("{\"n\":\"1\"}").Version("n"));
            Reject(() => CapWire.Parse("{\"n\":2147483648}").Version("n"));
            Reject(() => CapCrypto.Decode(new string('A', 42) + "B", 32));
            Reject(() => CapCrypto.Decode(new string('A', 85) + "B", 64));
            ValidateOrigin(Tunnel, true);
            ValidateOrigin(Origin + ":8443", false);
            Reject(() => ValidateOrigin(Origin, true));
            foreach (string origin in new[] { Tunnel, Tunnel + "/", "http://localhost:17127", Origin + "/",
                Origin + "?", Origin + "#", Origin + "@a", Origin + ":0", Origin + ":443", Origin + "\n", "https://.." })
                Reject(() => ValidateOrigin(origin, false));

            string digest = CapCrypto.Digest(new byte[0]);
            Reject(() => CapResult.Success(10485761, digest, 1, 1));
            Reject(() => CapResult.Success(10485760, digest, 100001, 1));
            Reject(() => CapResult.Success(10485760, digest, 1, 4097));
            Reject(() => CapResult.Success(10, digest, 3, 4));
            Reject(() => CapResult.Success(11, digest.ToUpperInvariant(), 3, 4));
            CapResult.Failed().Wire().Fields("status");
            CapResult.Declined().Wire().Fields("status");

            using (var id = DeviceIdentity.Create())
            {
                Console.WriteLine(id.RegistrationJson);
                string json = Console.ReadLine();
                string server = Console.ReadLine();
                Reject(() => id.Review(json, "https://other.example", false));
                Reject(() => id.Review(json.Replace("\"generation\":1", "\"generation\":2"), Origin, false));
                Reject(() => id.Review(json.Insert(1, "\"extra\":1,"), Origin, false));
                var p = id.Review(json, Origin, false);
                Reject(() => id.Bind(p, digest, server));
                Reject(() => id.Bind(p, id.RegistrationHash, digest));
                using (var approved = id.Bind(p, id.RegistrationHash, server))
                using (var c = new CapClient(approved))
                {
                    Reject(() => c.PollAsync(TestToken).GetAwaiter().GetResult());
                    CapWire.Require(c.ConfirmAsync(TestToken).GetAwaiter().GetResult().Status == "confirmed");
                    var lease = c.PollAsync(TestToken).GetAwaiter().GetResult().Lease;
                    CapWire.Require(lease != null && lease == c.ActiveLease);
                    Reject(() => c.PollAsync(TestToken).GetAwaiter().GetResult());
                    // Each bad check is signed by the peer. No invalid response permits completion.
                    for (int i = 0; i < 7; i++)
                    {
                        Reject(() => c.CheckAsync(lease, TestToken).GetAwaiter().GetResult());
                        Reject(() => c.CompleteAsync(lease, CapResult.Failed(), TestToken).GetAwaiter().GetResult());
                    }
                    CapWire.Require(c.CheckAsync(lease, TestToken).GetAwaiter().GetResult().Lease == lease);
                    var summary = CapResult.Success(11, digest, 3, 4);
                    Reject(() => c.CompleteAsync(lease, summary, TestToken).GetAwaiter().GetResult());
                    CapWire.Require(c.CompletionPending);
                    Reject(() => c.CompleteAsync(lease, summary, TestToken).GetAwaiter().GetResult());
                    using (var restored = id.ResumeInMemory(lease, "finishing", c.signedAt))
                    using (var pinned = restored.Bind(restored.RestoredPairing, id.RegistrationHash, server))
                    using (var resumed = new CapClient(pinned))
                    {
                        string mode = null;
                        resumed.SaveRecovery = state => mode = CapWire.Parse(state).Text("mode");
                        CapWire.Require(resumed.ConfirmAsync(TestToken).GetAwaiter().GetResult().Status == "confirmed");
                        CapWire.Require(resumed.CompletionPending && mode == "finishing");
                        Reject(() => resumed.CompleteAsync(resumed.ActiveLease, summary, TestToken).GetAwaiter().GetResult());
                        CapWire.Require(resumed.CheckAsync(resumed.ActiveLease, TestToken).GetAwaiter().GetResult().Status == "accepted");
                        CapWire.Require(!resumed.CompletionPending && resumed.ActiveLease == null && mode == "ready");
                        resumed.SaveRecovery = state => { throw new IOException(); };
                        try
                        {
                            resumed.PollAsync(TestToken).GetAwaiter().GetResult();
                            throw new Exception("Recovery write failure ignored");
                        }
                        catch (IOException) { CapWire.Require(resumed.storageFailed); }
                        Reject(() => resumed.PollAsync(TestToken).GetAwaiter().GetResult());
                    }
                    CapWire.Require(c.CheckAsync(lease, TestToken).GetAwaiter().GetResult().Status == "accepted");
                    Reject(() => c.PollAsync(TestToken).GetAwaiter().GetResult());
                    CapWire.Require(c.PollUnknown);
                    Reject(() => c.PollAsync(TestToken).GetAwaiter().GetResult());
                }
            }
        }
    }
}
