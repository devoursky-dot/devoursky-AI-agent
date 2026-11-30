using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Launcher
{
    [STAThread]
    private static void Main(string[] args)
    {
        bool trayOnly = Array.IndexOf(args, "--tray") >= 0;
        bool ownsTray;
        using (var trayMutex = new Mutex(true, @"Local\GNFLHS-School-AI-Monitor", out ownsTray))
        {
            if (trayOnly && !ownsTray) return;
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MonitorWindow(ownsTray, trayOnly));
            }
            finally
            {
                if (ownsTray) trayMutex.ReleaseMutex();
            }
        }
    }
}

internal sealed class MonitorWindow : Form
{
    private readonly string folder = AppDomain.CurrentDomain.BaseDirectory;
    private readonly Label status = new Label();
    private readonly Label detail = new Label();
    private readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    private readonly NotifyIcon tray;
    private const string PublicAddress = "http://121.145.201.251:18765/v1/health";
    private DateTime checkedPublicAt;
    private string publicStatus;
    private Process server;
    private bool busy;
    private bool quit;

    public MonitorWindow(bool ownsTray, bool trayOnly)
    {
        Text = "GNFLHS 학교 AI 서버";
        ClientSize = new Size(490, 300);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Malgun Gothic", 10);
        Controls.Add(new Label { Text = "학교 AI 서버", Font = new Font(Font, FontStyle.Bold),
            Location = new Point(18, 18), AutoSize = true });
        status.SetBounds(18, 54, 440, 25);
        status.Text = "시작 확인 중…";
        Controls.Add(status);
        detail.SetBounds(18, 85, 450, 131);
        Controls.Add(detail);
        AddButton("다시 확인", 18, delegate { Check(true); });
        AddButton("로그 열기", 128, delegate { OpenLog(); });
        AddButton("창 닫기", 238, delegate { Close(); });
        Controls.Add(new Label { Text = "창을 닫아도 서버는 계속 실행됩니다.", Location = new Point(18, 262), AutoSize = true });

        if (ownsTray)
        {
            var menu = new ContextMenuStrip();
            menu.Items.Add("상태 열기", null, delegate { ShowStatus(); });
            menu.Items.Add("로그 열기", null, delegate { OpenLog(); });
            menu.Items.Add("트레이 종료", null, delegate { quit = true; Close(); });
            tray = new NotifyIcon { Icon = SystemIcons.Application, Text = "GNFLHS 학교 AI", ContextMenuStrip = menu, Visible = true };
            tray.DoubleClick += delegate { ShowStatus(); };
        }
        timer.Interval = 1800;
        timer.Tick += delegate { Check(false); };
        if (trayOnly) { Opacity = 0; ShowInTaskbar = false; }
        Shown += delegate {
            if (trayOnly) { Hide(); Opacity = 1; ShowInTaskbar = true; }
            Check(true);
            timer.Start();
        };
        FormClosing += delegate(object sender, FormClosingEventArgs args) {
            if (tray != null && !quit && args.CloseReason == CloseReason.UserClosing)
            {
                args.Cancel = true;
                Hide();
            }
        };
        FormClosed += delegate {
            timer.Dispose();
            if (tray != null) { tray.Visible = false; tray.ContextMenuStrip.Dispose(); tray.Dispose(); }
            if (server != null) server.Dispose();
        };
    }

    private void AddButton(string text, int x, EventHandler click)
    {
        var button = new Button { Text = text };
        button.SetBounds(x, 221, 102, 30);
        button.Click += click;
        Controls.Add(button);
    }

    private void ShowStatus()
    {
        Show();
        WindowState = FormWindowState.Normal;
        Activate();
        Check(false);
    }

    private void OpenLog()
    {
        string log = Path.Combine(folder, "server.log");
        if (File.Exists(log)) Process.Start(log);
        else MessageBox.Show(this, "아직 서버 로그가 없습니다.", Text);
    }

    private void Check(bool start)
    {
        if (busy) return;
        busy = true;
        ThreadPool.QueueUserWorkItem(delegate {
            string[] result;
            try { result = ReadStatus(start); }
            catch (Exception error) { result = new[] { "시작 실패", error.Message }; }
            if (!IsDisposed && IsHandleCreated)
            {
                BeginInvoke(new Action(delegate {
                    busy = false;
                    status.Text = result[0];
                    detail.Text = result[1];
                    if (tray != null) tray.Text = "GNFLHS 학교 AI · " + result[0];
                }));
            }
        });
    }

    private string[] ReadStatus(bool start)
    {
        var json = new JavaScriptSerializer();
        string settings = Path.Combine(folder, "settings.json");
        if (!File.Exists(settings)) settings = Path.Combine(folder, "settings.example.json");
        var config = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(settings));
        object value;
        string host = config.TryGetValue("host", out value) ? Convert.ToString(value) : "127.0.0.1";
        if (host == "0.0.0.0") host = "127.0.0.1";
        if (host == "::") host = "::1";
        int port = config.TryGetValue("port", out value) ? Convert.ToInt32(value) : 18765;
        bool tls = config.TryGetValue("tls_cert", out value) && value != null;
        string[] ready = Probe(host, port, tls, json);
        if (ready != null)
        {
            ready[1] += "\n\n" + CheckPublic(start, json);
            return ready;
        }
        if (server != null && !server.HasExited)
            return new[] { "서버 시작 중…", "서버 준비 상태를 확인하고 있습니다." };
        if (PortOpen(host, port))
            return new[] { "서버 확인 실패", port + " 포트에 다른 서비스가 응답합니다." };
        if (!start)
            return new[] { "서버 중지됨", server == null ? "다시 확인을 눌러 시작하세요." : "로그에서 시작 오류를 확인하세요." };

        string file = Path.Combine(folder, "launch.pyw");
        if (!File.Exists(file)) return new[] { "시작 실패", "launch.pyw 파일이 없습니다. 서버 폴더 전체를 복사해 주세요." };
        string args = "-B \"" + file + "\"";
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string python = Path.Combine(local, @"Programs\Python\Python312\pythonw.exe");
        server = File.Exists(python) ? Start(python, args) : null;
        if (server == null) server = Start("pyw.exe", "-3 " + args) ?? Start("pythonw.exe", args);
        return server == null
            ? new[] { "시작 실패", "Python 3의 pythonw.exe를 찾지 못했습니다." }
            : new[] { "서버 시작 중…", "터미널 없이 서버를 시작했습니다." };
    }

    private Process Start(string program, string arguments)
    {
        try
        {
            return Process.Start(new ProcessStartInfo(program, arguments) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = folder
            });
        }
        catch (Win32Exception) { return null; }
    }

    private string CheckPublic(bool force, JavaScriptSerializer json)
    {
        if (!force && DateTime.UtcNow - checkedPublicAt < TimeSpan.FromSeconds(15))
            return publicStatus;
        checkedPublicAt = DateTime.UtcNow;
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(PublicAddress);
            request.Proxy = null;
            request.Timeout = 2000;
            request.ReadWriteTimeout = 2000;
            request.AllowAutoRedirect = false;
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var data = json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                object service;
                publicStatus = data.TryGetValue("service", out service) && Equals(service, "gnflhs-school-ai")
                    ? "외부 주소: 학교 AI 응답 확인"
                    : "외부 주소: 학교 AI 응답을 확인하지 못했습니다.";
            }
        }
        catch (WebException error)
        {
            using (var response = error.Response as HttpWebResponse)
                publicStatus = response != null && response.StatusCode == HttpStatusCode.NotFound
                    ? "외부 주소: AI API 없음(404). 공유기 포트 전달 대상을 확인하세요."
                    : "외부 주소: 연결 실패. 포트 전달 또는 허용 네트워크를 확인하세요.";
        }
        catch (ArgumentException)
        {
            publicStatus = "외부 주소: 올바른 학교 AI 응답이 아닙니다.";
        }
        return publicStatus;
    }

    private static string[] Probe(string host, int port, bool tls, JavaScriptSerializer json)
    {
        if (tls) return PortOpen(host, port) ? new[] { "HTTPS 수신 중", host + ":" + port } : null;
        try
        {
            var uri = new UriBuilder("http", host, port, "/v1/health").Uri;
            var request = (HttpWebRequest)WebRequest.Create(uri);
            request.Proxy = null;
            request.Timeout = 2500;
            request.ReadWriteTimeout = 2500;
            request.AllowAutoRedirect = false;
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var data = json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                object service, tasks;
                if (!data.TryGetValue("service", out service) || !Equals(service, "gnflhs-school-ai")) return null;
                var lines = new List<string>();
                if (data.TryGetValue("tasks", out tasks) && tasks is Dictionary<string, object>)
                    foreach (var item in (Dictionary<string, object>)tasks)
                        lines.Add(item.Key + "  " + item.Value);
                return new[] { "서버 실행 중", lines.Count == 0 ? "연결됨 · 준비된 모델 없음" : string.Join("\n", lines) };
            }
        }
        catch (WebException) { return null; }
        catch (ArgumentException) { return null; }
    }

    private static bool PortOpen(string host, int port)
    {
        try
        {
            using (var client = new TcpClient())
                return client.ConnectAsync(host, port).Wait(800) && client.Connected;
        }
        catch (AggregateException) { return false; }
    }
}
