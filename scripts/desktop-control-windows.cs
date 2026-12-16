// .NET Framework console helper. Serial UTF-8 JSON lines, one process per turn.
// One request in, one reply out. Input is posted only to the window the frame was
// captured from; every input re-verifies identity, geometry, focus and pixels first.
// x/y on click are PNG pixels from its top left; frame.x/y/width/height are physical
// screen pixels of the whole window (including its frame).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace Alpha
{
    public class DesktopFailure : Exception
    {
        public DesktopFailure(string message) : base(message) { }
    }

    public class DesktopFrame
    {
        public string app { get; set; }
        public long pid { get; set; }
        public long windowId { get; set; }
        public double x { get; set; }
        public double y { get; set; }
        public double width { get; set; }
        public double height { get; set; }
        public int pixelWidth { get; set; }
        public int pixelHeight { get; set; }
        public long capturedAt { get; set; }
        public string sha256 { get; set; }
        public int[] fingerprint { get; set; }
    }

    public class DesktopRequest
    {
        public string action { get; set; }
        public string app { get; set; }
        public double? x { get; set; }
        public double? y { get; set; }
        public string text { get; set; }
        public int[] codes { get; set; }
        public bool keypadEnter { get; set; }
        public int? holdMs { get; set; }
        public double? toX { get; set; }
        public double? toY { get; set; }
        public string button { get; set; }
        public string modifier { get; set; }
        public int count { get; set; }
        public string direction { get; set; }
        public int ticks { get; set; }
        public DesktopFrame frame { get; set; }
    }

    public static class Desktop
    {
        const int SW_RESTORE = 9;
        const uint GA_ROOT = 2;
        const uint GW_OWNER = 4;
        const int GWL_STYLE = -16;
        const int GWL_EXSTYLE = -20;
        const int WS_DISABLED = 0x08000000;
        const int WS_EX_TOOLWINDOW = 0x00000080;
        const uint INPUT_MOUSE = 0;
        const uint INPUT_KEYBOARD = 1;
        const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        const uint MOUSEEVENTF_LEFTUP = 0x0004;
        const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
        const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
        const uint MOUSEEVENTF_XDOWN = 0x0080, MOUSEEVENTF_XUP = 0x0100;
        const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000;
        const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        const uint KEYEVENTF_KEYUP = 0x0002;
        const uint KEYEVENTF_UNICODE = 0x0004;
        const uint PW_RENDERFULLCONTENT = 2;
        const int MAX_PIXELS = 2048;
        const int MAX_PNG = 4 * 1024 * 1024;
        const int MAX_TEXT = 4096;
        const long MAX_AGE_MS = 60000;

        static readonly string Stale = "画面已变化或过期；请重新 inspect 并根据新图决定操作。";
        static readonly string Focus = "不能确认目标窗口或控件正获得焦点；请关闭菜单/弹窗，前置目标窗口并重新 inspect。";
        static readonly string Covered = "目标被遮挡或不在可操作区域；请移开遮挡、露出窗口并重新 inspect。";
        static readonly string Missing = "找不到该应用的可见窗口；请打开窗口、取消最小化后重试。";
        static readonly string Held = "请松开修饰键和鼠标按钮，重新 inspect 后重试。";
        static readonly string Sent = "已发送部分或全部输入；请先 inspect 核对，勿重复发送。";

        static bool posted;

        [StructLayout(LayoutKind.Sequential)]
        struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        struct POINT { public int X; public int Y; }

        [StructLayout(LayoutKind.Sequential)]
        struct GUITHREADINFO
        {
            public uint cbSize;
            public uint flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Explicit)]
        struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct INPUT
        {
            public uint type;
            public InputUnion data;
        }

        delegate bool EnumWindowsProc(IntPtr window, IntPtr param);

        [DllImport("user32.dll")]
        static extern bool EnumWindows(EnumWindowsProc proc, IntPtr param);
        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        [DllImport("user32.dll")]
        static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")]
        static extern int GetWindowLong(IntPtr window, int index);
        [DllImport("user32.dll")]
        static extern IntPtr GetWindow(IntPtr window, uint command);
        [DllImport("user32.dll")]
        static extern bool GetWindowRect(IntPtr window, out RECT rect);
        [DllImport("user32.dll")]
        static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
        [DllImport("user32.dll")]
        static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        static extern IntPtr GetAncestor(IntPtr window, uint flags);
        [DllImport("user32.dll")]
        static extern IntPtr WindowFromPoint(POINT point);
        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")]
        static extern void SwitchToThisWindow(IntPtr window, bool altTab);
        [DllImport("user32.dll")]
        static extern bool BringWindowToTop(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool ShowWindow(IntPtr window, int command);
        [DllImport("user32.dll")]
        static extern IntPtr SetFocus(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool AttachThreadInput(uint attach, uint to, bool attachFlag);
        [DllImport("user32.dll")]
        static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
        [DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")]
        static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")]
        static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")]
        static extern bool GetCursorPos(out POINT point);
        [DllImport("user32.dll")]
        static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("user32.dll")]
        static extern uint GetDpiForSystem();
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")]
        static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")]
        static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("kernel32.dll")]
        static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll")]
        static extern IntPtr GetStdHandle(int handle);
        [DllImport("kernel32.dll")]
        static extern bool PeekNamedPipe(IntPtr pipe, IntPtr buffer, uint size, IntPtr read, IntPtr available, IntPtr remaining);
        [DllImport("user32.dll")]
        static extern uint MapVirtualKey(uint code, uint mapType);

        class Target
        {
            public IntPtr Window;
            public uint Pid;
        }

        static long Now()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        public static int Main()
        {
            var input = new BufferedStream(Console.OpenStandardInput());
            var output = Console.OpenStandardOutput();
            var utf8 = new UTF8Encoding(false);
            var serializer = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
            var buffer = new byte[65536];
            // Keep stdin open for cancellation via PeekNamedPipe. Never execute a partial line at EOF.
            int length = 0;
            while (true)
            {
                int next = input.ReadByte();
                if (next < 0) return 0;
                if (next != 10)
                {
                    if (length >= buffer.Length - 1)
                    {
                        var error = utf8.GetBytes("请求过大；请勿回传 image，分段发送文本。");
                        Console.OpenStandardError().Write(error, 0, error.Length);
                        return 1;
                    }
                    buffer[length++] = (byte)next;
                    continue;
                }
                string reply = RunJson(utf8.GetString(buffer, 0, length), serializer);
                length = 0;
                byte[] bytes = utf8.GetBytes(reply + "\n");
                output.Write(bytes, 0, bytes.Length);
                output.Flush();
            }
        }

        static string RunJson(string json, JavaScriptSerializer serializer)
        {
            posted = false;
            string message;
            try
            {
                DesktopRequest request = serializer.Deserialize<DesktopRequest>(json);
                return serializer.Serialize(Run(request));
            }
            catch (DesktopFailure failure) { message = failure.Message; }
            catch (Exception error)
            {
                message = "桌面请求失败；请检查窗口状态后重试（" + error.GetType().Name + "）。";
            }
            return serializer.Serialize(new { error = new { message = (posted ? Sent : string.Empty) + message } });
        }

        static Dictionary<string, object> Run(DesktopRequest request)
        {
            string action = Validate(request);
            Aware();
            if (action == "open")
            {
                Target opened = Resolve(request.app, true);
                // A starting app can hand its window over or take a moment to activate.
                for (int pass = 0; pass < 2; pass++)
                {
                    Activate(opened);
                    Dictionary<string, object> reply = Settle(request.app, opened);
                    if (RootForeground() == opened.Window) return reply;
                    opened = Resolve(request.app, false);
                }
                throw new DesktopFailure(Focus);
            }
            Target target = Resolve(request.app, false);
            if (action == "inspect") return Snapshot(request.app, target, Now());

            DesktopFrame frame = request.frame;
            if (frame == null || frame.app != request.app) throw new DesktopFailure("输入必须原样附带该应用上次返回的 frame。");
            CheckFrame(frame);
            if (target.Pid != frame.pid || WindowId(target.Window) != frame.windowId) throw new DesktopFailure(Stale);
            Match(frame, target);
            Post(request, target);
            CheckConnected();
            Thread.Sleep(60);
            return Settle(request.app, target);
        }

        // Encode the exact stable capture (or the last frame of an animation).
        static Dictionary<string, object> Settle(string app, Target target)
        {
            Dictionary<string, object> shot = Snapshot(app, target, Now(), false);
            foreach (int delay in new int[] { 50, 90 })
            {
                Thread.Sleep(delay);
                string previous = (string)((Dictionary<string, object>)shot["frame"])["sha256"];
                shot = Snapshot(app, target, Now(), previous: previous);
                if (shot.ContainsKey("image")) return shot;
            }
            Thread.Sleep(150);
            return Snapshot(app, target, Now());
        }

        static string Validate(DesktopRequest request)
        {
            if (request == null) throw new DesktopFailure("需要一个 JSON 请求对象。");
            string action = request.action;
            if (action != "open" && action != "inspect" && action != "click" && action != "type" && action != "key" &&
                action != "move" && action != "scroll" && action != "drag") throw new DesktopFailure("不支持的窗口操作。");
            if (request.holdMs.HasValue && ((action != "key" && !(action == "click" && request.count == 1)) ||
                request.holdMs < 1 || request.holdMs > 3000)) throw new DesktopFailure("无效的长按请求。");
            if (request.modifier != null && ((action != "click" && action != "drag" && action != "scroll") ||
                (request.modifier != "ctrl" && request.modifier != "shift" && request.modifier != "alt")))
                throw new DesktopFailure("无效的修饰键。");
            if (request.button != null && action != "click" && action != "drag") throw new DesktopFailure("无效的鼠标按钮。");
            if ((action == "click" || action == "drag") && request.button != "left" && request.button != "right" && request.button != "middle" &&
                request.button != "x1" && request.button != "x2")
                throw new DesktopFailure("无效的鼠标按钮。");
            if (action == "click" && (request.count < 1 || request.count > 3)) throw new DesktopFailure("无效的点击次数。");
            if (action == "scroll" && (request.ticks < 1 || request.ticks > 20 || (request.direction != "left" && request.direction != "right" &&
                request.direction != "up" && request.direction != "down"))) throw new DesktopFailure("无效的滚动请求。");
            if (action == "key" && (request.codes == null || request.codes.Length < 1 || request.codes.Length > 4))
                throw new DesktopFailure("无效的按键。");
            string app = request.app;
            if (string.IsNullOrEmpty(app) || app.Length > 200 || app.Trim(' ') != app || app == "." || app == ".." ||
                app.IndexOfAny(new char[] { '\\', '/', ':', '*', '?', '"', '<', '>', '|', '\0' }) >= 0)
                throw new DesktopFailure("需要单个应用进程名，例如 notepad.exe。");
            return action;
        }

        static void CheckFrame(DesktopFrame frame)
        {
            long now = Now();
            if (frame.pid <= 0 || frame.pid > 0x7fffffffL) throw new DesktopFailure(Stale);
            if (frame.windowId <= 0 || frame.windowId > 0xffffffffL) throw new DesktopFailure(Stale);
            if (!(frame.width > 0) || !(frame.height > 0)) throw new DesktopFailure(Stale);
            if (frame.pixelWidth <= 0 || frame.pixelWidth > MAX_PIXELS || frame.pixelHeight <= 0 || frame.pixelHeight > MAX_PIXELS)
                throw new DesktopFailure(Stale);
            if (frame.capturedAt <= 0 || frame.capturedAt > now || frame.capturedAt < now - MAX_AGE_MS) throw new DesktopFailure(Stale);
            if (frame.sha256 == null || frame.sha256.Length != 64) throw new DesktopFailure(Stale);
        }

        static void Aware()
        {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch (Exception) { try { SetProcessDPIAware(); } catch (Exception) { } }
            try { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
            catch (Exception) { }
        }

        static long WindowId(IntPtr window)
        {
            return window.ToInt64();
        }

        static IntPtr RootForeground()
        {
            IntPtr foreground = GetForegroundWindow();
            return foreground == IntPtr.Zero ? IntPtr.Zero : GetAncestor(foreground, GA_ROOT);
        }

        static List<uint> Pids(string stem)
        {
            List<uint> pids = new List<uint>();
            Process[] processes;
            try { processes = Process.GetProcessesByName(stem); }
            catch (Exception) { return pids; }
            foreach (Process process in processes)
            {
                try { pids.Add((uint)process.Id); }
                catch (Exception) { }
                finally { process.Dispose(); }
            }
            return pids;
        }

        // Windows has no bundle identity: the topmost ordinary window of a process
        // whose image name matches is the target. EnumWindows yields front to back.
        static Target Resolve(string app, bool launch)
        {
            string stem = app.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? app.Substring(0, app.Length - 4) : app;
            Target target = FirstWindow(stem);
            if (target != null) return target;
            if (!launch) throw new DesktopFailure(Missing);
            try
            {
                ProcessStartInfo info = new ProcessStartInfo(app);
                info.UseShellExecute = true;
                Process.Start(info);
            }
            catch (Exception)
            {
                throw new DesktopFailure("目标未运行或找不到此应用；请确认应用名称并重新发起任务。");
            }
            for (int attempt = 0; attempt < 100; attempt++)
            {
                Thread.Sleep(100);
                target = FirstWindow(stem);
                if (target != null) return target;
            }
            throw new DesktopFailure("目标应用没有出现可见窗口；请手动打开该应用的窗口后重新发起任务。");
        }

        static Target FirstWindow(string stem)
        {
            List<uint> pids = Pids(stem);
            if (pids.Count == 0) return null;
            Target found = null;
            EnumWindows(delegate(IntPtr window, IntPtr param)
            {
                if (!IsWindowVisible(window) || IsIconic(window)) return true;
                if (GetWindow(window, GW_OWNER) != IntPtr.Zero) return true;
                uint pid;
                GetWindowThreadProcessId(window, out pid);
                if (!pids.Contains(pid)) return true;
                if ((GetWindowLong(window, GWL_STYLE) & WS_DISABLED) != 0) return true;
                if ((GetWindowLong(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0) return true;
                RECT rect;
                if (!GetWindowRect(window, out rect)) return true;
                if (rect.Right - rect.Left <= 0 || rect.Bottom - rect.Top <= 0) return true;
                found = new Target();
                found.Window = window;
                found.Pid = pid;
                return false;
            }, IntPtr.Zero);
            return found;
        }

        static void Activate(Target target)
        {
            if (IsIconic(target.Window)) ShowWindow(target.Window, SW_RESTORE);
            if (RootForeground() == target.Window) return;
            IntPtr foreground = GetForegroundWindow();
            uint ignored;
            uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out ignored);
            uint currentThread = GetCurrentThreadId();
            bool attached = false;
            try
            {
                if (foregroundThread != 0 && foregroundThread != currentThread)
                    attached = AttachThreadInput(currentThread, foregroundThread, true);
                BringWindowToTop(target.Window);
                SetForegroundWindow(target.Window);
                try { SetFocus(target.Window); }
                catch (Exception) { }
            }
            finally
            {
                if (attached) AttachThreadInput(currentThread, foregroundThread, false);
            }
            for (int attempt = 0; attempt < 30; attempt++)
            {
                if (RootForeground() == target.Window) return;
                Thread.Sleep(100);
            }
            // Some windows refuse SetForegroundWindow but still honor this one.
            try { SwitchToThisWindow(target.Window, true); }
            catch (Exception) { }
            for (int attempt = 0; attempt < 20; attempt++)
            {
                if (RootForeground() == target.Window) return;
                Thread.Sleep(100);
            }
            throw new DesktopFailure("应用未前置或没有可见窗口；请手动前置并打开文稿后 inspect。");
        }

        static RECT WindowBounds(Target target)
        {
            RECT rect;
            uint pid;
            if (GetWindowThreadProcessId(target.Window, out pid) == 0 || pid != target.Pid ||
                !IsWindowVisible(target.Window) || IsIconic(target.Window) || !GetWindowRect(target.Window, out rect))
                throw new DesktopFailure(Stale);
            return rect;
        }

        static Dictionary<string, object> Snapshot(string app, Target target, long capturedAt, bool encode = true, string previous = null, DesktopFrame match = null)
        {
            CheckConnected();
            RECT rect = WindowBounds(target);
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0) throw new DesktopFailure(Missing);
            Bitmap captured = Capture(rect, width, height, target.Window);
            Bitmap scaled = null;
            try
            {
                // Do not return or compare a capture made while the target moved or was replaced.
                RECT current = WindowBounds(target);
                if (rect.Left != current.Left || rect.Top != current.Top || rect.Right != current.Right || rect.Bottom != current.Bottom)
                    throw new DesktopFailure(Stale);
                double scale = Math.Min(1.0, (double)MAX_PIXELS / Math.Max(width, height));
                scaled = scale == 1 ? captured : Resize(captured, Math.Max(1, (int)Math.Round(width * scale)), Math.Max(1, (int)Math.Round(height * scale)));
                // Large PNGs may have been reduced further. Reproduce those resize
                // steps for pixel comparison without encoding another PNG.
                for (int pass = 0; match != null && pass < 3 && scaled.Width > match.pixelWidth; pass++)
                    scaled = Downscale(scaled, captured);
                byte[] raster = Raster(scaled);
                string hash = Digest(raster);
                if (previous != null && hash != previous) encode = false;
                byte[] png = encode ? Encode(scaled) : null;
                // Escalate the downscale instead of failing: the model needs a frame.
                for (int pass = 0; encode && png.Length > MAX_PNG; pass++)
                {
                    if (pass >= 3) throw new DesktopFailure("PNG 超过 4 MiB；请缩小窗口后重试。");
                    scaled = Downscale(scaled, captured);
                    raster = Raster(scaled);
                    hash = Digest(raster);
                    png = Encode(scaled);
                }
                Dictionary<string, object> frame = new Dictionary<string, object>();
                frame["app"] = app;
                frame["pid"] = (long)target.Pid;
                frame["windowId"] = WindowId(target.Window);
                frame["x"] = (double)rect.Left;
                frame["y"] = (double)rect.Top;
                frame["width"] = (double)width;
                frame["height"] = (double)height;
                frame["pixelWidth"] = scaled.Width;
                frame["pixelHeight"] = scaled.Height;
                frame["capturedAt"] = capturedAt;
                frame["sha256"] = hash;
                if (encode || match != null) frame["fingerprint"] = Fingerprint(scaled, raster);
                Dictionary<string, object> reply = new Dictionary<string, object>();
                reply["frame"] = frame;
                if (encode) reply["image"] = Convert.ToBase64String(png);
                return reply;
            }
            finally
            {
                if (scaled != null && scaled != captured) scaled.Dispose();
                captured.Dispose();
            }
        }

        static Bitmap Downscale(Bitmap source, Bitmap captured)
        {
            Bitmap smaller = Resize(source, Math.Max(1, (int)Math.Round(source.Width * 0.7)),
                Math.Max(1, (int)Math.Round(source.Height * 0.7)));
            if (source != captured) source.Dispose();
            return smaller;
        }

        static Bitmap Capture(RECT rect, int width, int height, IntPtr window)
        {
            // A plain screen copy is exactly what the user sees, including the desktop
            // scaling of DPI-unaware windows. Fall back to PrintWindow only when covered.
            if (Unobscured(window, rect))
            {
                Bitmap screen = null;
                try
                {
                    screen = new Bitmap(width, height, PixelFormat.Format32bppArgb);
                    using (Graphics graphics = Graphics.FromImage(screen))
                        graphics.CopyFromScreen(rect.Left, rect.Top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                    return screen;
                }
                catch (Exception) { if (screen != null) screen.Dispose(); }
            }
            return Printed(width, height, window);
        }

        static bool Unobscured(IntPtr window, RECT rect)
        {
            int width = rect.Right - rect.Left, height = rect.Bottom - rect.Top;
            for (int row = 1; row <= 4; row++)
                for (int column = 1; column <= 4; column++)
                {
                    POINT point;
                    point.X = rect.Left + width * column / 5;
                    point.Y = rect.Top + height * row / 5;
                    IntPtr hit = WindowFromPoint(point);
                    if (hit == IntPtr.Zero || GetAncestor(hit, GA_ROOT) != window) return false;
                }
            return true;
        }

        // PrintWindow paints at the window's own DPI, which is smaller than the screen
        // rect for DPI-unaware apps; render at that size and scale back up.
        static Bitmap Printed(int width, int height, IntPtr window)
        {
            uint windowDpi = window == IntPtr.Zero ? 96 : WindowDpi(window), systemDpi = Math.Max(96, SystemDpi());
            int renderWidth = windowDpi == systemDpi ? width : Math.Max(1, (int)Math.Round(width * (double)windowDpi / systemDpi));
            int renderHeight = windowDpi == systemDpi ? height : Math.Max(1, (int)Math.Round(height * (double)windowDpi / systemDpi));
            Bitmap rendered = new Bitmap(renderWidth, renderHeight, PixelFormat.Format32bppArgb);
            bool printed;
            using (Graphics graphics = Graphics.FromImage(rendered))
            {
                IntPtr dc = graphics.GetHdc();
                try { printed = PrintWindow(window, dc, PW_RENDERFULLCONTENT); }
                finally { graphics.ReleaseHdc(dc); }
            }
            if (!printed || Blank(rendered))
            {
                rendered.Dispose();
                throw new DesktopFailure("目标被遮挡或无法截取；请移开遮挡、露出窗口后重新 inspect。");
            }
            if (renderWidth == width && renderHeight == height) return rendered;
            Bitmap scaled = Resize(rendered, width, height);
            rendered.Dispose();
            return scaled;
        }

        static uint WindowDpi(IntPtr window)
        {
            try { return GetDpiForWindow(window); }
            catch (Exception) { return 96; }
        }

        static uint SystemDpi()
        {
            try { return GetDpiForSystem(); }
            catch (Exception) { return 96; }
        }

        // PrintWindow reports success and an all-black bitmap for some windows.
        static bool Blank(Bitmap bitmap)
        {
            byte[] raster = Raster(bitmap);
            int step = Math.Max(4, (bitmap.Width * 4) / 64);
            for (int index = 0; index + 3 < raster.Length; index += step)
                if (raster[index] != 0 || raster[index + 1] != 0 || raster[index + 2] != 0) return false;
            return true;
        }

        static Bitmap Resize(Bitmap source, int width, int height)
        {
            if (width == source.Width && height == source.Height) return new Bitmap(source);
            Bitmap target = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            using (Graphics graphics = Graphics.FromImage(target))
            {
                graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                graphics.CompositingMode = CompositingMode.SourceCopy;
                graphics.DrawImage(source, new Rectangle(0, 0, width, height));
            }
            return target;
        }

        static byte[] Encode(Bitmap bitmap)
        {
            using (MemoryStream stream = new MemoryStream())
            {
                bitmap.Save(stream, ImageFormat.Png);
                return stream.ToArray();
            }
        }

        // Hash tightly packed pixels, not the PNG container: metadata is not identity.
        static byte[] Raster(Bitmap bitmap)
        {
            BitmapData data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try
            {
                int row = bitmap.Width * 4;
                byte[] bytes = new byte[row * bitmap.Height];
                if (data.Stride == row) Marshal.Copy(data.Scan0, bytes, 0, bytes.Length);
                else for (int line = 0; line < bitmap.Height; line++)
                    Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)data.Stride * line), bytes, line * row, row);
                return bytes;
            }
            finally
            {
                bitmap.UnlockBits(data);
            }
        }

        static string Digest(byte[] raster)
        {
            using (SHA256 sha = SHA256.Create()) return Hex(sha.ComputeHash(raster));
        }

        // A caret, a cursor and title-bar animations repaint a handful of pixels. A coarse
        // per-cell average lets a frame be compared without pinning every pixel.
        const int CELLS = 16;

        static int[] Fingerprint(Bitmap bitmap, byte[] raster)
        {
            int[] values = new int[CELLS * CELLS];
            int stride = bitmap.Width * 4;
            for (int row = 0; row < CELLS; row++)
                for (int column = 0; column < CELLS; column++)
                {
                    int left = bitmap.Width * column / CELLS, right = Math.Max(left + 1, bitmap.Width * (column + 1) / CELLS);
                    int top = bitmap.Height * row / CELLS, bottom = Math.Max(top + 1, bitmap.Height * (row + 1) / CELLS);
                    int stepX = Math.Max(1, (right - left) / 16), stepY = Math.Max(1, (bottom - top) / 16);
                    long total = 0;
                    int count = 0;
                    for (int y = top; y < bottom; y += stepY)
                        for (int x = left; x < right; x += stepX)
                        {
                            int index = y * stride + x * 4;
                            total += raster[index] + raster[index + 1] + raster[index + 2];
                            count++;
                        }
                    values[row * CELLS + column] = count == 0 ? 0 : (int)(total / (count * 3L));
                }
            return values;
        }

        static bool Similar(int[] frame, int[] observed)
        {
            if (frame == null || observed == null || frame.Length != CELLS * CELLS || observed.Length != frame.Length) return false;
            int worst = 0, changed = 0;
            for (int index = 0; index < frame.Length; index++)
            {
                int delta = Math.Abs(frame[index] - observed[index]);
                if (delta > worst) worst = delta;
                if (delta > 6) changed++;
            }
            return worst <= 16 && changed <= 2;
        }

        static string Hex(byte[] bytes)
        {
            StringBuilder text = new StringBuilder(bytes.Length * 2);
            for (int index = 0; index < bytes.Length; index++) text.Append(bytes[index].ToString("x2"));
            return text.ToString();
        }

        static POINT Map(DesktopFrame frame, double? x, double? y)
        {
            if (!x.HasValue || !y.HasValue) throw new DesktopFailure("请提供截图内的像素坐标 x、y。");
            if (!(x.Value >= 0) || !(y.Value >= 0) || x.Value >= frame.pixelWidth || y.Value >= frame.pixelHeight)
                throw new DesktopFailure("点击位置不在 PNG 内；请按图像左上角起算的像素坐标重试。");
            POINT point;
            point.X = (int)Math.Floor(frame.x + (Math.Floor(x.Value) + 0.5) * frame.width / frame.pixelWidth);
            point.Y = (int)Math.Floor(frame.y + (Math.Floor(y.Value) + 0.5) * frame.height / frame.pixelHeight);
            return point;
        }

        static bool ModifiersHeld()
        {
            int[] keys = new int[] { 0x01, 0x02, 0x04, 0x05, 0x06, 0x10, 0x11, 0x12, 0x5B, 0x5C };
            foreach (int key in keys)
                if ((GetAsyncKeyState(key) & 0x8000) != 0) return true;
            return false;
        }

        static bool FocusInside(IntPtr window, uint pid)
        {
            IntPtr foreground = GetForegroundWindow();
            if (foreground == IntPtr.Zero || GetAncestor(foreground, GA_ROOT) != window) return false;
            uint foregroundPid;
            uint thread = GetWindowThreadProcessId(foreground, out foregroundPid);
            if (foregroundPid != pid) return false;
            GUITHREADINFO info = new GUITHREADINFO();
            info.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
            if (!GetGUIThreadInfo(thread, ref info)) return false;
            IntPtr focused = info.hwndFocus != IntPtr.Zero ? info.hwndFocus : info.hwndActive;
            return focused != IntPtr.Zero && GetAncestor(focused, GA_ROOT) == window;
        }

        static bool PointInside(IntPtr window, POINT point)
        {
            IntPtr hit = WindowFromPoint(point);
            return hit != IntPtr.Zero && GetAncestor(hit, GA_ROOT) == window;
        }

        // Identity, geometry, focus and pixels must still match the frame before any
        // input. Windows offers no atomic test-and-post, so re-check after the waits.
        static void Match(DesktopFrame frame, Target target)
        {
            CheckFrame(frame);
            if (ModifiersHeld()) throw new DesktopFailure(Held);
            for (int pass = 0; pass < 3; pass++)
            {
                Dictionary<string, object> observed = Snapshot(frame.app, target, frame.capturedAt, false, match: frame);
                Dictionary<string, object> seen = (Dictionary<string, object>)observed["frame"];
                if ((long)seen["windowId"] != frame.windowId || (long)seen["pid"] != frame.pid ||
                    (double)seen["x"] != frame.x || (double)seen["y"] != frame.y ||
                    (double)seen["width"] != frame.width || (double)seen["height"] != frame.height ||
                    (int)seen["pixelWidth"] != frame.pixelWidth || (int)seen["pixelHeight"] != frame.pixelHeight)
                    throw new DesktopFailure("窗口位置或大小已变化；请重新 inspect。");
                if ((string)seen["sha256"] == frame.sha256 || Similar(frame.fingerprint, (int[])seen["fingerprint"])) return;
                if (pass < 2) Thread.Sleep(150);
            }
            throw new DesktopFailure(Stale);
        }

        static void CheckConnected()
        {
            if (!PeekNamedPipe(GetStdHandle(-10), IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero))
                throw new DesktopFailure("桌面操作已取消。");
        }

        static void CheckActive(Target target)
        {
            CheckConnected();
            if (!FocusInside(target.Window, target.Pid)) throw new DesktopFailure(Focus);
        }

        static void CheckBeforeInput(Target target, DesktopFrame frame)
        {
            CheckFrame(frame);
            RECT rect = WindowBounds(target);
            if (rect.Left != frame.x || rect.Top != frame.y || rect.Right - rect.Left != frame.width || rect.Bottom - rect.Top != frame.height)
                throw new DesktopFailure(Stale);
            CheckActive(target);
            if (ModifiersHeld()) throw new DesktopFailure(Held);
        }

        static void Hold(Target target, int milliseconds)
        {
            Stopwatch timer = Stopwatch.StartNew();
            int remaining;
            while ((remaining = milliseconds - (int)timer.ElapsedMilliseconds) > 0)
            {
                Thread.Sleep(Math.Min(20, remaining));
                CheckActive(target);
            }
        }

        static void Drag(Target target, POINT start, POINT end)
        {
            const int steps = 24;
            POINT previous = start;
            for (int i = 1; i <= steps; i++)
            {
                Thread.Sleep(12);
                CheckActive(target);
                POINT next = new POINT();
                next.X = start.X + (end.X - start.X) * i / steps;
                next.Y = start.Y + (end.Y - start.Y) * i / steps;
                POINT actual;
                if (!GetCursorPos(out actual) || actual.X != previous.X || actual.Y != previous.Y || !PointInside(target.Window, next))
                    throw new DesktopFailure(Covered);
                MoveCursor(next, target.Window);
                previous = next;
            }
        }

        static void Post(DesktopRequest request, Target target)
        {
            bool drag = request.action == "drag";
            bool sustained = request.holdMs.HasValue || drag;
            CheckBeforeInput(target, request.frame);
            if (request.action == "type")
            {
                TypeText(request.text, target, request.frame);
                return;
            }
            List<INPUT> down = new List<INPUT>(), up = new List<INPUT>();
            POINT point = new POINT(), end = new POINT();
            if (request.action == "key")
            {
                foreach (int code in request.codes)
                {
                    if ((GetAsyncKeyState(code) & 0x8000) != 0) throw new DesktopFailure("目标按键已按下，请先松开。");
                    AddKey(down, code, false, request.keypadEnter);
                    AddKey(up, code, true, request.keypadEnter);
                }
            }
            else
            {
                point = Map(request.frame, request.x, request.y);
                if (drag)
                {
                    end = Map(request.frame, request.toX, request.toY);
                    if (!PointInside(target.Window, end)) throw new DesktopFailure(Covered);
                }
                if (!PointInside(target.Window, point)) throw new DesktopFailure(Covered);
                MoveCursor(point, target.Window);
                if (request.action == "move") return;
                if (request.modifier != null)
                {
                    int modifier = request.modifier == "ctrl" ? 17 : request.modifier == "alt" ? 18 : 16;
                    AddKey(down, modifier, false);
                    AddKey(up, modifier, true);
                }
                if (request.action == "scroll")
                {
                    bool horizontal = request.direction == "left" || request.direction == "right";
                    bool positive = request.direction == "right" || request.direction == "up";
                    AddMouse(down, horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL, request.ticks * (positive ? 120 : -120));
                }
                else if (request.button == "x1" || request.button == "x2")
                {
                    int side = request.button == "x1" ? 1 : 2;
                    AddMouse(down, MOUSEEVENTF_XDOWN, side);
                    AddMouse(up, MOUSEEVENTF_XUP, side);
                }
                else
                {
                    bool right = request.button == "right", middle = request.button == "middle";
                    AddMouse(down, right ? MOUSEEVENTF_RIGHTDOWN : middle ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
                    AddMouse(up, right ? MOUSEEVENTF_RIGHTUP : middle ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
                }
            }
            up.Reverse();
            CheckBeforeInput(target, request.frame);
            if (request.action != "key")
            {
                POINT actual;
                if (!GetCursorPos(out actual) || actual.X != point.X || actual.Y != point.Y || !PointInside(target.Window, actual))
                    throw new DesktopFailure(Covered);
            }
            if (!sustained)
            {
                // Queue taps atomically, including modifiers. Never retry the press.
                down.AddRange(up);
                if (request.action == "click" && request.count > 1)
                {
                    INPUT[] tap = down.ToArray();
                    for (int i = 1; i < request.count; i++) down.AddRange(tap);
                }
                try { Send(down); }
                catch (DesktopFailure) { Send(up); throw; }
                return;
            }
            try
            {
                Send(down);
                if (drag) Drag(target, point, end);
                else Hold(target, request.holdMs.Value);
            }
            finally { Send(up); }
        }

        static void TypeText(string text, Target target, DesktopFrame frame)
        {
            if (string.IsNullOrEmpty(text) || Encoding.UTF8.GetByteCount(text) > MAX_TEXT || text.IndexOf('\0') >= 0)
                throw new DesktopFailure("text 不能为空、含 NUL 或超过 4096 字节；请分段输入。");
            // Bound the SendInput queue without splitting a UTF-16 surrogate pair.
            List<INPUT> events = new List<INPUT>();
            for (int index = 0; index < text.Length; index++)
            {
                AddUnicode(events, text[index], false);
                AddUnicode(events, text[index], true);
                bool last = index == text.Length - 1;
                if (!last && (events.Count < 48 || char.IsHighSurrogate(text[index]))) continue;
                CheckBeforeInput(target, frame);
                Send(events);
                events.Clear();
                if (!last) Thread.Sleep(10);
            }
        }

        static void Send(List<INPUT> inputs)
        {
            if (inputs.Count == 0) return;
            INPUT[] array = inputs.ToArray();
            posted = true;
            uint sent = SendInput((uint)array.Length, array, Marshal.SizeOf(typeof(INPUT)));
            if (sent != array.Length) throw new DesktopFailure("输入未能全部送达；请先 inspect 核对，勿重复发送。");
        }

        // SendInput normalizes absolute coordinates by a screen size that ignores this
        // process's later DPI change, so place the pointer directly and click in place.
        static void MoveCursor(POINT point, IntPtr window)
        {
            if (!SetCursorPos(point.X, point.Y)) throw new DesktopFailure(Covered);
            POINT actual;
            if (!GetCursorPos(out actual) || Math.Abs(actual.X - point.X) > 1 || Math.Abs(actual.Y - point.Y) > 1)
                throw new DesktopFailure(Covered);
            if (!PointInside(window, actual)) throw new DesktopFailure(Covered);
        }

        static void AddMouse(List<INPUT> inputs, uint flags, int delta = 0)
        {
            INPUT input = new INPUT();
            input.type = INPUT_MOUSE;
            input.data.mi.dx = 0;
            input.data.mi.dy = 0;
            input.data.mi.mouseData = unchecked((uint)delta);
            input.data.mi.dwFlags = flags;
            input.data.mi.time = 0;
            input.data.mi.dwExtraInfo = IntPtr.Zero;
            inputs.Add(input);
        }

        static void AddKey(List<INPUT> inputs, int code, bool up, bool keypadEnter = false)
        {
            INPUT input = new INPUT();
            input.type = INPUT_KEYBOARD;
            input.data.ki.wVk = (ushort)code;
            input.data.ki.wScan = (ushort)MapVirtualKey((uint)code, 0);
            input.data.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
            if ((code == 13 && keypadEnter) || (code >= 33 && code <= 40) || code == 45 || code == 46 || code == 93 || code == 111)
                input.data.ki.dwFlags |= KEYEVENTF_EXTENDEDKEY;
            input.data.ki.time = 0;
            input.data.ki.dwExtraInfo = IntPtr.Zero;
            inputs.Add(input);
        }

        static void AddUnicode(List<INPUT> inputs, char unit, bool up)
        {
            INPUT input = new INPUT();
            input.type = INPUT_KEYBOARD;
            input.data.ki.wVk = 0;
            input.data.ki.wScan = unit;
            input.data.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
            input.data.ki.time = 0;
            input.data.ki.dwExtraInfo = IntPtr.Zero;
            inputs.Add(input);
        }
    }
}
