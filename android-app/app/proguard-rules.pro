# Keep WebView JS bridge methods
-keepclassmembers class com.carmaintenance.app.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
