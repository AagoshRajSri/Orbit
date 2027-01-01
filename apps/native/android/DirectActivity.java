package com.orbit.messages;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.hardware.Camera;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Bundle;
import android.text.InputFilter;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.WebView;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.nio.charset.StandardCharsets;
import java.io.InputStream;
import java.io.IOException;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class DirectActivity extends Activity {
    private static final int CAMERA_PERMISSION = 31;
    private static final int QR_IMAGE = 32;
    private final ExecutorService workers = Executors.newFixedThreadPool(2);
    private final ExecutorService scanner = Executors.newSingleThreadExecutor();
    private DirectPeer session;
    private Camera camera;
    private LinearLayout layout;
    private TextView status;
    private WebView chat;
    private boolean sending;
    private SurfaceView preview;
    private boolean scanning;
    private boolean closed;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        showPairing("");
    }

    private void screen(String description) {
        layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setSaveFromParentEnabled(false);
        layout.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        int pad = (int) (16 * getResources().getDisplayMetrics().density);
        layout.setPadding(pad, pad, pad, pad);
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
                view.setPadding(pad + bars.left, pad + bars.top, pad + bars.right, pad + bars.bottom);
            }
            return insets;
        });
        setContentView(layout);
        layout.addView(NativeBrand.create(this));
        status = new TextView(this);
        status.setText(description);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        layout.addView(status);
    }

    private Button button(String label, View.OnClickListener click) {
        Button control = new Button(this);
        control.setText(label);
        control.setOnClickListener(click);
        layout.addView(control);
        return control;
    }

    private void showPairing(String message) {
        clearSession();
        screen("Direct chat\nScan a Windows invite and keep both apps open.\n" + message);
        button("Scan Windows QR", view -> {
            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) showScanner();
            else requestPermissions(new String[] {Manifest.permission.CAMERA}, CAMERA_PERMISSION);
        });
        button("Open QR image", view -> {
            Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            picker.addCategory(Intent.CATEGORY_OPENABLE);
            picker.setType("image/*");
            startActivityForResult(picker, QR_IMAGE);
        });
        EditText invite = new EditText(this);
        invite.setSaveEnabled(false);
        invite.setHint("Or enter the pairing code");
        invite.setSingleLine(true);
        invite.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        invite.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            | android.text.InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
        invite.setFilters(new InputFilter[] {new InputFilter.LengthFilter(224)});
        layout.addView(invite);
        button("Review pairing code", view -> {
            String value = invite.getText().toString();
            invite.setText("");
            reviewInvite(value);
        });
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(request, permissions, grants);
        if (request == CAMERA_PERMISSION && grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED) showScanner();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != QR_IMAGE || result != RESULT_OK || data == null || data.getData() == null) return;
        android.net.Uri source = data.getData();
        scanner.execute(() -> {
            try {
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                try (InputStream stream = getContentResolver().openInputStream(source)) {
                    BitmapFactory.decodeStream(stream, null, bounds);
                }
                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw new IOException("Invalid QR image");
                BitmapFactory.Options options = new BitmapFactory.Options();
                options.inSampleSize = 1;
                while (Math.max(bounds.outWidth, bounds.outHeight) / options.inSampleSize > 1600)
                    options.inSampleSize *= 2;
                Bitmap bitmap;
                try (InputStream stream = getContentResolver().openInputStream(source)) {
                    bitmap = BitmapFactory.decodeStream(stream, null, options);
                }
                if (bitmap == null) throw new IOException("Invalid QR image");
                String code;
                try {
                    int width = bitmap.getWidth(), height = bitmap.getHeight();
                    int[] pixels = new int[width * height];
                    bitmap.getPixels(pixels, 0, width, 0, 0, width, height);
                    code = new QRCodeReader().decode(new BinaryBitmap(
                        new HybridBinarizer(new RGBLuminanceSource(width, height, pixels)))).getText();
                } finally { bitmap.recycle(); }
                runOnUiThread(() -> { if (!closed && session == null) reviewInvite(code); });
            } catch (Exception error) {
                runOnUiThread(() -> { if (!closed && session == null) showPairing("Couldn't read the Orbit pairing QR."); });
            }
        });
    }

    private void showScanner() {
        screen("Point the camera at Orbit's Windows pairing QR.");
        scanning = true;
        preview = new SurfaceView(this);
        layout.addView(preview, new LinearLayout.LayoutParams(-1, 0, 1));
        button("Cancel scan", view -> { stopScanner(); showPairing(""); });
        preview.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override public void surfaceCreated(SurfaceHolder holder) {
                if (!scanning) return;
                try {
                    camera = Camera.open();
                    camera.setDisplayOrientation(90);
                    camera.setPreviewDisplay(holder);
                    Camera.Parameters parameters = camera.getParameters();
                    if (parameters.getSupportedFocusModes() != null && parameters.getSupportedFocusModes().contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                        parameters.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
                        camera.setParameters(parameters);
                    }
                    camera.startPreview();
                    scanFrame();
                } catch (Exception error) {
                    stopScanner();
                    showPairing("Camera unavailable. You can enter the pairing code instead.");
                }
            }
            @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}
            @Override public void surfaceDestroyed(SurfaceHolder holder) { stopScanner(); }
        });
    }

    private void scanFrame() {
        if (!scanning || camera == null) return;
        camera.setOneShotPreviewCallback((data, source) -> {
            Camera.Size size = source.getParameters().getPreviewSize();
            scanner.execute(() -> {
                String result = null;
                try {
                    PlanarYUVLuminanceSource luminance = new PlanarYUVLuminanceSource(data, size.width, size.height, 0, 0,
                        size.width, size.height, false);
                    result = new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(luminance))).getText();
                } catch (ReaderException ignored) {}
                final String decoded = result;
                runOnUiThread(() -> {
                    if (!scanning || camera != source) return;
                    if (decoded == null) preview.postDelayed(this::scanFrame, 100);
                    else { stopScanner(); showPairing(""); reviewInvite(decoded); }
                });
            });
        });
    }

    private void stopScanner() {
        scanning = false;
        if (camera != null) {
            camera.setOneShotPreviewCallback(null);
            camera.stopPreview();
            camera.release();
            camera = null;
        }
    }

    private void reviewInvite(String value) {
        final DirectPeer.Invite invite;
        try { invite = new DirectPeer.Invite(value); }
        catch (Exception error) { showPairing("Invalid Orbit Wi-Fi pairing code."); return; }
        new AlertDialog.Builder(this).setTitle("Verify Windows fingerprint")
            .setMessage((invite.routed ? "Compare this fingerprint with your contact over a trusted channel."
                : "Compare this fingerprint with Orbit on Windows before connecting.") + "\n\n" + invite.fingerprint)
            .setNegativeButton("Cancel", (dialog, which) -> Arrays.fill(invite.token, (byte) 0))
            .setOnCancelListener(dialog -> Arrays.fill(invite.token, (byte) 0))
            .setPositiveButton("Fingerprint matches", (dialog, which) -> connect(invite))
            .show();
    }

    private Network wifi() {
        ConnectivityManager connectivity = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        for (Network network : connectivity.getAllNetworks()) {
            NetworkCapabilities capabilities = connectivity.getNetworkCapabilities(network);
            if (capabilities != null && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    && !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return network;
        }
        return null;
    }

    private void connect(DirectPeer.Invite invite) {
        ConnectivityManager connectivity = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        Network network = invite.routed ? connectivity.getActiveNetwork() : wifi();
        if (network == null) {
            Arrays.fill(invite.token, (byte) 0);
            showPairing(invite.routed ? "Connect this phone to a network first." : "Connect this phone to Wi-Fi first.");
            return;
        }
        final DirectPeer peer = new DirectPeer();
        session = peer;
        screen("Connecting directly. Approve the phone in Orbit on Windows.");
        button("Cancel", view -> showPairing("Pairing canceled."));
        workers.execute(() -> {
            boolean connected = false;
            try {
                peer.connect(network, invite);
                connected = true;
                java.util.concurrent.CountDownLatch ready = new java.util.concurrent.CountDownLatch(1);
                runOnUiThread(() -> { if (session == peer && !closed) showChat(peer, ready); });
                if (!ready.await(12, java.util.concurrent.TimeUnit.SECONDS)) throw new IOException("Chat view unavailable");
                while (!Thread.currentThread().isInterrupted()) {
                    String text = peer.receive();
                    runOnUiThread(() -> { if (session == peer && !closed) append(text, false); });
                }
            } catch (Exception error) {
                final String message = connected ? "Session ended. Messages cleared."
                    : error instanceof javax.net.ssl.SSLHandshakeException
                    ? "Couldn't verify the Windows fingerprint."
                    : invite.routed ? "Couldn't connect. Check the Windows address, port and firewall."
                    : "Couldn't connect. Check that both devices are on the same Wi-Fi.";
                runOnUiThread(() -> { if (session == peer && !closed) showPairing(message); });
            } finally {
                Arrays.fill(invite.token, (byte) 0);
                peer.close();
            }
        });
    }

    private static final String LOCAL_CHAT = "https://chat.orbit.invalid/index.html";

    private void showChat(DirectPeer peer, java.util.concurrent.CountDownLatch ready) {
        screen("");
        layout.removeAllViews();
        final WebView view = new WebView(this) {
            @Override public android.view.inputmethod.InputConnection onCreateInputConnection(EditorInfo attributes) {
                android.view.inputmethod.InputConnection connection = super.onCreateInputConnection(attributes);
                attributes.imeOptions |= EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING;
                return connection;
            }
        };
        chat = view;
        view.setSaveEnabled(false);
        view.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setAllowContentAccess(false);
        view.getSettings().setDomStorageEnabled(false);
        view.getSettings().setCacheMode(android.webkit.WebSettings.LOAD_NO_CACHE);
        view.getSettings().setSaveFormData(false);
        view.setWebViewClient(new android.webkit.WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView ignored, android.webkit.WebResourceRequest request) {
                return true;
            }

            @Override public android.webkit.WebResourceResponse shouldInterceptRequest(WebView ignored, android.webkit.WebResourceRequest request) {
                android.net.Uri url = request.getUrl();
                String path = url.getPath();
                if ("GET".equals(request.getMethod()) && "https".equals(url.getScheme())
                        && "chat.orbit.invalid".equals(url.getAuthority()) && path != null
                        && path.matches("/(index\\.html|app\\.css|direct\\.css|direct\\.js|orbit\\.png)")) {
                    String mime = path.endsWith(".html") ? "text/html" : path.endsWith(".css") ? "text/css"
                        : path.endsWith(".js") ? "text/javascript" : "image/png";
                    try {
                        return new android.webkit.WebResourceResponse(mime, "UTF-8", getAssets().open("direct" + path));
                    } catch (IOException ignoredError) {}
                }
                return new android.webkit.WebResourceResponse("text/plain", "UTF-8", 403, "Blocked",
                    java.util.Collections.emptyMap(), new java.io.ByteArrayInputStream(new byte[0]));
            }
        });
        view.addJavascriptInterface(new Object() {
            @android.webkit.JavascriptInterface public void post(String value) {
                runOnUiThread(() -> {
                    if (chat != view || session != peer || closed || !LOCAL_CHAT.equals(view.getUrl())) return;
                    if ("ready".equals(value)) ready.countDown();
                    else if ("end".equals(value)) showPairing("Session ended. Messages cleared.");
                    else if (value != null && value.startsWith("send:") && !sending && value.length() <= DirectPeer.MAX_BYTES + 5) {
                        String message = value.substring(5);
                        if (message.trim().isEmpty() || message.getBytes(StandardCharsets.UTF_8).length > DirectPeer.MAX_BYTES) return;
                        sending = true;
                        workers.execute(() -> {
                            try {
                                peer.send(message);
                                runOnUiThread(() -> {
                                    if (session != peer || closed) return;
                                    sending = false;
                                    append(message, true);
                                });
                            } catch (Exception error) {
                                runOnUiThread(() -> { if (session == peer && !closed) showPairing("Could not deliver. Session cleared."); });
                            }
                        });
                    }
                });
            }
        }, "OrbitDirect");
        layout.addView(view, new LinearLayout.LayoutParams(-1, -1));
        view.loadUrl(LOCAL_CHAT);
    }

    private void append(String text, boolean outgoing) {
        if (chat == null) return;
        String encoded = android.util.Base64.encodeToString(text.getBytes(StandardCharsets.UTF_8), android.util.Base64.NO_WRAP);
        chat.evaluateJavascript("window.directMessage('" + encoded + "'," + outgoing + ")", null);
    }

    private void clearSession() {
        if (session != null) { session.close(); session = null; }
        sending = false;
        if (chat != null) {
            chat.removeJavascriptInterface("OrbitDirect");
            ((android.view.ViewGroup) chat.getParent()).removeView(chat);
            chat.destroy();
            chat = null;
        }
    }
    @Override public void onBackPressed() {
        if (session != null || scanning) {
            stopScanner();
            showPairing("Session ended.");
        } else super.onBackPressed();
    }

    @Override protected void onStop() {
        super.onStop();
        if (scanning || session != null) {
            stopScanner();
            showPairing("Session ended when Orbit left the foreground.");
        }
    }

    @Override protected void onDestroy() {
        closed = true;
        stopScanner();
        clearSession();
        workers.shutdownNow();
        scanner.shutdownNow();
        super.onDestroy();
    }
}
