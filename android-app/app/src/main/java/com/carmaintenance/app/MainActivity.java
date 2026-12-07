package com.carmaintenance.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.webkit.WebViewAssetLoader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;

public class MainActivity extends AppCompatActivity {
    private static final String CHANNEL_ID = "maintenance_reminders";
    private static final int REQ_NOTIF = 1001;
    private static final int REQ_STORAGE = 1002;
    private static final int REQ_FILE_CHOOSER = 1003;
    private final AtomicInteger notificationIdCounter = new AtomicInteger(100);
    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        createNotificationChannel();
        requestNotificationPermissionIfNeeded();
        requestLegacyStoragePermissionIfNeeded();

        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> callback,
                    FileChooserParams params
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), REQ_FILE_CHOOSER);
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String url = uri.toString();
                String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase() : "";

                if ("https".equals(scheme) && "appassets.androidplatform.net".equals(uri.getHost())) {
                    return false;
                }

                if ("tel".equals(scheme)
                        || "mailto".equals(scheme)
                        || "whatsapp".equals(scheme)
                        || url.startsWith("https://wa.me/")
                        || url.startsWith("https://api.whatsapp.com/")) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                        startActivity(intent);
                    } catch (Exception ignored) {
                    }
                    return true;
                }
                return false;
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });

        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html");
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "تذكيرات الصيانة الدورية",
                    NotificationManager.IMPORTANCE_DEFAULT
            );
            channel.setDescription("تنبيهات مواعيد صيانة السيارات قبل أسبوع");
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                        this,
                        new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        REQ_NOTIF
                );
            }
        }
    }

    private void requestLegacyStoragePermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                && ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(
                    this,
                    new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                    REQ_STORAGE
            );
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_CHOOSER) {
            if (filePathCallback != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    if (data.getClipData() != null) {
                        int count = data.getClipData().getItemCount();
                        results = new Uri[count];
                        for (int i = 0; i < count; i++) {
                            results[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    }
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private String readStream(InputStream stream) throws Exception {
        if (stream == null) return "";
        try (InputStream input = stream; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int read;
            while ((read = input.read(buffer)) != -1) {
                output.write(buffer, 0, read);
            }
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }

    public class AndroidBridge {
        @JavascriptInterface
        public void showReminderNotification(String title, String body) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                    && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                return;
            }
            NotificationCompat.Builder builder = new NotificationCompat.Builder(MainActivity.this, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_launcher_foreground)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                    .setAutoCancel(true);
            NotificationManagerCompat.from(MainActivity.this)
                    .notify(notificationIdCounter.incrementAndGet(), builder.build());
        }

        @JavascriptInterface
        public void shareBackupJson(String jsonContent) {
            Intent sendIntent = new Intent(Intent.ACTION_SEND);
            sendIntent.setType("application/json");
            sendIntent.putExtra(Intent.EXTRA_SUBJECT, "نسخة احتياطية - صيانة السيارات");
            sendIntent.putExtra(Intent.EXTRA_TEXT, jsonContent);
            startActivity(Intent.createChooser(sendIntent, "حفظ أو مشاركة النسخة الاحتياطية"));
        }

        @JavascriptInterface
        public String saveBackupJson(String fileName, String jsonContent) {
            try {
                byte[] bytes = jsonContent.getBytes(StandardCharsets.UTF_8);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
                    values.put(MediaStore.Downloads.MIME_TYPE, "application/json");
                    Uri uri = getContentResolver()
                            .insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) {
                        return "تعذر إنشاء الملف في مجلد التنزيلات";
                    }
                    try (OutputStream output = getContentResolver().openOutputStream(uri)) {
                        if (output == null) return "تعذر فتح الملف للحفظ";
                        output.write(bytes);
                    }
                    return "تم الحفظ في التنزيلات: " + fileName;
                }

                File dir = Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_DOWNLOADS);
                if (!dir.exists() && !dir.mkdirs()) {
                    return "تعذر إنشاء مجلد التنزيلات";
                }
                File file = new File(dir, fileName);
                try (FileOutputStream output = new FileOutputStream(file)) {
                    output.write(bytes);
                }
                return "تم الحفظ في التنزيلات: " + fileName;
            } catch (Exception e) {
                return "تعذر الحفظ: " + (e.getMessage() == null ? "خطأ غير معروف" : e.getMessage());
            }
        }

        @JavascriptInterface
        public void httpPost(String url, String headersJson, String body, String callbackId) {
            new Thread(() -> {
                String result;
                HttpURLConnection connection = null;
                try {
                    connection = (HttpURLConnection) new URL(url).openConnection();
                    connection.setRequestMethod("POST");
                    connection.setConnectTimeout(15000);
                    connection.setReadTimeout(25000);
                    connection.setDoOutput(true);

                    boolean hasContentType = false;
                    JSONObject headers = new JSONObject(
                            headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
                    for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                        String key = it.next();
                        String value = headers.optString(key, "");
                        connection.setRequestProperty(key, value);
                        if ("Content-Type".equalsIgnoreCase(key)) {
                            hasContentType = true;
                        }
                    }
                    if (!hasContentType) {
                        connection.setRequestProperty(
                                "Content-Type", "application/json; charset=utf-8");
                    }

                    byte[] payload = (body == null ? "" : body)
                            .getBytes(StandardCharsets.UTF_8);
                    connection.setFixedLengthStreamingMode(payload.length);
                    try (OutputStream output = connection.getOutputStream()) {
                        output.write(payload);
                    }

                    int status = connection.getResponseCode();
                    InputStream stream = status >= 400
                            ? connection.getErrorStream()
                            : connection.getInputStream();
                    String responseText = readStream(stream);

                    JSONObject response = new JSONObject();
                    response.put("ok", status >= 200 && status < 300);
                    response.put("status", status);
                    response.put("body", responseText);
                    result = response.toString();
                } catch (Exception e) {
                    JSONObject response = new JSONObject();
                    try {
                        response.put("ok", false);
                        response.put("status", 0);
                        response.put("body", "");
                        response.put(
                                "error",
                                e.getMessage() == null ? "تعذر الاتصال بالشبكة" : e.getMessage()
                        );
                    } catch (Exception ignored) {
                        // keep fallback
                    }
                    result = response.toString();
                } finally {
                    if (connection != null) connection.disconnect();
                }

                final String finalResult = result;
                webView.post(() -> webView.evaluateJavascript(
                        "window.__nativeHttpResult&&window.__nativeHttpResult("
                                + JSONObject.quote(callbackId) + ","
                                + JSONObject.quote(finalResult) + ")",
                        null
                ));
            }).start();
        }
    }
}
