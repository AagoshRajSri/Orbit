# Orbit local desktop beta

Use a fresh browser profile and made-up messages for this pre-audit test. Your test lead will give you the local Orbit HTTPS address and pair you with another tester.

## Open Orbit

1. In a desktop Chromium browser, create a new browser profile. Each tester needs their own profile and one Orbit tab.
2. Open the address from your test lead. If the browser shows a certificate warning, stop and report it before entering a passphrase.
3. Choose a name and planet color, then select **Get started with a passkey**. Follow the device prompt. Your device's credential manager may sync the passkey. The encrypted recovery file is still needed if you lose your browser vault. If your device cannot use a passkey for vault encryption, choose **Use a passphrase instead** if shown, enter a test passphrase of at least 12 characters and choose **Open vault**. Wait for **Connected**.
4. Select **Save your recovery file** and choose a separate backup passphrase. Keep that passphrase somewhere private, apart from the downloaded file. To restore, use an empty browser profile on the same Orbit address. After recovery, unlock with the backup passphrase.
5. Choose **New chat**, create an invite, and select **Show invite QR code**. Your contact can scan it with their camera or open the link. Compare the fingerprint through a trusted channel before adding the contact.

In the Android and Windows launchers, **Open my vault** uses the system browser. For a local beta, set the trusted HTTPS address once under **Advanced** on each device. Both devices need to reach the same address. Existing embedded vaults are accessible through **Open existing in-app vault**. After signup or unlock, **Chats & contacts** opens. Choose a contact to message, or choose **New chat** to invite someone. **New chat → Direct chat** opens optional live pairing in the installed app.

If you are hosting the test, build and serve the web client from the [local TLS relay](../README.md#local-browser-client). Use disposable Redis and PostgreSQL services and a certificate trusted by the test browsers.

## Verify a contact and send a message

1. One tester opens **Share an invite**, enters a name the other tester recognizes, and selects **Create invite link**. Send the link directly to that person. The link expires in 24 hours.
2. Share your fingerprint separately, for example by reading it aloud in person. If a copy button selects the text instead of copying it, press **Ctrl+C** or **Command+C**.
3. The other tester opens the invite, unlocks their vault, and enters the fingerprint received separately in **Fingerprint from the sender**. If Orbit says the fingerprints do not match, stop and confirm the fingerprint directly with the sender. When Orbit shows **Fingerprints match**, choose **Add verified contact**.
4. Choose **Share a return invite**. Repeat the link and fingerprint exchange in the other direction so both testers verify each other.
5. Choose **Go to conversation**, send a short test message, and ask the other tester to reply. Check what each screen shows.

| Status | Meaning |
|---|---|
| **Queued** | Orbit saved the message in your vault for sending. |
| **Accepted by relay** | The relay acknowledged the message. Queued messages at the relay can expire or be lost if Redis restarts. |
| **Delivered** | The other device confirmed delivery. This does not indicate that the person read it. If they turned off delivery confirmations, your message can stay at **Accepted by relay** after it arrives. |

## Try an attachment

To try an attachment, open a chat, choose **Attach a file**, select a disposable file up to 32 KiB, and choose **Send file**. Both profiles need the updated client. The recipient can open the attachment in Orbit as text or hexadecimal bytes. **Close preview** returns to the chat. **Close & wipe** clears that browser's transcript and attachments. The sender's original file, the other profile's transcript, and any file saved with **Save a copy** have their own lifetimes. Closing a chat also allows pending encrypted sends to finish.

## Try a voice note

To send a voice note in Chromium, hold **Hold to record** with a pointer or focus it and hold Space or Enter. Allow microphone access and wait for **Recording** before speaking. Release to send, or press Escape to discard. Recording stops at ten seconds. Choose **Play voice note** to listen. Wiping the chat clears its notes and closes its player on that browser.

## Try backup and recovery

1. Open **Back up this vault** and download an encrypted backup with a separate test passphrase. Keep the file and passphrase separate, then choose **Wipe & lock** in the original profile.
2. Open the same Orbit address in a new, empty browser profile. Choose **Restore from a backup**, select the encrypted file, and enter the backup passphrase. It becomes the restored vault’s passphrase.
3. Check that your verified contact is present and send a fresh test message. The backup restores identity and contacts. It excludes message history, queued messages, and old session keys. The displayed message history is kept in memory.
4. If recovery stops while reconnecting, try **Open vault** with the backup passphrase once, then report where it stopped. Use one profile for the restored account at a time.

## Report a problem

Send your report directly to the local test lead. Include the browser and version, operating system, the time and time zone, the step that failed, what you expected, and what happened.

- **Messaging or invite** — Say which side failed, the connection and delivery statuses on both screens, whether the other side saw the message, and whether it followed a reload or disconnect. Include the exact error after removing any sensitive details.
- **Recovery** — Say whether backup download, file selection, passphrase entry, restore, or the first message after restore failed. Include whether the profile was empty, whether you used the same Orbit address, and whether your contact reappeared. Keep the original profile and backup while the issue is investigated.

Leave passphrases, backup files, invite links, and private messages out of the report. Crop or redact them from any screenshot.
