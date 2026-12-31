using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

internal sealed class DirectSession : IDisposable
{
    internal const int MaxMessageBytes = 4096;
    internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private readonly byte[] token = new byte[32];
    private readonly TcpListener listener;
    private readonly RSA key;
    private readonly X509Certificate2 certificate;
    private readonly bool routed;
    private TcpClient peer;
    private SslStream stream;
    private readonly object lifecycle = new object();
    private readonly object writes = new object();
    private bool disposed;
    internal readonly string Invite;
    internal readonly string Fingerprint;

    internal static bool PrivateAddress(IPAddress ip)
    {
        var bytes = ip.GetAddressBytes();
        return bytes.Length == 4 && (bytes[0] == 10 ||
            (bytes[0] == 192 && bytes[1] == 168) || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31));
    }

    internal static bool RoutedAddress(IPAddress ip)
    {
        var bytes = ip.GetAddressBytes();
        if (bytes.Length == 4)
            return bytes[0] > 0 && bytes[0] < 224 && bytes[0] != 127 &&
                   !(bytes[0] == 169 && bytes[1] == 254);
        return ip.ScopeId == 0 && ((bytes[0] & 0xe0) == 0x20 || (bytes[0] & 0xfe) == 0xfc);
    }

    internal static IEnumerable<IPAddress> LocalAddresses(bool routed)
    {
        return NetworkInterface.GetAllNetworkInterfaces()
            .Where(item => item.OperationalStatus == OperationalStatus.Up)
            .OrderByDescending(item => item.NetworkInterfaceType == NetworkInterfaceType.Wireless80211)
            .SelectMany(item => item.GetIPProperties().UnicastAddresses)
            .Select(item => item.Address).Where(routed ? (Func<IPAddress, bool>)RoutedAddress : PrivateAddress).Distinct();
    }

    internal DirectSession(IPAddress address, IPAddress advertised = null, int port = 0)
    {
        routed = advertised != null;
        if (routed)
        {
            if (!RoutedAddress(address) || !RoutedAddress(advertised) ||
                address.AddressFamily != advertised.AddressFamily || port < 1 || port > 65535)
                throw new ArgumentException("Choose matching IPv4 or IPv6 addresses and a valid TCP port.");
        }
        else if (!PrivateAddress(address) || port != 0)
            throw new ArgumentException("Choose a private LAN address.");
        using (var random = RandomNumberGenerator.Create()) random.GetBytes(token);
        key = RSA.Create(2048);
        try
        {
            var request = new CertificateRequest("CN=Orbit Direct", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
            var now = DateTimeOffset.UtcNow;
            // Schannel on .NET Framework needs a Windows key container. UserKeySet
            // without PersistKeySet ties that temporary container to certificate disposal.
            using (var generated = request.CreateSelfSigned(now.AddMinutes(-2), now.AddHours(2)))
            {
                var pfx = generated.Export(X509ContentType.Pkcs12, "");
                try { certificate = new X509Certificate2(pfx, "", X509KeyStorageFlags.UserKeySet); }
                finally { Array.Clear(pfx, 0, pfx.Length); }
            }
            byte[] hash;
            using (var sha = SHA256.Create()) hash = sha.ComputeHash(certificate.RawData);
            var hex = Hex(hash);
            Fingerprint = String.Join(" ", Enumerable.Range(0, 8).Select(i => hex.Substring(i * 4, 4))).ToUpperInvariant();
            listener = new TcpListener(address, port);
            listener.Start(1);
            Invite = String.Format(CultureInfo.InvariantCulture,
                routed ? "orbit-net:1|{0}|{1}|{2}|{3}" : "orbit-wifi:1:{0}:{1}:{2}:{3}",
                advertised ?? address, ((IPEndPoint)listener.LocalEndpoint).Port, hex, Hex(token));
        }
        catch
        {
            if (listener != null) listener.Stop();
            if (certificate != null) certificate.Dispose();
            key.Dispose();
            throw;
        }
    }

    private static string Hex(byte[] value) { return BitConverter.ToString(value).Replace("-", "").ToLowerInvariant(); }

    internal async Task WaitForPhone()
    {
        var expiry = Task.Delay(TimeSpan.FromMinutes(2));
        while (true)
        {
            var accepting = listener.AcceptTcpClientAsync();
            if (await Task.WhenAny(accepting, expiry).ConfigureAwait(false) != accepting)
            {
                listener.Stop();
                try { (await accepting.ConfigureAwait(false)).Close(); } catch (SocketException) { }
                throw new IOException("The invite expired.");
            }
            var incoming = await accepting.ConfigureAwait(false);
            lock (lifecycle)
            {
                if (disposed) { incoming.Close(); throw new ObjectDisposedException("Direct chat"); }
                peer = incoming;
            }

            var channel = new SslStream(incoming.GetStream());
            try
            {
                var endpoint = (IPEndPoint)incoming.Client.RemoteEndPoint;
                if (routed ? !RoutedAddress(endpoint.Address) : !PrivateAddress(endpoint.Address))
                    throw new IOException("Unexpected peer address.");
                var checking = Task.Run(() =>
                {
                    incoming.NoDelay = true;
                    channel.ReadTimeout = channel.WriteTimeout = 5000;
                    channel.AuthenticateAsServer(certificate, false, SslProtocols.Tls12, false);
                    var supplied = Read(channel, 1, 32);
                    try
                    {
                        if (supplied.Length != token.Length) throw new IOException("Invalid invite.");
                        int mismatch = 0;
                        for (int i = 0; i < 32; i++) mismatch |= token[i] ^ supplied[i];
                        if (mismatch != 0) throw new IOException("Invalid invite.");
                    }
                    finally { Array.Clear(supplied, 0, supplied.Length); }
                });
                using (var timeout = new CancellationTokenSource())
                {
                    var deadline = Task.Delay(7000, timeout.Token);
                    if (await Task.WhenAny(checking, deadline, expiry).ConfigureAwait(false) != checking) incoming.Close();
                    else timeout.Cancel();
                    await checking.ConfigureAwait(false);
                }
                lock (lifecycle)
                {
                    if (disposed || expiry.IsCompleted) throw new IOException("The invite expired.");
                    stream = channel;
                    listener.Stop();
                }
                return;
            }
            catch (Exception error)
            {
                channel.Dispose();
                incoming.Close();
                if (!(error is IOException || error is AuthenticationException || error is SocketException ||
                      error is ObjectDisposedException)) throw;
                if (expiry.IsCompleted) throw new IOException("The invite expired.");
                lock (lifecycle) { if (disposed) throw; peer = null; }
            }
        }
    }

    internal void Approve() { Write(stream, 2, new byte[0]); stream.ReadTimeout = Timeout.Infinite; }
    internal string Receive()
    {
        var data = Read(stream, 3, MaxMessageBytes);
        try
        {
            if (data.Length == 0) throw new IOException("Empty message.");
            return Utf8.GetString(data);
        }
        finally { Array.Clear(data, 0, data.Length); }
    }

    internal void Send(string text)
    {
        var data = Utf8.GetBytes(text);
        try
        {
            if (data.Length < 1 || data.Length > MaxMessageBytes) throw new ArgumentException("Use at most 4096 UTF-8 bytes.");
            lock (writes) Write(stream, 3, data);
        }
        finally { Array.Clear(data, 0, data.Length); }
    }

    internal static byte[] Read(Stream from, int expected, int maximum)
    {
        var type = from.ReadByte();
        var high = from.ReadByte();
        var low = from.ReadByte();
        if (type != expected || high < 0 || low < 0 || (high << 8 | low) > maximum)
            throw new IOException("Invalid direct message.");
        var data = new byte[high << 8 | low];
        for (int offset = 0; offset < data.Length;)
        {
            var count = from.Read(data, offset, data.Length - offset);
            if (count == 0) throw new EndOfStreamException();
            offset += count;
        }
        return data;
    }

    private static void Write(Stream to, int type, byte[] data)
    {
        var record = new byte[3 + data.Length];
        try
        {
            record[0] = (byte)type;
            record[1] = (byte)(data.Length >> 8);
            record[2] = (byte)data.Length;
            Buffer.BlockCopy(data, 0, record, 3, data.Length);
            to.Write(record, 0, record.Length);
        }
        finally { Array.Clear(record, 0, record.Length); }
    }

    public void Dispose()
    {
        lock (lifecycle)
        {
            if (disposed) return;
            disposed = true;
            listener.Stop();
            if (peer != null) peer.Close();
            if (stream != null) stream.Dispose();
            certificate.Dispose();
            key.Dispose();
            Array.Clear(token, 0, token.Length);
        }
    }
}
