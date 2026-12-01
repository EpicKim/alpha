// Loaded by scripts/desktop-control.ps1 through Add-Type (C# 5, no external deps).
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
        public string key { get; set; }
        public DesktopFrame frame { get; set; }
    }

    public class DesktopResult
    {
        public string Json { get; set; }
        public string Error { get; set; }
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

        class Target
        {
            public IntPtr Window;
            public uint Pid;
        }

        static long Now()
        {
            return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        public static DesktopResult RunJson(string json)
        {
            DesktopResult result = new DesktopResult();
            posted = false;
            try
            {
                JavaScriptSerializer serializer = new JavaScriptSerializer();
                serializer.MaxJsonLength = 32 * 1024 * 1024;
                DesktopRequest request = serializer.Deserialize<DesktopRequest>(json);
                Dictionary<string, object> reply = Run(request);
                result.Json = serializer.Serialize(reply);
            }
            catch (DesktopFailure failure)
            {
                result.Error = (posted ? Sent : string.Empty) + failure.Message;
            }
            catch (Exception error)
            {
                result.Error = (posted ? Sent : string.Empty) + "桌面请求失败；请检查窗口状态后重试（" + error.GetType().Name + "）。";
            }
            return result;
        }

        static Dictionary<string, object> Run(DesktopRequest request)
        {
            Aware();
            string action = Validate(request);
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
            POINT? point = action == "click" ? Map(frame, request.x, request.y) : (POINT?)null;
            Match(frame, target);
            Post(request, frame, point);
            Thread.Sleep(200);
            return Settle(request.app, target);
        }

        // A window that just activated still paints and animates. A frame is only usable
        // for later comparison once two consecutive captures agree.
        static Dictionary<string, object> Settle(string app, Target target)
        {
            Dictionary<string, object> latest = Snapshot(app, target, Now(), false);
            string previous = Hash(latest);
            for (int pass = 0; pass < 4; pass++)
            {
                Thread.Sleep(150);
                latest = Snapshot(app, target, Now(), false);
                string current = Hash(latest);
                if (current == previous) return Snapshot(app, target, Now());
                previous = current;
            }
            return Snapshot(app, target, Now());
        }

        static string Hash(Dictionary<string, object> reply)
        {
            return (string)((Dictionary<string, object>)reply["frame"])["sha256"];
        }

        static string Validate(DesktopRequest request)
        {
            if (request == null) throw new DesktopFailure("需要一个 JSON 请求对象。");
            string action = request.action;
            if (action != "open" && action != "inspect" && action != "click" && action != "type" && action != "key")
                throw new DesktopFailure("不支持的 action；只接受 open、inspect、click、type、key。");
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

        static Dictionary<string, object> Snapshot(string app, Target target, long capturedAt)
        {
            return Snapshot(app, target, capturedAt, true);
        }

        // Comparison passes only need the frame: skip the PNG encode they never read.
        static Dictionary<string, object> Snapshot(string app, Target target, long capturedAt, bool encode)
        {
            RECT rect;
            if (!GetWindowRect(target.Window, out rect)) throw new DesktopFailure(Stale);
            int width = rect.Right - rect.Left;
            int height = rect.Bottom - rect.Top;
            if (width <= 0 || height <= 0) throw new DesktopFailure(Missing);
            Bitmap captured = Capture(rect, width, height, target.Window);
            Bitmap scaled = null;
            try
            {
                double scale = Math.Min(1.0, (double)MAX_PIXELS / Math.Max(width, height));
                scaled = Resize(captured, Math.Max(1, (int)Math.Round(width * scale)), Math.Max(1, (int)Math.Round(height * scale)));
                byte[] png = encode ? Encode(scaled) : new byte[0];
                // Escalate the downscale instead of failing: the model needs a frame.
                for (int pass = 0; encode && png.Length > MAX_PNG; pass++)
                {
                    if (pass >= 3) throw new DesktopFailure("PNG 超过 4 MiB；请缩小窗口后重试。");
                    Bitmap smaller = Resize(scaled, Math.Max(1, (int)Math.Round(scaled.Width * 0.7)),
                        Math.Max(1, (int)Math.Round(scaled.Height * 0.7)));
                    scaled.Dispose();
                    scaled = smaller;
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
                frame["sha256"] = Hex(Digest(scaled));
                frame["fingerprint"] = Fingerprint(scaled);
                Dictionary<string, object> reply = new Dictionary<string, object>();
                reply["frame"] = frame;
                if (encode) reply["image"] = Convert.ToBase64String(png);
                return reply;
            }
            finally
            {
                if (scaled != null) scaled.Dispose();
                captured.Dispose();
            }
        }

        static Bitmap Capture(RECT rect, int width, int height, IntPtr window)
        {
            // A plain screen copy is exactly what the user sees, including the desktop
            // scaling of DPI-unaware windows. Fall back to PrintWindow only when covered.
            if (Unobscured(window, rect))
            {
                try
                {
                    Bitmap screen = new Bitmap(width, height, PixelFormat.Format32bppArgb);
                    using (Graphics graphics = Graphics.FromImage(screen))
                        graphics.CopyFromScreen(rect.Left, rect.Top, 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
                    return screen;
                }
                catch (Exception) { }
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

        static byte[] Digest(Bitmap bitmap)
        {
            using (SHA256 sha = SHA256.Create()) return sha.ComputeHash(Raster(bitmap));
        }

        // A caret, a cursor and title-bar animations repaint a handful of pixels. A coarse
        // per-cell average lets a frame be compared without pinning every pixel.
        const int CELLS = 16;

        static int[] Fingerprint(Bitmap bitmap)
        {
            int[] values = new int[CELLS * CELLS];
            byte[] raster = Raster(bitmap);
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
            point.X = (int)Math.Round(frame.x + (Math.Floor(x.Value) + 0.5) * frame.width / frame.pixelWidth);
            point.Y = (int)Math.Round(frame.y + (Math.Floor(y.Value) + 0.5) * frame.height / frame.pixelHeight);
            return point;
        }

        static bool ModifiersHeld()
        {
            int[] keys = new int[] { 0x01, 0x02, 0x10, 0x11, 0x12, 0x5B, 0x5C };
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
                Dictionary<string, object> observed = Snapshot(frame.app, target, frame.capturedAt, false);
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

        static void Post(DesktopRequest request, DesktopFrame frame, POINT? point)
        {
            Target target = new Target();
            target.Window = new IntPtr(frame.windowId);
            target.Pid = (uint)frame.pid;
            if (request.action == "click")
            {
                if (!point.HasValue) throw new DesktopFailure(Stale);
                if (!FocusInside(target.Window, target.Pid)) throw new DesktopFailure(Focus);
                if (ModifiersHeld()) throw new DesktopFailure(Held);
                MoveCursor(point.Value, target.Window);
                List<INPUT> inputs = new List<INPUT>();
                AddButton(inputs, MOUSEEVENTF_LEFTDOWN);
                AddButton(inputs, MOUSEEVENTF_LEFTUP);
                Send(inputs);
                return;
            }
            if (!FocusInside(target.Window, target.Pid)) throw new DesktopFailure(Focus);
            if (ModifiersHeld()) throw new DesktopFailure(Held);
            List<INPUT> events = new List<INPUT>();
            if (request.action == "key")
            {
                string key = request.key;
                int code;
                bool control = false;
                if (key == "new") { code = 0x4E; control = true; }
                else if (key == "return") code = 0x0D;
                else if (key == "tab") code = 0x09;
                else if (key == "escape") code = 0x1B;
                else if (key == "backspace") code = 0x08;
                else if (key == "left") code = 0x25;
                else if (key == "right") code = 0x27;
                else if (key == "up") code = 0x26;
                else if (key == "down") code = 0x28;
                else throw new DesktopFailure("请指定支持的 key。");
                if (control) AddKey(events, 0x11, false);
                AddKey(events, code, false);
                AddKey(events, code, true);
                if (control) AddKey(events, 0x11, true);
                Send(events);
                return;
            }
            string text = request.text;
            if (string.IsNullOrEmpty(text) || Encoding.UTF8.GetByteCount(text) > MAX_TEXT || text.IndexOf('\0') >= 0)
                throw new DesktopFailure("text 不能为空、含 NUL 或超过 4096 字节；请分段输入。");
            // Keep each SendInput small: a full queue would drop the tail silently.
            List<char> chunk = new List<char>();
            for (int index = 0; index < text.Length; index++)
            {
                chunk.Add(text[index]);
                if (chunk.Count < 24) continue;
                EmitUnicode(events, chunk);
                chunk.Clear();
            }
            if (chunk.Count > 0) EmitUnicode(events, chunk);
        }

        static void EmitUnicode(List<INPUT> events, List<char> chunk)
        {
            for (int index = 0; index < chunk.Count; index++)
            {
                AddUnicode(events, chunk[index], false);
                AddUnicode(events, chunk[index], true);
            }
            Send(events);
            events.Clear();
            Thread.Sleep(10);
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

        static void AddButton(List<INPUT> inputs, uint flags)
        {
            INPUT input = new INPUT();
            input.type = INPUT_MOUSE;
            input.data.mi.dx = 0;
            input.data.mi.dy = 0;
            input.data.mi.mouseData = 0;
            input.data.mi.dwFlags = flags;
            input.data.mi.time = 0;
            input.data.mi.dwExtraInfo = IntPtr.Zero;
            inputs.Add(input);
        }

        static void AddKey(List<INPUT> inputs, int code, bool up)
        {
            INPUT input = new INPUT();
            input.type = INPUT_KEYBOARD;
            input.data.ki.wVk = (ushort)code;
            input.data.ki.wScan = 0;
            input.data.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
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
