using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Authentication;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace BProject.Desktop
{
    // One foreground operation at a time. No timer, reconnect loop, token store or inbound listener.
    internal sealed partial class CapClient : IDisposable
    {
        private const string Tunnel = "http://127.0.0.1:17127";
        private const string Path = "/api/device-commands/cap1";
        private const int TimeoutMs = 8000;
        private readonly DeviceIdentity identity;
        private readonly CapPairing pairing;
        private readonly Uri endpoint;
        private readonly HttpClient http;
        private readonly Dictionary<string, int> fences = new Dictionary<string, int>(StringComparer.Ordinal);
        private readonly HashSet<string> nonces = new HashSet<string>(StringComparer.Ordinal);
        private Stopwatch elapsed = new Stopwatch();
        private long signedAt;
        private CapLease active;
        private string issueId;
        private int cardVersion;
        private bool confirmed;
        private bool pollUnknown;
        private bool checkRequired;
        private bool completionSent;
        private bool storageFailed;
        private int busy;
        private volatile bool disposed;

        internal Action<string> SaveRecovery { get; set; }
        internal CapLease ActiveLease { get { return active; } }
        internal bool PollUnknown { get { return pollUnknown; } }
        internal bool CompletionPending { get { return completionSent; } }
        internal bool StorageFailed { get { return storageFailed; } }

        internal static void ValidateOrigin(string origin, bool sshConfirmed)
        {
            if (sshConfirmed)
            {
                CapWire.Require(origin == Tunnel);
                return;
            }

            CapWire.Require(origin != null && origin.Length <= 300
                && Regex.IsMatch(origin, @"\Ahttps://[a-z0-9.:\[\]-]+\z"));
            Uri uri;
            CapWire.Require(Uri.TryCreate(origin, UriKind.Absolute, out uri) && uri.Port > 0
                && uri.GetLeftPart(UriPartial.Authority) == origin);
            if (uri.HostNameType == UriHostNameType.Dns)
            {
                CapWire.Require(uri.Host.Length <= 253);
                foreach (string part in uri.Host.Split('.'))
                    CapWire.Require(Regex.IsMatch(part, @"\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z"));
            }
            else CapWire.Require(uri.HostNameType == UriHostNameType.IPv4 || uri.HostNameType == UriHostNameType.IPv6);
        }

        internal CapClient(DeviceIdentity identity, CapPairing pairing)
        {
            this.identity = identity;
            this.pairing = pairing;
            endpoint = new Uri(pairing.Origin + Path, UriKind.Absolute);
            CapWire.Require(endpoint.AbsoluteUri == pairing.Origin + Path);
            signedAt = Math.Max(pairing.IssuedAt, identity.RestoredTime);
            active = identity.RestoredLease;
            pollUnknown = identity.RestoredMode == "polling";
            completionSent = identity.RestoredMode == "finishing";
            checkRequired = active != null;
            if (active != null)
            {
                issueId = active.IssueId;
                cardVersion = active.CardVersion;
                fences.Add(active.JobId, active.FencingToken);
                nonces.Add(active.Nonce);
            }
            var handler = new HttpClientHandler
            {
                AllowAutoRedirect = false,
                UseProxy = false,
                UseCookies = false,
                UseDefaultCredentials = false,
                Credentials = null,
                PreAuthenticate = false,
                ClientCertificateOptions = ClientCertificateOption.Manual,
                SslProtocols = SslProtocols.Tls12,
                AutomaticDecompression = DecompressionMethods.None,
                MaxResponseHeadersLength = 8
            };
            handler.ClientCertificates.Clear();
            http = CreateHttpClient(handler);
        }

        private static HttpClient CreateHttpClient(HttpMessageHandler handler)
        {
            return new HttpClient(handler)
            {
                Timeout = TimeSpan.FromMilliseconds(TimeoutMs),
                MaxResponseContentBufferSize = CapWire.Limit
            };
        }

        internal Task<CapReply> ConfirmAsync(CancellationToken token)
        {
            return ExchangeAsync("confirm", null, null, token);
        }

        internal Task<CapReply> PollAsync(CancellationToken token)
        {
            return ExchangeAsync("poll", null, null, token);
        }

        internal Task<CapReply> CheckAsync(CapLease lease, CancellationToken token)
        {
            return ExchangeAsync("check", lease, null, token);
        }

        internal Task<CapReply> CompleteAsync(CapLease lease, CapResult result, CancellationToken token)
        {
            return ExchangeAsync("complete", lease, result, token);
        }

        private void Checkpoint()
        {
            string mode = pollUnknown ? "polling" : completionSent ? "finishing" : active != null ? "leased" : "ready";
            // A write failure at either boundary requires stopping and reconciling the saved record.
            storageFailed = true;
            identity.Save(active, mode, signedAt, SaveRecovery);
            storageFailed = false;
        }

        private async Task<CapReply> ExchangeAsync(string action, CapLease lease, CapResult result, CancellationToken token)
        {
            CapWire.Require(Interlocked.CompareExchange(ref busy, 1, 0) == 0);
            try
            {
                token.ThrowIfCancellationRequested();
                CapWire.Require(!disposed && !storageFailed && confirmed == (action != "confirm")
                    && (action == "confirm" || !pollUnknown && active == lease)
                    && signedAt + elapsed.ElapsedMilliseconds < pairing.ExpiresAt);
                if (action == "check" || action == "complete") CapWire.Require(lease != null);
                if (action == "complete")
                    CapWire.Require(result != null && !completionSent && !checkRequired
                        && signedAt + elapsed.ElapsedMilliseconds < lease.ExpiresAt);

                // Ambiguity is sticky until an authenticated receipt. Never sign a second completion.
                if (action == "poll") pollUnknown = true;
                if (action == "complete") completionSent = true;
                if (lease != null) checkRequired = true;
                if (action != "check") Checkpoint();

                token.ThrowIfCancellationRequested();
                // A synchronous recovery write may have consumed the remaining lifetime.
                CapWire.Require(!disposed && signedAt + elapsed.ElapsedMilliseconds <
                    (action == "complete" ? lease.ExpiresAt : pairing.ExpiresAt));
                CapWire request = identity.Request(pairing, action, lease, result);
                var roundTrip = Stopwatch.StartNew();
                string json = await PostAsync(request.Json(), token).ConfigureAwait(false);
                var reply = new CapReply(json, pairing, request, lease);
                token.ThrowIfCancellationRequested();
                CapWire.Require(!disposed && reply.IssuedAt >= signedAt && roundTrip.ElapsedMilliseconds < TimeoutMs);
                if (action == "confirm")
                {
                    // Activation never clears a saved lease or an unresolved poll.
                    confirmed = reply.Status == "confirmed";
                }
                else if (reply.Status == "leased")
                {
                    CapWire.Require(reply.IssuedAt + roundTrip.ElapsedMilliseconds < reply.Lease.ExpiresAt);
                    if (completionSent)
                        throw new InvalidOperationException("尚未查到完成回执。请稍后核对，勿重复提交。");
                    if (action == "poll")
                    {
                        CapWire.Require(issueId == null || issueId == reply.Lease.IssueId
                            && cardVersion == reply.Lease.CardVersion);
                        int previous;
                        fences.TryGetValue(reply.Lease.JobId, out previous);
                        CapWire.Require(reply.Lease.FencingToken > previous && nonces.Add(reply.Lease.Nonce));
                        fences[reply.Lease.JobId] = reply.Lease.FencingToken;
                        issueId = reply.Lease.IssueId;
                        cardVersion = reply.Lease.CardVersion;
                    }
                    active = reply.Lease;
                }
                else
                {
                    active = null;
                    completionSent = false;
                }
                // Keep server ordering independent from the conservative estimate of remaining time.
                signedAt = reply.IssuedAt;
                elapsed = roundTrip;
                if (action != "confirm")
                {
                    pollUnknown = false;
                    checkRequired = false;
                }
                if (action != "check" || reply.Status != "leased") Checkpoint();
                return reply;
            }
            finally
            {
                Interlocked.Exchange(ref busy, 0);
            }
        }

        private async Task<string> PostAsync(string body, CancellationToken token)
        {
            using (var request = new HttpRequestMessage(HttpMethod.Post, endpoint))
            using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(token))
            {
                deadline.CancelAfter(TimeoutMs);
                request.Headers.ConnectionClose = true;
                request.Headers.ExpectContinue = false;
                request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body));
                request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
                using (HttpResponseMessage response = await http.SendAsync(request,
                    HttpCompletionOption.ResponseHeadersRead, deadline.Token).ConfigureAwait(false))
                {
                    CapWire.Require(response.StatusCode == HttpStatusCode.OK && response.Content != null
                        && response.RequestMessage.RequestUri == endpoint);
                    var headers = response.Content.Headers;
                    var type = headers.ContentType;
                    CapWire.Require((!headers.ContentLength.HasValue || headers.ContentLength.Value <= CapWire.Limit)
                        && headers.ContentEncoding.Count == 0 && type != null
                        && String.Equals(type.MediaType, "application/json", StringComparison.OrdinalIgnoreCase)
                        && (type.CharSet == null || String.Equals(type.CharSet, "utf-8", StringComparison.OrdinalIgnoreCase)));
                    // Framework stream reads need an explicit abort after headers. Bound unknown-length
                    // and chunked responses too, reading at most one byte past the permitted size.
                    using (deadline.Token.Register(response.Dispose))
                    using (var stream = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                    {
                        var data = new byte[CapWire.Limit + 1];
                        int size = 0, read;
                        while ((read = await stream.ReadAsync(data, size, data.Length - size, deadline.Token)
                            .ConfigureAwait(false)) != 0)
                        {
                            size += read;
                            CapWire.Require(size <= CapWire.Limit);
                        }
                        deadline.Token.ThrowIfCancellationRequested();
                        CapWire.Require(!headers.ContentLength.HasValue || headers.ContentLength.Value == size);
                        return new UTF8Encoding(false, true).GetString(data, 0, size);
                    }
                }
            }
        }

        public void Dispose()
        {
            disposed = true;
            http.Dispose();
        }
    }
}
