using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class OrbitWindow : Form
{
    private readonly TextBox address = new TextBox { Width = 440, AccessibleName = "HTTPS relay address" };
    private readonly Button open = new Button { Text = "Open existing in-app vault", AutoSize = true };
    private readonly Button direct = new Button { Text = "Direct chat", AutoSize = true };
    private readonly Label feedback = new Label { AutoSize = true };
    private readonly Panel surface = new Panel { Dock = DockStyle.Fill };
    private readonly string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Orbit");
    private readonly WebView2 browser = new WebView2 { Dock = DockStyle.Fill };
    private readonly Timer connectionTimeout = new Timer { Interval = 15000 };
    private Uri allowedOrigin;

    internal OrbitWindow()
    {
        Text = "Orbit";
        Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Size = new Size(1100, 760);
        MinimumSize = new Size(420, 480);
        var paper = Color.FromArgb(251, 249, 245);
        var ink = Color.FromArgb(51, 42, 33);
        BackColor = surface.BackColor = paper;
        ForeColor = ink;
        Font = new Font("Segoe UI", 11);
        var bar = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, FlowDirection = FlowDirection.TopDown,
            Padding = new Padding(0, 56, 0, 24), WrapContents = false, BackColor = paper };
        bar.SizeChanged += (sender, args) => {
            int left = Math.Max(20, (bar.ClientSize.Width - 350) / 2);
            if (bar.Padding.Left != left) bar.Padding = new Padding(left, 56, 20, 24);
        };
        var mark = new PictureBox { Width = 48, Height = 48, SizeMode = PictureBoxSizeMode.Zoom, Image = Icon.ToBitmap() };
        FormClosed += (sender, args) => mark.Image.Dispose();
        bar.Controls.Add(mark);
        bar.Controls.Add(new Label { Text = "Orbit", Font = new Font(Font.FontFamily, 27, FontStyle.Bold), AutoSize = true });
        bar.Controls.Add(new Label { Text = "Pick up a chat or start something new.", AutoSize = true, Margin = new Padding(3, 0, 0, 18) });
        var vault = new Button { Text = "Open my vault", AutoSize = true };
        bar.Controls.Add(vault);
        var newChat = new Button { Text = "New chat", AutoSize = true };
        bar.Controls.Add(newChat);
        direct.Visible = false;
        bar.Controls.Add(direct);
        newChat.Click += (sender, args) => direct.Visible = !direct.Visible;
        var advanced = new Button { Text = "Advanced", AutoSize = true };
        bar.Controls.Add(advanced);
        var settings = new FlowLayoutPanel { AutoSize = true, Visible = false, FlowDirection = FlowDirection.TopDown, WrapContents = false };
        address.Width = 320;
        bar.Controls.Add(settings);
        advanced.Click += (sender, args) => {
            settings.Visible = !settings.Visible;
            advanced.Text = settings.Visible ? "Hide advanced settings" : "Advanced";
            AcceptButton = settings.Visible ? open : vault;
        };
        settings.Controls.Add(new Label { Text = "HTTPS relay address", AutoSize = true, Margin = new Padding(3, 8, 8, 3) });
        settings.Controls.Add(address);
        settings.Controls.Add(open);
        bar.Controls.Add(feedback);
        Controls.Add(surface);
        Controls.Add(bar);
        AcceptButton = vault;
        var preferences = Path.Combine(profile, "relay.txt");
        try
        {
            if (File.Exists(preferences)) address.Text = File.ReadAllText(preferences);
        }
        catch (IOException)
        {
            feedback.Text = "Enter the relay address to continue.";
        }
        var save = new Button { Text = "Save address", AutoSize = true };
        settings.Controls.Add(save);
        foreach (var button in new[] { vault, newChat, direct, advanced, open, save })
        {
            button.AutoSize = false;
            button.Size = new Size(320, 44);
            button.Margin = new Padding(3, 4, 3, 4);
            button.UseVisualStyleBackColor = false;
            button.FlatStyle = FlatStyle.Flat;
            button.BackColor = button == vault ? ink : Color.White;
            button.ForeColor = button == vault ? Color.White : ink;
            button.FlatAppearance.BorderColor = button == vault ? ink : Color.FromArgb(208, 197, 188);
        }
        save.Click += (sender, args) => {
            Uri target;
            if (!TryOrigin(address.Text, out target)) {
                feedback.Text = "Enter a valid HTTPS relay address.";
                return;
            }
            try {
                Directory.CreateDirectory(profile);
                File.WriteAllText(preferences, target.AbsoluteUri);
                feedback.Text = "Address saved. Choose Open my vault.";
            } catch (IOException) { feedback.Text = "Could not save the address."; }
        };
        vault.Click += (sender, args) => {
            Uri target;
            if (!TryOrigin(address.Text, out target)) {
                settings.Visible = true;
                advanced.Text = "Hide advanced settings";
                feedback.Text = "Set your trusted HTTPS address to open a browser vault.";
                address.Focus();
                return;
            }
            try {
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true });
            } catch (System.ComponentModel.Win32Exception) { feedback.Text = "Could not open your browser."; }
        };
        connectionTimeout.Tick += (sender, args) =>
        {
            connectionTimeout.Stop();
            browser.Stop();
            ShowConnectionError("The relay took too long to respond.");
        };
        FormClosed += (sender, args) => connectionTimeout.Dispose();
        open.Click += Connect;
        direct.Click += (sender, args) =>
        {
            using (var chat = new DirectWindow()) chat.ShowDialog(this);
        };
    }

    private void ShowConnectionError(string message)
    {
        feedback.Text = message;
        open.Enabled = true;
        direct.Enabled = true;
        browser.Visible = false;
    }

    private void NavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs args)
    {
        if (!connectionTimeout.Enabled) return;
        connectionTimeout.Stop();
        if (!args.IsSuccess)
        {
            switch (args.WebErrorStatus)
            {
                case CoreWebView2WebErrorStatus.CertificateCommonNameIsIncorrect:
                case CoreWebView2WebErrorStatus.CertificateExpired:
                case CoreWebView2WebErrorStatus.CertificateIsInvalid:
                case CoreWebView2WebErrorStatus.CertificateRevoked:
                    ShowConnectionError("The relay's HTTPS certificate is invalid or untrusted.");
                    return;
                default:
                    ShowConnectionError("Could not reach the relay. Check the address and try again.");
                    return;
            }
        }
        feedback.Text = "";
        open.Enabled = true;
        browser.Visible = true;
    }

    private static bool TryOrigin(string input, out Uri origin)
    {
        Uri value;
        if (Uri.TryCreate(input.Trim(), UriKind.Absolute, out value) && value.Scheme == Uri.UriSchemeHttps &&
            value.Host.Length > 0 && value.UserInfo.Length == 0 && value.AbsolutePath == "/" &&
            value.Query.Length == 0 && value.Fragment.Length == 0)
        {
            origin = new Uri(value.GetLeftPart(UriPartial.Authority));
            return true;
        }
        origin = null;
        return false;
    }

    private async void Connect(object sender, EventArgs args)
    {
        Uri origin;
        if (!TryOrigin(address.Text, out origin))
        {
            feedback.Text = "Enter a valid HTTPS relay address.";
            return;
        }
        open.Enabled = false;
        direct.Enabled = false;
        feedback.Text = "Connecting to the relay…";
        browser.Visible = false;
        try
        {
            Directory.CreateDirectory(profile);
            if (browser.CoreWebView2 == null)
            {
                surface.Controls.Add(browser);
                var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(profile, "WebView2"));
                await browser.EnsureCoreWebView2Async(environment);
                browser.CoreWebView2.NavigationCompleted += NavigationCompleted;
                browser.CoreWebView2.NewWindowRequested += (view, request) => { request.Handled = true; };
                browser.CoreWebView2.NavigationStarting += (view, request) =>
                {
                    Uri target;
                    request.Cancel = allowedOrigin == null || !Uri.TryCreate(request.Uri, UriKind.Absolute, out target) ||
                        target.Scheme != Uri.UriSchemeHttps || target.UserInfo.Length != 0 ||
                        !String.Equals(target.Host, allowedOrigin.Host, StringComparison.OrdinalIgnoreCase) ||
                        target.Port != allowedOrigin.Port;
                };
            }
            allowedOrigin = origin;
            File.WriteAllText(Path.Combine(profile, "relay.txt"), origin.AbsoluteUri);
            connectionTimeout.Start();
            browser.CoreWebView2.Navigate(origin.AbsoluteUri);
        }
        catch (Exception)
        {
            connectionTimeout.Stop();
            ShowConnectionError("Orbit could not open the relay. Check the address and WebView2 runtime.");
        }
    }

    [STAThread]
    private static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (args.Length == 1 && (args[0] == "orbit-direct://pair" || args[0] == "orbit-direct://pair/")) Application.Run(new DirectWindow());
        else Application.Run(new OrbitWindow());
    }
}
