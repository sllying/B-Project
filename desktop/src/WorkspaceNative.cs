using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace BProject.Desktop
{
    internal sealed partial class Workspace
    {
        private const uint FileReadData = 0x1, FileTraverse = 0x20, FileReadAttributes = 0x80;
        private const uint Synchronize = 0x100000, ShareRead = 1;
        private const uint DirectoryFile = 1, SynchronousIoNonAlert = 0x20, NonDirectoryFile = 0x40;
        private const uint OpenReparsePoint = 0x200000, OpenNoRecall = 0x400000;
        private const uint ObjDontReparse = 0x1000;
        private const uint VolumeNameGuid = 1, DriveFixed = 3, FileTypeDisk = 1;
        private const int FileBasicInfo = 0, FileStandardInfo = 1, FileAttributeTagInfo = 9, FileIdInfo = 18;

        private enum OpenMode { Directory, Probe, Source }

        [StructLayout(LayoutKind.Sequential)]
        private struct UnicodeString
        {
            public ushort Length, MaximumLength;
            public IntPtr Buffer;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ObjectAttributes
        {
            public uint Length;
            public IntPtr RootDirectory, ObjectName;
            public uint Attributes;
            public IntPtr SecurityDescriptor, SecurityQualityOfService;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IoStatusBlock
        {
            public IntPtr Status, Information;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicInfo
        {
            public long Created, Accessed, Written, Changed;
            public uint Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct StandardInfo
        {
            public long AllocationSize, Length;
            public uint Links;
            public byte DeletePending, Directory;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TagInfo
        {
            public uint Attributes, ReparseTag;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IdInfo
        {
            public ulong VolumeSerial, Low, High;
        }

        [DllImport("ntdll.dll", ExactSpelling = true)]
        private static extern int NtOpenFile(out SafeFileHandle handle, uint access,
            ref ObjectAttributes attributes, out IoStatusBlock status, uint share, uint options);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint QueryDosDeviceW(string drive, StringBuilder target, int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetDriveTypeW(string root);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle,
            IntPtr name, int nameLength, IntPtr serial, IntPtr maxComponentLength, IntPtr flags,
            StringBuilder fileSystem, int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle,
            StringBuilder path, int length, uint flags);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern uint GetFileType(SafeFileHandle handle);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetHandleInformation(SafeFileHandle handle, out uint flags);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,
            int kind, out BasicInfo info, int size);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,
            int kind, out StandardInfo info, int size);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,
            int kind, out TagInfo info, int size);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,
            int kind, out IdInfo info, int size);

        // Only the volume root has an absolute NT name. Every other open resolves
        // one validated component against a pinned parent, never a DOS path.
        private static SafeFileHandle OpenHandle(SafeFileHandle parent, string name, OpenMode mode)
        {
            var buffer = GCHandle.Alloc(name, GCHandleType.Pinned);
            var descriptor = new GCHandle();
            bool addedRef = false;
            try
            {
                ushort bytes = checked((ushort)(name.Length * sizeof(char)));
                descriptor = GCHandle.Alloc(new UnicodeString {
                    Length = bytes, MaximumLength = bytes, Buffer = buffer.AddrOfPinnedObject()
                }, GCHandleType.Pinned);
                if (parent != null) parent.DangerousAddRef(ref addedRef);
                var attributes = new ObjectAttributes {
                    Length = (uint)Marshal.SizeOf(typeof(ObjectAttributes)),
                    RootDirectory = parent == null ? IntPtr.Zero : parent.DangerousGetHandle(),
                    ObjectName = descriptor.AddrOfPinnedObject(),
                    Attributes = ObjDontReparse
                };
                uint access = FileReadAttributes | Synchronize;
                if (mode == OpenMode.Directory) access |= FileTraverse;
                if (mode == OpenMode.Source) access |= FileReadData;
                // FILE_DIRECTORY_FILE rejects FILE_OPEN_NO_RECALL. Directory
                // opens only request traversal and attributes, never data.
                uint options = OpenReparsePoint | SynchronousIoNonAlert |
                    (mode == OpenMode.Directory ? DirectoryFile : NonDirectoryFile | OpenNoRecall);
                SafeFileHandle handle;
                IoStatusBlock status;
                int result = NtOpenFile(out handle, access, ref attributes, out status, ShareRead, options);
                if (result == 0 && handle != null && !handle.IsInvalid) return handle;
                if (handle != null) handle.Dispose();
                throw Denied();
            }
            finally
            {
                if (addedRef) parent.DangerousRelease();
                if (descriptor.IsAllocated) descriptor.Free();
                buffer.Free();
            }
        }
    }
}
