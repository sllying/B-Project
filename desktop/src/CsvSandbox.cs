using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal sealed class CsvSummary
    {
        internal long Bytes { get; private set; }
        internal string Sha256 { get; private set; }
        internal int Rows { get; private set; }
        internal int Columns { get; private set; }

        internal CsvSummary(long bytes, string sha256, int rows, int columns)
        {
            Bytes = bytes;
            Sha256 = sha256;
            Rows = rows;
            Columns = columns;
        }
    }

    internal static partial class CsvSandbox
    {
        private const int MaxBytes = 10 * 1024 * 1024;
        private const int MaxOutput = 90; // BP1 10485760 <64 hex> 100000 4096 LF
        private const int DeadlineMs = 15000;
        private const string Unavailable = "本机 CSV 检查未通过或无法验证隔离，已停止检查。请转人工处理。";
        private static int active;

        private static void Require(bool ok)
        {
            if (!ok) throw new InvalidOperationException(Unavailable);
        }

        // The caller owns the verified read-only stream and the lease cancellation token.
        // Never reconstruct a path or include an underlying exception in a receipt.
        internal static Task<CsvSummary> InspectAsync(FileStream source, CancellationToken token)
        {
            if (token.IsCancellationRequested) return Task.FromCanceled<CsvSummary>(token);
            return Task.Factory.StartNew(delegate
            {
                Require(Interlocked.CompareExchange(ref active, 1, 0) == 0);
                try
                {
                    token.ThrowIfCancellationRequested();
                    var clock = Stopwatch.StartNew();
                    using (var stop = CancellationTokenSource.CreateLinkedTokenSource(token))
                    {
                        stop.CancelAfter(DeadlineMs);
                        VerifyCaller();
                        Require(source != null && source.CanRead && !source.CanWrite &&
                            source.CanSeek && source.Position == 0 && !source.IsAsync);
                        long size = source.Length;
                        Require(size > 0 && size <= MaxBytes);
                        CheckHandle(source.SafeFileHandle, false, FileTypeDisk);
                        using (var package = new Package())
                        {
                            package.Verify();
                            var result = Run(package, source, size, clock, stop.Token);
                            Require(clock.ElapsedMilliseconds < DeadlineMs);
                            stop.Token.ThrowIfCancellationRequested();
                            return result;
                        }
                    }
                }
                catch (Exception)
                {
                    token.ThrowIfCancellationRequested();
                    throw new InvalidOperationException(Unavailable);
                }
                finally
                {
                    Interlocked.Exchange(ref active, 0);
                }
            }, token, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        }

        private static void CheckHandle(SafeFileHandle handle, bool inherited, uint type)
        {
            uint flags;
            Require(!handle.IsInvalid && GetFileType(handle) == type &&
                GetHandleInformation(handle, out flags) && flags == (inherited ? 1u : 0u));
        }

        private static string Hex(byte[] value)
        {
            return BitConverter.ToString(value).Replace("-", "").ToLowerInvariant();
        }

        private static string Send(FileStream source, long size, SafeFileHandle input, CancellationToken stop)
        {
            byte[] block = new byte[32768];
            try
            {
                using (var hash = SHA256.Create())
                {
                    for (long sent = 0; sent < size;)
                    {
                        stop.ThrowIfCancellationRequested();
                        int n = source.Read(block, 0, (int)Math.Min(size - sent, block.Length));
                        Require(n > 0);
                        stop.ThrowIfCancellationRequested();
                        int written;
                        Require(WriteFile(input, block, n, out written, IntPtr.Zero) && written == n);
                        hash.TransformBlock(block, 0, n, null, 0);
                        sent += n;
                    }
                    Require(source.Position == size && source.Length == size);
                    hash.TransformFinalBlock(block, 0, 0);
                    return Hex(hash.Hash);
                }
            }
            finally
            {
                Array.Clear(block, 0, block.Length);
            }
        }

        // The worker has exited and its only write handle is closed. Successful output
        // fits in the pipe buffer. Never pump arbitrary streams or wait on a stray writer.
        private static CsvSummary Receive(SafeFileHandle output, long size, string digest)
        {
            int available, read;
            Require(PeekNamedPipe(output, IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero)
                && available > 0 && available <= MaxOutput);
            byte[] data = new byte[available];
            Require(ReadFile(output, data, data.Length, out read, IntPtr.Zero) && read == data.Length);
            return Parse(data, size, digest);
        }

        private static CsvSummary Parse(byte[] data, long size, string digest)
        {
            Require(data.Length <= MaxOutput && size > 0 && size <= MaxBytes);
            var fields = Regex.Match(Encoding.ASCII.GetString(data),
                @"\ABP1 ([1-9][0-9]{0,7}) ([0-9a-f]{64}) ([1-9][0-9]{0,5}) ([1-9][0-9]{0,3})\n\z",
                RegexOptions.CultureInvariant);
            Require(fields.Success && fields.Groups[1].Value == size.ToString(CultureInfo.InvariantCulture)
                && fields.Groups[2].Value == digest);
            int rows = int.Parse(fields.Groups[3].Value, CultureInfo.InvariantCulture);
            int columns = int.Parse(fields.Groups[4].Value, CultureInfo.InvariantCulture);
            Require(rows <= 100000 && columns <= 4096 && rows <= size && (long)rows * columns <= size + 1);
            return new CsvSummary(size, digest, rows, columns);
        }
    }
}
