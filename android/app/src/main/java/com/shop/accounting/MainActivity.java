package com.shop.accounting;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.hardware.biometrics.BiometricPrompt;
import android.hardware.fingerprint.FingerprintManager;
import android.os.Build;
import android.os.CancellationSignal;
import android.provider.ContactsContract;
import android.webkit.ValueCallback;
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

import com.chaquo.python.PyObject;
import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;
import org.json.JSONObject;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * وضعان: البرنامج كامل داخل الهاتف (الافتراضي)، أو الربط بخادم المحل.
 * في وضع الخادم تُعرض الشاشات المحفوظة داخل التطبيق فتفتح دون شبكة، وتذهب طلبات /api إلى الخادم.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "shop";
    private static final String SERVER = "server";
    private static final int PORT = 8756;
    private static final String LOCAL = "http://127.0.0.1:" + PORT;
    private static final int SAVE_BACKUP = 1;
    private static final int OPEN_BACKUP = 2;
    private static final int PICK_CONTACT = 3;
    private static final int PICK_IMAGE = 4;
    private static final int SAVE_FILE = 5;
    private static final int ASK_BLUETOOTH = 6;
    // قناة الطابعات الحرارية (Serial Port Profile)
    private static final java.util.UUID PRINTER = java.util.UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private byte[] pendingFile;
    private ValueCallback<Uri[]> imageCallback;

    private WebView web;
    private Uri server;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String saved = preferences().getString(SERVER, null);
        if (saved == null) {
            showLocal();
        } else {
            showWeb(saved);
        }
    }

    /** يشغّل بايثون والخادم المحلي في الخلفية، ثم يعرض الشاشات. */
    private void showLocal() {
        TextView wait = new TextView(this);
        wait.setText(R.string.starting);
        wait.setTextSize(20);
        wait.setGravity(android.view.Gravity.CENTER);
        android.widget.ImageView logo = new android.widget.ImageView(this);
        logo.setImageResource(R.drawable.logo);
        logo.setAdjustViewBounds(true);
        logo.setContentDescription(getString(R.string.app_name));
        android.widget.LinearLayout opening = new android.widget.LinearLayout(this);
        opening.setOrientation(android.widget.LinearLayout.VERTICAL);
        opening.setGravity(android.view.Gravity.CENTER);
        opening.setBackgroundColor(android.graphics.Color.WHITE);
        opening.addView(logo, new android.widget.LinearLayout.LayoutParams(
                android.view.ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        opening.addView(wait);
        opening.setPadding(48, 48, 48, 96);
        setContentView(opening);
        new Thread(() -> {
            try {
                device().callAttr("start", new File(getFilesDir(), "shop.db").getAbsolutePath(), PORT);
                runOnUiThread(() -> showWeb(LOCAL));
            } catch (RuntimeException failed) {
                runOnUiThread(() -> wait.setText(failed.getMessage()));
            }
        }).start();
    }

    private PyObject device() {
        synchronized (MainActivity.class) {
            if (!Python.isStarted()) {
                Python.start(new AndroidPlatform(getApplicationContext()));
            }
        }
        return Python.getInstance().getModule("app.device");
    }

    // لكل خادم رمزه، فلا يُرسل رمز خادم إلى آخر
    private String fingerprintKey() {
        return "fingerprint " + server;
    }

    private boolean isLocalMode() {
        return server != null && LOCAL.equals(server.toString());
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
        address.setText(LOCAL.equals(current) ? "" : current);

        Button save = new Button(this);
        save.setText(R.string.save);
        save.setOnClickListener(view -> {
            if (address.getText().toString().trim().isEmpty()) {
                preferences().edit().remove(SERVER).apply();
                showLocal();
                return;
            }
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
        web.setWebChromeClient(new WebChromeClient() { // رسائل التأكيد واختيار صورة الشعار
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                String[] accept = params.getAcceptTypes();
                String type = accept.length > 0 && accept[0].startsWith("image/") ? "image/*" : "*/*";
                if (imageCallback != null) {
                    imageCallback.onReceiveValue(null);
                }
                imageCallback = callback;
                startActivityForResult(new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType(type),
                        PICK_IMAGE);
                return true;
            }
        });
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
            if (isLocalMode() || !"GET".equals(request.getMethod()) || !sameServer(uri) || uri.getPath() == null) {
                return null;
            }
            switch (uri.getPath()) {
                case "/":
                    return asset("index.html", "text/html");
                case "/static/app.js":
                    return asset("app.js", "text/javascript");
                case "/static/export.js":
                    return asset("export.js", "text/javascript");
                case "/static/logo.jpg":
                    return asset("logo.jpg", "image/jpeg");
                case "/static/style.css":
                    return asset("style.css", "text/css");
                default:
                    String path = uri.getPath();
                    if (path.startsWith("/static/vendor/") && !path.contains("..")) {
                        return asset(path.substring("/static/".length()), path.endsWith(".js") ? "text/javascript" : "font/woff2");
                    }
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
        /** هل في الهاتف حساس بصمة وبصمة مسجلة؟ (أندرويد 9 فما فوق) */
        @JavascriptInterface
        @SuppressWarnings("deprecation")
        public boolean canFingerprint() {
            if (Build.VERSION.SDK_INT < 28) {
                return false;
            }
            FingerprintManager reader = (FingerprintManager) getSystemService(Context.FINGERPRINT_SERVICE);
            return reader != null && reader.isHardwareDetected() && reader.hasEnrolledFingerprints();
        }

        @JavascriptInterface
        public boolean hasFingerprint() {
            return canFingerprint() && preferences().getString(fingerprintKey(), null) != null;
        }

        @JavascriptInterface
        public void saveFingerprint(String token) {
            preferences().edit().putString(fingerprintKey(), token).apply();
        }

        @JavascriptInterface
        public void forgetFingerprint() {
            preferences().edit().remove(fingerprintKey()).apply();
        }

        /** لا يُسلَّم الرمز المحفوظ للشاشة إلا بعد نجاح البصمة. */
        @JavascriptInterface
        public void fingerprintLogin() {
            runOnUiThread(() -> {
                String token = preferences().getString(fingerprintKey(), null);
                if (Build.VERSION.SDK_INT < 28 || token == null) {
                    return;
                }
                new BiometricPrompt.Builder(MainActivity.this)
                        .setTitle(getString(R.string.fingerprint_title))
                        .setNegativeButton(getString(R.string.use_pin), getMainExecutor(), (dialog, which) -> { })
                        .build()
                        .authenticate(new CancellationSignal(), getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                            @Override
                            public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                                web.evaluateJavascript("window.onFingerprint && window.onFingerprint(" + JSONObject.quote(token) + ")", null);
                            }
                        });
            });
        }

        @JavascriptInterface
        public void scan() {
            runOnUiThread(() -> new IntentIntegrator(MainActivity.this)
                    .setPrompt(getString(R.string.scan_prompt))
                    .setBeepEnabled(true)
                    .initiateScan());
        }

        /** يفتح واتساب أو الرسائل بنص الفاتورة؛ المستخدم هو من يضغط إرسال. */
        @JavascriptInterface
        public void share(String channel, String phone, String text) {
            runOnUiThread(() -> {
                Intent intent = "sms".equals(channel)
                        ? new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(phone))).putExtra("sms_body", text)
                        : new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + Uri.encode(phone) + "?text=" + Uri.encode(text)));
                try {
                    startActivity(intent);
                } catch (android.content.ActivityNotFoundException missing) {
                    toast(getString(R.string.no_app));
                }
            });
        }

        /** يختار المستخدم جهة اتصال واحدة، فلا يحتاج التطبيق إذن قراءة جهات الاتصال. */
        @JavascriptInterface
        public void pickContact() {
            runOnUiThread(() -> {
                try {
                    startActivityForResult(new Intent(Intent.ACTION_PICK,
                            ContactsContract.CommonDataKinds.Phone.CONTENT_URI), PICK_CONTACT);
                } catch (android.content.ActivityNotFoundException missing) {
                    toast(getString(R.string.no_app));
                }
            });
        }

        @JavascriptInterface
        public boolean isLocal() {
            return isLocalMode();
        }

        @JavascriptInterface
        public void backup() {
            runOnUiThread(() -> {
                String day = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("application/octet-stream")
                        .putExtra(Intent.EXTRA_TITLE, "shop-backup-" + day + ".db");
                startActivityForResult(intent, SAVE_BACKUP);
            });
        }

        @JavascriptInterface
        public void restore() {
            runOnUiThread(() -> new AlertDialog.Builder(MainActivity.this)
                    .setMessage(R.string.restore_warning)
                    .setPositiveButton(R.string.choose_file, (dialog, which) -> startActivityForResult(
                            new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"),
                            OPEN_BACKUP))
                    .setNegativeButton(R.string.cancel, null)
                    .show());
        }

        @JavascriptInterface
        public void print() {
            runOnUiThread(() -> {
                PrintManager manager = (PrintManager) getSystemService(Context.PRINT_SERVICE);
                String job = getString(R.string.app_name);
                manager.print(job, web.createPrintDocumentAdapter(job),
                        new PrintAttributes.Builder().setMediaSize(PrintAttributes.MediaSize.ISO_A4).build());
            });
        }

        /** يحفظ ملفاً (مثل قالب إكسل) حيث يختار المستخدم. */
        @JavascriptInterface
        public void saveFile(String data, String name, String mime) {
            runOnUiThread(() -> {
                pendingFile = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
                startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(mime).putExtra(Intent.EXTRA_TITLE, name), SAVE_FILE);
            });
        }

        /** يرسل صورة أو PDF؛ مع رقم الهاتف يفتح واتساب على محادثته، والمستخدم هو من يضغط إرسال. */
        @JavascriptInterface
        public void shareFile(String data, String name, String mime, String phone) {
            runOnUiThread(() -> {
                try {
                    File folder = new File(getCacheDir(), "share");
                    folder.mkdirs();
                    File target = new File(folder, new File(name).getName());
                    try (OutputStream out = new java.io.FileOutputStream(target)) {
                        out.write(android.util.Base64.decode(data, android.util.Base64.DEFAULT));
                    }
                    Uri uri = androidx.core.content.FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".files", target);
                    send(uri, mime, phone);
                } catch (IOException | RuntimeException failed) {
                    toast(getString(R.string.file_failed));
                }
            });
        }

        /** الأجهزة المقترنة بالبلوتوث: {"devices":[...]} أو {"error":"..."} */
        @JavascriptInterface
        @SuppressWarnings("MissingPermission")
        public String btDevices() {
            try {
                if (Build.VERSION.SDK_INT >= 31 && checkSelfPermission("android.permission.BLUETOOTH_CONNECT")
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    runOnUiThread(() -> requestPermissions(new String[]{"android.permission.BLUETOOTH_CONNECT"}, ASK_BLUETOOTH));
                    return new JSONObject().put("error", getString(R.string.allow_bluetooth)).toString();
                }
                android.bluetooth.BluetoothAdapter adapter = android.bluetooth.BluetoothAdapter.getDefaultAdapter();
                if (adapter == null || !adapter.isEnabled()) {
                    return new JSONObject().put("error", getString(R.string.bluetooth_off)).toString();
                }
                org.json.JSONArray found = new org.json.JSONArray();
                for (android.bluetooth.BluetoothDevice device : adapter.getBondedDevices()) {
                    found.put(new JSONObject().put("name", String.valueOf(device.getName())).put("address", device.getAddress()));
                }
                return new JSONObject().put("devices", found).toString();
            } catch (org.json.JSONException | SecurityException failed) {
                return "{\"error\":\"Bluetooth\"}";
            }
        }

        @JavascriptInterface
        @SuppressWarnings("MissingPermission")
        public void btPrint(String address, String data) {
            new Thread(() -> {
                String error = "";
                try (android.bluetooth.BluetoothSocket socket = android.bluetooth.BluetoothAdapter.getDefaultAdapter()
                        .getRemoteDevice(address).createRfcommSocketToServiceRecord(PRINTER)) {
                    socket.connect();
                    OutputStream out = socket.getOutputStream();
                    byte[] bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
                    // على دفعات صغيرة حتى لا تمتلئ ذاكرة الطابعة
                    for (int at = 0; at < bytes.length; at += 512) {
                        out.write(bytes, at, Math.min(512, bytes.length - at));
                        out.flush();
                        Thread.sleep(20);
                    }
                    Thread.sleep(800);
                } catch (IOException | RuntimeException failed) {
                    error = getString(R.string.printer_failed);
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                }
                String result = JSONObject.quote(error);
                runOnUiThread(() -> web.evaluateJavascript("window.onPrinted && window.onPrinted(" + result + ")", null));
            }).start();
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
    protected void onActivityResult(int request, int result, Intent data) {
        IntentResult scanned = IntentIntegrator.parseActivityResult(request, result, data);
        if (scanned != null) {
            if (scanned.getContents() != null) {
                web.evaluateJavascript("window.onScan && window.onScan(" + JSONObject.quote(scanned.getContents()) + ")", null);
            }
            return;
        }
        super.onActivityResult(request, result, data);
        if (request == PICK_IMAGE) {
            if (imageCallback != null) {
                imageCallback.onReceiveValue(result == RESULT_OK && data != null && data.getData() != null
                        ? new Uri[]{data.getData()} : null);
                imageCallback = null;
            }
            return;
        }
        if (request == SAVE_FILE) {
            if (result == RESULT_OK && data != null && data.getData() != null && pendingFile != null) {
                try (OutputStream out = getContentResolver().openOutputStream(data.getData(), "w")) {
                    out.write(pendingFile);
                    toast(getString(R.string.file_saved));
                } catch (IOException | RuntimeException failed) {
                    toast(getString(R.string.file_failed));
                }
            }
            pendingFile = null;
            return;
        }
        if (request == PICK_CONTACT) {
            if (result == RESULT_OK && data != null && data.getData() != null) {
                sendContact(data.getData());
            }
            return;
        }
        if (result != RESULT_OK || data == null || data.getData() == null) {
            return;
        }
        Uri chosen = data.getData();
        File temp = new File(getCacheDir(), "backup.db");
        try {
            temp.delete();
            if (request == SAVE_BACKUP) {
                device().callAttr("backup", temp.getAbsolutePath());
                try (InputStream in = new FileInputStream(temp);
                     OutputStream out = getContentResolver().openOutputStream(chosen, "w")) {
                    copy(in, out);
                }
                toast(getString(R.string.backup_saved));
            } else if (request == OPEN_BACKUP) {
                try (InputStream in = getContentResolver().openInputStream(chosen);
                     OutputStream out = new java.io.FileOutputStream(temp)) {
                    copy(in, out);
                }
                String error = device().callAttr("restore", temp.getAbsolutePath()).toString();
                if (!error.isEmpty()) {
                    toast(error);
                    return;
                }
                toast(getString(R.string.restored));
                preferences().edit().remove(fingerprintKey()).apply();
                web.evaluateJavascript("localStorage.clear(); sessionStorage.clear(); location.replace('/')", null);
            }
        } catch (IOException | RuntimeException failed) {
            toast(getString(R.string.file_failed));
        } finally {
            temp.delete();
        }
    }

    private void send(Uri uri, String mime, String phone) {
        Intent intent = new Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        intent.setClipData(android.content.ClipData.newRawUri("", uri));
        if (!phone.isEmpty()) {
            for (String whatsapp : new String[]{"com.whatsapp", "com.whatsapp.w4b"}) {
                try {
                    startActivity(new Intent(intent).setPackage(whatsapp).putExtra("jid", phone + "@s.whatsapp.net"));
                    return;
                } catch (android.content.ActivityNotFoundException missing) {
                    // نجرب التطبيق التالي ثم قائمة المشاركة
                }
            }
        }
        startActivity(Intent.createChooser(intent, null));
    }

    private void sendContact(Uri contact) {
        String[] columns = {ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER};
        try (Cursor cursor = getContentResolver().query(contact, columns, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                web.evaluateJavascript("window.onContact && window.onContact(" + JSONObject.quote(String.valueOf(cursor.getString(0)))
                        + "," + JSONObject.quote(String.valueOf(cursor.getString(1))) + ")", null);
            }
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        if (in == null || out == null) {
            throw new IOException("تعذر فتح الملف");
        }
        byte[] buffer = new byte[65536];
        for (int n = in.read(buffer); n > 0; n = in.read(buffer)) {
            out.write(buffer, 0, n);
        }
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show();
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
