using System;
using System.Drawing;
using System.Linq;
using System.Net;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.IO;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using ZXing;
using ZXing.QrCode;

internal sealed class DirectWindow : Form
{
    private readonly FlowLayoutPanel controls = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, Padding = new Padding(10) };
    private readonly ComboBox addresses = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 205, AccessibleName = "Windows network address" };
    private readonly CheckBox routed = new CheckBox { Text = "Different networks", AutoSize = true };
    private readonly FlowLayoutPanel outside = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, Visible = false, Padding = new Padding(10, 0, 10, 6) };
    private readonly TextBox endpoint = new TextBox { Width = 245, AccessibleName = "Reachable IP address" };
    private readonly NumericUpDown port = new NumericUpDown { Minimum = 1, Maximum = 65535, Value = 39449, Width = 75, AccessibleName = "TCP port" };
    private readonly Button create = new Button { Text = "Create QR invite", AutoSize = true };
    private readonly Button end = new Button { Text = "End session", AutoSize = true, Enabled = false };
    private readonly Button showCode = new Button { Text = "Show pairing code", AutoSize = true, Visible = false };
    private readonly TextBox pairingCode = new TextBox { Dock = DockStyle.Bottom, ReadOnly = true, Visible = false,
        AccessibleName = "Pairing code" };
    private const string ChatUrl = "https://chat.orbit.invalid/index.html";
    private readonly Label status = new Label { Text = "Same Wi-Fi · Keep both apps open", Dock = DockStyle.Top, Height = 46, Padding = new Padding(10, 6, 0, 0) };
    private readonly Label fingerprint = new Label { Dock = DockStyle.Top, Height = 32, Visible = false, TextAlign = ContentAlignment.MiddleCenter, Font = new Font("Consolas", 13) };
    private readonly PictureBox qr = new PictureBox { Dock = DockStyle.Fill, SizeMode = PictureBoxSizeMode.CenterImage,
        BackColor = Color.White, Visible = false, AccessibleName = "Orbit pairing QR" };
    private WebView2 chat;
    private bool sending;
    private DirectSession session;
    private bool starting;
    private bool closed;

    internal DirectWindow()
    {
        Text = "Orbit · Direct chat";
        Size = new Size(640, 620);
        MinimumSize = new Size(500, 500);
        controls.Controls.AddRange(new Control[] { routed, addresses, create, end, showCode });
        outside.Controls.AddRange(new Control[] {
            new Label { Text = "Reachable IP address", AutoSize = true }, endpoint,
            new Label { Text = "TCP port", AutoSize = true }, port });
        Controls.AddRange(new Control[] { qr, fingerprint, status, outside, controls, pairingCode });
        routed.CheckedChanged += (s, e) => UpdateNetworkMode();
        addresses.SelectedIndexChanged += (s, e) =>
        {
            var address = addresses.SelectedItem as IPAddress;
            if (routed.Checked && address != null && address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6)
                endpoint.Text = address.ToString();
        };
        UpdateNetworkMode();
        create.Click += StartSession;
        qr.SizeChanged += (s, e) => { if (qr.Visible && session != null) DrawInvite(session); };
        end.Click += (s, e) => ClearSession("Session ended. Messages cleared.");
        showCode.Click += (s, e) =>
        {
            if (session == null) return;
            pairingCode.Text = session.Invite;
            pairingCode.Visible = true;
        };
        FormClosed += (s, e) => { closed = true; ClearSession(""); };
    }

    private void UpdateNetworkMode()
    {
        var selected = addresses.SelectedItem;
        addresses.Items.Clear();
        foreach (var address in DirectSession.LocalAddresses(routed.Checked)) addresses.Items.Add(address);
        if (addresses.Items.Count > 0) addresses.SelectedIndex = selected == null ? 0 : Math.Max(0, addresses.Items.IndexOf(selected));
        outside.Visible = routed.Checked;
        create.Enabled = addresses.Items.Count > 0;
        status.Text = routed.Checked
            ? "Enter an IP the phone can reach. Allow the TCP port in your firewall and forward it if your router requires it."
            : "Same Wi-Fi · Keep both apps open";
    }

    private async void StartSession(object sender, EventArgs args)
    {
        var address = addresses.SelectedItem as IPAddress;
        if (address == null || session != null || starting) return;
        IPAddress advertise = null;
        var listenPort = 0;
        if (routed.Checked)
        {
            if (!IPAddress.TryParse(endpoint.Text.Trim(), out advertise) || !DirectSession.RoutedAddress(advertise) ||
                advertise.AddressFamily != address.AddressFamily)
            {
                status.Text = "Enter a reachable IP with the same address family as the selected Windows address.";
                endpoint.Focus();
                return;
            }
            listenPort = Decimal.ToInt32(port.Value);
        }
        DirectSession current = null;
        create.Enabled = addresses.Enabled = routed.Enabled = outside.Enabled = false;
        starting = true;
        status.Text = "Creating an invite…";
        try
        {
            current = await Task.Run(() => new DirectSession(address, advertise, listenPort));
            if (closed) return;
            session = current;
            end.Enabled = true;
            qr.Visible = fingerprint.Visible = true;
            showCode.Visible = true;
            fingerprint.Text = current.Fingerprint;
            DrawInvite(current);
            status.Text = routed.Checked
                ? "Share this QR privately and compare fingerprints via a trusted channel. Invite expires in two minutes."
                : "Scan on Android, then compare the fingerprint. Invite expires in two minutes.";
            await current.WaitForPhone();
            if (session != current || closed) return;
            if (MessageBox.Show(this, "Accept the phone after it confirms this fingerprint?\n\n" + current.Fingerprint,
                "Verify direct connection", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes)
            {
                ClearSession("Pairing declined.");
                return;
            }
            await Task.Run(() => current.Approve());
            if (session != current || closed) return;
            ClearInvite();
            outside.Visible = false;
            await OpenChat(current);
            while (session == current && !closed)
            {
                var text = await Task.Run(() => current.Receive());
                if (session == current && !closed) Append(text, false);
            }
        }
        catch (Exception)
        {
            if (!closed && (current == null || session == current))
                ClearSession(current == null ? "Could not open a local listener." : "Session closed or invite expired. Messages cleared.");
        }
        finally
        {
            starting = false;
            if (current != null) current.Dispose();
            if (!closed && session == null)
            {
                create.Enabled = addresses.Enabled = addresses.Items.Count > 0;
                routed.Enabled = outside.Enabled = true;
            }
        }
    }

    private async Task OpenChat(DirectSession current)
    {
        var view = new WebView2 { Dock = DockStyle.Fill };
        chat = view;
        Controls.Add(view);
        view.BringToFront();
        status.Visible = controls.Visible = false;
        var environment = await CoreWebView2Environment.CreateAsync(null,
            Path.Combine(Path.GetTempPath(), "OrbitDirectWebView"));
        if (session != current || closed) return;
        var options = environment.CreateCoreWebView2ControllerOptions();
        options.IsInPrivateModeEnabled = true;
        await view.EnsureCoreWebView2Async(environment, options);
        if (session != current || closed) return;
        var core = view.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (s, e) => {
            string file = e.Request.Uri.StartsWith("https://chat.orbit.invalid/", StringComparison.Ordinal)
                ? e.Request.Uri.Substring("https://chat.orbit.invalid/".Length) : "";
            string mime;
            switch (file)
            {
                case "index.html": mime = "text/html"; break;
                case "direct.css": case "app.css": mime = "text/css"; break;
                case "direct.js": mime = "text/javascript"; break;
                case "orbit.png": mime = "image/png"; break;
                default:
                    e.Response = environment.CreateWebResourceResponse(null, 403, "Blocked", "");
                    return;
            }
            var content = System.Reflection.Assembly.GetExecutingAssembly().GetManifestResourceStream("Orbit.Direct." + file);
            e.Response = environment.CreateWebResourceResponse(content, 200, "OK",
                "Content-Type: " + mime + "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff");
        };
        core.NavigationStarting += (s, e) => { e.Cancel = e.Uri != ChatUrl; };
        core.NewWindowRequested += (s, e) => { e.Handled = true; };
        core.PermissionRequested += (s, e) => { e.State = CoreWebView2PermissionState.Deny; };
        var ready = new TaskCompletionSource<bool>();
        core.WebMessageReceived += async (s, e) => {
            if (session != current || closed || chat != view || e.Source != ChatUrl) return;
            string value;
            try { value = e.TryGetWebMessageAsString(); }
            catch (ArgumentException) { return; }
            if (value == "ready") ready.TrySetResult(true);
            else if (value == "end") ClearSession("Session ended. Messages cleared.");
            else if (value.StartsWith("send:", StringComparison.Ordinal) && value.Length <= DirectSession.MaxMessageBytes + 5)
                await Send(current, value.Substring(5));
        };
        core.Navigate(ChatUrl);
        if (await Task.WhenAny(ready.Task, Task.Delay(12000)) != ready.Task)
            throw new IOException("Direct chat view unavailable.");
        if (!closed && session == current) view.Focus();
    }

    private async Task Send(DirectSession current, string text)
    {
        if (sending || String.IsNullOrWhiteSpace(text)) return;
        sending = true;
        try
        {
            await Task.Run(() => current.Send(text));
            if (session == current && !closed) Append(text, true);
        }
        catch (Exception)
        {
            if (session == current && !closed) ClearSession("Could not deliver. Session cleared.");
        }
        finally { if (session == current) sending = false; }
    }

    private void Append(string text, bool outgoing)
    {
        if (chat == null || chat.CoreWebView2 == null) return;
        string encoded = Convert.ToBase64String(DirectSession.Utf8.GetBytes(text));
        chat.CoreWebView2.ExecuteScriptAsync("window.directMessage('" + encoded + "'," + (outgoing ? "true" : "false") + ")");
    }
    private void ClearInvite()
    {
        qr.Visible = fingerprint.Visible = false;
        var image = qr.Image;
        qr.Image = null;
        if (image != null) image.Dispose();
        fingerprint.Text = "";
        showCode.Visible = pairingCode.Visible = false;
        pairingCode.Clear();
    }

    private void DrawInvite(DirectSession current)
    {
        int side = Math.Min(qr.ClientSize.Width, qr.ClientSize.Height);
        if (side <= 0 || (qr.Image != null && qr.Image.Width == side)) return;
        var writer = new BarcodeWriter { Format = BarcodeFormat.QR_CODE,
            Options = new QrCodeEncodingOptions { Width = side, Height = side, Margin = 4 } };
        var previous = qr.Image;
        qr.Image = writer.Write(current.Invite);
        if (previous != null) previous.Dispose();
    }

    private void ClearSession(string message)
    {
        var previous = session;
        session = null;
        if (previous != null) previous.Dispose();
        ClearInvite();
        if (chat != null)
        {
            Controls.Remove(chat);
            chat.Dispose();
            chat = null;
        }
        sending = false;
        status.Visible = controls.Visible = true;
        outside.Visible = routed.Checked;
        end.Enabled = false;
        create.Enabled = addresses.Enabled = !starting && addresses.Items.Count > 0;
        status.Text = message;
    }
}
