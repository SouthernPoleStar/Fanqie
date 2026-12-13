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
        // 与本地服务共享的“文件对话框能力”密钥，启动时随机生成，仅通过环境变量传给 node，
        // 不注入页面。用于给原生文件对话框选中的路径签名，防任意路径读/写与 SSRF。
        private static string _pickSecret = "";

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

                var form = new MainForm();
                form.AutoScaleMode = AutoScaleMode.None;
                form.Text = "番茄阅读器";
                var wa = Screen.PrimaryScreen.WorkingArea;
                form.Width = Math.Min(1200, Math.Max(900, wa.Width - 80));
                form.Height = Math.Min(860, Math.Max(600, wa.Height - 80));
                form.MinimumSize = new System.Drawing.Size(900, 600);
                form.StartPosition = FormStartPosition.CenterScreen;
                form.BackColor = System.Drawing.Color.FromArgb(20, 23, 27);

                var webView = new WebView2();
                webView.Dock = DockStyle.None;
                form.SetContent(webView);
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
            if (!string.IsNullOrEmpty(_pickSecret)) psi.EnvironmentVariables["FQ_PICK_SECRET"] = _pickSecret;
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
                    // 服务端会严格校验来源。宿主进程自身的请求明确声明本源 Referer，
                    // 避免被当成"无来源的可疑请求"拒绝（1.4.5 曾因此无法判定服务就绪而黑屏）。
                    request.Referer = "http://127.0.0.1:" + _port + "/";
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

        /* ---------------- 在线更新（GitHub Releases） ---------------- */

        private const string AppVersion = "1.4.6";
        private const string LatestReleaseUrl = "https://api.github.com/repos/SouthernPoleStar/Fanqie/releases/latest";
        private static bool _updateChecking = false;

        private static string UpdateCacheFile
        {
            get { return Path.Combine(DataDir, "update.json"); }
        }

        private static void WireUpdate(Form form, WebView2 webView)
        {
            try
            {
                webView.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = null;
                    try { msg = e.TryGetWebMessageAsString(); }
                    catch (Exception) { return; }
                    if (msg == "checkupdate") CheckUpdates(form, true);
                };
            }
            catch (Exception ex)
            {
                Log("update wire failed: " + ex.Message);
            }
        }

        private static void StartUpdateCheck(Form form)
        {
            System.Threading.Tasks.Task.Run(delegate
            {
                try
                {
                    // 启动 3 秒后再查，别和首屏抢资源
                    System.Threading.Thread.Sleep(3000);
                    var info = FetchLatest();
                    if (info == null) return;
                    bool newer = IsNewer(info.Tag, AppVersion);
                    Log("update check: latest=" + info.Tag + " current=" + AppVersion + " newer=" + newer + " setup=" + (info.SetupUrl.Length > 0));
                    if (!newer) { SaveCheckStamp(info.Tag); return; }
                    form.BeginInvoke((MethodInvoker)delegate { ShowUpdateDialog(form, info); });
                }
                catch (Exception ex)
                {
                    Log("update check failed: " + ex.Message);
                }
            });
        }

        private static bool ShouldCheck()
        {
            try
            {
                if (!File.Exists(UpdateCacheFile)) return true;
                string raw = File.ReadAllText(UpdateCacheFile);
                string at = GetJsonString(raw, "lastCheck");
                long ts = 0;
                long.TryParse(at, out ts);
                if (ts <= 0) return true;
                return (DateTimeOffset.UtcNow.ToUnixTimeSeconds() - ts) > 6 * 3600;
            }
            catch (Exception)
            {
                return true;
            }
        }

        private static void SaveCheckStamp(string tag)
        {
            try
            {
                string ignored = "";
                if (File.Exists(UpdateCacheFile))
                {
                    string raw = File.ReadAllText(UpdateCacheFile);
                    string ig = GetJsonString(raw, "ignoredVersion");
                    if (ig != null) ignored = ig;
                }
                string json = "{\"lastCheck\":\"" + DateTimeOffset.UtcNow.ToUnixTimeSeconds()
                    + "\",\"ignoredVersion\":\"" + ignored.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                File.WriteAllText(UpdateCacheFile, json);
            }
            catch (Exception) { }
        }

        private static string GetIgnoredVersion()
        {
            try
            {
                if (!File.Exists(UpdateCacheFile)) return "";
                return GetJsonString(File.ReadAllText(UpdateCacheFile), "ignoredVersion") ?? "";
            }
            catch (Exception) { return ""; }
        }

        private static void IgnoreVersion(string tag)
        {
            try
            {
                string json = "{\"lastCheck\":\"" + DateTimeOffset.UtcNow.ToUnixTimeSeconds()
                    + "\",\"ignoredVersion\":\"" + tag.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                File.WriteAllText(UpdateCacheFile, json);
            }
            catch (Exception) { }
        }

        private class UpdateInfo
        {
            public string Tag = "";
            public bool Forced = false;
            public string Name = "";
            public string Notes = "";
            public string SetupUrl = "";
            public long Size = 0;
            // 官方 Release API 在 asset.digest 中给出的 sha256（经 HTTPS 从 api.github.com 获取），
            // 作为校验下载包的信任根。为空时禁止自动执行安装程序（fail-closed）。
            public string SetupSha256 = "";
        }

        private static string GetJsonString(string raw, string key)
        {
            var m = System.Text.RegularExpressions.Regex.Match(raw, "\"" + key + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
            if (!m.Success) return null;
            return Unescape(m.Groups[1].Value);
        }

        private static long GetJsonNumber(string raw, string key)
        {
            var m = System.Text.RegularExpressions.Regex.Match(raw, "\"" + key + "\"\\s*:\\s*(-?\\d+)");
            long v;
            return m.Success && long.TryParse(m.Groups[1].Value, out v) ? v : 0;
        }

        // 提取 JSON 数组中每个顶层对象的原文（用大括号深度配平，正确跳过嵌套对象与字符串中的括号）。
        // 用于逐个解析 assets，确保 name/digest/browser_download_url 来自同一对象。
        private static System.Collections.Generic.List<string> ExtractTopObjects(string raw, string arrayKey)
        {
            var list = new System.Collections.Generic.List<string>();
            int k = raw.IndexOf("\"" + arrayKey + "\"");
            if (k < 0) return list;
            int lb = raw.IndexOf('[', k);
            if (lb < 0) return list;

            int depth = 0, objDepth = 0, objStart = -1;
            bool inStr = false, esc = false;
            for (int i = lb; i < raw.Length; i++)
            {
                char c = raw[i];
                if (inStr)
                {
                    if (esc) esc = false;
                    else if (c == '\\') esc = true;
                    else if (c == '"') inStr = false;
                    continue;
                }
                if (c == '"') { inStr = true; continue; }
                if (c == '[') { depth++; continue; }
                if (c == ']')
                {
                    depth--;
                    if (depth <= 0) break;
                    continue;
                }
                if (c == '{')
                {
                    if (depth == 1 && objStart < 0) { objStart = i; objDepth = 0; }
                    objDepth++;
                    continue;
                }
                if (c == '}')
                {
                    objDepth--;
                    if (objStart >= 0 && objDepth == 0)
                    {
                        list.Add(raw.Substring(objStart, i - objStart + 1));
                        objStart = -1;
                    }
                    continue;
                }
            }
            return list;
        }

        private static string Unescape(string s)
        {
            return s.Replace("\\r", "\r").Replace("\\n", "\n").Replace("\\t", "\t")
                    .Replace("\\\"", "\"").Replace("\\\\", "\\").Replace("\\/", "/");
        }

        private static UpdateInfo FetchLatest()
        {
            try { ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; }
            catch (Exception) { }

            // 安全优先：必须以 GitHub API 返回的 asset.digest 作为校验根。
            // API 失败（限流/网络）时，才退回 302 拿 tag 并按 tag 再查一次 API 补 digest。
            // 若始终拿不到 digest，返回的对象 SetupSha256 为空，更新流程会 fail-closed。
            var info = FetchByApi();
            if (info != null && !string.IsNullOrEmpty(info.SetupSha256)) return info;

            var redir = FetchByRedirect();
            if (redir == null) return info;
            var tagged = FetchByTag(redir.Tag);
            if (tagged != null && !string.IsNullOrEmpty(tagged.SetupSha256)) return tagged;
            return redir; // 无 digest：后续禁止自动执行
        }

        private static UpdateInfo FetchByRedirect()
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("https://github.com/SouthernPoleStar/Fanqie/releases/latest");
                req.UserAgent = "FanqieReader-Updater";
                req.Proxy = null;
                req.Timeout = 15000;
                req.AllowAutoRedirect = false;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    string loc = resp.Headers["Location"] ?? "";
                    resp.Close();
                    int idx = loc.IndexOf("/releases/tag/");
                    if (idx < 0) return null;
                    string tag = loc.Substring(idx + "/releases/tag/".Length).Trim('/');
                    if (tag.Length == 0) return null;

                    var info = new UpdateInfo();
                    info.Tag = tag;
                    info.Forced = IsForcedTag(tag);
                    info.Name = "番茄阅读器 " + tag;
                    info.SetupUrl = "https://github.com/SouthernPoleStar/Fanqie/releases/download/" + tag + "/FanqieReader-" + tag.TrimStart('v', 'V') + "-setup.exe";
                    info.Notes = FetchNotes(tag);
                    return info;
                }
            }
            catch (Exception ex)
            {
                Log("update redirect failed: " + ex.Message);
                return null;
            }
        }

        private static string FetchNotes(string tag)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("https://github.com/SouthernPoleStar/Fanqie/releases/tag/" + tag);
                req.UserAgent = "FanqieReader-Updater";
                req.Proxy = null;
                req.Timeout = 15000;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string html = reader.ReadToEnd();
                    var m = System.Text.RegularExpressions.Regex.Match(html, @"<div[^>]*class=""[^""]*markdown-body[^""]*""[^>]*>([\s\S]*?)</div>");
                    if (!m.Success) return "";
                    string body = m.Groups[1].Value;
                    body = System.Text.RegularExpressions.Regex.Replace(body, @"<br\s*/?>", "\n");
                    body = System.Text.RegularExpressions.Regex.Replace(body, @"</(p|li|h\d|div)>", "\n");
                    body = System.Text.RegularExpressions.Regex.Replace(body, "<[^>]+>", "");
                    body = System.Net.WebUtility.HtmlDecode(body);
                    body = body.Replace("\r", "");
                    body = System.Text.RegularExpressions.Regex.Replace(body, @"\n{3,}", "\n\n").Trim();
                    if (body.Length > 1500) body = body.Substring(0, 1500) + "…";
                    return body;
                }
            }
            catch (Exception ex)
            {
                Log("update notes failed: " + ex.Message);
                return "";
            }
        }

        private static UpdateInfo FetchByApi()
        {
            return FetchByReleaseUrl(LatestReleaseUrl);
        }

        // 按 tag 精确查询某个 release（FetchByApi 被限流时的兜底，同样带 digest）
        private static UpdateInfo FetchByTag(string tag)
        {
            if (string.IsNullOrEmpty(tag)) return null;
            return FetchByReleaseUrl("https://api.github.com/repos/SouthernPoleStar/Fanqie/releases/tags/" + tag);
        }

        // 统一解析 GitHub Release API 响应。
        // 关键点：setup.exe 的下载地址与 sha256 必须来自"同一个 asset 对象"，
        // 避免 zip 与 exe 的 digest 张冠李戴。digest 形如 "sha256:<64位十六进制>"。
        private static UpdateInfo FetchByReleaseUrl(string apiUrl)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(apiUrl);
                req.UserAgent = "FanqieReader-Updater";
                req.Accept = "application/vnd.github+json";
                req.Proxy = null;
                req.Timeout = 15000;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string raw = reader.ReadToEnd();
                    var info = new UpdateInfo();
                    info.Tag = GetJsonString(raw, "tag_name") ?? "";
                    info.Forced = IsForcedTag(info.Tag);
                    info.Name = GetJsonString(raw, "name") ?? info.Tag;
                    info.Notes = GetJsonString(raw, "body") ?? "";
                    if (info.Tag.Length == 0) return null;

                    // 逐个解析 assets 数组中的对象，找出文件名以 -setup.exe 结尾的那个。
                    // name/digest/browser_download_url/size 必须取自同一对象，避免张冠李戴。
                    foreach (string obj in ExtractTopObjects(raw, "assets"))
                    {
                        string aname = GetJsonString(obj, "name") ?? "";
                        if (!aname.EndsWith("-setup.exe", StringComparison.OrdinalIgnoreCase)) continue;

                        info.SetupUrl = GetJsonString(obj, "browser_download_url") ?? "";
                        string digest = GetJsonString(obj, "digest") ?? ""; // "sha256:xxxx"
                        if (digest.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase))
                            info.SetupSha256 = digest.Substring(7).Trim().ToLowerInvariant();
                        info.Size = GetJsonNumber(obj, "size");
                        break;
                    }
                    return info;
                }
            }
            catch (Exception ex)
            {
                Log("update api failed: " + ex.Message);
                return null;
            }
        }

        private static bool IsForcedTag(string tag)
        {
            if (string.IsNullOrEmpty(tag)) return false;
            return tag.IndexOf("Must.be.updated", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static bool IsNewer(string remote, string local)
        {
            try
            {
                var ma = System.Text.RegularExpressions.Regex.Match(remote ?? "", "^[vV]?(\\d+(?:\\.\\d+)*)");
                var mb = System.Text.RegularExpressions.Regex.Match(local ?? "", "^[vV]?(\\d+(?:\\.\\d+)*)");
                string a = ma.Success ? ma.Groups[1].Value : "0";
                string b = mb.Success ? mb.Groups[1].Value : "0";
                string[] pa = a.Split('.');
                string[] pb = b.Split('.');
                int n = Math.Max(pa.Length, pb.Length);
                for (int i = 0; i < n; i++)
                {
                    int x = 0, y = 0;
                    if (i < pa.Length) int.TryParse(pa[i], out x);
                    if (i < pb.Length) int.TryParse(pb[i], out y);
                    if (x != y) return x > y;
                }
                return false;
            }
            catch (Exception)
            {
                return false;
            }
        }

        private static void CheckUpdates(Form owner, bool manual)
        {
            if (_updateChecking) return;
            _updateChecking = true;
            System.Threading.Tasks.Task.Run(delegate
            {
                try
                {
                    var info = FetchLatest();
                    if (info == null)
                    {
                        owner.BeginInvoke((MethodInvoker)delegate
                        {
                            MessageBox.Show(owner, "检查更新失败：无法访问 GitHub", "检查更新", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        });
                        return;
                    }
                    bool newer = IsNewer(info.Tag, AppVersion);
                    if (!newer)
                    {
                        if (manual)
                        {
                            owner.BeginInvoke((MethodInvoker)delegate
                            {
                                MessageBox.Show(owner, "已是最新版本（" + AppVersion + "）", "检查更新", MessageBoxButtons.OK, MessageBoxIcon.Information);
                            });
                        }
                        SaveCheckStamp(info.Tag);
                        return;
                    }
                    if (!manual && info.Tag == GetIgnoredVersion()) return;
                    owner.BeginInvoke((MethodInvoker)delegate { ShowUpdateDialog(owner, info); });
                }
                catch (Exception ex)
                {
                    Log("update check failed: " + ex.Message);
                    if (manual)
                    {
                        try
                        {
                            owner.BeginInvoke((MethodInvoker)delegate
                            {
                                MessageBox.Show(owner, "检查更新失败：" + ex.Message, "检查更新", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            });
                        }
                        catch (Exception) { }
                    }
                }
                finally
                {
                    _updateChecking = false;
                }
            });
        }

        private static void ShowUpdateDialog(Form owner, UpdateInfo info)
        {
            try
            {
                bool forced = info.Forced;
                var dlg = new Form();
                dlg.AutoScaleMode = AutoScaleMode.None;
                dlg.Text = forced ? "需要更新后才能继续使用" : "发现新版本";
                dlg.Width = 560;
                dlg.Height = forced ? 470 : 460;
                dlg.StartPosition = FormStartPosition.CenterParent;
                dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
                dlg.MaximizeBox = false;
                dlg.MinimizeBox = false;
                dlg.ControlBox = !forced;
                dlg.BackColor = System.Drawing.Color.FromArgb(20, 23, 27);
                dlg.ForeColor = System.Drawing.Color.FromArgb(233, 230, 223);

                var title = new Label();
                title.Text = (forced ? "此版本必须更新  " : "发现新版本  ") + info.Tag;
                title.Font = new System.Drawing.Font("Microsoft YaHei UI", 13F, System.Drawing.FontStyle.Bold);
                title.ForeColor = System.Drawing.Color.FromArgb(233, 161, 59);
                title.SetBounds(22, 18, 500, 32);
                dlg.Controls.Add(title);

                var sub = new Label();
                sub.Text = "当前版本 " + AppVersion + "  ·  最新版本 " + info.Tag + (info.Size > 0 ? "  ·  " + Math.Round(info.Size / 1024.0 / 1024.0, 1) + " MB" : "");
                sub.ForeColor = System.Drawing.Color.FromArgb(150, 155, 162);
                sub.SetBounds(22, 52, 500, 22);
                dlg.Controls.Add(sub);

                var notes = new TextBox();
                notes.Multiline = true;
                notes.ReadOnly = true;
                notes.ScrollBars = ScrollBars.Vertical;
                notes.BorderStyle = BorderStyle.FixedSingle;
                notes.BackColor = System.Drawing.Color.FromArgb(28, 32, 38);
                notes.ForeColor = System.Drawing.Color.FromArgb(220, 218, 212);
                notes.Text = info.Notes.Length > 0 ? info.Notes : "（该版本没有填写更新说明）";
                notes.SetBounds(22, 84, 500, 250);
                dlg.Controls.Add(notes);

                if (forced)
                {
                    var warn = new Label();
                    warn.Text = "该版本标记为必须更新，更新完成前无法使用。";
                    warn.ForeColor = System.Drawing.Color.FromArgb(233, 161, 59);
                    warn.SetBounds(22, 340, 500, 20);
                    dlg.Controls.Add(warn);
                }

                var bar = new ProgressBar();
                bar.Minimum = 0;
                bar.Maximum = 100;
                bar.SetBounds(22, 366, 500, 8);
                bar.Visible = false;
                dlg.Controls.Add(bar);

                var tip = new Label();
                tip.SetBounds(22, 376, 340, 20);
                tip.ForeColor = System.Drawing.Color.FromArgb(150, 155, 162);
                tip.Visible = false;
                dlg.Controls.Add(tip);

                var btnNow = new Button();
                btnNow.Text = "立即更新";
                btnNow.SetBounds(forced ? 392 : 300, 402, 108, 34);
                btnNow.FlatStyle = FlatStyle.Flat;
                btnNow.FlatAppearance.BorderSize = 0;
                btnNow.BackColor = System.Drawing.Color.FromArgb(233, 161, 59);
                btnNow.ForeColor = System.Drawing.Color.FromArgb(23, 18, 10);
                btnNow.Font = new System.Drawing.Font("Microsoft YaHei UI", 9.5F, System.Drawing.FontStyle.Bold);
                btnNow.Cursor = Cursors.Hand;
                dlg.Controls.Add(btnNow);

                Button btnLater = null;
                Button btnSkip = null;
                if (!forced)
                {
                    btnLater = new Button();
                    btnLater.Text = "稍后";
                    btnLater.SetBounds(414, 402, 60, 34);
                    btnLater.FlatStyle = FlatStyle.Flat;
                    btnLater.FlatAppearance.BorderSize = 0;
                    btnLater.BackColor = System.Drawing.Color.FromArgb(32, 37, 43);
                    btnLater.ForeColor = System.Drawing.Color.FromArgb(200, 200, 200);
                    btnLater.Cursor = Cursors.Hand;
                    dlg.Controls.Add(btnLater);

                    btnSkip = new Button();
                    btnSkip.Text = "忽略此版本";
                    btnSkip.SetBounds(478, 402, 44, 34);
                    btnSkip.FlatStyle = FlatStyle.Flat;
                    btnSkip.FlatAppearance.BorderSize = 0;
                    btnSkip.BackColor = System.Drawing.Color.FromArgb(20, 23, 27);
                    btnSkip.ForeColor = System.Drawing.Color.FromArgb(130, 135, 142);
                    btnSkip.Font = new System.Drawing.Font("Microsoft YaHei UI", 8F);
                    btnSkip.Cursor = Cursors.Hand;
                    dlg.Controls.Add(btnSkip);

                    btnLater.Click += delegate { dlg.Close(); };
                    btnSkip.Click += delegate { IgnoreVersion(info.Tag); dlg.Close(); };
                }
                else
                {
                    // 强制更新不允许关闭窗口（Alt+F4 / 右上角 / 任务栏关闭都拦掉）
                    bool allowClose = false;
                    dlg.FormClosing += delegate(object s2, FormClosingEventArgs e2)
                    {
                        if (!allowClose) e2.Cancel = true;
                    };
                    var btnQuit = new Button();
                    btnQuit.Text = "退出程序";
                    btnQuit.SetBounds(300, 402, 80, 34);
                    btnQuit.FlatStyle = FlatStyle.Flat;
                    btnQuit.FlatAppearance.BorderSize = 0;
                    btnQuit.BackColor = System.Drawing.Color.FromArgb(28, 32, 38);
                    btnQuit.ForeColor = System.Drawing.Color.FromArgb(160, 160, 160);
                    btnQuit.Cursor = Cursors.Hand;
                    btnQuit.Click += delegate
                    {
                        var r = MessageBox.Show(dlg, "退出后将无法使用，确定退出吗？", "退出", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                        if (r == DialogResult.Yes) { allowClose = true; Application.Exit(); }
                    };
                    dlg.Controls.Add(btnQuit);
                    dlg.FormClosing += delegate(object s3, FormClosingEventArgs e3) { };
                }

                btnNow.Click += delegate
                {
                    if (string.IsNullOrEmpty(info.SetupUrl))
                    {
                        MessageBox.Show(dlg, "该版本没有可下载的安装包，请到 Releases 页面手动下载。", "更新", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return;
                    }
                    btnNow.Enabled = false;
                    if (btnLater != null) btnLater.Enabled = false;
                    if (btnSkip != null) btnSkip.Enabled = false;
                    bar.Visible = true;
                    tip.Visible = true;
                    tip.Text = "准备下载…";
                    DownloadAndRun(dlg, info, bar, tip);
                };

                dlg.ShowDialog(owner);
            }
            catch (Exception ex)
            {
                Log("update dialog failed: " + ex.Message);
            }
        }

        // 计算文件的 SHA256（小写十六进制），用于校验下载的安装包
        private static string Sha256File(string file)
        {
            using (var sha = SHA256.Create())
            using (var fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                byte[] hash = sha.ComputeHash(fs);
                var sb = new StringBuilder(hash.Length * 2);
                foreach (byte b in hash) sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }

        private static void DownloadAndRun(Form dlg, UpdateInfo info, ProgressBar bar, Label tip)
        {
            // Fail-closed：没有来自官方 API 的 sha256 就绝不执行任何安装包。
            // 第三方代理线路只有在这一信任根存在时才被允许作为兜底。
            if (string.IsNullOrEmpty(info.SetupSha256) || info.SetupSha256.Length != 64)
            {
                dlg.BeginInvoke((MethodInvoker)delegate
                {
                    MessageBox.Show(dlg,
                        "无法从官方发布接口获取安装包校验值（SHA-256），出于安全考虑已取消自动更新。\n" +
                        "请到发布页手动下载并自行核对：\nhttps://github.com/SouthernPoleStar/Fanqie/releases/tag/" + info.Tag,
                        "更新已取消", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    dlg.Close();
                });
                return;
            }

            string dir = Path.Combine(Path.GetTempPath(), "FanqieReader-update");
            try { Directory.CreateDirectory(dir); } catch (Exception) { }
            string file = Path.Combine(dir, "FanqieReader-" + info.Tag + "-setup.exe");

            // 线路顺序：官方 GitHub 优先；第三方镜像仅作为网络兜底。
            // 无论走哪条线路，下载后都必须通过官方 API 给出的 SHA-256 校验才会执行。
            string[] urls = new string[]
            {
                info.SetupUrl,
                "https://ghfast.top/" + info.SetupUrl,
                "https://gh-proxy.com/" + info.SetupUrl
            };

            var th = new System.Threading.Thread(delegate()
            {
                string lastError = "";
                for (int i = 0; i < urls.Length; i++)
                {
                    if (string.IsNullOrEmpty(urls[i])) continue;
                    try
                    {
                        UpdateTip(dlg, tip, "连接中…（线路 " + (i + 1) + "/" + urls.Length + "）");
                        DownloadTo(urls[i], file, dlg, bar, tip);

                        // 关键：在执行（runas 管理员）之前校验官方 SHA-256。
                        // 任一线路被污染都会在此被拦截，且不得复用旧文件。
                        UpdateTip(dlg, tip, "正在校验安装包完整性…");
                        string actual = Sha256File(file);
                        if (!string.Equals(actual, info.SetupSha256, StringComparison.OrdinalIgnoreCase))
                        {
                            try { File.Delete(file); } catch (Exception) { }
                            lastError = "SHA-256 校验失败，安装包与官方发布不一致，已丢弃（实际=" + actual + "）";
                            Log("update hash mismatch: expected=" + info.SetupSha256 + " actual=" + actual + " line=" + (i + 1));
                            continue; // 换下一条线路重试，绝不执行
                        }

                        UpdateTip(dlg, tip, "校验通过，正在启动安装程序…");
                        try
                        {
                            var psi = new ProcessStartInfo(file);
                            psi.UseShellExecute = true;
                            psi.Verb = "runas";
                            Process.Start(psi);
                            Log("update installer launched (sha256 verified): " + file);
                            dlg.BeginInvoke((MethodInvoker)delegate { Application.Exit(); });
                        }
                        catch (Exception ex)
                        {
                            Log("update launch failed: " + ex.Message);
                            dlg.BeginInvoke((MethodInvoker)delegate
                            {
                                MessageBox.Show(dlg, "启动安装程序失败：" + ex.Message + "\n文件已下载到：" + file, "更新", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            });
                        }
                        return;
                    }
                    catch (Exception ex)
                    {
                        lastError = DescribeError(ex);
                        Log("update download failed (line " + (i + 1) + "): " + lastError + " | " + urls[i]);
                    }
                }
                dlg.BeginInvoke((MethodInvoker)delegate
                {
                    MessageBox.Show(dlg, "下载或校验失败：" + lastError + "\n\n可以到发布页手动下载：\nhttps://github.com/SouthernPoleStar/Fanqie/releases/tag/" + info.Tag, "更新", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    dlg.Close();
                });
            });
            th.IsBackground = true;
            th.Start();
        }

        private static void UpdateTip(Form dlg, Label tip, string text)
        {
            try { dlg.BeginInvoke((MethodInvoker)delegate { tip.Text = text; }); } catch (Exception) { }
        }

        private static string DescribeError(Exception ex)
        {
            var e = ex;
            while (e.InnerException != null) e = e.InnerException;
            string m = e.Message;
            if (e is WebException)
            {
                var we = (WebException)e;
                if (we.Status == WebExceptionStatus.Timeout) m = "连接超时";
                else if (we.Status == WebExceptionStatus.TrustFailure) m = "证书校验失败（检查系统时间或代理）";
                else if (we.Status == WebExceptionStatus.ProxyNameResolutionFailure) m = "代理解析失败";
            }
            return m;
        }

        private static void DownloadTo(string url, string file, Form dlg, ProgressBar bar, Label tip)
        {
            try { ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; } catch (Exception) { }
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.UserAgent = "FanqieReader-Updater";
            req.Proxy = null;
            req.Timeout = 20000;
            req.ReadWriteTimeout = 30000;
            req.AllowAutoRedirect = true;

            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var stream = resp.GetResponseStream())
            using (var fs = new FileStream(file, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                long total = resp.ContentLength;
                byte[] buf = new byte[81920];
                long got = 0;
                int n;
                int lastPct = -1;
                while ((n = stream.Read(buf, 0, buf.Length)) > 0)
                {
                    fs.Write(buf, 0, n);
                    got += n;
                    int pct = total > 0 ? (int)(got * 100 / total) : 0;
                    if (pct != lastPct)
                    {
                        lastPct = pct;
                        int p = pct;
                        long g2 = got, t2 = total;
                        try
                        {
                            dlg.BeginInvoke((MethodInvoker)delegate
                            {
                                bar.Value = Math.Min(100, Math.Max(0, p));
                                tip.Text = "下载中 " + p + "%  ·  " + Math.Round(g2 / 1024.0 / 1024.0, 1) + " / " + (t2 > 0 ? Math.Round(t2 / 1024.0 / 1024.0, 1).ToString() : "?") + " MB";
                            });
                        }
                        catch (Exception) { }
                    }
                }
            }
        }

        private static void WireChrome(Form form, WebView2 webView)
        {
            var mf = form as MainForm;
            if (mf == null) return;
            try
            {
                webView.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = null;
                    try { msg = e.TryGetWebMessageAsString(); }
                    catch (Exception) { return; }
                    if (msg == "drag") { mf.DragMove(); return; }
                    if (msg == "win|min") { mf.WindowState = FormWindowState.Minimized; return; }
                    if (msg == "win|max") { mf.WindowState = mf.WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized; return; }
                    if (msg == "win|close") { mf.Close(); return; }
                    if (string.IsNullOrEmpty(msg) || !msg.StartsWith("chrome|")) return;
                    string hex = msg.Substring(7).Trim();
                    try
                    {
                        int r = Convert.ToInt32(hex.Substring(1, 2), 16);
                        int g = Convert.ToInt32(hex.Substring(3, 2), 16);
                        int b = Convert.ToInt32(hex.Substring(5, 2), 16);
                        var bg = System.Drawing.Color.FromArgb(r, g, b);
                        bool dark = (r + g + b) < 3 * 140;
                        var fg = dark ? System.Drawing.Color.FromArgb(233, 230, 223) : System.Drawing.Color.FromArgb(40, 42, 48);
                        mf.BackColor = bg;
                    }
                    catch (Exception) { }
                };
            }
            catch (Exception ex) { Log("chrome wire failed: " + ex.Message); }
        }


        /* ---------------- 文件对话框（目录 / 打开 / 保存） ---------------- */

        private static void WireFiles(Form form, WebView2 webView)
        {
            try
            {
                webView.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = null;
                    try { msg = e.TryGetWebMessageAsString(); }
                    catch (Exception) { return; }
                    if (string.IsNullOrEmpty(msg)) return;

                    if (msg == "pickdir")
                    {
                        var dlg = new FolderBrowserDialog();
                        dlg.Description = "选择保存目录";
                        dlg.ShowNewFolderButton = true;
                        if (dlg.ShowDialog(form) == DialogResult.OK)
                        {
                            string p2 = dlg.SelectedPath.Replace("\\", "/");
                            webView.CoreWebView2.ExecuteScriptAsync("window.__onPickDir && window.__onPickDir(" + Quote(p2) + ")");
                        }
                        else webView.CoreWebView2.ExecuteScriptAsync("window.__onPickDir && window.__onPickDir('')");
                        return;
                    }

                    if (msg == "pickopen")
                    {
                        var dlg = new OpenFileDialog();
                        dlg.Title = "导入 TXT / EPUB";
                        dlg.Filter = "电子书 (*.txt;*.epub)|*.txt;*.epub|文本文件 (*.txt)|*.txt|EPUB (*.epub)|*.epub";
                        if (dlg.ShowDialog(form) == DialogResult.OK)
                        {
                            string p2 = dlg.FileName.Replace("\\", "/");
                            string cap = MakePickCap(p2, "import");
                            webView.CoreWebView2.ExecuteScriptAsync("window.__onPickOpen && window.__onPickOpen(" + Quote(p2) + "," + cap + ")");
                        }
                        else webView.CoreWebView2.ExecuteScriptAsync("window.__onPickOpen && window.__onPickOpen('',null)");
                        return;
                    }

                    if (msg.StartsWith("picksave|"))
                    {
                        string def = msg.Substring(9);
                        var dlg = new SaveFileDialog();
                        dlg.Title = "保存文件";
                        dlg.FileName = def;
                        dlg.Filter = "图片 (*.jpg)|*.jpg|所有文件 (*.*)|*.*";
                        if (dlg.ShowDialog(form) == DialogResult.OK)
                        {
                            string p2 = dlg.FileName.Replace("\\", "/");
                            string cap = MakePickCap(p2, "cover");
                            webView.CoreWebView2.ExecuteScriptAsync("window.__onPickSave && window.__onPickSave(" + Quote(p2) + "," + cap + ")");
                        }
                        else webView.CoreWebView2.ExecuteScriptAsync("window.__onPickSave && window.__onPickSave('',null)");
                        return;
                    }
                };
            }
            catch (Exception ex) { Log("files wire failed: " + ex.Message); }
        }

        private static string Quote(string s)
        {
            return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }

        // 生成“文件对话框能力”签名字段：nonce|expires|op|path 的 HMAC-SHA256（小写十六进制）。
        // 与 server/server.js 的 verifyPickCap 完全对应。
        private static string MakePickCap(string path, string op)
        {
            string nonce = Guid.NewGuid().ToString("N");
            long expires = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 120000; // 2 分钟
            string data = nonce + "|" + expires + "|" + op + "|" + path;
            string sig;
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(_pickSecret)))
            {
                byte[] hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(data));
                var sb = new StringBuilder(hash.Length * 2);
                foreach (byte b in hash) sb.Append(b.ToString("x2"));
                sig = sb.ToString();
            }
            return "{nonce:" + Quote(nonce) + ",expires:" + expires + ",sig:" + Quote(sig) + "}";
        }

        private static void WireTts(Form form, WebView2 webView)
        {
            try
            {
                if (_synth != null)
                {
                    _synth.SpeakCompleted += delegate
                    {
                        NotifyTtsDone(form, webView);
                    };
                }

                webView.CoreWebView2.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    string msg = null;
                    try { msg = e.TryGetWebMessageAsString(); }
                    catch (Exception) { return; }
                    if (string.IsNullOrEmpty(msg)) return;
                    if (msg == "stop")
                    {
                        StopTts();
                        try { if (_synth != null) _synth.SpeakAsyncCancelAll(); } catch (Exception) { }
                        return;
                    }
                    if (msg.StartsWith("speak|"))
                    {
                        string rest = msg.Substring(6);
                        double rate = 1.0;
                        int sep = rest.IndexOf('|');
                        if (sep > 0)
                        {
                            double.TryParse(rest.Substring(0, sep), out rate);
                            rest = rest.Substring(sep + 1);
                        }
                        if (rate <= 0) rate = 1.0;
                        string text = rest;
                        if (text.Length > 1500) text = text.Substring(0, 1500);
                        SpeakText(form, webView, text, rate);
                    }
                };
            }
            catch (Exception ex)
            {
                Log("tts setup failed: " + ex.Message);
            }
        }

        /* ---------------- 内置语音（Piper，离线，不依赖系统语音包） ---------------- */

        private static Process _ttsProc;
        private static System.Media.SoundPlayer _ttsPlayer;
        private static bool _ttsCancel;

        private static string TtsDir
        {
            get { return Path.Combine(BaseDir, "tts"); }
        }

        private static string PiperModel()
        {
            try
            {
                string[] cands = new string[] { "zh_CN-huayan-medium.onnx", "zh_CN-huayan-x_low.onnx" };
                for (int i = 0; i < cands.Length; i++)
                {
                    string p = Path.Combine(TtsDir, "voices", cands[i]);
                    if (File.Exists(p)) return p;
                }
                return null;
            }
            catch (Exception) { return null; }
        }

        private static bool PiperAvailable()
        {
            try
            {
                return File.Exists(Path.Combine(TtsDir, "piper.exe")) && PiperModel() != null;
            }
            catch (Exception) { return false; }
        }

        private static void StopTts()
        {
            _ttsCancel = true;
            try { if (_ttsPlayer != null) _ttsPlayer.Stop(); } catch (Exception) { }
            StopMci();
            try { if (_ttsProc != null && !_ttsProc.HasExited) _ttsProc.Kill(); } catch (Exception) { }
        }

        private static void NotifyTtsError(Form form, WebView2 webView, string reason)
        {
            try
            {
                form.BeginInvoke(new Action(delegate
                {
                    try { webView.CoreWebView2.ExecuteScriptAsync("window.__onTtsError && window.__onTtsError('" + reason + "')"); }
                    catch (Exception) { }
                }));
            }
            catch (Exception) { }
        }

        private static void NotifyTtsDone(Form form, WebView2 webView)
        {
            try
            {
                form.BeginInvoke(new Action(delegate
                {
                    try { webView.CoreWebView2.ExecuteScriptAsync("window.__onTtsDone && window.__onTtsDone()"); }
                    catch (Exception) { }
                }));
            }
            catch (Exception) { }
        }


        [System.Runtime.InteropServices.DllImport("winmm.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        private static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int retLen, IntPtr hwnd);

        private static string _onlineFile = "";

        private static void PlayMci(string file)
        {
            try { mciSendString("close fqtts", null, 0, IntPtr.Zero); } catch (Exception) { }
            int r = mciSendString("open \"" + file + "\" alias fqtts", null, 0, IntPtr.Zero);
            if (r != 0) throw new Exception("MCI open failed: " + r);
            mciSendString("play fqtts wait", null, 0, IntPtr.Zero);
            mciSendString("close fqtts", null, 0, IntPtr.Zero);
        }

        private static void StopMci()
        {
            try { mciSendString("stop fqtts", null, 0, IntPtr.Zero); } catch (Exception) { }
            try { mciSendString("close fqtts", null, 0, IntPtr.Zero); } catch (Exception) { }
        }

        private static bool OnlineSpeak(Form form, WebView2 webView, string text, double rate)
        {
            try
            {
                string url = "http://127.0.0.1:" + _port + "/api/tts?rate=" + rate.ToString("0.0", CultureInfo.InvariantCulture)
                    + "&text=" + Uri.EscapeDataString(text);
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Proxy = null;
                req.Timeout = 25000;
                req.ReadWriteTimeout = 25000;
                if (!string.IsNullOrEmpty(_token)) req.Headers["X-FQ-Token"] = _token;

                string cacheDir = Path.Combine(DataDir, "tts-cache");
                Directory.CreateDirectory(cacheDir);
                string file = Path.Combine(cacheDir, "fq-" + Guid.NewGuid().ToString("N") + ".mp3");
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var s = resp.GetResponseStream())
                using (var fs = new FileStream(file, FileMode.Create, FileAccess.Write))
                {
                    s.CopyTo(fs);
                }
                if (_ttsCancel) { try { File.Delete(file); } catch (Exception) { } return true; }
                _onlineFile = file;
                PlayMci(file);
                try { File.Delete(file); } catch (Exception) { }
                return true;
            }
            catch (Exception ex)
            {
                Log("online tts failed: " + ex.Message);
                return false;
            }
        }

        private static void SpeakText(Form form, WebView2 webView, string text, double rate)
        {
            StopTts();
            _ttsCancel = false;

            // 优先级：内置语音（piper）→ 在线语音（百度 TTS）→ 系统 SAPI
            if (PiperAvailable())
            {
                System.Threading.Tasks.Task.Run(delegate
                {
                    bool ok = false;
                    try { ok = PiperSpeak(text, rate); }
                    catch (Exception ex) { Log("piper error: " + ex.Message); }
                    if (!_ttsCancel)
                    {
                        if (ok) NotifyTtsDone(form, webView);
                        else NotifyTtsError(form, webView, "piper");
                    }
                });
                return;
            }

            System.Threading.Tasks.Task.Run(delegate
            {
                bool ok = false;
                try { ok = OnlineSpeak(form, webView, text, rate); }
                catch (Exception ex) { Log("online tts error: " + ex.Message); }

                if (_ttsCancel) return;

                if (ok) { NotifyTtsDone(form, webView); return; }

                // 在线也不行，退回系统语音
                if (SapiAvailable())
                {
                    try { _synth.SpeakAsync(text); return; }
                    catch (Exception ex) { Log("sapi fallback failed: " + ex.Message); }
                }
                NotifyTtsError(form, webView, "no-engine");
            });
        }

        private static bool SapiAvailable()
        {
            try
            {
                if (_synth == null) return false;
                foreach (InstalledVoice v in _synth.GetInstalledVoices())
                {
                    if (v.Enabled) return true;
                }
                return false;
            }
            catch (Exception) { return false; }
        }

        private static void FallbackSpeak(Form form, WebView2 webView, string text)
        {
            if (_synth != null)
            {
                try { _synth.SpeakAsync(text); return; }
                catch (Exception ex) { Log("sapi fallback failed: " + ex.Message); }
            }
            NotifyTtsError(form, webView, "no-engine");
        }

        private static bool PiperSpeak(string text, double rate)
        {
            string wav = Path.Combine(Path.GetTempPath(), "fq-tts-" + Guid.NewGuid().ToString("N") + ".wav");
            string exe = Path.Combine(TtsDir, "piper.exe");
            string model = PiperModel();
            double lengthScale = 1.0 / rate;
            if (lengthScale < 0.5) lengthScale = 0.5;
            if (lengthScale > 2.0) lengthScale = 2.0;

            var psi = new ProcessStartInfo(exe);
            psi.Arguments = "--model \"" + model + "\" --output_file \"" + wav + "\" --length_scale " + lengthScale.ToString("0.00", CultureInfo.InvariantCulture);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardError = true;
            psi.WorkingDirectory = TtsDir;

            Process proc = Process.Start(psi);
            _ttsProc = proc;
            try
            {
                var stdin = new StreamWriter(proc.StandardInput.BaseStream, new UTF8Encoding(false));
                stdin.Write(text);
                stdin.Close();
            }
            catch (Exception ex) { Log("piper stdin failed: " + ex.Message); }

            if (!proc.WaitForExit(90000))
            {
                try { proc.Kill(); } catch (Exception) { }
                return false;
            }
            if (_ttsCancel) { try { File.Delete(wav); } catch (Exception) { } return true; }
            if (proc.ExitCode != 0 || !File.Exists(wav)) return false;

            try
            {
                _ttsPlayer = new System.Media.SoundPlayer(wav);
                _ttsPlayer.PlaySync();
            }
            catch (Exception ex)
            {
                Log("play failed: " + ex.Message);
                return false;
            }
            finally
            {
                try { File.Delete(wav); } catch (Exception) { }
            }
            return true;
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
                req.Referer = "http://127.0.0.1:" + _port + "/";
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
                _pickSecret = Guid.NewGuid().ToString("N");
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
                var options = new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required");
                if (Environment.GetEnvironmentVariable("FQ_DEBUG") == "1")
                {
                    options.AdditionalBrowserArguments = "--autoplay-policy=no-user-gesture-required --remote-debugging-port=9333";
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
                webView.CoreWebView2.ExecuteScriptAsync("window.__APP_VERSION='" + AppVersion + "';");
                StartUpdateCheck(form);
                Log("navigated");

                WireTts(form, webView);
                WireLogin(form, webView);
                WireComic(form, webView);
                WireUpdate(form, webView);
                WireChrome(form, webView);
                WireFiles(form, webView);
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
