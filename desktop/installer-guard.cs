// Windows Setup preflight stays read-only. Only manual setup has a separate, fixed cache cleanup action.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

internal static class WorkbenchGuard {
    const string Folder = "wechat-notion-workbench";
    const string App = "WechatNotionWorkbench";
    const string Uninstall = "Uninstall WechatNotionWorkbench.exe";
    // Sorted relative file and folder names from the verified public v0.2.1 x64 payload (2747 files).
    const string LegacyFiles = "c99f77dd1c5c03c6ac6918da4388652d23c6a89e68a9f00722c4b6a55650cf8c";
    const int UnsafePath = 10, InUse = 11, Mismatch = 12, Unknown = 13, OlderVersion = 14, NoSpace = 15;
    const int NoAccess = 16, Occupied = 17, TempFull = 18, BothFull = 19;

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint mode,
                                            uint attributes, IntPtr template);

    // Test access to an existing directory without creating a probe file.
    static bool CanCreate(string directory, bool files) {
        const uint AddFile = 2, AddSubdirectory = 4, ShareAll = 7, OpenExisting = 3, BackupSemantics = 0x02000000;
        using (var handle = CreateFile(directory, files ? AddFile | AddSubdirectory : AddSubdirectory,
                                      ShareAll, IntPtr.Zero, OpenExisting, BackupSemantics, IntPtr.Zero)) {
            return !handle.IsInvalid;
        }
    }

    static bool Same(string a, string b) {
        return String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    }

#if WB_MANUAL_SETUP
    // Public x64 setups only. Accepting a new upgrade baseline must not implicitly grant deletion rights.
    static readonly Dictionary<long, string> PublishedInstallers = new Dictionary<long, string> {
        { 155302945, "011DBEFC0E54AEF1595CA8F2A8319A1BCBB0B29344D45B4ED1BB1065BE633D79" }, // 0.2.1
        { 155335506, "16E4EA029E49BDC7E46DF0C54FA3E660FC11A0B2748B65C45BBFBDDFC88C625F" }, // 0.3.0
        { 155339843, "27AB17F613D0555C1D6341B57C150B885BD8BE8CD00F9640FA8B0E1240302ED4" }  // 0.3.1
    };

    [StructLayout(LayoutKind.Sequential)]
    struct HandleInfo {
        public FileAttributes Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out HandleInfo info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, ref byte value, uint size);

    internal static int PruneLegacyCache(string local, IDictionary<long, string> published) {
        if (String.IsNullOrEmpty(local) || local.Length < 4 || local[1] != ':' || local[2] != '\\' ||
            !Same(Path.GetFullPath(local), local) || new DriveInfo(local.Substring(0, 3)).DriveType != DriveType.Fixed)
            return UnsafePath;
        string directory = Path.Combine(local, Folder + "-updater");
        string path = Path.Combine(directory, "installer.exe");
        try {
            string parent = Path.GetPathRoot(directory);
            foreach (string segment in directory.Substring(parent.Length).Split('\\')) {
                parent = Path.Combine(parent, segment);
                if ((File.GetAttributes(parent) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) !=
                    FileAttributes.Directory) return UnsafePath;
            }
        } catch (DirectoryNotFoundException) { return 0; }
          catch (FileNotFoundException) { return 0; }

        // No path-based deletion after checking a hash. Bind identity, content and disposition
        // to one exclusive handle; do not traverse a link at the leaf or remove its parent.
        const uint ReadDelete = 0x80010000, OpenExisting = 3, OpenReparsePoint = 0x00200000;
        using (var handle = CreateFile(path, ReadDelete, 0, IntPtr.Zero, OpenExisting, OpenReparsePoint, IntPtr.Zero)) {
            if (handle.IsInvalid) {
                int error = Marshal.GetLastWin32Error();
                if (error == 2 || error == 3) return 0; // file/path not found
                return error == 32 ? InUse : Unknown;
            }
            HandleInfo info;
            string expected;
            const FileAttributes unsafeFlags = FileAttributes.ReparsePoint | FileAttributes.Directory |
                FileAttributes.ReadOnly | FileAttributes.Hidden | FileAttributes.System | FileAttributes.Device;
            if (!GetFileInformationByHandle(handle, out info) || (info.Attributes & unsafeFlags) != 0 ||
                info.Links != 1 || info.SizeHigh != 0 || !published.TryGetValue(info.SizeLow, out expected)) return Mismatch;
            var resolved = new StringBuilder(512);
            uint count = GetFinalPathNameByHandle(handle, resolved, (uint)resolved.Capacity, 0);
            if (count == 0 || count >= resolved.Capacity || !Same(resolved.ToString(), @"\\?\" + path)) return UnsafePath;
            using (var stream = new FileStream(handle, FileAccess.Read, 65536))
            using (var hash = SHA256.Create()) {
                if (BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "") != expected) return Mismatch;
                const int FileDispositionInfo = 4;
                byte deleteOnClose = 1;
                return SetFileInformationByHandle(handle, FileDispositionInfo, ref deleteOnClose, 1) ? 0 : Unknown;
            }
        }
    }
#endif

    static bool DedicatedFolder(string folder, bool setup) {
        if (String.IsNullOrWhiteSpace(folder) || folder.Length > 115 || folder.Length < 4 ||
            folder[1] != ':' || folder[2] != '\\' || !Char.IsLetter(folder[0])) return false;
        var parts = folder.Substring(3).Split('\\');
        // These per-volume folders may be writable or absent on a new disk.
        // Reject setup before probing them; do not strand an older installation.
        if (setup && (Same(parts[0], "System Volume Information") || Same(parts[0], "$Recycle.Bin"))) return false;
        foreach (var part in parts) {
            if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ") || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return false;
            var stem = part.Split('.')[0].TrimEnd().ToUpperInvariant();
            if (stem == "CON" || stem == "PRN" || stem == "NUL" || stem == "AUX" ||
                (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")) && Char.IsDigit(stem[3]))) return false;
        }
        if (!Same(Path.GetFullPath(folder), folder) || !Same(Path.GetFileName(folder), Folder) ||
            new DriveInfo(folder.Substring(0, 3)).DriveType != DriveType.Fixed) return false;
        string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), App);
        string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), Folder);
        foreach (var reserved in new [] { data, profile, Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) }) {
            if (!String.IsNullOrEmpty(reserved) && (folder + "\\").StartsWith(reserved + "\\", StringComparison.OrdinalIgnoreCase)) return false;
        }
        // Never follow a junction to inspect a child while the user is still typing.
        string parent = folder.Substring(0, 3);
        foreach (var part in parts) {
            parent = Path.Combine(parent, part);
            try {
                var attrs = File.GetAttributes(parent);
                if ((attrs & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != FileAttributes.Directory) return false;
            } catch (DirectoryNotFoundException) {
                break; // A first install may create missing parents.
            } catch (FileNotFoundException) {
                break;
            }
        }
        return true;
    }

    static string Digest(string text) {
        using (var hash = SHA256.Create()) {
            return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(text))).Replace("-", "").ToLowerInvariant();
        }
    }

    // v0.2.1 promoted exactly four pre-rendered pages to .next/server/route-cache.
    // Never skip a subtree: any extra file, link or unfamiliar route still fails the inventory.
    static HashSet<string> LegacyCache() {
        const string root = "resources/workbench/.next/";
        const string routes = root + "server/route-cache/APP_PAGE/";
        var entries = new HashSet<string>(StringComparer.Ordinal) {
            root + "cache/", root + "cache/images/", root + "server/route-cache/", routes
        };
        foreach (var page in new [] { "index", "drafts", "settings", "_not-found" }) {
            var owner = page == "index" ? "/page" : "/" + page + "/page";
            var prefix = routes + Digest(owner) + "/";
            entries.Add(prefix);
            entries.Add(prefix + "$/");
            foreach (var ext in new [] { ".html", ".rsc", ".meta" }) entries.Add(prefix + "$/" + page + ext);
        }
        return entries;
    }

    static string Inventory(string folder, bool legacy, bool preview) {
        var cache = legacy ? LegacyCache() : null;
        var names = new List<string>();
        var pending = new Stack<string>();
        pending.Push(folder);
        while (pending.Count != 0) {
            foreach (var item in Directory.EnumerateFileSystemEntries(pending.Pop())) {
                var attrs = File.GetAttributes(item);
                if ((attrs & FileAttributes.ReparsePoint) != 0 || names.Count > 50000) return null;
                var relative = item.Substring(folder.Length + 1).Replace('\\', '/');
                if (Same(relative, Uninstall)) continue;
                if ((attrs & FileAttributes.Directory) != 0) {
                    pending.Push(item);
                    relative += "/";
                } else if (!preview) {
                    if ((attrs & FileAttributes.ReadOnly) != 0) return null;
                    using (var handle = CreateFile(item, 0x10000 /* DELETE */, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
                        if (handle.IsInvalid) throw new IOException("Cannot remove a program file.");
                    }
                }
                if (cache != null && cache.Contains(relative)) continue;
                names.Add(relative);
            }
        }
        names.Sort(StringComparer.Ordinal);
        return Digest(String.Join("\n", names));
    }

    // Both the editable wizard and the final write gate use the same thresholds.
    // nsExec reads an ASCII summary: no paths, user names or localized decimals.
    internal static int CheckSpace(string dest, long free, string temp, long scratch, bool preview) {
        const int output = 640, staging = 960;
        bool shared = Same(dest, temp);
        int needed = shared ? output + staging : output;
        if (preview) {
            Console.Write("{0}: {1} / {2} MiB", dest[0], free, needed);
            if (!shared) Console.Write("     {0}: {1} / {2} MiB", temp[0], scratch, staging);
        }
        if (!shared && scratch < staging) return free < needed ? BothFull : TempFull;
        return free < needed ? NoSpace : 0;
    }

    internal static int Validate(string action, string folder, string registered, string command,
                                 string expected, string installed, string target) {
        bool preview = action == "inspect";
        bool setup = action != "uninstall";
        if ((setup && !preview && action != "install") || !DedicatedFolder(folder, setup)) return UnsafePath;
        if (setup) {
            var parent = Directory.GetParent(folder);
            while (parent != null && !parent.Exists) parent = parent.Parent;
            if (parent == null || !CanCreate(parent.FullName, false) || (Directory.Exists(folder) && !CanCreate(folder, true))) return NoAccess;
            var temp = new DriveInfo(Path.GetPathRoot(Path.GetTempPath()));
            var dest = new DriveInfo(Path.GetPathRoot(folder));
            const long mb = 1024 * 1024;
            int space = CheckSpace(dest.Name, dest.AvailableFreeSpace / mb, temp.Name, temp.AvailableFreeSpace / mb, preview);
            if (space != 0) return space;
        }
        if (String.IsNullOrEmpty(registered)) {
            if (!setup || !String.IsNullOrEmpty(command) || !String.IsNullOrEmpty(installed) ||
                !String.IsNullOrEmpty(expected)) return Mismatch;
            if (Directory.Exists(folder)) {
                using (var entries = Directory.EnumerateFileSystemEntries(folder).GetEnumerator()) {
                    if (entries.MoveNext()) return Occupied;
                }
            }
            return 0;
        }
        if (!Same(registered, folder) || !Same(command, "\"" + Path.Combine(folder, Uninstall) + "\" /currentuser") ||
            !File.Exists(Path.Combine(folder, Uninstall)) || !File.Exists(Path.Combine(folder, App + ".exe")) ||
            !File.Exists(Path.Combine(folder, @"resources\app.asar")) || !File.Exists(Path.Combine(folder, @"resources\node\node.exe"))) return Mismatch;
        Version current, next;
        if (!Version.TryParse(installed, out current) || !Version.TryParse(target, out next)) return Mismatch;
        if (setup && current > next) return OlderVersion;
        bool legacy = installed == "0.2.1" && String.IsNullOrEmpty(expected);
        if (legacy) expected = LegacyFiles;
        try {
            if (String.IsNullOrEmpty(expected) || expected != Inventory(folder, legacy, preview)) return Mismatch;
        } catch (IOException) { return InUse; }
        // The read-only page checks names; keep delete-access and file-lock checks at the final gate.
        if (preview) return 0;
        foreach (var exe in new [] { App + ".exe", @"resources\node\node.exe" }) {
            try {
                using (File.Open(Path.Combine(folder, exe), FileMode.Open, FileAccess.Read, FileShare.None)) { }
            } catch (IOException) { return InUse; }
        }
        return 0;
    }

    static string Get(RegistryKey key, string name) {
        return key == null ? "" : (string)key.GetValue(name, "", RegistryValueOptions.DoNotExpandEnvironmentNames);
    }

    // A skipped desktop shortcut must not give the stock uninstaller ownership
    // of an unrelated file with the same name. Never save or launch the link.
    static int CheckShortcut(string path, string executable, bool removing) {
        if (!Same(Path.GetExtension(path), ".lnk") || !Same(Path.GetFileName(executable), App + ".exe")) return Mismatch;
        var attrs = File.GetAttributes(path);
        if ((attrs & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return Mismatch;
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
        dynamic link = shell.CreateShortcut(path);
        if (!Same((string)link.TargetPath, executable) || !String.IsNullOrEmpty((string)link.Arguments)) return Mismatch;
        if (!removing) return 0;
        if ((attrs & FileAttributes.ReadOnly) != 0) return InUse;
        // Request DELETE access without marking the link for deletion.
        using (var handle = CreateFile(path, 0x10000, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            return handle.IsInvalid ? InUse : 0;
        }
    }

    public static int Main(string[] args) {
        try {
#if WB_MANUAL_SETUP
            if (args.Length == 1 && args[0] == "prune-legacy-cache")
                return PruneLegacyCache(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), PublishedInstallers);
#endif
            if (args.Length == 3 && (args[0] == "check-shortcut" || args[0] == "inspect-removal"))
                return CheckShortcut(args[1], args[2], args[0] == "inspect-removal");
            if (args.Length != 5) return Unknown;
            if (args[0] != "inspect" && Process.GetProcessesByName(App).Length != 0) return InUse;
            using (var root = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64))
            using (var product = root.OpenSubKey(args[2]))
            using (var remove = root.OpenSubKey(args[3])) {
                string link = Get(product, "ShortcutName");
                if ((link != "" && link != "Wechat Notion Workbench" && link != "WechatNotionWorkbench") ||
                    Get(product, "MenuDirectory") != "") return Mismatch;
                return Validate(args[0], args[1], Get(product, "InstallLocation"), Get(remove, "UninstallString"),
                    Get(product, "WorkbenchFileSet"), Get(remove, "DisplayVersion"), args[4]);
            }
        } catch (UnauthorizedAccessException) { return NoAccess; }
          catch (ArgumentException) { return UnsafePath; }
          catch (Exception error) {
            Console.Error.WriteLine(error.GetType().Name);
            return Unknown; // An incomplete inspection must never permit removal.
        }
    }
}
