// Windows Setup preflight. Read-only; no dependence on a user-installed Node or a PowerShell execution policy.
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

    static bool DedicatedFolder(string folder) {
        if (String.IsNullOrWhiteSpace(folder) || folder.Length > 115 || folder.Length < 4 ||
            folder[1] != ':' || folder[2] != '\\' || !Same(Path.GetFullPath(folder), folder) ||
            !Same(Path.GetFileName(folder), Folder) || new DriveInfo(folder.Substring(0, 3)).DriveType != DriveType.Fixed) return false;
        foreach (var part in folder.Substring(3).Split('\\')) {
            if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ") || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return false;
        }
        string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), App);
        string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), Folder);
        foreach (var reserved in new [] { data, profile, Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) }) {
            if (!String.IsNullOrEmpty(reserved) && (folder + "\\").StartsWith(reserved + "\\", StringComparison.OrdinalIgnoreCase)) return false;
        }
        for (var dir = new DirectoryInfo(folder); dir != null; dir = dir.Parent) {
            try {
                var attrs = File.GetAttributes(dir.FullName);
                if ((attrs & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != FileAttributes.Directory) return false;
            } catch (DirectoryNotFoundException) {
                continue; // A first install may create missing parents.
            } catch (FileNotFoundException) {
                continue;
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

    static string Inventory(string folder, bool legacy) {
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
                } else {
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

    internal static int Validate(string action, string folder, string registered, string command,
                                 string expected, string installed, string target) {
        if ((action != "install" && action != "uninstall") || !DedicatedFolder(folder)) return UnsafePath;
        if (action == "install") {
            var parent = Directory.GetParent(folder);
            while (parent != null && !parent.Exists) parent = parent.Parent;
            if (parent == null || !CanCreate(parent.FullName, false) || (Directory.Exists(folder) && !CanCreate(folder, true))) return UnsafePath;
            var temp = new DriveInfo(Path.GetPathRoot(Path.GetTempPath()));
            var dest = new DriveInfo(Path.GetPathRoot(folder));
            const long mb = 1024 * 1024;
            if (dest.AvailableFreeSpace < 640 * mb || temp.AvailableFreeSpace < (Same(temp.Name, dest.Name) ? 1600 : 960) * mb) return NoSpace;
        }
        if (String.IsNullOrEmpty(registered)) {
            if (action != "install" || !String.IsNullOrEmpty(command) || !String.IsNullOrEmpty(installed) ||
                !String.IsNullOrEmpty(expected)) return Mismatch;
            if (Directory.Exists(folder) && Directory.GetFileSystemEntries(folder).Length != 0) return UnsafePath;
            return 0;
        }
        if (!Same(registered, folder) || !Same(command, "\"" + Path.Combine(folder, Uninstall) + "\" /currentuser") ||
            !File.Exists(Path.Combine(folder, Uninstall)) || !File.Exists(Path.Combine(folder, App + ".exe")) ||
            !File.Exists(Path.Combine(folder, @"resources\app.asar")) || !File.Exists(Path.Combine(folder, @"resources\node\node.exe"))) return Mismatch;
        Version current, next;
        if (!Version.TryParse(installed, out current) || !Version.TryParse(target, out next)) return Mismatch;
        if (action == "install" && current > next) return OlderVersion;
        bool legacy = installed == "0.2.1" && String.IsNullOrEmpty(expected);
        if (legacy) expected = LegacyFiles;
        try {
            if (String.IsNullOrEmpty(expected) || expected != Inventory(folder, legacy)) return Mismatch;
        } catch (IOException) { return InUse; }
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

    public static int Main(string[] args) {
        try {
            if (args.Length != 5) return Unknown;
            if (Process.GetProcessesByName(App).Length != 0) return InUse;
            using (var root = RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry64))
            using (var product = root.OpenSubKey(args[2]))
            using (var remove = root.OpenSubKey(args[3])) {
                string link = Get(product, "ShortcutName");
                if ((link != "" && link != "Wechat Notion Workbench" && link != "WechatNotionWorkbench") ||
                    Get(product, "MenuDirectory") != "") return Mismatch;
                return Validate(args[0], args[1], Get(product, "InstallLocation"), Get(remove, "UninstallString"),
                    Get(product, "WorkbenchFileSet"), Get(remove, "DisplayVersion"), args[4]);
            }
        } catch (Exception error) {
            Console.Error.WriteLine(error.GetType().Name);
            return Unknown; // An incomplete inspection must never permit removal.
        }
    }
}
