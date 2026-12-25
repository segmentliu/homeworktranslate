using System;
using System.Diagnostics;
using System.Drawing;
using System.Net;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

// 一年级任务单工具 · 托盘小客户端：
// 双击 exe -> 服务后台静默启动，缩到系统托盘。关浏览器后服务保持运行（钉钉机器人随时可用）。
// 托盘图标实时显示服务状态；菜单：打开任务单页面 / 启动·停止服务 / 开机自启 / 退出（退出=停止服务并关闭托盘）。
class TrayApp : ApplicationContext
{
    const int Port = 3123;
    const string FirewallRuleName = "Grade1TaskSheet";
    const string RunKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    const string RunValueName = "Grade1TaskSheet";

    readonly string baseDir;
    readonly string url;
    NotifyIcon tray;
    MenuItem statusItem;
    MenuItem toggleServerItem;
    MenuItem autostartItem;
    Process serverProc;
    System.Windows.Forms.Timer pollTimer;

    static void Main()
    {
        var logPath = System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tray-crash.log");
        Action<Exception> logCrash = ex =>
        {
            try { System.IO.File.AppendAllText(logPath, DateTime.Now + "\n" + ex + "\n\n"); } catch { }
        };
        Application.ThreadException += (s, e) => logCrash(e.Exception);
        AppDomain.CurrentDomain.UnhandledException += (s, e) => logCrash(e.ExceptionObject as Exception);
        Application.EnableVisualStyles();
        try
        {
            Application.Run(new TrayApp());
        }
        catch (Exception ex)
        {
            logCrash(ex);
        }
    }

    TrayApp()
    {
        baseDir = AppDomain.CurrentDomain.BaseDirectory;
        url = "http://localhost:" + Port;

        EnsureFirewallRule();
        if (!EnsureServerRunning(false)) ShowBubble(ToolTipIcon.Warning, "服务启动失败", "请重试双击一次；若反复失败请检查 3123 端口占用。");

        tray = new NotifyIcon
        {
            Text = "任务单服务：检查中…",
            Visible = true,
        };
        var menu = new ContextMenu();
        statusItem = new MenuItem("服务状态：检查中…", (s, e) => OpenPage()) { Enabled = true };
        toggleServerItem = new MenuItem("停止服务", (s, e) => ToggleServer());
        autostartItem = new MenuItem("开机自启", (s, e) => ToggleAutostart()) { Checked = IsAutostartEnabled() };
        menu.MenuItems.Add(statusItem);
        menu.MenuItems.Add("-");
        menu.MenuItems.Add("打开任务单页面", (s, e) => OpenPage());
        menu.MenuItems.Add(toggleServerItem);
        menu.MenuItems.Add("-");
        menu.MenuItems.Add(autostartItem);
        menu.MenuItems.Add("退出（停止服务）", (s, e) => ExitAll());
        tray.ContextMenu = menu;
        tray.DoubleClick += (s, e) => OpenPage();

        pollTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        pollTimer.Tick += (s, e) => RefreshStatus();
        pollTimer.Start();
        RefreshStatus();
    }

    // ---------- 服务管理 ----------

    bool EnsureServerRunning(bool openBrowser)
    {
        if (IsHealthy(url))
        {
            if (openBrowser) OpenPage();
            return true;
        }
        string pyExe = System.IO.Path.Combine(baseDir, "python", "python.exe");
        string serverMain = System.IO.Path.Combine(baseDir, "server", "__main__.py");
        if (!System.IO.File.Exists(pyExe) || !System.IO.File.Exists(serverMain))
        {
            MessageBox.Show("缺少 python\\python.exe 或 server\\__main__.py，请完整拷贝整个工具文件夹。",
                "一年级任务单", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return false;
        }
        var psi = new ProcessStartInfo
        {
            FileName = pyExe,
            Arguments = "server\\__main__.py",
            WorkingDirectory = baseDir,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.EnvironmentVariables["PORT"] = Port.ToString();
        psi.EnvironmentVariables["HOST"] = "0.0.0.0";
        psi.EnvironmentVariables["DATA_DIR"] = System.IO.Path.Combine(baseDir, "data");
        try
        {
            serverProc = Process.Start(psi);
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动服务失败：" + ex.Message, "一年级任务单",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return false;
        }
        for (int i = 0; i < 60; i++)
        {
            Thread.Sleep(500);
            if (IsHealthy(url))
            {
                RefreshStatus();
                if (openBrowser) OpenPage();
                return true;
            }
        }
        return false;
    }

    void ToggleServer()
    {
        if (IsHealthy(url))
        {
            StopServer();
        }
        else
        {
            if (EnsureServerRunning(false)) ShowBubble(ToolTipIcon.Info, "服务已启动", url);
            else RefreshStatus();
        }
    }

    void StopServer()
    {
        try
        {
            // 优先优雅退出；自己拉起的孩子进程兜底强杀
            using (var wc = new WebClient())
            {
                wc.Proxy = null;
                wc.UploadString(url + "/api/shutdown", "POST", "");
            }
        }
        catch { /* 服务可能已经退出 */ }
        Thread.Sleep(300);
        try
        {
            if (serverProc != null && !serverProc.HasExited) serverProc.Kill();
        }
        catch { /* ignore */ }
        serverProc = null;
    }

    void ExitAll()
    {
        StopServer();
        pollTimer.Stop();
        tray.Visible = false;
        tray.Dispose();
        Application.Exit();
    }

    void OpenPage()
    {
        if (!IsHealthy(url) && !EnsureServerRunning(false)) return;
        try
        {
            Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
        }
        catch (Exception ex)
        {
            MessageBox.Show("打开浏览器失败：" + ex.Message + "\n请手动访问 " + url,
                "一年级任务单", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }

    // ---------- 状态刷新 ----------

    void RefreshStatus()
    {
        if (tray == null) return; // 服务启动阶段托盘尚未初始化
        bool healthy = IsHealthy(url);
        tray.Icon = MakeIcon(healthy ? Color.LimeGreen : Color.Gray);
        tray.Text = healthy ? "任务单服务：运行中 (" + url + ")" : "任务单服务：已停止";
        statusItem.Text = healthy ? "服务状态：运行中（双击图标打开页面）" : "服务状态：已停止";
        toggleServerItem.Text = healthy ? "停止服务" : "启动服务";
    }

    Icon MakeIcon(Color color)
    {
        using (var bmp = new Bitmap(16, 16))
        using (var g = Graphics.FromImage(bmp))
        {
            g.Clear(Color.Transparent);
            using (var b = new SolidBrush(color))
                g.FillEllipse(b, 1, 1, 14, 14);
            using (var pen = new Pen(Color.Black, 1.6f))
                g.DrawRectangle(pen, 2, 3, 12, 10);
            return Icon.FromHandle(bmp.GetHicon());
        }
    }

    void ShowBubble(ToolTipIcon kind, string title, string text)
    {
        if (tray == null) return;
        tray.BalloonTipIcon = kind;
        tray.BalloonTipTitle = title;
        tray.BalloonTipText = text;
        tray.ShowBalloonTip(3000);
    }

    // ---------- 开机自启 ----------

    bool IsAutostartEnabled()
    {
        try
        {
            using (var key = Registry.CurrentUser.OpenSubKey(RunKey))
                return key != null && key.GetValue(RunValueName) != null;
        }
        catch { return false; }
    }

    void ToggleAutostart()
    {
        try
        {
            using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (IsAutostartEnabled())
                {
                    key.DeleteValue(RunValueName, false);
                    autostartItem.Checked = false;
                    ShowBubble(ToolTipIcon.Info, "已取消开机自启", "每天开机后双击一次「任务单工具.exe」即可。");
                }
                else
                {
                    key.SetValue(RunValueName, "\"" + System.IO.Path.Combine(baseDir, "TaskSheet.exe") + "\"");
                    autostartItem.Checked = true;
                    ShowBubble(ToolTipIcon.Info, "已开启开机自启", "开机后服务自动后台运行，手机钉钉机器人随时可用。");
                }
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show("设置开机自启失败：" + ex.Message, "一年级任务单",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    // ---------- 基础设施 ----------

    static bool IsHealthy(string url)
    {
        try
        {
            using (var wc = new WebClient())
            {
                wc.Proxy = null;
                string s = wc.DownloadString(url + "/api/health");
                return s != null && s.IndexOf("\"ok\"", StringComparison.Ordinal) >= 0;
            }
        }
        catch { return false; }
    }

    // 静默尝试放行防火墙入站 3123 端口（手机访问用）；无管理员权限时静默失败，不影响本机使用
    static void EnsureFirewallRule()
    {
        try
        {
            var p = Process.Start(new ProcessStartInfo
            {
                FileName = "netsh",
                Arguments = "advfirewall firewall add rule name=\"" + FirewallRuleName + "\" dir=in action=allow protocol=TCP localport=" + Port,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            if (p != null) p.WaitForExit(5000);
        }
        catch { /* 忽略 */ }
    }
}
