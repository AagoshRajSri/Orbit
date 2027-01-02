# Orbit Direct v1

This is a separate, live, one-to-one native session. **Same Wi-Fi** opens a TCP listener on one selected private IPv4 LAN address on Windows. Android dials it through Wi-Fi. **Different networks** opens a TCP listener on one selected Windows interface and port. The Windows user supplies a reachable IPv4 or IPv6 address to advertise to Android. The Android app uses the active network for this mode. Both devices must be online and able to reach one another. Neither mode uses a relay, directory, discovery service, cloud signaling, or offline queue.

For a typical IPv4 home router, the user must arrange a TCP port forward to the chosen Windows address and port and allow the connection through the relevant firewall. A directly reachable IPv6 address can work with an inbound firewall rule. A routed private network can also work. Carrier-grade NAT or restrictive firewalls may leave no reachable path. Orbit creates no port-forwarding or firewall rules.

## Pairing

Windows creates a short-lived TLS certificate and a random 32-byte invitation token for each session. The invitation QR encodes a string on one line:

```text
orbit-wifi:1:<private IPv4>:<port>:<SHA-256 of certificate DER in lowercase hex>:<token in lowercase hex>
orbit-net:1|<numeric IPv4 or IPv6>|<port>|<SHA-256 of certificate DER in lowercase hex>|<token in lowercase hex>
```

The token is a secret. The invite expires after two minutes and permits at most one accepted phone. Use a new QR for a new session. Share a remote QR or its pairing code over a private channel. The two people compare the displayed fingerprints over a separate trusted channel.

The Windows camera invite uses square pixels with a white quiet zone. Android uses the rear camera when available and preserves the preview aspect ratio when rotating. Reading a QR only opens fingerprint review. If a different QR is visible, the scanner keeps looking for an Orbit Direct invite.

Android displays the first 128 bits of the certificate fingerprint in eight groups of four hex digits. Windows displays the same value. The Android user must explicitly approve the match before the socket opens. TLS must match the full SHA-256 fingerprint and the certificate must be within its validity window. The desktop user must approve the incoming phone after TLS and proof of QR possession. A party that obtains the QR can attempt to pair before the intended phone, so keep the QR private and reject unexpected requests.

## Transport

Use native TLS 1.2 between devices. The app pins this ephemeral certificate for this connection only. The regular relay client continues to use the device's TLS trust store. No protocol downgrade, plaintext fallback, DNS lookup, relay fallback, or persistent port mapping is used.

All data below is inside TLS. A record is one type byte followed by a two-byte unsigned big-endian length and exactly that many bytes. Implementations reject truncated records, oversized records and types invalid for the current state before acting on the payload.

| Type | Flow | Payload |
|---|---|---|
| 1 | Android → Windows once | The 32-byte invitation token |
| 2 | Windows → Android once | Empty, sent after desktop approval |
| 3 | Both directions after approval | Nonempty UTF-8 text, maximum 4096 bytes |

Windows compares the invitation token in constant time and closes its listener once a valid token has been received. No messages are sent or displayed before approval. Rejecting a peer or disconnecting ends the session. Starting another session requires a fresh invite.

## Data boundaries

The pairing token, certificate private key, message buffers and displayed transcript belong to the live session. Windows imports the session key into a temporary OS key container for Schannel and releases it when the certificate is disposed. Neither client writes a direct transcript, queue, pairing history or crash diagnostics containing content. Disconnecting clears the chat view. Existing relay vaults are separate and aren't opened for direct mode. This does not prevent a peer from copying or capturing what they receive, and isn't a guarantee about operating-system memory dumps or paging. Devices and the local network can still observe IP addresses, traffic timing and sizes.
