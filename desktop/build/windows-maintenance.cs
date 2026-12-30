// Compiled at packaging time with the Windows .NET Framework compiler. The
// installer and uninstaller each carry their own immutable list of owned paths.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

internal static class ChipGOMaintenance
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern int GetFileAttributesW(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool DeleteFileW(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool RemoveDirectoryW(string path);

    static int Attributes(string file)
    {
        int attr = GetFileAttributesW(file);
        if (attr == -1) {
            int error = Marshal.GetLastWin32Error();
            if (error != 2 && error != 3) throw new Win32Exception(error);
        }
        return attr;
    }

    // Do not kill a running job, a sibling install, the uninstaller or a tool
    // from a user workspace. The application closes its own host on update.
    static bool Running(string root)
    {
        foreach (Process process in Process.GetProcesses()) {
            using (process) {
                try {
                    string name = process.ProcessName;
                    if (!name.Equals("ChipGO", StringComparison.OrdinalIgnoreCase) &&
                        !name.Equals("node", StringComparison.OrdinalIgnoreCase) &&
                        !name.Equals("python", StringComparison.OrdinalIgnoreCase)) continue;
                    ProcessModule module = process.MainModule;
                    if (module == null) continue;
                    string exe = module.FileName;
                    if (exe.Equals(root + @"\ChipGO.exe", StringComparison.OrdinalIgnoreCase) ||
                        exe.StartsWith(root + @"\resources\", StringComparison.OrdinalIgnoreCase)) return true;
                } catch (Win32Exception) { /* another account or an exited process */ }
                  catch (InvalidOperationException) { /* process exited */ }
            }
        }
        return false;
    }

    static IEnumerable<string> Entries()
    {
        using (StreamReader input = new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream("files"))) {
            string line;
            while ((line = input.ReadLine()) != null) yield return line;
        }
    }

    // Stage on the same volume, without touching the profile or files which
    // do not belong to the product. If a rename fails, undo earlier moves.
    static void MoveProgram(string from, string to)
    {
        Stack<Action> undo = new Stack<Action>();
        try {
            foreach (string entry in Entries()) {
                string name = entry.TrimEnd('\\');
                if (name.Contains("\\")) continue;
                string a = Path.Combine(from, name), b = Path.Combine(to, name);
                int attr = Attributes(a);
                if (attr == -1) continue;
                if ((attr & 0x400) != 0) throw new IOException("Unexpected link: " + name);
                if ((attr & 16) != 0) {
                    Directory.Move(a, b);
                    undo.Push(delegate { Directory.Move(b, a); });
                } else {
                    File.Move(a, b);
                    undo.Push(delegate { File.Move(b, a); });
                }
            }
        } catch {
            foreach (Action action in undo) action();
            throw;
        }
    }

    // The build emits directories before their children. Validate the whole
    // tree before deleting any entry, never following a junction or symlink.
    static void RemoveOwned(string root)
    {
        string prefix = @"\\?\" + root + @"\";
        List<string> files = new List<string>();
        Stack<string> dirs = new Stack<string>();
        foreach (string entry in Entries()) {
            bool dir = entry.EndsWith("\\", StringComparison.Ordinal);
            string file = prefix + entry.TrimEnd('\\');
            int attr = Attributes(file);
            if (attr == -1) continue;
            if ((attr & 0x400) != 0 || ((attr & 16) != 0) != dir) throw new IOException("Unexpected link or type: " + entry);
            if (dir) dirs.Push(file); else files.Add(file);
        }

        foreach (string file in files) {
            if (!DeleteFileW(file)) {
                int error = Marshal.GetLastWin32Error();
                if (error != 2 && error != 3) throw new Win32Exception(error, file);
            }
        }
        foreach (string dir in dirs) {
            if (!RemoveDirectoryW(dir)) {
                int error = Marshal.GetLastWin32Error();
                // User-added files are not part of our inventory.
                if (error != 2 && error != 3 && error != 145) throw new Win32Exception(error, dir);
            }
        }
    }

    static int Main(string[] args)
    {
        try {
            if (args.Length != 2) return 2;
            string root = Path.GetFullPath(args[1]).TrimEnd('\\');
            if (root.Length < 4 || root[1] != ':' || root[2] != '\\' ||
                (Attributes(root) & 0x410) != 16 || !File.Exists(Path.Combine(root, "Uninstall ChipGO.exe"))) return 2;
            string previous = Path.Combine(root, ".chipgo-previous");
            if (args[0] == "rollback" || args[0] == "commit") {
                if ((Attributes(previous) & 0x410) != 16) return 2;
                if (args[0] == "rollback") {
                    RemoveOwned(root);
                    MoveProgram(previous, root);
                } else {
                    RemoveOwned(previous);
                }
                // Unknown files (for example, from a retired module) are
                // never recursively purged and cannot pollute the new app.
                if (Directory.GetFileSystemEntries(previous).Length == 0) Directory.Delete(previous);
                else Directory.Move(previous, previous + "-" + Guid.NewGuid().ToString("N"));
                return 0;
            }
            Stopwatch timer = Stopwatch.StartNew();
            while (Running(root)) {
                if (timer.ElapsedMilliseconds > 12000) return 3;
                Thread.Sleep(350);
            }
            if (args[0] == "check") return 0;
            if (args[0] == "upgrade") {
                if (Attributes(previous) != -1) return 5;
                Directory.CreateDirectory(previous);
                try { MoveProgram(root, previous); }
                catch {
                    if (Directory.GetFileSystemEntries(previous).Length == 0) Directory.Delete(previous);
                    throw;
                }
            } else if (args[0] == "remove") {
                RemoveOwned(root);
            } else return 2;
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e.Message);
            return 4;
        }
    }
}
