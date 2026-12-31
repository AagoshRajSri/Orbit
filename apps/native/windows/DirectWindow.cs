using System;
using System.Drawing;
using System.Linq;
using System.Net;
using System.Threading.Tasks;
using System.Windows.Forms;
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
    private readonly Label status = new Label { Text = "Same Wi-Fi · Keep both apps open", Dock = DockStyle.Top, Height = 46, Padding = new Padding(10, 6, 0, 0) };
    private readonly Label fingerprint = new Label { Dock = DockStyle.Top, Height = 32, Visible = false, TextAlign = ContentAlignment.MiddleCenter, Font = new Font("Consolas", 13) };
    private readonly PictureBox qr = new PictureBox { Dock = DockStyle.Fill, SizeMode = PictureBoxSizeMode.Zoom, Visible = false, AccessibleName = "Orbit pairing QR" };
    private readonly ListBox messages = new ListBox { Dock = DockStyle.Fill, Visible = false, AccessibleName = "Direct messages" };
    private readonly TextBox draft = new TextBox { Width = 370, MaxLength = 4096, AccessibleName = "Direct message" };
    private readonly Button send = new Button { Text = "Send", AutoSize = true };
    private readonly FlowLayoutPanel composer = new FlowLayoutPanel { Dock = DockStyle.Bottom, AutoSize = true, Visible = false, Padding = new Padding(10) };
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
        composer.Controls.AddRange(new Control[] { draft, send });
        Controls.AddRange(new Control[] { messages, qr, fingerprint, status, outside, controls, composer, pairingCode });
        routed.CheckedChanged += (s, e) => UpdateNetworkMode();
        addresses.SelectedIndexChanged += (s, e) =>
        {
            var address = addresses.SelectedItem as IPAddress;
            if (routed.Checked && address != null && address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6)
                endpoint.Text = address.ToString();
        };
        UpdateNetworkMode();
        AcceptButton = send;
        create.Click += StartSession;
        end.Click += (s, e) => ClearSession("Session ended. Messages cleared.");
        send.Click += Send;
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
            var writer = new BarcodeWriter { Format = BarcodeFormat.QR_CODE,
                Options = new QrCodeEncodingOptions { Width = 420, Height = 420, Margin = 4 } };
            qr.Image = writer.Write(current.Invite);
            qr.Visible = fingerprint.Visible = true;
            showCode.Visible = true;
            fingerprint.Text = current.Fingerprint;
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
            messages.Visible = composer.Visible = true;
            status.Text = "Connected directly · Chat clears when the session ends";
            draft.Focus();
            while (session == current && !closed)
            {
                var text = await Task.Run(() => current.Receive());
                if (session == current && !closed) Append("Phone: " + text);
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

    private async void Send(object sender, EventArgs args)
    {
        var current = session;
        var text = draft.Text;
        if (current == null || !composer.Visible || !send.Enabled || String.IsNullOrWhiteSpace(text)) return;
        if (DirectSession.Utf8.GetByteCount(text) > DirectSession.MaxMessageBytes)
        {
            status.Text = "Use at most 4096 UTF-8 bytes.";
            return;
        }
        send.Enabled = false;
        try
        {
            await Task.Run(() => current.Send(text));
            if (session != current || closed) return;
            Append("You: " + text);
            if (draft.Text == text) { draft.Clear(); draft.ClearUndo(); }
        }
        catch (Exception)
        {
            if (session == current && !closed) ClearSession("Could not deliver. Session cleared.");
        }
        finally { if (!closed) send.Enabled = true; }
    }

    private void Append(string text)
    {
        if (messages.Items.Count == 128) messages.Items.RemoveAt(0);
        messages.Items.Add(text);
        messages.TopIndex = messages.Items.Count - 1;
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

    private void ClearSession(string message)
    {
        var previous = session;
        session = null;
        if (previous != null) previous.Dispose();
        ClearInvite();
        messages.Items.Clear();
        draft.Clear();
        draft.ClearUndo();
        messages.Visible = composer.Visible = false;
        outside.Visible = routed.Checked;
        end.Enabled = false;
        create.Enabled = addresses.Enabled = !starting && addresses.Items.Count > 0;
        status.Text = message;
    }
}
