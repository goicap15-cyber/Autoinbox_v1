package vn.easychat.mobile;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public class MainActivity extends Activity {

    private static final String PREFS = "ec_prefs";
    private static final String KEY_URL = "server_url";
    private static final int REQ_FILE = 1001;

    private FrameLayout root;
    private WebView webView;
    private ViewGroup setupView;
    private LinearLayout errorView;
    private String serverUrl;
    private String lastUrl;
    private android.webkit.ValueCallback<Uri[]> fileCallback;
    private WebChromeClient.FileChooserParams pendingFileChooser;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        root = new FrameLayout(this);
        setContentView(root);

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        serverUrl = prefs.getString(KEY_URL, null);

        // Xin quyền thông báo trên Android 13+ (API 33+)
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 1002);
            }
        }
        if (serverUrl != null) {
            buildWebView();
            showWebView();
            webView.loadUrl(serverUrl);
        } else {
            showSetup();
        }
    }

    private void showSetup() {
        if (setupView == null) {
            setupView = buildSetupView();
        }
        root.removeAllViews();
        root.addView(setupView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void showWebView() {
        root.removeAllViews();
        root.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private ViewGroup buildSetupView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackgroundColor(Color.WHITE);
        int pad = dp(24);
        box.setPadding(pad, pad, pad, pad);
        box.setGravity(Gravity.CENTER_VERTICAL);

        TextView brand = new TextView(this);
        brand.setText(brandText());
        brand.setTextSize(30);
        brand.setTextColor(Color.parseColor("#0F172A"));
        brand.setPadding(dp(4), 0, 0, dp(4));
        box.addView(brand);

        TextView sub = new TextView(this);
        sub.setText("Địa chỉ máy CRM (máy PC đang chạy server)");
        sub.setTextSize(14);
        sub.setTextColor(Color.parseColor("#64748B"));
        sub.setPadding(dp(4), 0, 0, dp(24));
        box.addView(sub);

        final EditText input = new EditText(this);
        input.setHint("https://m.easychat.vn/m");
        input.setTextSize(15);
        input.setSingleLine(true);
        input.setText("https://m.easychat.vn/m");
        box.addView(input);

        TextView hint = new TextView(this);
        hint.setText("Dùng mạng nào cũng được (4G/Wi-Fi quán/nhà) — miễn máy PC văn phòng đang bật và chạy EasyChat.");
        hint.setTextSize(12);
        hint.setTextColor(Color.parseColor("#94A3B8"));
        hint.setPadding(dp(4), dp(12), 0, dp(16));
        box.addView(hint);

        Button go = new Button(this);
        go.setText("Kết nối");
        go.setTextColor(Color.WHITE);
        go.setBackgroundColor(Color.parseColor("#0284C7"));
        go.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String raw = input.getText().toString().trim();
                if (raw.isEmpty()) {
                    input.setError("Nhập địa chỉ server trước");
                    return;
                }
                if (!raw.startsWith("http://") && !raw.startsWith("https://")) {
                    raw = "http://" + raw;
                }
                serverUrl = raw;
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, raw).apply();
                buildWebView();
                showWebView();
                webView.loadUrl(serverUrl);
            }
        });
        box.addView(go);

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.addView(box);
        return scroll;
    }

    private CharSequence brandText() {
        android.text.SpannableStringBuilder sb = new android.text.SpannableStringBuilder("EasyChat");
        sb.setSpan(new android.text.style.ForegroundColorSpan(Color.parseColor("#0284C7")), 4, 8, 0);
        return sb;
    }

    private void showError() {
        if (errorView == null) {
            errorView = new LinearLayout(this);
            errorView.setOrientation(LinearLayout.VERTICAL);
            errorView.setBackgroundColor(Color.WHITE);
            errorView.setGravity(Gravity.CENTER);
            int pad = dp(24);
            errorView.setPadding(pad, pad, pad, pad);

            TextView title = new TextView(this);
            title.setText("Không kết nối được máy CRM");
            title.setTextSize(17);
            title.setTextColor(Color.parseColor("#0F172A"));
            title.setGravity(Gravity.CENTER);
            errorView.addView(title);

            TextView desc = new TextView(this);
            desc.setText("Kiểm tra: máy PC đang bật và EasyChat trên máy PC đang chạy,\nmạng Internet điện thoại có kết nối, địa chỉ server đúng.");
            desc.setTextSize(13);
            desc.setTextColor(Color.parseColor("#64748B"));
            desc.setGravity(Gravity.CENTER);
            desc.setPadding(0, dp(12), 0, dp(20));
            errorView.addView(desc);

            Button retry = new Button(this);
            retry.setText("Thử lại");
            retry.setTextColor(Color.WHITE);
            retry.setBackgroundColor(Color.parseColor("#0284C7"));
            retry.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    showWebView();
                    if (lastUrl != null) webView.loadUrl(lastUrl);
                    else if (serverUrl != null) webView.loadUrl(serverUrl);
                }
            });
            errorView.addView(retry);

            Button change = new Button(this);
            change.setText("Đổi địa chỉ server");
            change.setTextColor(Color.parseColor("#0284C7"));
            change.setBackgroundColor(Color.TRANSPARENT);
            change.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    webView.stopLoading();
                    showSetup();
                }
            });
            errorView.addView(change);
        }
        webView.stopLoading();
        root.removeAllViews();
        root.addView(errorView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void buildWebView() {
        if (webView != null) return;
        webView = new WebView(this);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.getSettings().setSupportZoom(false);
        android.webkit.CookieManager.getInstance().setAcceptCookie(true);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme();
                if (scheme.equals("http") || scheme.equals("https")) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                lastUrl = url;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) {
                    showError();
                }
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, android.webkit.ValueCallback<Uri[]> callback, FileChooserParams params) {
                fileCallback = callback;
                pendingFileChooser = params;
                try {
                    Intent intent = params.createIntent();
                    startActivityForResult(intent, REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    pendingFileChooser = null;
                    callback.onReceiveValue(null);
                    return true;
                }
                return true;
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            android.webkit.ValueCallback<Uri[]> callback = fileCallback;
            fileCallback = null;
            pendingFileChooser = null;
            if (callback != null) {
                callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            root.removeAllViews();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
