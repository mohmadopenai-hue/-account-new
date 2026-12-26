package com.shop.accounting;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.text.InputType;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.IOException;

/**
 * يعرض شاشات البرنامج المحفوظة داخل التطبيق على أنها صادرة من عنوان خادم المحل،
 * فتفتح دون شبكة، وتذهب طلبات /api إلى الخادم الحقيقي.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "shop";
    private static final String SERVER = "server";

    private WebView web;
    private Uri server;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String saved = preferences().getString(SERVER, null);
        if (saved == null) {
            showSetup("");
        } else {
            showWeb(saved);
        }
    }

    private SharedPreferences preferences() {
        return getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** يعيد العنوان بصيغة موحدة (دون مسار)، أو null إن كان غير صالح. */
    private static String normalize(String text) {
        Uri uri = Uri.parse(text.trim());
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()) {
            return null;
        }
        scheme = scheme.toLowerCase(java.util.Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) {
            return null;
        }
        int port = uri.getPort();
        int usual = scheme.equals("http") ? 80 : 443;
        String suffix = (port == -1 || port == usual) ? "" : ":" + port;
        return scheme + "://" + host.toLowerCase(java.util.Locale.ROOT) + suffix;
    }

    private void showSetup(String current) {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        int space = (int) (24 * getResources().getDisplayMetrics().density);
        layout.setPadding(space, space, space, space);

        TextView title = new TextView(this);
        title.setText(R.string.server_title);
        title.setTextSize(20);

        final EditText address = new EditText(this);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setHint(R.string.server_hint);
        address.setTextDirection(View.TEXT_DIRECTION_LTR);
        address.setText(current);

        Button save = new Button(this);
        save.setText(R.string.save);
        save.setOnClickListener(view -> {
            String url = normalize(address.getText().toString());
            if (url == null) {
                Toast.makeText(this, R.string.bad_address, Toast.LENGTH_LONG).show();
                return;
            }
            preferences().edit().putString(SERVER, url).apply();
            showWeb(url);
        });

        layout.addView(title);
        layout.addView(address);
        layout.addView(save);
        setContentView(layout);
    }

    private void showWeb(String url) {
        server = Uri.parse(url);
        if (web != null) {
            web.destroy();
        }
        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        web.setWebChromeClient(new WebChromeClient()); // لرسائل التأكيد confirm
        web.setWebViewClient(new ShopClient());
        web.addJavascriptInterface(new Bridge(), "AndroidShop");
        setContentView(web);
        web.loadUrl(url + "/");
    }

    private boolean sameServer(Uri uri) {
        return server.getScheme().equalsIgnoreCase(uri.getScheme())
                && server.getEncodedAuthority().equalsIgnoreCase(uri.getEncodedAuthority());
    }

    private WebResourceResponse asset(String name, String type) {
        try {
            return new WebResourceResponse(type, "utf-8", getAssets().open(name));
        } catch (IOException missing) {
            throw new IllegalStateException("ملف ناقص داخل التطبيق: " + name, missing);
        }
    }

    private class ShopClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!"GET".equals(request.getMethod()) || !sameServer(uri) || uri.getPath() == null) {
                return null;
            }
            switch (uri.getPath()) {
                case "/":
                    return asset("index.html", "text/html");
                case "/static/app.js":
                    return asset("app.js", "text/javascript");
                case "/static/style.css":
                    return asset("style.css", "text/css");
                default:
                    return null;
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            // لا يُفتح أي موقع آخر داخل التطبيق، لأنه سيصل إلى واجهة AndroidShop
            return !sameServer(request.getUrl());
        }
    }

    private class Bridge {
        @JavascriptInterface
        public void print() {
            runOnUiThread(() -> {
                PrintManager manager = (PrintManager) getSystemService(Context.PRINT_SERVICE);
                String job = getString(R.string.app_name);
                manager.print(job, web.createPrintDocumentAdapter(job), new PrintAttributes.Builder().build());
            });
        }

        @JavascriptInterface
        public void settings() {
            runOnUiThread(() -> web.evaluateJavascript("localStorage.getItem('shop.queue') || '[]'", result -> {
                // النتيجة نص JSON، والطابور الفارغ يصل بالشكل "[]" مع علامتي التنصيص
                if (!"\"[]\"".equals(result)) {
                    Toast.makeText(MainActivity.this, R.string.pending_sales, Toast.LENGTH_LONG).show();
                    return;
                }
                showSetup(server.toString());
            }));
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.isShown() && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }
}
