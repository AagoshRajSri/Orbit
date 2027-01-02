# Orbit native clients

The Android and Windows launchers put the HTTPS relay address under **Advanced**. **Open my vault** uses the browser’s passkey support, with a Custom Tab on supported Android browsers. **Open existing in-app vault** uses the launcher’s original WebView storage. These browser profiles have separate vaults. Both use the device’s normal TLS trust checks. The Windows installer targets x64 and requires the Evergreen WebView2 Runtime for its embedded views.

## Direct chat

For **same Wi-Fi**, choose **New chat → Direct chat** on both devices. On Windows, select the Wi-Fi adapter's private address and create a QR invite. On Android, scan it and compare the displayed fingerprint with Windows before approving. Windows asks you to accept the phone. Local firewalls or Wi-Fi client isolation may prevent pairing.

For **different networks**, select **Different networks** on Windows. Choose the Windows address to listen on, enter the reachable IPv4 or IPv6 address the phone should dial and choose a TCP port. A typical IPv4 router needs to forward that port to the selected Windows address. With reachable IPv6, allow the port through the applicable firewalls. Orbit changes no router or firewall settings. Share the QR image or pairing code privately, then compare both screens' fingerprints over a separate trusted channel before approving. If the phone cannot reach the port, the connection fails.

After pairing, both native apps open the bundled Orbit conversation layout. Direct mode supports live text. Keep both apps open. When either device disconnects or you choose **Close & wipe**, the conversation view is destroyed and the chat clears. Direct chats use no Orbit relay, directory or vault, so there is no relay address to enter. Keep the one-time invite private. See the [direct Wi-Fi specification](../../docs/spec/ORBIT_DIRECT_WIFI.md) for the protocol and storage boundaries.

## What Orbit stores in relay mode

Orbit encrypts messages and attachments on the sender’s device. The relay routes ciphertext and temporarily queues it in memory when the recipient is offline. It can observe routing identifiers, padded sizes, and connection timing. The hosting network can see connection IP addresses. The directory retains public keys and routing and authentication records.

Your device keeps an encrypted vault with its keys, contacts, session state and pending encrypted sends. The chat view keeps the displayed transcript in memory. **Close & wipe** clears that view on your device. The recipient controls their copy, and files saved outside Orbit remain. The native clients currently load the interface from the relay’s HTTPS origin, so the origin still serves code that runs on your device.

## Local signing

- Android requires a JDK, the Android platform JAR, Android build tools, ZXing core 3.5.3, and an Android signing keystore. Set `ANDROID_JAR`, `ANDROID_BUILD_TOOLS`, `ORBIT_ZXING_JAR`, `ORBIT_ANDROID_KEYSTORE` and `ORBIT_ANDROID_PASSWORD_FILE`, then run `bash apps/native/android/build.sh` from the repository. The last two values are protected local file paths. The script verifies the signed APK.
- Windows requires the .NET Framework C# compiler, the extracted Microsoft WebView2 SDK and ZXing.Net 0.16.9 NuGet packages, and Windows SDK SignTool. Run `apps/native/windows/build.ps1 -WebViewSdk <sdk-directory> -QrSdk <zxing-directory> -SigningThumbprint <thumbprint>` with a code-signing certificate in the current user’s personal certificate store. Use `-SignTool` to select a different SignTool installation.

Both scripts default to the ignored `test-results/native` directory. Keep signing keys outside the repository. Windows builds signed by a local certificate may show an untrusted publisher until Windows trusts the signer. Android updates require the same signing key and an increased version code.
