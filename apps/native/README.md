# Orbit native clients

The Android launcher starts an Android activity with a WebView. The Windows installer creates a per-user WinForms application with a Start menu shortcut and a WebView2 profile. Both clients accept an HTTPS relay origin and use the device’s normal TLS trust checks. Enter an address reachable from that device. The Windows installer targets x64 and requires the Evergreen WebView2 Runtime.

## What Orbit stores

Orbit encrypts messages and attachments on the sender’s device. The relay routes ciphertext and temporarily queues it in memory when the recipient is offline. It can observe routing identifiers, padded sizes, and connection timing. The hosting network can see connection IP addresses. The directory retains public keys and routing and authentication records.

Your device keeps an encrypted vault with its keys, contacts, session state and pending encrypted sends. The chat view keeps the displayed transcript in memory. **Close & wipe** clears that view on your device. The recipient controls their copy, and files saved outside Orbit remain. The native clients currently load the interface from the relay’s HTTPS origin, so the origin still serves code that runs on your device.

## Local signing

- Android requires a JDK, the Android platform JAR, Android build tools and an Android signing keystore. Set `ANDROID_JAR`, `ANDROID_BUILD_TOOLS`, `ORBIT_ANDROID_KEYSTORE` and `ORBIT_ANDROID_PASSWORD_FILE`, then run `bash apps/native/android/build.sh` from the repository. The last two values are protected local file paths. The script verifies the signed APK.
- Windows requires the .NET Framework C# compiler, the extracted Microsoft WebView2 SDK and Windows SDK SignTool. Run `apps/native/windows/build.ps1 -WebViewSdk <sdk-directory> -SigningThumbprint <thumbprint>` with a code-signing certificate in the current user’s personal certificate store. Use `-SignTool` to select a different SignTool installation.

Both scripts default to the ignored `test-results/native` directory. Keep signing keys outside the repository. Windows builds signed by a local certificate may show an untrusted publisher until Windows trusts the signer. Android updates require the same signing key and an increased version code.
