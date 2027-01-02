package com.orbit.messages;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceError;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.net.URI;
import java.util.Arrays;

public final class OrbitActivity extends Activity {
    private static final int PICK_FILE = 21;
    private static final int RECORD_AUDIO = 22;
    private WebView web;
    private URI origin;
    private ValueCallback<Uri[]> picker;
    private PermissionRequest microphone;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        showSetup();
        if (saved == null && isDirectLink(getIntent().getDataString())) {
            startActivity(new Intent(this, DirectActivity.class));
            finish();
        }
    }

    private static boolean isDirectLink(String value) {
        return "orbit-direct://pair".equals(value) || "orbit-direct://pair/".equals(value);
    }

    private static URI httpsOrigin(String value) {
        URI candidate = URI.create(value.trim());
        if (!"https".equalsIgnoreCase(candidate.getScheme()) || candidate.getHost() == null ||
            candidate.getUserInfo() != null || candidate.getQuery() != null || candidate.getFragment() != null ||
            !(candidate.getPath().isEmpty() || "/".equals(candidate.getPath()))) {
            throw new IllegalArgumentException("Enter an HTTPS relay address without a path.");
        }
        return candidate.resolve("/");
    }

    private boolean sameOrigin(String value) {
        try {
            URI candidate = URI.create(value);
            int port = candidate.getPort() == -1 ? 443 : candidate.getPort();
            int expected = origin.getPort() == -1 ? 443 : origin.getPort();
            return "https".equalsIgnoreCase(candidate.getScheme()) &&
                origin.getHost().equalsIgnoreCase(candidate.getHost()) && candidate.getUserInfo() == null && port == expected;
        } catch (IllegalArgumentException ignored) {
            return false;
        }
    }

    private android.graphics.drawable.GradientDrawable launcherSurface(int fill, int border) {
        android.graphics.drawable.GradientDrawable shape = new android.graphics.drawable.GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(20 * getResources().getDisplayMetrics().density);
        shape.setStroke(Math.max(1, Math.round(getResources().getDisplayMetrics().density)), border);
        return shape;
    }

    private void showSetup() {
        LinearLayout setup = layout();
        int spacing = (int) (18 * getResources().getDisplayMetrics().density);
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        setup.addView(scroll);
        LinearLayout inputs = new LinearLayout(this);
        inputs.setOrientation(LinearLayout.VERTICAL);
        inputs.setPadding(spacing, spacing, spacing, spacing);
        setup.setBackgroundColor(0xfffbf9f5);
        inputs.setGravity(android.view.Gravity.CENTER_HORIZONTAL);
        inputs.setPadding(spacing, spacing * 3, spacing, spacing);
        scroll.addView(inputs);
        inputs.addView(NativeBrand.create(this));
        TextView intro = new TextView(this);
        intro.setText("Pick up a chat or start something new.");
        intro.setTextColor(0xff4d453f);
        intro.setTextSize(16);
        intro.setPadding(0, spacing, 0, spacing);
        inputs.addView(intro);
        Button direct = new Button(this);
        direct.setText("Direct chat");
        Button newChat = new Button(this);
        newChat.setText("New chat");
        inputs.addView(newChat);
        inputs.addView(direct);
        direct.setVisibility(android.view.View.GONE);
        newChat.setOnClickListener(view -> direct.setVisibility(direct.getVisibility() == android.view.View.VISIBLE
            ? android.view.View.GONE : android.view.View.VISIBLE));
        direct.setOnClickListener(view -> startActivity(new Intent(this, DirectActivity.class)));
        Button advanced = new Button(this);
        advanced.setText("Advanced");
        inputs.addView(advanced);
        LinearLayout settings = new LinearLayout(this);
        settings.setOrientation(LinearLayout.VERTICAL);
        settings.setVisibility(android.view.View.GONE);
        inputs.addView(settings);
        advanced.setOnClickListener(view -> {
            boolean expand = settings.getVisibility() != android.view.View.VISIBLE;
            settings.setVisibility(expand ? android.view.View.VISIBLE : android.view.View.GONE);
            advanced.setText(expand ? "Hide advanced settings" : "Advanced");
        });
        Button vault = new Button(this);
        vault.setText("Open my vault");
        inputs.addView(vault, 1);
        vault.setOnClickListener(view -> {
            try {
                URI target = httpsOrigin(getPreferences(MODE_PRIVATE).getString("relay", ""));
                Intent browser = new Intent(Intent.ACTION_VIEW, Uri.parse(target.toString()));
                Bundle customTab = new Bundle();
                customTab.putBinder("android.support.customtabs.extra.SESSION", null);
                browser.putExtras(customTab);
                startActivity(browser);
            } catch (IllegalArgumentException | ActivityNotFoundException error) {
                settings.setVisibility(android.view.View.VISIBLE);
                advanced.setText("Hide advanced settings");
                feedbackForSetup(settings);
            }
        });
        TextView label = new TextView(this);
        label.setText("HTTPS relay address");
        settings.addView(label);
        EditText address = new EditText(this);
        address.setId(android.view.View.generateViewId());
        address.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        address.setSingleLine(true);
        address.setText(getPreferences(MODE_PRIVATE).getString("relay", ""));
        label.setLabelFor(address.getId());
        address.setContentDescription("HTTPS relay address");
        settings.addView(address);
        Button connect = new Button(this);
        connect.setText("Open existing in-app vault");
        settings.addView(connect);
        TextView feedback = new TextView(this);
        feedback.setAccessibilityLiveRegion(android.view.View.ACCESSIBILITY_LIVE_REGION_POLITE);
        settings.addView(feedback);
        Button save = new Button(this);
        save.setText("Save address");
        settings.addView(save);
        save.setOnClickListener(view -> {
            try {
                URI target = httpsOrigin(address.getText().toString());
                getPreferences(MODE_PRIVATE).edit().putString("relay", target.toString()).apply();
                feedback.setText("Address saved. Choose Open my vault.");
            } catch (IllegalArgumentException error) {
                feedback.setText("Enter a valid HTTPS relay address.");
            }
        });
        for (Button button : new Button[] {vault, newChat, direct, advanced, save, connect}) {
            boolean primary = button == vault;
            button.setAllCaps(false);
            button.setTextColor(primary ? 0xffffffff : 0xff332a21);
            button.setMinHeight(Math.round(48 * getResources().getDisplayMetrics().density));
            int fill = primary ? 0xff332a21 : 0xffffffff;
            button.setBackground(new android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf(primary ? 0x40ffffff : 0x22332a21),
                launcherSurface(fill, primary ? fill : 0xffd0c5bc), null));
            boolean inSettings = button == save || button == connect;
            LinearLayout.LayoutParams buttonSize = new LinearLayout.LayoutParams(inSettings ? -1 : spacing * 16, -2);
            buttonSize.topMargin = spacing / 2;
            button.setLayoutParams(buttonSize);
        }
        label.setTextColor(0xff332a21);
        address.setTextColor(0xff332a21);
        feedback.setTextColor(0xff4d453f);
        connect.setOnClickListener(view -> {
            try {
                origin = httpsOrigin(address.getText().toString());
                getPreferences(MODE_PRIVATE).edit().putString("relay", origin.toString()).apply();
                showOrbit();
            } catch (IllegalArgumentException error) {
                feedback.setText("Enter a valid HTTPS relay address.");
            }
        });
    }

    private void feedbackForSetup(LinearLayout settings) {
        android.widget.Toast.makeText(this, "Set your trusted HTTPS address in Advanced to open a browser vault.", android.widget.Toast.LENGTH_LONG).show();
        settings.requestFocus();
    }

    private LinearLayout layout() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setOnApplyWindowInsetsListener((view, insets) -> {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            }
            return insets;
        });
        setContentView(layout);
        return layout;
    }

    private void showOrbit() {
        LinearLayout container = layout();
        TextView status = new TextView(this);
        status.setText("Connecting to the relay…");
        status.setPadding(16, 16, 16, 16);
        status.setAccessibilityLiveRegion(android.view.View.ACCESSIBILITY_LIVE_REGION_POLITE);
        container.addView(status);
        web = new WebView(this);
        container.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new WebViewClient() {
            private boolean failed;

            @Override public void onPageFinished(WebView view, String url) {
                if (!failed) status.setVisibility(android.view.View.GONE);
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request.isForMainFrame() && request.hasGesture() && isDirectLink(request.getUrl().toString())) {
                    startActivity(new Intent(OrbitActivity.this, DirectActivity.class));
                    return true;
                }
                return request.isForMainFrame() && !sameOrigin(request.getUrl().toString());
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && !failed) {
                    failed = true;
                    status.setVisibility(android.view.View.VISIBLE);
                    status.setText("Could not reach the relay. Press Back to check the address.");
                }
            }

            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                if (error.getUrl() != null && sameOrigin(error.getUrl())) {
                    failed = true;
                    status.setVisibility(android.view.View.VISIBLE);
                    status.setText("The relay's HTTPS certificate is invalid or untrusted. Press Back to return.");
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams options) {
                if (picker != null) picker.onReceiveValue(null);
                picker = callback;
                try {
                    startActivityForResult(options.createIntent(), PICK_FILE);
                } catch (ActivityNotFoundException error) {
                    picker.onReceiveValue(null);
                    picker = null;
                }
                return true;
            }

            @Override public void onPermissionRequest(PermissionRequest request) {
                if (microphone != null || !sameOrigin(request.getOrigin().toString()) ||
                    !Arrays.equals(request.getResources(), new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE })) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(request.getResources());
                } else {
                    microphone = request;
                    requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, RECORD_AUDIO);
                }
            }

            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                if (microphone == request) microphone = null;
            }
        });
        web.loadUrl(origin.toString());
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != RECORD_AUDIO || microphone == null) return;
        PermissionRequest request = microphone;
        microphone = null;
        if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED) request.grant(request.getResources());
        else request.deny();
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code == PICK_FILE && picker != null) {
            picker.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            picker = null;
        }
    }

    @Override public void onBackPressed() {
        if (web == null) {
            super.onBackPressed();
        } else {
            destroyWeb();
            showSetup();
        }
    }

    private void destroyWeb() {
        if (picker != null) { picker.onReceiveValue(null); picker = null; }
        if (microphone != null) { microphone.deny(); microphone = null; }
        if (web != null) {
            ((android.view.ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
    }

    @Override protected void onDestroy() {
        destroyWeb();
        super.onDestroy();
    }
}
