using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    // One locally approved directory, one directly selected file at a time.
    // No path, handle or persistent identity belongs in the device protocol.
    internal sealed partial class Workspace : IDisposable
    {
        private const long MaxBytes = 10L * 1024 * 1024;
        private readonly object gate = new object();
        private readonly List<SafeFileHandle> folders = new List<SafeFileHandle>();
        private readonly string directory;
        private string device, volume;
        private ulong serial;
        private SafeFileHandle source;
        private string sourceName, sourceStamp;

        private Workspace(string directory)
        {
            this.directory = ValidatePath(directory);
        }

        internal string DirectoryPath { get { return directory; } }
        internal bool IsClosed { get { return Identity == null; } }

        // Only for the local binding record. Protect the path and this value
        // together with the binding, scope and generation (CurrentUser DPAPI).
        internal string Identity { get; private set; }

        internal static Workspace Open(string directory)
        {
            var workspace = new Workspace(directory);
            try
            {
                workspace.Identity = workspace.Walk(true);
                workspace.Verify();
                return workspace;
            }
            catch
            {
                workspace.Dispose();
                throw Denied();
            }
        }

        // Only Open is for a new grant. Never fall back to it on restore.
        internal static Workspace Reopen(string directory, string expectedIdentity)
        {
            Require(expectedIdentity != null && expectedIdentity.Length == 43);
            Workspace workspace = Open(directory);
            if (workspace.Identity == expectedIdentity) return workspace;
            workspace.Dispose();
            throw Denied();
        }

        internal FileStream OpenCsv(string selectedAbsoluteFile)
        {
            string path = ValidatePath(selectedAbsoluteFile);
            int split = path.LastIndexOf('\\');
            Require(path.Substring(0, split) == directory);
            string name = path.Substring(split + 1);
            Require(name.Length > 4 && name.EndsWith(".csv", StringComparison.OrdinalIgnoreCase));

            lock (gate)
            {
                Require(source == null || source.IsClosed);
                Verify();
                var parent = folders[folders.Count - 1];
                try
                {
                    // Probe attributes without requesting data (including for
                    // offline placeholders). Check the actual read handle too.
                    using (var probe = OpenHandle(parent, name, OpenMode.Probe))
                    {
                        sourceName = volume + path.Substring(3);
                        sourceStamp = Inspect(probe, sourceName, false);
                        source = OpenHandle(parent, name, OpenMode.Source);
                        Verify();
                        // Keep this stream open through the final Verify. The
                        // caller owns it and must never reopen by filename.
                        return new FileStream(source, FileAccess.Read, 4096, false);
                    }
                }
                catch
                {
                    CloseSource();
                    throw Denied();
                }
            }
        }

        internal void Verify()
        {
            lock (gate)
            {
                try
                {
                    Require(folders.Count > 1 && Walk(false) == Identity);
                    if (source != null && !source.IsClosed)
                        Require(Inspect(source, sourceName, false) == sourceStamp);
                }
                catch
                {
                    // Losing a pin or an identity check permanently closes the grant.
                    Dispose();
                    throw Denied();
                }
            }
        }

        private string Walk(bool acquire)
        {
            Require(Environment.Is64BitProcess);
            string current = DiskDevice(directory.Substring(0, 2));
            if (acquire) device = current;
            Require(current == device);

            var identity = new StringBuilder("workspace/1\0").Append(directory);
            string expected = null;
            string[] parts = directory.Substring(3).Split('\\');
            for (int i = 0; i <= parts.Length; ++i)
            {
                bool root = i == 0;
                var parent = root ? null : folders[i - 1];
                string component = root ? device + "\\" : parts[i - 1];
                if (acquire) folders.Add(OpenHandle(parent, component, OpenMode.Directory));
                var handle = folders[i];
                if (root)
                {
                    if (acquire)
                    {
                        volume = FinalName(handle);
                        serial = ReadId(handle).VolumeSerial;
                    }
                    CheckVolume(handle);
                    expected = volume;
                    identity.Append('\0').Append(volume);
                }
                else expected += (i == 1 ? "" : "\\") + component;

                string stamp = Inspect(handle, expected, true);
                if (!acquire)
                {
                    // Confirm that the name still resolves to this object and
                    // that access remains valid, even with the original pins.
                    using (var probe = OpenHandle(parent, component, OpenMode.Directory))
                        Require(Inspect(probe, expected, true) == stamp);
                }
                identity.Append('\0').Append(stamp);
            }
            Require(DiskDevice(directory.Substring(0, 2)) == device);
            using (var hash = new SHA256Cng())
            {
                byte[] digest = hash.ComputeHash(Encoding.Unicode.GetBytes(identity.ToString()));
                return Convert.ToBase64String(digest).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            }
        }

        private void CheckVolume(SafeFileHandle root)
        {
            Guid guid;
            Require(volume.Length == 49 && volume.StartsWith(@"\\?\Volume{", StringComparison.Ordinal) &&
                volume.EndsWith(@"}\", StringComparison.Ordinal) &&
                Guid.TryParseExact(volume.Substring(10, 38), "B", out guid) &&
                DiskDevice(volume.Substring(4, volume.Length - 5)) == device &&
                GetDriveTypeW(volume) == DriveFixed);
            var fs = new StringBuilder(32);
            Require(GetVolumeInformationByHandleW(root, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero,
                IntPtr.Zero, fs, fs.Capacity) && (fs.ToString() == "NTFS" || fs.ToString() == "ReFS"));
        }

        // Reject network mappings, SUBST, device aliases and redirected roots
        // before any open. Never resolve a user-supplied path with Win32.
        private static string DiskDevice(string drive)
        {
            const string prefix = @"\Device\HarddiskVolume";
            var target = new StringBuilder(1024);
            Require(QueryDosDeviceW(drive, target, target.Capacity) != 0);
            string value = target.ToString();
            Require(value.StartsWith(prefix, StringComparison.Ordinal) && value.Length > prefix.Length);
            for (int i = prefix.Length; i < value.Length; ++i)
                Require(value[i] >= '0' && value[i] <= '9');
            return value;
        }

        private static string FinalName(SafeFileHandle handle)
        {
            var result = new StringBuilder(512);
            uint size = GetFinalPathNameByHandleW(handle, result, result.Capacity, VolumeNameGuid);
            Require(size > 0 && size < result.Capacity && size == result.Length);
            return result.ToString();
        }

        private static IdInfo ReadId(SafeFileHandle handle)
        {
            IdInfo id;
            Require(GetFileInformationByHandleEx(handle, FileIdInfo, out id, Marshal.SizeOf(typeof(IdInfo))));
            Require(id.VolumeSerial != 0 && (id.Low != 0 || id.High != 0));
            return id;
        }

        private string Inspect(SafeFileHandle handle, string expected, bool isDirectory)
        {
            uint flags;
            Require(GetHandleInformation(handle, out flags) && flags == 0 && GetFileType(handle) == FileTypeDisk);
            BasicInfo basic;
            StandardInfo standard;
            TagInfo tag;
            Require(GetFileInformationByHandleEx(handle, FileBasicInfo, out basic, Marshal.SizeOf(typeof(BasicInfo))));
            Require(GetFileInformationByHandleEx(handle, FileStandardInfo, out standard, Marshal.SizeOf(typeof(StandardInfo))));
            Require(GetFileInformationByHandleEx(handle, FileAttributeTagInfo, out tag, Marshal.SizeOf(typeof(TagInfo))));

            // An allowlist also rejects unknown attributes, cloud recall/pin
            // flags, offline, virtual, device, encrypted and reparse objects.
            FileAttributes allowed = FileAttributes.ReadOnly | FileAttributes.Archive |
                FileAttributes.Normal | FileAttributes.NotContentIndexed | FileAttributes.Compressed;
            if (isDirectory) allowed |= FileAttributes.Directory;
            if (expected == volume) allowed |= FileAttributes.System | FileAttributes.Hidden;
            Require(tag.ReparseTag == 0 && tag.Attributes == basic.Attributes &&
                (basic.Attributes & ~(uint)allowed) == 0 && standard.DeletePending == 0 && standard.Links == 1 &&
                (standard.Directory != 0) == isDirectory &&
                ((basic.Attributes & (uint)FileAttributes.Directory) != 0) == isDirectory);
            if (!isDirectory)
                Require(standard.Length > 0 && standard.Length <= MaxBytes);
            IdInfo id = ReadId(handle);
            Require(id.VolumeSerial == serial && FinalName(handle) == expected);
            string stamp = String.Format(CultureInfo.InvariantCulture, "{0:x16}{1:x16}{2:x16}{3:x16}",
                serial, id.Low, id.High, basic.Created);
            if (isDirectory) return stamp;
            return stamp + String.Format(CultureInfo.InvariantCulture, "{0:x16}{1:x16}{2:x16}",
                standard.Length, basic.Written, basic.Changed);
        }

        // Fold only a DOS drive letter. Every directory component and file name
        // must still match the pinned object's name exactly.
        internal static string NormalizeDrive(string path)
        {
            if (path.Length >= 3 && path[1] == ':' && path[2] == '\\' && path[0] >= 'a' && path[0] <= 'z')
                return Char.ToUpperInvariant(path[0]) + path.Substring(1);
            return path;
        }

        private static string ValidatePath(string path)
        {
            Require(!String.IsNullOrEmpty(path) && path.Length > 3 && path.Length < 248 &&
                path[1] == ':' && path[2] == '\\' &&
                ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')));
            foreach (string part in path.Substring(3).Split('\\'))
            {
                Require(part.Length != 0 && part.Trim() == part && part[part.Length - 1] != '.' &&
                    part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0);
                foreach (char c in part)
                    Require(!Char.IsControl(c) && !Char.IsSurrogate(c) &&
                        Char.GetUnicodeCategory(c) != UnicodeCategory.Format);

                string stem = part.Split('.')[0].TrimEnd().ToUpperInvariant();
                Require(stem != "CON" && stem != "PRN" && stem != "AUX" && stem != "NUL" &&
                    stem != "CONIN$" && stem != "CONOUT$" && stem != "CLOCK$");
                if (stem.Length == 4 && (stem.StartsWith("COM", StringComparison.Ordinal) ||
                    stem.StartsWith("LPT", StringComparison.Ordinal)))
                    Require("0123456789¹²³".IndexOf(stem[3]) < 0);
            }
            return NormalizeDrive(path);
        }

        private static void Require(bool ok)
        {
            if (!ok) throw Denied();
        }

        private static IOException Denied()
        {
            return new IOException("无法安全核验工作目录或 CSV 文件，请转人工处理。");
        }

        private void CloseSource()
        {
            if (source != null) source.Dispose();
            source = null;
            sourceName = sourceStamp = null;
        }

        public void Dispose()
        {
            lock (gate)
            {
                CloseSource();
                for (int i = folders.Count - 1; i >= 0; --i) folders[i].Dispose();
                folders.Clear();
                Identity = null;
            }
        }
    }
}
