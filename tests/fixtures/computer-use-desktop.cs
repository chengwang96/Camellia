using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

internal static class ComputerUseDesktopFixture
{
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll")] private static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] private static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    private static string ClipboardText()
    {
        if (!IsClipboardFormatAvailable(13) || !OpenClipboard(IntPtr.Zero)) return null;
        try
        {
            var handle = GetClipboardData(13);
            if (handle == IntPtr.Zero) return "";
            var pointer = GlobalLock(handle);
            if (pointer == IntPtr.Zero) return "";
            try { return Marshal.PtrToStringUni(pointer) ?? ""; }
            finally { GlobalUnlock(handle); }
        }
        finally { CloseClipboard(); }
    }

    private static string Snapshot()
    {
        var hwnd = GetForegroundWindow();
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        POINT point;
        GetCursorPos(out point);
        var clipboard = ClipboardText();
        return string.Format("{0}|{1}|{2}|{3}|{4}", hwnd.ToInt64(), pid, point.X, point.Y,
            clipboard == null ? "<unavailable>" : Convert.ToBase64String(Encoding.UTF8.GetBytes(clipboard)));
    }

    private static int Compare(string before)
    {
        var start = before.Split('|');
        var current = Snapshot().Split('|');
        Console.Write(string.Join(",", new[] {
            "foreground=" + (start[0] == current[0] && start[1] == current[1]),
            "cursor=" + (start[2] == current[2] && start[3] == current[3]),
            "clipboard=" + (start[4] == current[4]),
        }));
        return 0;
    }

    private static int State(long rawHwnd)
    {
        var hwnd = new IntPtr(rawHwnd);
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        Console.Write(string.Format("{0}|{1}|{2}|{3}", rawHwnd, pid, IsIconic(hwnd),
            GetForegroundWindow() == hwnd));
        return 0;
    }

    private static int RunFixture(string output)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var form = new Form())
        {
            form.Text = "Camellia computer-use fixture";
            form.ShowInTaskbar = false;
            form.StartPosition = FormStartPosition.Manual;
            form.Bounds = new Rectangle(240, 180, 520, 260);
            var input = new TextBox { Multiline = true, Dock = DockStyle.Fill, Text = "foreground input" };
            form.Controls.Add(input);
            form.Shown += delegate
            {
                SetForegroundWindow(form.Handle);
                input.Focus();
                File.WriteAllText(output, form.Handle.ToInt64().ToString());
            };
            Application.Run(form);
        }
        return 0;
    }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 0) return 2;
        var command = args[0].ToLowerInvariant();
        if (command == "fixture" && args.Length > 1) return RunFixture(args[1]);
        if (command == "snapshot") { Console.Write(Snapshot()); return 0; }
        if (command == "compare" && args.Length > 1) return Compare(args[1]);
        if (command == "state" && args.Length > 1) return State(long.Parse(args[1]));
        if (command == "minimize" && args.Length > 1)
            return ShowWindow(new IntPtr(long.Parse(args[1])), 6) ? 0 : 1;
        if (command == "restore" && args.Length > 1)
            return ShowWindow(new IntPtr(long.Parse(args[1])), 9) ? 0 : 1;
        if (command == "foreground" && args.Length > 1)
            return SetForegroundWindow(new IntPtr(long.Parse(args[1]))) ? 0 : 1;
        Console.Error.WriteLine("usage: computer-use-desktop snapshot|compare <s>|state <hwnd>|minimize <hwnd>|restore <hwnd>|foreground <hwnd>|fixture <output>");
        return 2;
    }
}
