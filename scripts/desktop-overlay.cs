using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Forms;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Threading;

namespace Alpha {
    public static class Overlay {
        [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
        [DllImport("user32")] static extern int GetWindowLong(IntPtr window, int index);
        [DllImport("user32")] static extern int SetWindowLong(IntPtr window, int index, int style);
        [DllImport("dwmapi")] static extern int DwmFlush();
        [DllImport("user32")] static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
        [DllImport("user32")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

        static DoubleAnimation Tween(double from, double to, int ms) {
            return new DoubleAnimation(from, to, TimeSpan.FromMilliseconds(ms)) {
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }
            };
        }

        [STAThread]
        public static void Main() {
            SetThreadDpiAwarenessContext(new IntPtr(-4));
            Window window;
            using (Stream stream = typeof(Overlay).Assembly.GetManifestResourceStream("desktop-overlay.xaml"))
                window = (Window)XamlReader.Load(stream);
            var pointer = (System.Windows.Shapes.Path)window.FindName("Pointer");
            string first = Console.ReadLine();
            if (first == null) return;
            var hwnd = new WindowInteropHelper(window).EnsureHandle();
            const int extendedStyle = -20, transparent = 0x20, toolWindow = 0x80, noActivate = 0x08000000;
            SetWindowLong(hwnd, extendedStyle, GetWindowLong(hwnd, extendedStyle) | transparent | toolWindow | noActivate);
            // Some layered WPF windows reject capture exclusion. Keep the indicator visible.
            bool excluded = SetWindowDisplayAffinity(hwnd, 0x11);
            var screenBounds = System.Drawing.Rectangle.Empty;
            Action<string> update = line => {
                if (line == "capture") {
                    if (!excluded) {
                        window.Hide();
                        Marshal.ThrowExceptionForHR(DwmFlush());
                    }
                    Console.WriteLine("ready");
                    Console.Out.Flush();
                    return;
                }
                if (!window.IsVisible) window.Show();
                if (line == "resume") return;
                var words = line.Split(' ');
                int x, y;
                if (words.Length != 3 || !int.TryParse(words[1], out x) || !int.TryParse(words[2], out y)) return;
                var bounds = Screen.FromPoint(new System.Drawing.Point(x, y)).Bounds;
                if (bounds != screenBounds) {
                    screenBounds = bounds;
                    SetWindowPos(hwnd, new IntPtr(-1), bounds.X, bounds.Y, bounds.Width, bounds.Height, 0x10);
                    pointer.Visibility = Visibility.Hidden;
                }
                if (words[0] != "click") return;
                var dest = window.PointFromScreen(new Point(x, y));
                var start = pointer.Visibility == Visibility.Visible ? new Point(Canvas.GetLeft(pointer), Canvas.GetTop(pointer)) : window.PointFromScreen(new Point(Cursor.Position.X, Cursor.Position.Y));
                pointer.Visibility = Visibility.Visible;
                pointer.BeginAnimation(Canvas.LeftProperty, Tween(start.X, dest.X, 220));
                pointer.BeginAnimation(Canvas.TopProperty, Tween(start.Y, dest.Y, 220));
                var press = Tween(1, 0.76, 95);
                press.BeginTime = TimeSpan.FromMilliseconds(215);
                press.AutoReverse = true;
                var scale = (ScaleTransform)pointer.RenderTransform;
                scale.BeginAnimation(ScaleTransform.ScaleXProperty, press);
                scale.BeginAnimation(ScaleTransform.ScaleYProperty, press);
            };
            window.Opacity = 0;
            window.Show();
            update(first);
            window.BeginAnimation(Window.OpacityProperty, Tween(0, 1, 200));
            var dispatcher = window.Dispatcher;
            var reader = new Thread(() => {
                try {
                    string line;
                    while ((line = Console.ReadLine()) != null) dispatcher.Invoke(update, line);
                } finally {
                    dispatcher.BeginInvoke(new Action(() => {
                        var fade = Tween(window.Opacity, 0, 150);
                        fade.Completed += (s, e) => { window.Close(); dispatcher.InvokeShutdown(); };
                        window.BeginAnimation(Window.OpacityProperty, fade);
                    }));
                }
            });
            reader.IsBackground = true;
            reader.Start();
            Dispatcher.Run();
        }
    }
}
