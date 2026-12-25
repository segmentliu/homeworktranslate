using System;
using System.Diagnostics;
using System.Net;
using System.Threading;

// 一年级任务单工具启动器：
// 双击 -> 若服务未运行则后台静默启动（数据落在工具目录 data\），健康检查通过后用默认浏览器打开页面。
// 服务已在运行时再次双击 -> 直接打开浏览器。
class Launcher
{
    const int Port = 3123;

    static int Main()
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;
        string url = "http://localhost:" + Port;

        EnsureFirewallRule();

        if (!IsHealthy(url))
        {
            string pyExe = System.IO.Path.Combine(baseDir, "python", "python.exe");
            string serverMain = System.IO.Path.Combine(baseDir, "server", "__main__.py");
            if (!System.IO.File.Exists(pyExe) || !System.IO.File.Exists(serverMain))
            {
                Alert("缺少 python\\python.exe 或 server\\__main__.py，请完整拷贝整个工具文件夹。");
                return 1;
            }

            var psi = new ProcessStartInfo
            {
                FileName = "\"" + pyExe + "\"",
                Arguments = "\"server\\__main__.py\"",
                WorkingDirectory = baseDir,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            psi.EnvironmentVariables["PORT"] = Port.ToString();
            psi.EnvironmentVariables["HOST"] = "0.0.0.0";
            psi.EnvironmentVariables["DATA_DIR"] = System.IO.Path.Combine(baseDir, "data");

            try
            {
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                Alert("启动服务失败：" + ex.Message);
                return 1;
            }

            bool ok = false;
            for (int i = 0; i < 60; i++)
            {
                Thread.Sleep(500);
                if (IsHealthy(url)) { ok = true; break; }
            }
            if (!ok)
            {
                Alert("服务启动超时，请重试一次；若反复失败，请检查 3123 端口是否被其他程序占用。");
                return 1;
            }
        }

        try
        {
            Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
        }
        catch (Exception ex)
        {
            Alert("打开浏览器失败：" + ex.Message + "\n请手动访问 " + url);
        }
        return 0;
    }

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
                Arguments = "advfirewall firewall add rule name=\"Grade1TaskSheet\" dir=in action=allow protocol=TCP localport=3123",
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            if (p != null) p.WaitForExit(5000);
        }
        catch { /* 忽略 */ }
    }

    static void Alert(string msg)
    {
        System.Windows.Forms.MessageBox.Show(msg, "一年级任务单", System.Windows.Forms.MessageBoxButtons.OK, System.Windows.Forms.MessageBoxIcon.Information);
    }
}
