using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal static partial class CsvSandbox
    {
        // Only the installed pair is runnable. Pin all components against rename,
        // and deny write/delete sharing on both images until the child has exited.
        private sealed class Package : IDisposable
        {
            private readonly List<SafeFileHandle> locks = new List<SafeFileHandle>();
            private FileStream image;
            internal string Worker { get; private set; }

            internal void Verify()
            {
                string programs = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles,
                    Environment.SpecialFolderOption.DoNotVerify);
                string root = Path.GetPathRoot(programs);
                Require(root.Length == 3 && root[1] == ':' && root[2] == '\\'
                    && GetDriveTypeW(root) == 3 && programs == Path.GetFullPath(programs));
                string directory = Path.Combine(programs, "BProject");
                string client = Path.Combine(directory, "BProject.Desktop.exe");
                Worker = Path.Combine(directory, "BProject.CsvWorker.exe");
                Pin(root, true, true);
                string part = root;
                foreach (string name in directory.Substring(root.Length).Split('\\'))
                {
                    Require(name.Length > 0);
                    part = Path.Combine(part, name);
                    Pin(part, true, false);
                }
                CheckImage(GetCurrentProcess(), client, Pin(client, false, false));
                var worker = Pin(Worker, false, false);
                // Keep the worker's read lock through launch, verification and exit.
                image = new FileStream(worker, FileAccess.Read);
                VerifyHash(image);
            }

            internal void CheckWorker(IntPtr process)
            {
                CheckImage(process, Worker, image.SafeFileHandle);
            }

            private static void VerifyHash(Stream binary)
            {
                // The build embeds the final linked worker's 64 lower-case hex SHA-256
                // bytes as a manifest resource. No runtime manifest or sidecar trust.
                const string resourceName = "BProject.CsvWorker.sha256";
                var assembly = Assembly.GetExecutingAssembly();
                var info = assembly.GetManifestResourceInfo(resourceName);
                Require(info != null && (info.ResourceLocation & ResourceLocation.Embedded) != 0);
                using (var expected = assembly.GetManifestResourceStream(resourceName))
                using (var hash = SHA256.Create())
                {
                    Require(expected != null && expected.Length == 64);
                    Require(binary.Length > 0 && binary.Length <= 16 * 1024 * 1024);
                    foreach (char c in Hex(hash.ComputeHash(binary))) Require(expected.ReadByte() == c);
                }
            }

            private SafeFileHandle Pin(string path, bool directory, bool root)
            {
                const uint OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
                const uint ReadAttributesAndControl = 0x00020080, GenericRead = 0x80000000;
                var file = CreateFileW(path, directory ? ReadAttributesAndControl : GenericRead,
                    directory ? FileShare.ReadWrite : FileShare.Read, IntPtr.Zero,
                    FileMode.Open, OpenReparsePoint | (directory ? BackupSemantics : 0), IntPtr.Zero);
                locks.Add(file);
                CheckHandle(file, false, FileTypeDisk);
                FileInfoByHandle info;
                Require(GetFileInformationByHandle(file, out info));
                Require((info.Attributes & FileAttributes.ReparsePoint) == 0 &&
                    ((info.Attributes & FileAttributes.Directory) != 0) == directory &&
                    (directory || info.Links == 1));
                var final = new StringBuilder(1024);
                uint n = GetFinalPathNameByHandleW(file, final, final.Capacity, 0);
                Require(n > 0 && n < final.Capacity && final.ToString() == @"\\?\" + path);
                CheckPermissions(file, root);
                return file;
            }

            private static bool Trusted(SecurityIdentifier sid)
            {
                return sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                    sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) ||
                    // NT SERVICE\TrustedInstaller, without any account-name lookup.
                    sid.Value == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
            }

            private static void CheckPermissions(SafeFileHandle file, bool root)
            {
                IntPtr descriptor;
                // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
                Require(GetSecurityInfo(file, 1, 5, IntPtr.Zero, IntPtr.Zero,
                    IntPtr.Zero, IntPtr.Zero, out descriptor) == 0 && descriptor != IntPtr.Zero);
                try
                {
                    byte[] data = new byte[GetSecurityDescriptorLength(descriptor)];
                    Marshal.Copy(descriptor, data, 0, data.Length);
                    CheckPermissions(new RawSecurityDescriptor(data, 0), root);
                }
                finally { LocalFree(descriptor); }
            }

            private static void CheckPermissions(RawSecurityDescriptor security, bool root)
            {
                Require(security.Owner != null && Trusted(security.Owner) &&
                    security.DiscretionaryAcl != null);
                // The volume root may let users create siblings, but never replace a
                // protected child. Below it even write-only/in-place changes are unsafe.
                const int Replace = 0x50000000 | (int)(FileSystemRights.Delete |
                    FileSystemRights.DeleteSubdirectoriesAndFiles |
                    FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership);
                int forbidden = root ? Replace : Replace | (int)FileSystemRights.Write;
                foreach (GenericAce ace in security.DiscretionaryAcl)
                {
                    if ((ace.AceFlags & AceFlags.InheritOnly) != 0) continue;
                    var entry = ace as QualifiedAce;
                    Require(entry != null);
                    if (entry.AceQualifier == AceQualifier.AccessDenied) continue;
                    Require(entry.AceQualifier == AceQualifier.AccessAllowed &&
                        ((entry.AccessMask & forbidden) == 0 || Trusted(entry.SecurityIdentifier)));
                }
            }

            public void Dispose()
            {
                if (image != null) image.Dispose();
                foreach (var file in locks) file.Dispose();
            }
        }

        private static void CheckImage(IntPtr process, string expected, SafeFileHandle pinned)
        {
            var path = new StringBuilder(1024);
            int length = path.Capacity;
            Require(QueryFullProcessImageNameW(process, 0, path, ref length) &&
                path.ToString() == expected);
            // Compare the kernel paths as well, so remapping a drive letter cannot
            // substitute another volume between verification and process creation.
            const uint VolumeNameNt = 2, ProcessNameNative = 1;
            var native = new StringBuilder(1024);
            uint n = GetFinalPathNameByHandleW(pinned, native, native.Capacity, VolumeNameNt);
            length = path.Capacity;
            Require(n > 0 && n < native.Capacity &&
                QueryFullProcessImageNameW(process, ProcessNameNative, path, ref length) &&
                path.ToString() == native.ToString());
        }
    }
}
