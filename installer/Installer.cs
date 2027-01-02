using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace FanqieSetup
{
    internal static class Program
    {
        public const string AppName = "番茄阅读器";
        public const string Version = "1.4.9-glass";
        public const string ExeName = "FanqieReader.exe";
        public const string RegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\FanqieReader";
        public const string PayloadResource = "payload.zip";

        /// <summary>是否以管理员身份运行（决定装到 Program Files 还是用户目录）</summary>
        public static bool IsAdmin
        {
            get
            {
                try
                {
                    using (WindowsIdentity id = WindowsIdentity.GetCurrent())
                    {
                        return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
                    }
                }
                catch (Exception)
                {
                    return false;
                }
            }
        }

        private static readonly string LogFile = Path.Combine(Path.GetTempPath(), "fanqie-setup.log");

        public static void SetupLog(string message)
        {
            string line = DateTime.Now.ToString("HH:mm:ss") + "  " + message + Environment.NewLine;
            try
            {
                File.AppendAllText(LogFile, line);
            }
            catch (Exception) { }
            try
            {
                File.AppendAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "setup-debug.log"), line);
            }
            catch (Exception) { }
        }

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [STAThread]
        private static void Main(string[] args)
        {
            AppDomain.CurrentDomain.UnhandledException += delegate (object sender, UnhandledExceptionEventArgs e)
            {
                SetupLog("UNHANDLED: " + e.ExceptionObject);
            };
            SetupLog("main enter, args=" + string.Join(" ", args));

            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch (Exception) { }

            bool uninstall = args.Any(a => string.Equals(a, "/uninstall", StringComparison.OrdinalIgnoreCase))
                             || Path.GetFileNameWithoutExtension(Application.ExecutablePath)
                                 .StartsWith("uninstall", StringComparison.OrdinalIgnoreCase);
            bool silent = args.Any(a => string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase));

            if (uninstall)
            {
                Uninstaller.Run(silent);
                return;
            }

            Program.SetupLog("start silent=" + silent + " args=" + string.Join(" ", args) + " admin=" + Program.IsAdmin);

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(silent));
        }

        private static bool CanWrite(string dir)
        {
            try
            {
                Directory.CreateDirectory(dir);
                string probe = Path.Combine(dir, ".write-probe");
                File.WriteAllText(probe, "1");
                File.Delete(probe);
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        private static bool TryElevate(string[] args)
        {
            try
            {
                var psi = new ProcessStartInfo(Application.ExecutablePath);
                string extra = string.Join(" ", args.Where(a => !string.Equals(a, "/elevated", StringComparison.OrdinalIgnoreCase)));
                psi.Arguments = (extra + " /elevated").Trim();
                psi.Verb = "runas";
                psi.UseShellExecute = true;
                Process.Start(psi);
                return true;
            }
            catch (Exception ex)
            {
                Program.SetupLog("elevate failed: " + ex.Message);
                return false;
            }
        }

        public static string DefaultDir
        {
            get
            {
                string overrideDir = Environment.GetEnvironmentVariable("FQ_SETUP_DIR");
                if (!string.IsNullOrEmpty(overrideDir)) return overrideDir;

                string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
                if (string.IsNullOrEmpty(pf))
                {
                    pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                }
                string machineDir = Path.Combine(pf, "FanqieReader");
                if (IsAdmin) return machineDir;
                return Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Programs", "FanqieReader");
            }
        }

        public static void KillApp()
        {
            try
            {
                foreach (Process p in Process.GetProcessesByName("FanqieReader"))
                {
                    try { p.Kill(); p.WaitForExit(3000); }
                    catch (Exception) { }
                }
            }
            catch (Exception) { }
        }

        public static void CreateShortcut(string lnkPath, string target, string workDir, string iconPath)
        {
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                object shell = Activator.CreateInstance(shellType);
                object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod,
                    null, shell, new object[] { lnkPath });
                Type st = shortcut.GetType();
                st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { target });
                st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workDir });
                st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconPath });
                st.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { AppName });
                st.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
                Marshal.ReleaseComObject(shortcut);
                Marshal.ReleaseComObject(shell);
            }
            catch (Exception)
            {
            }
        }

        public static void DeleteShortcuts(string installDir)
        {
            try
            {
                string[] desktops = new string[]
                {
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory),
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory)
                };
                foreach (string desktop in desktops)
                {
                    if (string.IsNullOrEmpty(desktop)) continue;
                    string lnk = Path.Combine(desktop, AppName + ".lnk");
                    if (File.Exists(lnk)) File.Delete(lnk);
                }

                string[] menus = new string[]
                {
                    Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs)
                };
                foreach (string programs in menus)
                {
                    if (string.IsNullOrEmpty(programs)) continue;
                    string folder = Path.Combine(programs, AppName);
                    if (Directory.Exists(folder)) Directory.Delete(folder, true);
                    string single = Path.Combine(programs, AppName + ".lnk");
                    if (File.Exists(single)) File.Delete(single);
                }
            }
            catch (Exception) { }
        }
    }

    /// <summary>安装向导：单页 + 进度。</summary>
    internal sealed class SetupForm : Form
    {
        private readonly bool _silent;
        private int _shownAt;
        private TextBox _pathBox;
        private CheckBox _desktopChk;
        private Button _installBtn;
        private Button _browseBtn;
        private Label _status;
        private ProgressStrip _progress;
        private Panel _setupPanel;
        private Panel _donePanel;
        private CheckBox _runChk;
        private Label _browseInstall;

        public SetupForm(bool silent)
        {
            _silent = silent;
            Text = Program.AppName + " 安装程序";
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(640, 460);
            BackColor = Color.FromArgb(18, 21, 26);
            ForeColor = Color.FromArgb(232, 230, 225);
            Font = new Font("Microsoft YaHei UI", 9F);
            AutoScaleMode = AutoScaleMode.None;
            DoubleBuffered = true;

            BuildUi();
            Program.SetupLog("form built, silent=" + _silent);
            Shown += delegate { _shownAt = Environment.TickCount; };

            if (_silent)
            {
                Shown += delegate { BeginInstall(Program.DefaultDir, true, false); };
            }
        }

        private void BuildUi()
        {
            var title = new Label();
            title.Text = "番茄阅读器";
            title.Font = new Font("Microsoft YaHei UI", 22F, FontStyle.Bold);
            title.ForeColor = Color.FromArgb(233, 161, 59);
            title.SetBounds(40, 34, 420, 42);
            Controls.Add(title);

            var sub = new Label();
            sub.Text = "版本 " + Program.Version + "  ·  无广告的番茄小说桌面阅读器";
            sub.ForeColor = Color.FromArgb(140, 146, 154);
            sub.SetBounds(42, 80, 560, 22);
            Controls.Add(sub);

            _setupPanel = new Panel();
            _setupPanel.SetBounds(0, 110, ClientSize.Width, ClientSize.Height - 110);
            _setupPanel.BackColor = Color.Transparent;
            Controls.Add(_setupPanel);
            _setupPanel.BringToFront();

            var pathLabel = new Label();
            pathLabel.Text = "安装位置";
            pathLabel.ForeColor = Color.FromArgb(170, 175, 182);
            pathLabel.SetBounds(40, 40, 100, 22);
            _setupPanel.Controls.Add(pathLabel);

            _pathBox = new TextBox();
            _pathBox.Text = Program.DefaultDir;
            _pathBox.SetBounds(40, 66, 430, 30);
            _pathBox.BackColor = Color.FromArgb(31, 36, 43);
            _pathBox.ForeColor = Color.FromArgb(232, 230, 225);
            _pathBox.BorderStyle = BorderStyle.FixedSingle;
            _setupPanel.Controls.Add(_pathBox);

            _browseBtn = MakeButton("浏览…", false);
            _browseBtn.SetBounds(480, 65, 76, 32);
            _browseBtn.Click += delegate { BrowseFolder(); };
            _setupPanel.Controls.Add(_browseBtn);

            _desktopChk = new CheckBox();
            _desktopChk.Text = "创建桌面快捷方式";
            _desktopChk.Checked = true;
            _desktopChk.ForeColor = Color.FromArgb(210, 208, 202);
            _desktopChk.SetBounds(40, 116, 240, 24);
            _setupPanel.Controls.Add(_desktopChk);

            var note = new Label();
            note.Text = Program.IsAdmin
                ? "安装到 C:\\Program Files (x86)\\FanqieReader（全机安装），占用约 120 MB。"
                : "当前没有管理员权限，将安装到当前用户目录，占用约 120 MB。";
            note.ForeColor = Color.FromArgb(120, 127, 135);
            note.SetBounds(40, 152, 556, 22);
            _setupPanel.Controls.Add(note);

            _progress = new ProgressStrip();
            _progress.SetBounds(40, 196, 556, 8);
            _progress.Visible = false;
            _setupPanel.Controls.Add(_progress);

            _status = new Label();
            _status.Text = "";
            _status.ForeColor = Color.FromArgb(150, 156, 164);
            _status.SetBounds(40, 210, 556, 22);
            _status.Visible = false;
            _setupPanel.Controls.Add(_status);

            _installBtn = MakeButton("开始安装", true);
            _installBtn.SetBounds(40, 256, 150, 42);
            _installBtn.Click += delegate
            {
                // 忽略窗口刚出现时的“穿透点击”（从文件管理器双击启动时常见）
                if (Environment.TickCount - _shownAt < 1200) return;
                BeginInstall(_pathBox.Text.Trim(), _desktopChk.Checked, true);
            };
            _setupPanel.Controls.Add(_installBtn);

            var cancel = MakeButton("关闭", false);
            cancel.SetBounds(512, 256, 84, 42);
            cancel.Click += delegate { Close(); };
            _setupPanel.Controls.Add(cancel);

            // 完成页
            _donePanel = new Panel();
            _donePanel.SetBounds(0, 110, ClientSize.Width, ClientSize.Height - 110);
            _donePanel.BackColor = Color.Transparent;
            _donePanel.Visible = false;
            Controls.Add(_donePanel);
            _donePanel.BringToFront();

            var ok = new Label();
            ok.Text = "✓";
            ok.Font = new Font("Segoe UI", 34F, FontStyle.Bold);
            ok.ForeColor = Color.FromArgb(80, 190, 120);
            ok.SetBounds(40, 40, 70, 60);
            _donePanel.Controls.Add(ok);

            var doneTitle = new Label();
            doneTitle.Text = "安装完成";
            doneTitle.Font = new Font("Microsoft YaHei UI", 16F, FontStyle.Bold);
            doneTitle.ForeColor = Color.FromArgb(232, 230, 225);
            doneTitle.SetBounds(104, 46, 300, 34);
            _donePanel.Controls.Add(doneTitle);

            _browseInstall = new Label();
            _browseInstall.Text = "";
            _browseInstall.ForeColor = Color.FromArgb(140, 146, 154);
            _browseInstall.SetBounds(106, 86, 500, 22);
            _donePanel.Controls.Add(_browseInstall);

            _runChk = new CheckBox();
            _runChk.Text = "立即运行 番茄阅读器";
            _runChk.Checked = true;
            _runChk.ForeColor = Color.FromArgb(210, 208, 202);
            _runChk.SetBounds(40, 152, 300, 24);
            _donePanel.Controls.Add(_runChk);

            var finish = MakeButton("完成", true);
            finish.SetBounds(40, 256, 120, 42);
            finish.Click += delegate
            {
                if (_runChk.Checked)
                {
                    try
                    {
                        string dir = _browseInstall.Tag as string ?? Program.DefaultDir;
                        Process.Start(new ProcessStartInfo(Path.Combine(dir, Program.ExeName))
                        {
                            WorkingDirectory = dir,
                            UseShellExecute = true
                        });
                    }
                    catch (Exception) { }
                }
                Close();
            };
            _donePanel.Controls.Add(finish);
        }

        private Button MakeButton(string text, bool primary)
        {
            var b = new Button();
            b.Text = text;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 1;
            b.FlatAppearance.BorderColor = primary ? Color.FromArgb(233, 161, 59) : Color.FromArgb(52, 58, 66);
            b.BackColor = primary ? Color.FromArgb(233, 161, 59) : Color.FromArgb(26, 30, 36);
            b.ForeColor = primary ? Color.FromArgb(20, 14, 6) : Color.FromArgb(220, 218, 212);
            b.Font = new Font("Microsoft YaHei UI", 9.5F, primary ? FontStyle.Bold : FontStyle.Regular);
            b.Cursor = Cursors.Hand;
            return b;
        }

        private void BrowseFolder()
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择安装位置";
                dlg.SelectedPath = _pathBox.Text;
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    _pathBox.Text = Path.Combine(dlg.SelectedPath, "FanqieReader");
                }
            }
        }

        private void BeginInstall(string dir, bool desktopShortcut, bool showUi)
        {
            Program.SetupLog("BeginInstall ui=" + showUi + " dir=" + dir);
            if (string.IsNullOrWhiteSpace(dir) || dir.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
            {
                MessageBox.Show(this, "安装路径无效", "番茄阅读器", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            try
            {
                Directory.CreateDirectory(dir);
            }
            catch (Exception ex)
            {
                Program.SetupLog("create dir failed: " + ex.Message);
                string[] fallbacks = new string[]
                {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "FanqieReader"),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "FanqieReader"),
                    Path.Combine(Path.GetDirectoryName(Application.ExecutablePath) ?? ".", "FanqieReader"),
                    Path.Combine(Path.GetTempPath(), "FanqieReader")
                };
                bool ok = false;
                foreach (string fb in fallbacks)
                {
                    try
                    {
                        Directory.CreateDirectory(fb);
                        dir = fb;
                        ok = true;
                        break;
                    }
                    catch (Exception) { }
                }
                if (!ok)
                {
                    if (showUi)
                    {
                        MessageBox.Show(this, "无法创建安装目录：" + ex.Message + "\n\n请换一个位置，或以管理员身份运行安装程序。",
                            "番茄阅读器", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                    return;
                }
                if (_pathBox != null) _pathBox.Text = dir;
                Program.SetupLog("fallback dir: " + dir);
            }

            if (!showUi)
            {
                Program.SetupLog("silent install to " + dir);
                try
                {
                    DoExtract(dir, null);
                    Program.SetupLog("extract ok");
                }
                catch (Exception ex)
                {
                    Program.SetupLog("extract FAILED: " + ex);
                }
                WriteUninstaller(dir);
                WriteRegistry(dir);
                if (desktopShortcut) CreateDesktopShortcut(dir);
                Program.SetupLog("silent install done");
                Close();
                return;
            }

            _installBtn.Enabled = false;
            _browseBtn.Enabled = false;
            _pathBox.Enabled = false;
            _progress.Visible = true;
            _status.Visible = true;
            _status.Text = "正在准备…";

            var worker = new Thread(delegate ()
            {
                try
                {
                    Program.KillApp();
                    DoExtract(dir, delegate (int percent, string name)
                    {
                        if (IsDisposed) return;
                        BeginInvoke((MethodInvoker)delegate
                        {
                            _progress.Value = percent;
                            _status.Text = "正在解压 " + percent + "%  ·  " + name;
                        });
                    });

                    BeginInvoke((MethodInvoker)delegate { _status.Text = "正在创建快捷方式…"; });
                    CreateStartMenuShortcut(dir, true);
                    if (desktopShortcut) CreateDesktopShortcut(dir);

                    BeginInvoke((MethodInvoker)delegate { _status.Text = "正在写注册表…"; });
                    WriteUninstaller(dir);
                    WriteRegistry(dir);

                    BeginInvoke((MethodInvoker)delegate
                    {
                        _setupPanel.Visible = false;
                        _donePanel.Visible = true;
                        _browseInstall.Text = "已安装到 " + dir;
                        _browseInstall.Tag = dir;
                    });
                }
                catch (Exception ex)
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        _installBtn.Enabled = true;
                        _browseBtn.Enabled = true;
                        _pathBox.Enabled = true;
                        _progress.Visible = false;
                        _status.Text = "";
                        MessageBox.Show(this, "安装失败：" + ex.Message, "番茄阅读器", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    });
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private static void CreateDesktopShortcut(string dir)
        {
            string desktop = Program.IsAdmin
                ? Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory)
                : Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            if (string.IsNullOrEmpty(desktop)) desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            Program.CreateShortcut(Path.Combine(desktop, Program.AppName + ".lnk"),
                Path.Combine(dir, Program.ExeName), dir, Path.Combine(dir, Program.ExeName));
        }

        private static void CreateStartMenuShortcut(string dir, bool withUninstall)
        {
            try
            {
                string programs = Program.IsAdmin
                    ? Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms)
                    : Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                if (string.IsNullOrEmpty(programs)) programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                string folder = Path.Combine(programs, Program.AppName);
                Directory.CreateDirectory(folder);
                Program.CreateShortcut(Path.Combine(folder, Program.AppName + ".lnk"),
                    Path.Combine(dir, Program.ExeName), dir, Path.Combine(dir, Program.ExeName));
                if (withUninstall)
                {
                    Program.CreateShortcut(Path.Combine(folder, "卸载 " + Program.AppName + ".lnk"),
                        Path.Combine(dir, "Uninstall.exe"), dir, Path.Combine(dir, Program.ExeName));
                }
            }
            catch (Exception) { }
        }

        private static void WriteUninstaller(string dir)
        {
            try
            {
                string self = Application.ExecutablePath;
                string target = Path.Combine(dir, "Uninstall.exe");
                if (!string.Equals(self, target, StringComparison.OrdinalIgnoreCase))
                {
                    File.Copy(self, target, true);
                }
            }
            catch (Exception) { }
        }

        private static void WriteRegistry(string dir)
        {
            try
            {
                RegistryKey root = Program.IsAdmin ? Registry.LocalMachine : Registry.CurrentUser;
                using (RegistryKey k = root.CreateSubKey(Program.RegKey))
                {
                    if (k == null) return;
                    k.SetValue("DisplayName", Program.AppName);
                    k.SetValue("DisplayVersion", Program.Version);
                    k.SetValue("Publisher", "FanqieReader");
                    k.SetValue("InstallLocation", dir);
                    k.SetValue("DisplayIcon", Path.Combine(dir, Program.ExeName));
                    k.SetValue("UninstallString", "\"" + Path.Combine(dir, "Uninstall.exe") + "\" /uninstall");
                    k.SetValue("QuietUninstallString", "\"" + Path.Combine(dir, "Uninstall.exe") + "\" /uninstall /S");
                    k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    long size = 0;
                    try
                    {
                        foreach (string f in Directory.GetFiles(dir, "*", SearchOption.AllDirectories))
                        {
                            size += new FileInfo(f).Length;
                        }
                    }
                    catch (Exception) { }
                    k.SetValue("EstimatedSize", (int)(size / 1024), RegistryValueKind.DWord);
                }
            }
            catch (Exception) { }
        }

        private static void DoExtract(string dir, Action<int, string> progress)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(Program.PayloadResource))
            {
                if (stream == null) throw new Exception("安装包数据损坏（找不到 payload.zip）");
                using (var zip = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    int total = zip.Entries.Count;
                    int done = 0;
                    string root = Path.GetFullPath(dir) + Path.DirectorySeparatorChar;
                    foreach (ZipArchiveEntry entry in zip.Entries)
                    {
                        string target = Path.GetFullPath(Path.Combine(dir, entry.FullName));
                        if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue;
                        if (string.IsNullOrEmpty(entry.Name))
                        {
                            Directory.CreateDirectory(target);
                        }
                        else
                        {
                            string parent = Path.GetDirectoryName(target);
                            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                            entry.ExtractToFile(target, true);
                        }
                        done++;
                        if (progress != null) progress((int)(done * 100L / total), entry.Name);
                    }
                }
            }
        }
    }

    /// <summary>极简进度条，避免系统控件在深色主题下发白。</summary>
    internal sealed class ProgressStrip : Control
    {
        private int _value;
        public int Value
        {
            get { return _value; }
            set { _value = Math.Max(0, Math.Min(100, value)); Invalidate(); }
        }

        public ProgressStrip()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
            BackColor = Color.FromArgb(31, 36, 43);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            using (var bg = new SolidBrush(Color.FromArgb(31, 36, 43)))
            {
                e.Graphics.FillRectangle(bg, ClientRectangle);
            }
            int w = (int)(ClientSize.Width * (_value / 100.0));
            if (w <= 0) return;
            using (var fill = new LinearGradientBrush(new Rectangle(0, 0, Math.Max(w, 2), ClientSize.Height),
                Color.FromArgb(233, 161, 59), Color.FromArgb(226, 112, 58), LinearGradientMode.Horizontal))
            {
                e.Graphics.FillRectangle(fill, new Rectangle(0, 0, w, ClientSize.Height));
            }
        }
    }

    internal static class Uninstaller
    {
        public static void Run(bool silent)
        {
            string dir = null;
            try
            {
                using (RegistryKey k = Registry.LocalMachine.OpenSubKey(Program.RegKey))
                {
                    if (k != null) dir = k.GetValue("InstallLocation") as string;
                }
                if (string.IsNullOrEmpty(dir))
                {
                    using (RegistryKey k2 = Registry.CurrentUser.OpenSubKey(Program.RegKey))
                    {
                        if (k2 != null) dir = k2.GetValue("InstallLocation") as string;
                    }
                }
            }
            catch (Exception) { }

            if (string.IsNullOrEmpty(dir))
            {
                dir = Path.GetDirectoryName(Application.ExecutablePath);
            }

            if (!silent)
            {
                DialogResult r = MessageBox.Show(
                    "确定要卸载 " + Program.AppName + " 吗？\n\n" + dir + "\n\n书架与阅读进度会一并删除。",
                    "卸载 " + Program.AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (r != DialogResult.Yes) return;
            }

            Program.KillApp();
            Program.DeleteShortcuts(dir);

            try
            {
                Registry.LocalMachine.DeleteSubKeyTree(Program.RegKey, false);
            }
            catch (Exception) { }
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(Program.RegKey, false);
            }
            catch (Exception) { }

            try
            {
                // 交给 cmd 在自己退出后删除目录
                string cmd = "/c timeout /t 2 /nobreak >nul & rd /s /q \"" + dir + "\"";
                var psi = new ProcessStartInfo("cmd.exe", cmd);
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
            }
            catch (Exception) { }

            if (!silent)
            {
                MessageBox.Show("已卸载 " + Program.AppName + "。", "卸载完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }
    }
}
