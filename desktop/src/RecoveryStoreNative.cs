using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal static partial class RecoveryStore
    {
        private const uint ReadAttributes = 0x80, ReadControl = 0x20000, Synchronize = 0x100000;
        private const uint Traverse = 0x20, ReadData = 1, WriteData = 2, DeleteAccess = 0x10000;
        private const uint FileOpen = 1, FileCreate = 2, FileOpenIf = 3;
        private const uint DirectoryFile = 1, NonDirectoryFile = 0x40, Synchronous = 0x20;
        private const uint OpenReparsePoint = 0x200000, OpenNoRecall = 0x400000, WriteThrough = 2;
        private const uint DontReparse = 0x1000, CaseInsensitive = 0x40;
        private const int NotFound = unchecked((int)0xc0000034); // STATUS_OBJECT_NAME_NOT_FOUND only

        // This path is never passed to a Win32 path-based open. In particular, do
        // not resolve a mapped drive, UNC prefix, alternate stream, or relative name.
        private static void ValidatePath(string path)
        {
            Require(!String.IsNullOrEmpty(path) && path.Length > 3 && path.Length < 248 &&
                path[1] == ':' && path[2] == '\\' &&
                (path[0] >= 'A' && path[0] <= 'Z' || path[0] >= 'a' && path[0] <= 'z'));
            foreach (string part in path.Substring(3).Split('\\'))
            {
                Require(part.Length != 0 && part.Trim() == part && part[part.Length - 1] != '.' &&
                    part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0);
                foreach (char c in part) Require(!Char.IsControl(c) && !Char.IsSurrogate(c));
            }
        }

        private sealed partial class Slot : IDisposable
        {
            private const string Folder = "BProject.Desktop.cap1";
            private readonly List<SafeFileHandle> pins = new List<SafeFileHandle>();
            private readonly StringBuilder context = new StringBuilder(Format);
            private SecurityIdentifier user;
            private SafeFileHandle directory;
            private string prefix;
            private ulong volume;

            internal bool Open(bool create)
            {
                Require(Environment.Is64BitProcess && Environment.UserInteractive);
                using (var impersonation = WindowsIdentity.GetCurrent(true))
                using (var identity = WindowsIdentity.GetCurrent())
                {
                    var principal = new WindowsPrincipal(identity);
                    Require(impersonation == null && identity.IsAuthenticated && !identity.IsSystem &&
                        !identity.IsAnonymous && !principal.IsInRole(WindowsBuiltInRole.Administrator) &&
                        principal.IsInRole(new SecurityIdentifier(WellKnownSidType.InteractiveSid, null)) &&
                        !principal.IsInRole(new SecurityIdentifier(WellKnownSidType.ServiceSid, null)) &&
                        !principal.IsInRole(new SecurityIdentifier(WellKnownSidType.BatchSid, null)));
                    user = identity.User;
                }
                string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData,
                    Environment.SpecialFolderOption.DoNotVerify);
                ValidatePath(local);
                string device = DiskDevice(local.Substring(0, 2));
                context.Append('\0').Append(user.Value).Append('\0').Append(local);

                // Pin each ancestor, including hidden AppData. No intermediate
                // path lookup can follow a replacement junction or directory.
                Pin(device + "\\", false, false);
                foreach (string component in local.Substring(3).Split('\\')) Pin(component, false, false);
                if (!Pin(Folder, true, create)) return false;
                Require(DiskDevice(local.Substring(0, 2)) == device);
                using (var pending = OpenRelative(directory, Pending, ReadAttributes, FileOpen,
                    NonDirectoryFile | OpenNoRecall, FileShare.None, null, true))
                    Require(pending == null);
                return true;
            }

            private bool Pin(string name, bool privateFolder, bool create)
            {
                // Deny delete sharing on all components. Allow the filesystem to
                // open the target directory itself during an in-directory rename.
                SafeFileHandle child = OpenRelative(directory, name, Traverse,
                    create ? FileOpenIf : FileOpen, DirectoryFile, FileShare.ReadWrite,
                    create ? PrivateDescriptor(user) : null, privateFolder && !create);
                if (child == null) return false;
                pins.Add(child);
                if (directory == null)
                {
                    prefix = FinalName(child);
                    Guid id;
                    Require(prefix.Length == 49 && prefix.StartsWith(@"\\?\Volume{", StringComparison.Ordinal) &&
                        prefix.EndsWith(@"}\", StringComparison.Ordinal) &&
                        Guid.TryParseExact(prefix.Substring(10, 38), "B", out id) &&
                        DiskDevice(prefix.Substring(4, prefix.Length - 5)) + "\\" == name &&
                        GetDriveTypeW(prefix) == 3);
                    var fs = new StringBuilder(32);
                    Require(GetVolumeInformationByHandleW(child, IntPtr.Zero, 0, IntPtr.Zero,
                        IntPtr.Zero, IntPtr.Zero, fs, fs.Capacity) && (fs.ToString() == "NTFS" || fs.ToString() == "ReFS"));
                    context.Append('\0').Append(prefix);
                }
                else prefix += name + "\\";
                string expected = directory == null ? prefix : prefix.TrimEnd('\\');
                context.Append('\0').Append(Inspect(child, expected, true, privateFolder));
                directory = child;
                return true;
            }

            internal SafeFileHandle OpenRecord(bool clear)
            {
                return OpenRelative(directory, FileName, ReadData | (clear ? DeleteAccess : 0), FileOpen,
                    NonDirectoryFile | OpenNoRecall, FileShare.None, null, true);
            }

            internal SafeFileHandle CreatePending()
            {
                return OpenRelative(directory, Pending, ReadData | WriteData | DeleteAccess, FileCreate,
                    NonDirectoryFile | OpenNoRecall | WriteThrough, FileShare.None, PrivateDescriptor(user), false);
            }

            internal byte[] Entropy(SafeFileHandle file, string name)
            {
                string stamp = Inspect(file, prefix + name, false, true);
                return Utf8.GetBytes(context.ToString() + "\0" + stamp);
            }

            private string Inspect(SafeFileHandle file, string expected, bool folder, bool restricted)
            {
                FileId id;
                FileInfo info;
                Require(GetFileType(file) == 1 && FinalName(file) == expected);
                Require(GetFileInformationByHandle(file, out info));
                CheckObject(info.Attributes, info.Links, folder);
                Require(GetFileInformationByHandleEx(file, 18, out id, Marshal.SizeOf(typeof(FileId))));
                Require(id.Volume != 0 && (id.Low != 0 || id.High != 0));
                if (directory == null) volume = id.Volume;
                Require(id.Volume == volume);
                CheckPermissions(Security(file), user, restricted);
                return String.Format(System.Globalization.CultureInfo.InvariantCulture,
                    "{0:x16}{1:x16}{2:x16}", id.Volume, id.Low, id.High);
            }

            internal void Rename(SafeFileHandle source, SafeFileHandle previous)
            {
                // FILE_RENAME_INFORMATION on x64. Keep the target relative to the
                // pinned private directory and retain the original source handle.
                byte[] name = Encoding.Unicode.GetBytes(FileName);
                var data = new byte[20 + name.Length];
                data[0] = previous != null ? (byte)1 : (byte)0;
                BitConverter.GetBytes(directory.DangerousGetHandle().ToInt64()).CopyTo(data, 8);
                BitConverter.GetBytes(name.Length).CopyTo(data, 16);
                name.CopyTo(data, 20);
                IoStatus status;
                // A normal NT rename needs the destination closed. Keep its exclusive
                // handle until the new bytes are durable and the rename fully prepared.
                // The user-only directory, process mutex and CREATE_NEW stage remain.
                if (previous != null) previous.Dispose();
                int result = NtSetInformationFile(source, out status, data, data.Length, 10);
                GC.KeepAlive(directory);
                Require(result == 0);
            }

            public void Dispose()
            {
                for (int i = pins.Count - 1; i >= 0; --i) pins[i].Dispose();
            }
        }

        private static string DiskDevice(string name)
        {
            const string prefix = @"\Device\HarddiskVolume";
            var target = new StringBuilder(1024);
            Require(QueryDosDeviceW(name, target, target.Capacity) != 0);
            string device = target.ToString();
            Require(device.StartsWith(prefix, StringComparison.Ordinal) && device.Length > prefix.Length);
            for (int i = prefix.Length; i < device.Length; i++) Require(device[i] >= '0' && device[i] <= '9');
            return device;
        }

        private static string FinalName(SafeFileHandle handle)
        {
            var path = new StringBuilder(512);
            uint n = GetFinalPathNameByHandleW(handle, path, path.Capacity, 1); // VOLUME_NAME_GUID
            Require(n > 0 && n < path.Capacity && n == path.Length);
            return path.ToString();
        }

        private static void CheckObject(FileAttributes attributes, uint links, bool folder)
        {
            const FileAttributes allowed = FileAttributes.Normal | FileAttributes.Archive |
                FileAttributes.Directory | FileAttributes.Hidden | FileAttributes.System |
                FileAttributes.ReadOnly | FileAttributes.NotContentIndexed | FileAttributes.Compressed;
            Require((attributes & ~allowed) == 0 && links == 1 &&
                ((attributes & FileAttributes.Directory) != 0) == folder);
        }

        private static byte[] PrivateDescriptor(SecurityIdentifier user)
        {
            var acl = new RawAcl(2, 1);
            acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
                (int)FileSystemRights.FullControl, user, false, null));
            var descriptor = new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent |
                ControlFlags.DiscretionaryAclProtected, user, null, null, acl);
            var data = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(data, 0);
            return data;
        }

        private static bool Trusted(SecurityIdentifier sid, SecurityIdentifier user)
        {
            return sid == user || sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) ||
                sid.Value == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"; // TrustedInstaller
        }

        private static void CheckPermissions(RawSecurityDescriptor sd, SecurityIdentifier user, bool restricted)
        {
            RawAcl acl = sd.DiscretionaryAcl;
            Require(sd.Owner != null && Trusted(sd.Owner, user) && acl != null &&
                (sd.ControlFlags & ControlFlags.DiscretionaryAclPresent) != 0);
            if (restricted)
            {
                Require(sd.Owner == user && acl.Count == 1 &&
                    (sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0);
                var entry = acl[0] as CommonAce;
                Require(entry != null && !entry.IsCallback && entry.AceFlags == AceFlags.None &&
                    entry.AceQualifier == AceQualifier.AccessAllowed && entry.SecurityIdentifier == user &&
                    entry.AccessMask == (int)FileSystemRights.FullControl);
                return;
            }

            // Parent ACLs may allow other users to create siblings, but not to
            // take ownership, replace an ancestor or delete the protected child.
            const int replace = 0x50000000 | (int)(FileSystemRights.Delete |
                FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions |
                FileSystemRights.TakeOwnership | FileSystemRights.WriteAttributes);
            foreach (GenericAce ace in acl)
            {
                if ((ace.AceFlags & AceFlags.InheritOnly) != 0) continue;
                var entry = ace as QualifiedAce;
                Require(entry != null && (entry.AceQualifier == AceQualifier.AccessDenied ||
                    entry.AceQualifier == AceQualifier.AccessAllowed &&
                    ((entry.AccessMask & replace) == 0 || Trusted(entry.SecurityIdentifier, user))));
            }
        }

        private static RawSecurityDescriptor Security(SafeFileHandle handle)
        {
            IntPtr pointer;
            Require(GetSecurityInfo(handle, 1, 5, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero,
                out pointer) == 0 && pointer != IntPtr.Zero);
            try
            {
                var bytes = new byte[GetSecurityDescriptorLength(pointer)];
                Marshal.Copy(pointer, bytes, 0, bytes.Length);
                return new RawSecurityDescriptor(bytes, 0);
            }
            finally { LocalFree(pointer); }
        }

        private static SafeFileHandle OpenRelative(SafeFileHandle parent, string name, uint access,
            uint disposition, uint options, FileShare sharing, byte[] security, bool optional)
        {
            var buffer = GCHandle.Alloc(name, GCHandleType.Pinned);
            GCHandle text = default(GCHandle), acl = default(GCHandle);
            try
            {
                ushort length = checked((ushort)(name.Length * sizeof(char)));
                text = GCHandle.Alloc(new UnicodeString {
                    Length = length, MaximumLength = length, Buffer = buffer.AddrOfPinnedObject()
                }, GCHandleType.Pinned);
                if (security != null) acl = GCHandle.Alloc(security, GCHandleType.Pinned);
                var attributes = new ObjectAttributes {
                    Length = (uint)Marshal.SizeOf(typeof(ObjectAttributes)),
                    Parent = parent == null ? IntPtr.Zero : parent.DangerousGetHandle(),
                    Name = text.AddrOfPinnedObject(), Flags = DontReparse | CaseInsensitive,
                    Security = security == null ? IntPtr.Zero : acl.AddrOfPinnedObject()
                };
                SafeFileHandle result;
                IoStatus status;
                int code = NtCreateFile(out result, access | ReadAttributes | ReadControl | Synchronize,
                    ref attributes, out status, IntPtr.Zero, 0, sharing, disposition,
                    options | OpenReparsePoint | Synchronous, IntPtr.Zero, 0);
                GC.KeepAlive(parent);
                if (code == 0 && result != null && !result.IsInvalid) return result;
                if (result != null) result.Dispose();
                if (optional && code == NotFound) return null;
                throw Failure();
            }
            finally
            {
                if (acl.IsAllocated) acl.Free();
                if (text.IsAllocated) text.Free();
                buffer.Free();
            }
        }

        private static byte[] Read(SafeFileHandle file)
        {
            long length;
            Require(GetFileSizeEx(file, out length) && length > 4 && length <= MaxFile);
            var bytes = new byte[(int)length];
            int count;
            Require(ReadFile(file, bytes, bytes.Length, out count, IntPtr.Zero) && count == bytes.Length);
            return bytes;
        }

        private static void WriteAndFlush(SafeFileHandle file, byte[] bytes)
        {
            int count;
            Require(WriteFile(file, bytes, bytes.Length, out count, IntPtr.Zero) &&
                count == bytes.Length && FlushFileBuffers(file) &&
                SetFilePointerEx(file, 0, IntPtr.Zero, 0));
        }

        private static void Delete(SafeFileHandle file)
        {
            IoStatus status;
            Require(NtSetInformationFile(file, out status, new byte[] { 1 }, 1, 13) == 0); // FileDispositionInformation
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }

        [StructLayout(LayoutKind.Sequential)]
        private struct ObjectAttributes
        {
            public uint Length;
            public IntPtr Parent, Name;
            public uint Flags;
            public IntPtr Security, Quality;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IoStatus { public IntPtr Status, Information; }

        [StructLayout(LayoutKind.Sequential)]
        private struct FileId { public ulong Volume, Low, High; }

        [StructLayout(LayoutKind.Sequential)]
        private struct FileInfo
        {
            public FileAttributes Attributes;
            public uint CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh;
            public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }

        [DllImport("ntdll.dll", ExactSpelling = true)]
        private static extern int NtCreateFile(out SafeFileHandle handle, uint access,
            ref ObjectAttributes attributes, out IoStatus status, IntPtr allocationSize,
            uint fileAttributes, FileShare share, uint disposition, uint options, IntPtr ea, uint eaLength);

        [DllImport("ntdll.dll", ExactSpelling = true)]
        private static extern int NtSetInformationFile(SafeFileHandle file, out IoStatus status,
            byte[] data, int length, int informationClass);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint QueryDosDeviceW(string drive, StringBuilder target, int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetDriveTypeW(string root);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, IntPtr name,
            int nameLength, IntPtr serial, IntPtr componentLength, IntPtr flags, StringBuilder fs, int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder name, int length, uint flags);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern uint GetFileType(SafeFileHandle file);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out FileId info, int size);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileSizeEx(SafeFileHandle file, out long length);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool ReadFile(SafeFileHandle file, [Out] byte[] bytes, int length,
            out int count, IntPtr overlapped);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool WriteFile(SafeFileHandle file, byte[] bytes, int length,
            out int count, IntPtr overlapped);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool FlushFileBuffers(SafeFileHandle file);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool SetFilePointerEx(SafeFileHandle file, long distance, IntPtr position, uint method);

        [DllImport("advapi32.dll", ExactSpelling = true)]
        private static extern uint GetSecurityInfo(SafeFileHandle file, int objectType, int flags,
            IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);

        [DllImport("advapi32.dll", ExactSpelling = true)]
        private static extern int GetSecurityDescriptorLength(IntPtr descriptor);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern IntPtr LocalFree(IntPtr pointer);
    }
}
