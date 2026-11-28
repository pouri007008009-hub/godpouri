using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class GodpouriFileIdentity
{
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Modified;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, IntPtr buffer, uint size);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct RenameInfo
    {
        public byte ReplaceExisting;
        public IntPtr Root;
        public uint Length;
        public char FirstCharacter;
    }

    private static FileInfo Inspect(SafeFileHandle handle, string path, bool directory)
    {
        FileInfo info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        var resolved = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandle(handle, resolved, (uint)resolved.Capacity, 0);
        if (length == 0 || length >= resolved.Capacity) throw new IOException("Unresolved file");
        if (!String.Equals(resolved.ToString(), @"\\?\" + Path.GetFullPath(path), StringComparison.OrdinalIgnoreCase) ||
            (info.Attributes & 0x400) != 0 || (!directory && (info.Links != 1 || (info.Attributes & 0x10) != 0)))
            throw new IOException("The selected path changed");
        return info;
    }

    public static void Check(SafeFileHandle handle, string path, string volume, string inode)
    {
        FileInfo info = Inspect(handle, path, false);
        ulong id = ((ulong)info.IndexHigh << 32) | info.IndexLow;
        // اسم یکسان به‌تنهایی کافی نیست. فایل بازشده باید همون شناسه‌ای رو داشته باشه که پل دیده بود.
        if (info.Volume.ToString(CultureInfo.InvariantCulture) != volume || id.ToString(CultureInfo.InvariantCulture) != inode)
            throw new IOException("The selected file changed");
    }

    public static SafeFileHandle Hold(string path, bool directory, bool willWrite, bool willRemove)
    {
        uint access = directory ? 0x80u : 0x80000000u;
        if (willWrite) access |= 0x40000000u;
        if (willRemove) access |= 0x10000u;
        uint share = directory ? 3u : (willWrite || willRemove ? 0u : 1u);
        var handle = CreateFile(path, access, share, IntPtr.Zero, 3, directory ? 0x02200000u : 0x00200000u, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); throw new IOException("Selection is busy or unavailable"); }
        try { Inspect(handle, path, directory); return handle; }
        catch { handle.Dispose(); throw; }
    }

    public static string Identity(SafeFileHandle handle, string path, bool directory) {
        var info = Inspect(handle, path, directory);
        ulong index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
        return info.Volume.ToString(CultureInfo.InvariantCulture) + ":" + index.ToString(CultureInfo.InvariantCulture);
    }

    public static SafeFileHandle CreateForMove(string path) {
        var handle = CreateFile(path, 0xc0010000u, 0u, IntPtr.Zero, 1u, 0x00200000u, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); throw new IOException("Cannot stage local file"); }
        try { Inspect(handle, path, false); return handle; }
        catch { handle.Dispose(); throw; }
    }

    private sealed class Directories : IDisposable {
        public readonly List<SafeFileHandle> Items = new List<SafeFileHandle>();
        public void Dispose() {
            for (int i = Items.Count - 1; i >= 0; i--) Items[i].Dispose();
        }
    }

    public static IDisposable HoldDirectories(string path) {
        var chain = new Stack<string>();
        for (var folder = new DirectoryInfo(path); folder.Parent != null; folder = folder.Parent)
            chain.Push(folder.FullName);
        var result = new Directories();
        try {
            while (chain.Count != 0) result.Items.Add(Hold(chain.Pop(), true, false, false));
            return result;
        } catch { result.Dispose(); throw; }
    }

    public static void CheckDirectory(string root, string volume, string inode) {
        using (var handle = Hold(root, true, false, false)) {
            var info = Inspect(handle, root, true);
            ulong id = ((ulong)info.IndexHigh << 32) | info.IndexLow;
            if (info.Volume.ToString(CultureInfo.InvariantCulture) != volume || id.ToString(CultureInfo.InvariantCulture) != inode)
                throw new IOException("Registered folder changed");
        }
    }

    public static void DeleteSelected(SafeFileHandle source)
    {
        IntPtr buffer = Marshal.AllocHGlobal(1);
        try {
            Marshal.WriteByte(buffer, 1);
            if (!SetFileInformationByHandle(source, 4, buffer, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    public static void MoveSelected(SafeFileHandle source, string destination)
    {
        byte[] name = Encoding.Unicode.GetBytes(Path.GetFullPath(destination));
        int offset = Marshal.OffsetOf(typeof(RenameInfo), "FirstCharacter").ToInt32();
        byte[] data = new byte[offset + name.Length + sizeof(char)];
        BitConverter.GetBytes(name.Length).CopyTo(data, Marshal.OffsetOf(typeof(RenameInfo), "Length").ToInt32());
        name.CopyTo(data, offset);
        IntPtr buffer = Marshal.AllocHGlobal(data.Length);
        try {
            Marshal.Copy(data, 0, buffer, data.Length);
            if (!SetFileInformationByHandle(source, 3, buffer, (uint)data.Length)) throw new Win32Exception(Marshal.GetLastWin32Error());
            Inspect(source, destination, false);
        } finally { Marshal.FreeHGlobal(buffer); }
    }
}
