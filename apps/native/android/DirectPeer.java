package com.orbit.messages;

import android.net.Network;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.Locale;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

final class DirectPeer implements AutoCloseable {
    static final int MAX_BYTES = 4096;
    private Socket socket;
    private DataInputStream input;
    private DataOutputStream output;
    private boolean closed;

    static final class Invite {
        final InetAddress ip;
        final int port;
        final boolean routed;
        final byte[] pin, token;
        final String fingerprint;

        Invite(String raw) throws Exception {
            if (raw.length() > 224) throw new IOException("Invalid invite");
            String code = raw.trim();
            routed = code.startsWith("orbit-net:1|");
            String[] fields = routed ? code.split("\\|", -1) : code.split(":", -1);
            int endpoint = routed ? 1 : 2;
            if (fields.length != endpoint + 4 ||
                    (!routed && (!"orbit-wifi".equals(fields[0]) || !"1".equals(fields[1]))) ||
                    !fields[endpoint + 1].matches("[0-9]{1,5}")) {
                throw new IOException("Invalid invite");
            }
            ip = address(fields[endpoint], routed);
            port = Integer.parseInt(fields[endpoint + 1]);
            if (port < 1 || port > 65535) throw new IOException("Invalid port");
            String fingerprintHex = fields[endpoint + 2];
            pin = decodeHex(fingerprintHex);
            token = decodeHex(fields[endpoint + 3]);
            fingerprint = fingerprintHex.substring(0, 32).replaceAll("(.{4})(?!$)", "$1 ").toUpperCase(Locale.ROOT);
        }

        private static InetAddress address(String literal, boolean routed) throws IOException {
            if (routed && literal.indexOf(':') >= 0 && literal.matches("[a-fA-F0-9:]{2,39}")) {
                InetAddress v6 = InetAddress.getByName(literal);
                byte[] bytes = v6.getAddress();
                if (bytes.length == 16 && ((bytes[0] & 0xe0) == 0x20 || (bytes[0] & 0xfe) == 0xfc)) return v6;
                throw new IOException("Expected a routed IPv6 address");
            }
            if (!literal.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")) throw new IOException("Expected numeric IPv4");
            String[] octets = literal.split("\\.");
            byte[] address = new byte[4];
            for (int i = 0; i < 4; i++) {
                int octet = Integer.parseInt(octets[i]);
                if (octet > 255) throw new IOException("Invalid address");
                address[i] = (byte) octet;
            }
            int first = address[0] & 255, second = address[1] & 255;
            boolean allowed = routed
                ? first > 0 && first < 224 && first != 127 && !(first == 169 && second == 254)
                : first == 10 || (first == 192 && second == 168) || (first == 172 && second >= 16 && second <= 31);
            if (!allowed) throw new IOException("Address is outside the pairing mode");
            return InetAddress.getByAddress(address);
        }

        private static byte[] decodeHex(String value) throws IOException {
            if (!value.matches("[0-9a-f]{64}")) throw new IOException("Invalid invite data");
            byte[] result = new byte[32];
            for (int i = 0; i < result.length; i++)
                result[i] = (byte) Integer.parseInt(value.substring(i * 2, i * 2 + 2), 16);
            return result;
        }
    }

    void connect(Network network, Invite invite) throws Exception {
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[] {new X509TrustManager() {
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            @Override public void checkClientTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                throw new CertificateException("Client trust is unused");
            }
            @Override public void checkServerTrusted(X509Certificate[] chain, String auth) throws CertificateException {
                if (chain == null || chain.length != 1) throw new CertificateException("Unexpected certificate chain");
                chain[0].checkValidity();
                try {
                    byte[] actual = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                    if (!MessageDigest.isEqual(actual, invite.pin)) throw new CertificateException("Fingerprint mismatch");
                } catch (NoSuchAlgorithmException error) {
                    throw new CertificateException(error);
                }
            }
        }}, new SecureRandom());
        Socket raw = network.getSocketFactory().createSocket();
        synchronized (this) {
            if (closed) { raw.close(); throw new IOException("Session closed"); }
            socket = raw;
        }
        raw.connect(new InetSocketAddress(invite.ip, invite.port), 5000);
        raw.setTcpNoDelay(true);
        SSLSocket channel = (SSLSocket) tls.getSocketFactory().createSocket(raw, invite.ip.getHostAddress(), invite.port, true);
        synchronized (this) {
            if (closed) { channel.close(); throw new IOException("Session closed"); }
            socket = channel;
        }
        channel.setEnabledProtocols(new String[] {"TLSv1.2"});
        channel.setSoTimeout(7000);
        channel.startHandshake();
        input = new DataInputStream(channel.getInputStream());
        output = new DataOutputStream(channel.getOutputStream());
        write(1, invite.token);
        channel.setSoTimeout(60000);
        if (read(2, 0).length != 0) throw new IOException("Invalid approval");
        channel.setSoTimeout(0);
    }

    String receive() throws IOException {
        byte[] data = read(3, MAX_BYTES);
        try {
            if (data.length == 0) throw new IOException("Empty message");
            return StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(data)).toString();
        } finally { Arrays.fill(data, (byte) 0); }
    }

    void send(String text) throws IOException {
        byte[] data = text.getBytes(StandardCharsets.UTF_8);
        try {
            if (data.length < 1 || data.length > MAX_BYTES) throw new IOException("Invalid message size");
            write(3, data);
        } finally { Arrays.fill(data, (byte) 0); }
    }

    private byte[] read(int expected, int maximum) throws IOException {
        int type = input.readUnsignedByte();
        int size = input.readUnsignedShort();
        if (type != expected || size > maximum) throw new IOException("Invalid direct message");
        byte[] bytes = new byte[size];
        input.readFully(bytes);
        return bytes;
    }

    private void write(int type, byte[] data) throws IOException {
        byte[] record = new byte[data.length + 3];
        try {
            record[0] = (byte) type;
            record[1] = (byte) (data.length >>> 8);
            record[2] = (byte) data.length;
            System.arraycopy(data, 0, record, 3, data.length);
            output.write(record);
            output.flush();
        } finally { Arrays.fill(record, (byte) 0); }
    }

    @Override public synchronized void close() {
        closed = true;
        if (socket != null) try { socket.close(); } catch (IOException ignored) {}
    }
}
