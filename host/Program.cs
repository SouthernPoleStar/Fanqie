using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Speech.Synthesis;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FanqieReader
{
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        private static void EnableHighDpi()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
                SetProcessDpiAwarenessContext(new IntPtr(-4));
            }
            catch (Exception)
            {
            }
        }
        private static Process _node;
        private static int _port;
        private static string _logFile;
        private static SpeechSynthesizer _synth;
        private static string _token = "";

        private static void Log(string message)
        {
            try
            {
                if (_logFile == null)
                {
                    string dir = Path.Combine(BaseDir, "data");
                    try { Directory.CreateDirectory(dir); } catch (Exception) { dir = Path.GetTempPath(); }
                    _logFile = Path.Combine(dir, "app.log");
                }
                File.AppendAllText(_logFile, DateTime.Now.ToString("HH:mm:ss") + "  " + message + Environment.NewLine, Encoding.UTF8);
            }
            catch (Exception)
            {
            }
        }

        [STAThread]
        private static void Main()
        {
            AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs e)
            {
                Log("UNHANDLED: " + e.ExceptionObject);
            };

            Log("==== start ====");
            EnableHighDpi();
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                var form = new Form();
                form.AutoScaleMode = AutoScaleMode.None;
                form.Text = "番茄阅读器";
                var wa = Screen.PrimaryScreen.WorkingArea;
                form.Width = Math.Min(1200, Math.Max(900, wa.Width - 80));
                form.Height = Math.Min(860, Math.Max(600, wa.Height - 80));
                form.MinimumSize = new System.Drawing.Size(900, 600);
                form.StartPosition = FormStartPosition.CenterScreen;
                form.BackColor = System.Drawing.Color.FromArgb(250, 247, 242);

                var webView = new WebView2();
                webView.Dock = DockStyle.Fill;
                form.Controls.Add(webView);
                Log("controls ready");

                form.Shown += delegate { StartAsync(form, webView); };
                form.FormClosed += delegate { Log("form closed"); StopNode(); };

                Application.Run(form);
                Log("==== exit ====");
            }
            catch (Exception ex)
            {
                Log("FATAL: " + ex);
                MessageBox.Show("启动失败：" + ex.Message, "番茄阅读器", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private static string BaseDir
        {
            get { return AppDomain.CurrentDomain.BaseDirectory; }
        }

        private static string _secureCookie = "";

        private static void LoadSecureCookie()
        {
            try
            {
                string file = Path.Combine(DataDir, "session.bin");
                if (!File.Exists(file)) return;
                byte[] enc = File.ReadAllBytes(file);
                byte[] plain = ProtectedData.Unprotect(enc, null, DataProtectionScope.CurrentUser);
                _secureCookie = Encoding.UTF8.GetString(plain);
                Log("cookie loaded (dpapi) len=" + _secureCookie.Length);
            }
            catch (Exception ex)
            {
                Log("cookie load failed: " + ex.Message);
            }
        }

        private static void SaveSecureCookie(string cookie)
        {
            try
            {
                string file = Path.Combine(DataDir, "session.bin");
                byte[] enc = ProtectedData.Protect(Encoding.UTF8.GetBytes(cookie), null, DataProtectionScope.CurrentUser);
                File.WriteAllBytes(file, enc);
                _secureCookie = cookie;
                Log("cookie saved (dpapi)");
            }
            catch (Exception ex)
            {
                Log("cookie save failed: " + ex.Message);
            }
        }

        private static string _dataDir;

        private static string DataDir
        {
            get
            {
                if (_dataDir != null) return _dataDir;
                string[] candidates = new string[]
                {
                    Path.Combine(BaseDir, "data"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FanqieReader"),
                    Path.Combine(Path.GetTempPath(), "FanqieReader")
                };
                foreach (string dir in candidates)
                {
                    try
                    {
                        Directory.CreateDirectory(dir);
                        string probe = Path.Combine(dir, ".probe");
                        File.WriteAllText(probe, "1");
                        File.Delete(probe);
                        _dataDir = dir;
                        return dir;
                    }
                    catch (Exception)
                    {
                    }
                }
                _dataDir = Path.Combine(BaseDir, "data");
                return _dataDir;
            }
        }

        private static int FreePort()
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            return port;
        }

        private static void StartNode()
        {
            _port = FreePort();
            string nodeExe = Path.Combine(BaseDir, "app", "runtime", "node.exe");
            string serverJs = Path.Combine(BaseDir, "app", "server", "server.js");
            if (!File.Exists(nodeExe))
            {
                throw new Exception("缺少运行文件：app\\runtime\\node.exe");
            }
            if (!File.Exists(serverJs))
            {
                throw new Exception("缺少运行文件：app\\server\\server.js");
            }

            var psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = "\"" + serverJs + "\" " + _port;
            psi.WorkingDirectory = Path.Combine(BaseDir, "app");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.EnvironmentVariables["FQ_DATA_DIR"] = DataDir;
            if (!string.IsNullOrEmpty(_token)) psi.EnvironmentVariables["FQ_TOKEN"] = _token;
            if (!string.IsNullOrEmpty(_secureCookie)) psi.EnvironmentVariables["FQ_COOKIE"] = _secureCookie;
            _node = Process.Start(psi);
            Log("node started pid=" + (_node == null ? "null" : _node.Id.ToString()) + " port=" + _port);
        }

        private static void StopNode()
        {
            try
            {
                if (_node != null && !_node.HasExited)
                {
                    _node.Kill();
                    Log("node killed");
                }
            }
            catch (Exception ex)
            {
                Log("kill error " + ex.Message);
            }
        }

        private static bool WaitForServer(int timeoutMs)
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline)
            {
                try
                {
                    var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + _port + "/api/ping");
                    request.Timeout = 800;
                    request.Proxy = null;
                    if (!string.IsNullOrEmpty(_token)) request.Headers["X-FQ-Token"] = _token;
                    using (var response = (HttpWebResponse)request.GetResponse())
                    {
                        if (response.StatusCode == HttpStatusCode.OK)
                        {
                            return true;
                        }
                    }
                }
                catch (Exception)
                {
                    Thread.Sleep(180);
                }
            }
            return false;
        }

        private static void CreateSynth()
        {
            try
            {
                Log("tts: creating synthesizer (pre-webview)");
                _synth = new SpeechSynthesizer();
                _synth.Rate = 0;
                _synth.Volume = 100;
                int voices = 0;
                foreach (InstalledVoice voice in _synth.GetInstalledVoices())
                {
                    voices++;
                    Log("tts voice candidate: " + voice.VoiceInfo.Name + " / " + voice.VoiceInfo.Culture);
                    if (voice.Enabled && voice.VoiceInfo.Culture != null &&
                        voice.VoiceInfo.Culture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase))
                    {
                        try
                        {
                            _synth.SelectVoice(voice.VoiceInfo.Name);
                            Log("tts selected: " + voice.VoiceInfo.Name);
                        }
                        catch (Exception ex)
                        {
                            Log("tts select failed: " + ex.Message);
                            try
                            {
                                _synth.SelectVoiceByHints(VoiceGender.Female, VoiceAge.Adult, 0, new CultureInfo("zh-CN"));
                                Log("tts selected by hints: " + _synth.Voice.Name);
                            }
                            catch (Exception ex2)
                            {
                                Log("tts select by hints failed: " + ex2.Message);
                            }
                        }
                        break;
                    }
                }
                Log("tts voices total: " + voices);
            }
            catch (Exception ex)
            {
                Log("tts create failed: " + ex.Message);
            }
        }


        private static Form _comicForm;
        private static WebView2 _comicView;


        private static void OpenWebWindow(Form owner, string url, string title)
        {
            var f = new Form();
            f.AutoScaleMode = AutoScaleMode.None;
            f.Text = title;
            f.Width = 1000;
            f.Height = 860;
            f.StartPosition = FormStartPosition.CenterParent;
            f.BackColor = System.Drawing.Color.FromArgb(18, 21, 26);
            var wv = new WebView2();
            wv.Dock = DockStyle.Fill;
            f.Controls.Add(wv);
            f.Shown += async delegate
            {
                try
                {
                    string dir = Path.Combine(DataDir, "WebView2Reader");
                    Directory.CreateDirectory(dir);
                    var env = await CoreWebView2Environment.CreateAsync(null, dir, null);
                    await wv.EnsureCoreWebView2Async(env);
                    wv.CoreWebView2.Navigate(url);
                }
                catch (Exception ex)
                {
                    Log("reader window failed: " + ex.Message);
                }
            };
            f.Show(owner);
        }

        private static void WireComic(Form form, WebView2 main)
        {
            try
            {
                main.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = null;
                    try { msg = e.TryGetWebMessageAsString(); }
                    catch (Exception) { return; }
                    if (msg != null && msg.StartsWith("opencomic|"))
                    {
                        OpenWebWindow(form, "https://fanqienovel.com/reader/" + msg.Substring(10) + "?enter_from=reader", "番茄漫画");
                    }
                    else if (msg != null && msg.StartsWith("comic|"))
                    {
                        FetchComic(main, msg.Substring(6));
                    }
                };
            }
            catch (Exception ex)
            {
                Log("comic wire failed: " + ex.Message);
            }
        }

        private static async void FetchComic(WebView2 main, string itemId)
        {
            try
            {
                if (_comicForm == null || _comicForm.IsDisposed)
                {
                    _comicForm = new Form();
                    _comicForm.FormBorderStyle = FormBorderStyle.None;
                    _comicForm.ShowInTaskbar = false;
                    _comicForm.StartPosition = FormStartPosition.Manual;
                    _comicForm.Location = new System.Drawing.Point(-3200, -3200);
                    _comicForm.Size = new System.Drawing.Size(1100, 900);
                    _comicView = new WebView2();
                    _comicView.Dock = DockStyle.Fill;
                    _comicForm.Controls.Add(_comicView);
                    _comicForm.Text = "comic-fetch";
                    _comicForm.Show();
                    Log("comic: form shown");
                    string dir = Path.Combine(DataDir, "WebView2Comic");
                    Directory.CreateDirectory(dir);
                    var comicOptions = new CoreWebView2EnvironmentOptions("--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling --disable-features=CalculateNativeWinOcclusion --disable-gpu");
                    var env = await CoreWebView2Environment.CreateAsync(null, dir, comicOptions);
                    await _comicView.EnsureCoreWebView2Async(env);
                    Log("comic: webview ready");
                }

                _comicView.CoreWebView2.Navigate("https://fanqienovel.com/reader/" + itemId + "?enter_from=reader");
                Log("comic: navigate " + itemId);

                for (int i = 0; i < 24; i++)
                {
                    await System.Threading.Tasks.Task.Delay(600);
                    string json = null;
                    try
                    {
                        await _comicView.CoreWebView2.ExecuteScriptAsync("window.scrollTo(0, document.body.scrollHeight);");
                        json = await _comicView.CoreWebView2.ExecuteScriptAsync(
                            "Array.from(document.images).map(function(i){return i.src}).filter(function(u){return u.indexOf('novel-pic')>=0 && u.indexOf('tplv-resize')<0})");
                    }
                    catch (Exception) { continue; }
                    Log("comic: poll " + i + " len=" + (json == null ? -1 : json.Length));
                    if (!string.IsNullOrEmpty(json) && json != "[]" && json != "null")
                    {
                        main.CoreWebView2.ExecuteScriptAsync("window.__onComic && window.__onComic('" + itemId + "'," + json + ")");
                        return;
                    }
                }
                main.CoreWebView2.ExecuteScriptAsync("window.__onComic && window.__onComic('" + itemId + "',[])");
            }
            catch (Exception ex)
            {
                Log("comic fetch failed: " + ex.Message);
                try { main.CoreWebView2.ExecuteScriptAsync("window.__onComic && window.__onComic('" + itemId + "',[])"); }
                catch (Exception) { }
            }
        }

        private static void WireTts(Form form, WebView2 webView)
        {
            if (_synth == null) return;
            try
            {

                _synth.SpeakCompleted += delegate
                {
                    try
                    {
                        form.BeginInvoke(new Action(delegate
                        {
                            try
                            {
                                webView.CoreWebView2.ExecuteScriptAsync("window.__onTtsDone && window.__onTtsDone()");
                            }
                            catch (Exception)
                            {
                            }
                        }));
                    }
                    catch (Exception)
                    {
                    }
                };

                webView.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = null;
                    try { msg = e.TryGetWebMessageAsString(); }
                    catch (Exception) { return; }
                    if (string.IsNullOrEmpty(msg)) return;
                    if (msg == "stop")
                    {
                        try { _synth.SpeakAsyncCancelAll(); } catch (Exception) { }
                        return;
                    }
                    if (msg.StartsWith("speak|"))
                    {
                        string text = msg.Substring(6);
                        if (text.Length > 1500) text = text.Substring(0, 1500);
                        try { _synth.SpeakAsync(text); } catch (Exception ex) { Log("tts error " + ex.Message); }
                    }
                };
            }
            catch (Exception ex)
            {
                Log("tts setup failed: " + ex.Message);
            }
        }

        private static void WireLogin(Form form, WebView2 webView)
        {
            try
            {
                webView.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = null;
                    try { msg = e.TryGetWebMessageAsString(); }
                    catch (Exception) { return; }
                    Program.Log("bridge msg: " + msg);
                    if (msg == "login")
                    {
                        Program.Log("open login window");
                        OpenLoginWindow(form, webView);
                    }
                };
            }
            catch (Exception ex)
            {
                Log("login wire failed: " + ex.Message);
            }
        }

        private static void OpenLoginWindow(Form owner, WebView2 main)
        {
            var f = new Form();
            f.AutoScaleMode = AutoScaleMode.None;
            f.Text = "登录番茄账号";
            f.Width = 1100;
            f.Height = 900;
            f.StartPosition = FormStartPosition.CenterParent;
            f.BackColor = System.Drawing.Color.FromArgb(18, 21, 26);
            var wv = new WebView2();
            wv.Dock = DockStyle.Fill;
            f.Controls.Add(wv);

            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 1500;

            f.Shown += async delegate
            {
                try
                {
                    string loginData = Path.Combine(DataDir, "WebView2Login");
                    Directory.CreateDirectory(loginData);
                    var loginOptions = new CoreWebView2EnvironmentOptions();
                    if (Environment.GetEnvironmentVariable("FQ_DEBUG") == "1") loginOptions.AdditionalBrowserArguments = "--remote-debugging-port=9334";
                    var env = await CoreWebView2Environment.CreateAsync(null, loginData, loginOptions);
                    await wv.EnsureCoreWebView2Async(env);
                    wv.CoreWebView2.Navigate("https://fanqienovel.com/");
                }
                catch (Exception ex)
                {
                    Log("login webview failed: " + ex.Message);
                    return;
                }

                timer.Tick += async delegate
                {
                    try
                    {
                        var cookies = await wv.CoreWebView2.CookieManager.GetCookiesAsync("https://fanqienovel.com");
                        var list = cookies.Where(c => !string.IsNullOrEmpty(c.Name)).ToList();
                        bool has = list.Any(c => c.Name == "sessionid" || c.Name == "sid_tt" || c.Name == "sid_guard");
                        if (!has) return;

                        timer.Stop();
                        string cookie = string.Join("; ", list.Select(c => c.Name + "=" + c.Value));
                        bool ok = PostLogin(cookie);
                        if (ok)
                        {
                            try { main.CoreWebView2.ExecuteScriptAsync("window.__onLogin && window.__onLogin()"); }
                            catch (Exception) { }
                            f.Close();
                        }
                        else
                        {
                            MessageBox.Show(f, "登录信息校验失败，请重试。", "番茄阅读器", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            timer.Start();
                        }
                    }
                    catch (Exception ex)
                    {
                        Log("login poll: " + ex.Message);
                    }
                };
                timer.Start();
            };

            f.FormClosed += delegate { timer.Stop(); };
            f.Show(owner);
        }

        private static bool PostLogin(string cookie)
        {
            try
            {
                string json = "{\"cookie\":\"" + cookie.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + _port + "/api/login");
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Proxy = null;
                req.Timeout = 15000;
                if (!string.IsNullOrEmpty(_token)) req.Headers["X-FQ-Token"] = _token;
                byte[] data = Encoding.UTF8.GetBytes(json);
                req.ContentLength = data.Length;
                using (var s = req.GetRequestStream())
                {
                    s.Write(data, 0, data.Length);
                }
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(resp.GetResponseStream()))
                {
                    string body = reader.ReadToEnd();
                    Log("login result: " + body.Substring(0, Math.Min(120, body.Length)));
                    bool ok = body.IndexOf("\"ok\":true", StringComparison.OrdinalIgnoreCase) >= 0;
                    if (ok) SaveSecureCookie(cookie);
                    return ok;
                }
            }
            catch (Exception ex)
            {
                Log("login post failed: " + ex.Message);
                return false;
            }
        }

        private static async void StartAsync(Form form, WebView2 webView)
        {
            try
            {
                Log("StartAsync begin");
                CreateSynth();
                _token = Guid.NewGuid().ToString("N");
                LoadSecureCookie();
                StartNode();
                bool ready = await System.Threading.Tasks.Task.Run(delegate { return WaitForServer(25000); });
                Log("server ready=" + ready);
                if (!ready)
                {
                    StopNode();
                    MessageBox.Show(form, "本地服务启动失败，请检查是否有安全软件拦截 runtime\\node.exe。", "番茄阅读器",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                    form.Close();
                    return;
                }

                string userDataFolder = Path.Combine(DataDir, "WebView2");
                Directory.CreateDirectory(userDataFolder);
                Log("creating webview2 env");
                var options = new CoreWebView2EnvironmentOptions();
                if (Environment.GetEnvironmentVariable("FQ_DEBUG") == "1")
                {
                    options.AdditionalBrowserArguments = "--remote-debugging-port=9333";
                }
                var env = await CoreWebView2Environment.CreateAsync(null, userDataFolder, options);
                await webView.EnsureCoreWebView2Async(env);
                Log("webview2 ready");

                var settings = webView.CoreWebView2.Settings;
                settings.AreDevToolsEnabled = false;
                settings.AreDefaultContextMenusEnabled = true;
                settings.IsStatusBarEnabled = false;
                settings.AreBrowserAcceleratorKeysEnabled = false;

                webView.CoreWebView2.Navigate("http://127.0.0.1:" + _port + "/");
                Log("navigated");

                WireTts(form, webView);
                WireLogin(form, webView);
                WireComic(form, webView);
            }
            catch (Exception ex)
            {
                Log("StartAsync error: " + ex);
                MessageBox.Show(form, "启动失败：" + ex.Message, "番茄阅读器",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                form.Close();
            }
        }
    }
}
