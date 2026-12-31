package com.huaxueyi.rolephone;

import android.Manifest;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.DownloadManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.graphics.Typeface;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * 一个壳：
 * 1. 把 assets/nodejs-project 解到 filesDir（assets 不是真文件，node 读不了）
 * 2. 起一个后台线程跑 node，入口是文件目录里的 main.js
 * 3. 轮询 /api/health，确认本地服务真的能应答后才建 WebView 加载 127.0.0.1:8787
 *
 * 以前是 WebView 先加载、加载失败就每 500ms 重试，同时用「页面正文为空」判断失败。
 * 结果 node 还在启动时 WebView 先显示了「连接被拒绝」的错误页，正文为空又被当成失败，
 * 于是正常启动也弹出「页面没有正常显示」；而那个错误页的 onPageFinished 还可能
 * 把「页面就绪」标记清掉，搞得下次启动直接进诊断页、起不来。
 *
 * 现在的原则：
 * - 启动阶段是一个进程级状态机，解包 / 起 node / 等健康检查各只做一次；
 * - 服务没就绪以前不建 WebView，自然也不会加载出错页；
 * - 正常启动绝不弹错误；真失败（node 退出、解包失败、页面确实打不开）才出原生诊断；
 * - 诊断页不依赖 WebView，能看日志、复制、重新加载或换新进程重启。
 */
public class MainActivity extends Activity {

    private static final String TAG = "rolephone";
    private static final String PORT = "8787";
    private static final String SERVER_ORIGIN = "http://127.0.0.1:" + PORT;
    private static final String HOME_URL = SERVER_ORIGIN + "/";
    private static final String HEALTH_URL = SERVER_ORIGIN + "/api/health";
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int PHOTO_PERMISSION_REQUEST = 1002;
    private static final String PREFS = "rolephone";

    // 启动是整个进程一份：Activity 重建、重复点图标、从通知栏再进，
    // 都不能再起第二个 node（node::Start 在一个进程里只能进一次）。
    private static final int START_IDLE = 0;
    private static final int START_PREPARING = 1;  // 解包 / 准备运行文件
    private static final int START_LAUNCHING = 2;  // node 已开始跑，等 /api/health
    private static final int START_READY = 3;      // 本地服务确认可用
    private static final int START_FAILED = 4;     // 解包失败 / node 退出了

    /** 「启动有点慢」的提示阈值。只是提示，不终止等待；服务后来就绪会自动进页面。 */
    private static final long SLOW_START_MS = 60_000L;
    private static final long HEALTH_POLL_MS = 350L;
    /** 页面重试预算只在服务就绪后页面还打不开时才用 */
    private static final int PAGE_RETRY_MAX = 20;
    private static final int PAGE_RETRY_DELAY_MS = 500;
    private static final int BLANK_RELOAD_MAX = 2;
    /** 页面加载既没成功也没报错（WebView 卡住）时的兜底超时 */
    private static final long PAGE_STALL_MS = 30_000L;

    private static final Object STARTUP_LOCK = new Object();
    private static volatile int startupState = START_IDLE;
    private static volatile String startupFailure = "";
    private static volatile long startupBeginElapsed = 0;
    private static volatile boolean healthProbeRunning = false;

    private static boolean nativeLoaded = false;
    private static String nativeError = "";

    /** 原生库加载失败的话进程会当场没了，所以接住并记下来，下次启动能看见 */
    private static synchronized void loadNative(Context context) {
        if (nativeLoaded || !nativeError.isEmpty()) {
            return;
        }
        try {
            System.loadLibrary("native-lib");
            System.loadLibrary("node");
            nativeLoaded = true;
            BootLog.append(context, "[shell] 原生库加载成功");
        } catch (Throwable t) {
            nativeError = Log.getStackTraceString(t);
            BootLog.append(context, "[shell] 原生库加载失败");
        }
    }

    private FrameLayout rootLayout;
    private TextView splashView;
    private WebView webView;
    private View diagnosticView;
    private String diagnosticKey = "";

    private final Handler uiHandler = new Handler(Looper.getMainLooper());

    private boolean pageReady = false;
    private boolean pageFailed = false;
    private boolean pageRetryPending = false;
    private int pageRetryCount = 0;
    private int blankReloadCount = 0;
    /** 每次 loadUrl 都会自增；onReceivedError 会把「失败的那一代」记下来 */
    private int pageLoadGeneration = 0;
    private int failedGeneration = -1;
    private long pageLoadStartElapsed = 0;
    private boolean slowDiagnosticDismissed = false;
    private ValueCallback<Uri[]> fileCallback;

    // 原生那边返回的是 jint，这里必须声明成 int，否则 node 一退出就会拆箱崩成 NPE。
    // 声明成 static 是为了让只拿 Application Context 的启动线程能调用；JNI 符号名不变。
    private static native int startNodeWithArguments(String[] arguments);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        loadNative(this);

        // 先把占位画面摆上：解包、起 node 以前都在 setContentView 之前做，
        // 升级后第一次打开会有好几秒的空窗口，看着就是白屏。
        rootLayout = new FrameLayout(this);
        splashView = new TextView(this);
        splashView.setText("Nocturne 正在启动…");
        splashView.setGravity(Gravity.CENTER);
        splashView.setTextSize(15);
        splashView.setTextColor(Color.parseColor("#8E8E93"));
        splashView.setBackgroundColor(Color.parseColor("#F7F7F7"));
        rootLayout.addView(splashView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(rootLayout);

        if (NocturneApp.startedAfterCrash) {
            // 上次进程没走到页面（可能是被系统杀了，也可能是页面加载失败）。
            // 只记一笔，绝不再拦着这次启动——以前这里直接 return，导致
            // 「几乎每次打开都看到启动记录页」，用户以为坏了。
            NocturneApp.startedAfterCrash = false;
            BootLog.append(this, "[shell] 上次启动没有走到页面");
        }

        if (!nativeError.isEmpty()) {
            setStartupFailed("原生库没加载上");
            showDiagnostic("failed:native", "Nocturne 起不来",
                    "原生库没加载上，App 起不来。", false, true, false);
            return;
        }

        if (startupState == START_IDLE) {
            beginStartup();
        } else if (startupState == START_READY) {
            // Activity 重建 / 重复进入：进程和 node 都还在，直接把页面挂回来
            installWebView();
        }
        // 其余状态（正在解包 / 等 node / 已失败）交给 onResume 的启动轮询处理
    }

    /** 进程内只做一次：解包 → 起 node → 轮询 /api/health，服务就绪后才建 WebView */
    private void beginStartup() {
        synchronized (STARTUP_LOCK) {
            if (startupState != START_IDLE) {
                return;
            }
            startupState = START_PREPARING;
            startupFailure = "";
            startupBeginElapsed = SystemClock.elapsedRealtime();
        }
        BootLog.markPending(this);

        final Context app = getApplicationContext();
        final File projectDir = new File(app.getFilesDir(), "nodejs-project");
        new Thread(() -> {
            BootLog.append(app, "[shell] 开始解包");
            try {
                prepareProject(app, projectDir);
                BootLog.append(app, "[shell] 解包完成");
            } catch (Exception e) {
                Log.e(TAG, "解包失败", e);
                BootLog.append(app, "[shell] 解包失败: " + e);
                String why = e.getMessage();
                if (why == null || why.isEmpty()) {
                    why = e.toString();
                }
                setStartupFailed("解包失败：" + why);
                return;
            }

            File mainJs = new File(projectDir, "main.js");
            if (!mainJs.isFile()) {
                BootLog.append(app, "[shell] 解包后找不到 main.js");
                setStartupFailed("运行文件不完整，找不到 main.js");
                return;
            }

            // 先把上一次的 boot.log 挪走，再开轮询：否则轮询可能读到上次的致命错误
            rotateNodeBootLog(app);
            synchronized (STARTUP_LOCK) {
                startupState = START_LAUNCHING;
            }
            BootLog.append(app, "[shell] 去起 node 了");
            // 先开轮询再起 node：node 启动那一下是同步阻塞的
            startHealthProbe(app);
            startNode(app, mainJs.getAbsolutePath());
        }, "prepare-project").start();
    }

    private static void setStartupFailed(String reason) {
        synchronized (STARTUP_LOCK) {
            startupFailure = reason == null ? "" : reason;
            startupState = START_FAILED;
        }
    }

    /** 服务确认就绪后才建 WebView：在此之前它只会加载出「连接被拒绝」的错误页 */
    private void installWebView() {
        if (webView != null) {
            return; // 已经有了（onCreate 与启动轮询可能都想装一次），别叠两个
        }
        if (rootLayout == null || startupState != START_READY) {
            return;
        }
        webView = new WebView(this);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);

        // 网页通过它把图片存进相册、主动要相册权限
        webView.addJavascriptInterface(new AndroidBridge(), "NocturneAndroid");
        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            if (mimetype != null && mimetype.startsWith("image/")) {
                saveImageToAlbumAsync(url, mimetype, null);
            } else {
                downloadWithSystem(url, userAgent, contentDisposition, mimetype);
            }
        });

        WebView.setWebContentsDebuggingEnabled(false);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (webView == null || webView != view) {
                    return;
                }
                if (request == null || !request.isForMainFrame()) {
                    return;
                }
                // 记下「这一代加载失败」：随后 WebView 自己那个错误页触发的
                // onPageFinished 不能当成功处理（那会错误地清掉 pending）。
                failedGeneration = pageLoadGeneration;
                onMainFrameLoadFailed();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                onWebPageFinished(view, url);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (isFinishing() || isDestroyed() || webView != view) {
                    return true; // 页面正在收尾，别再重建一个挂到已经销毁的窗口上
                }
                // 系统把 WebView 的渲染进程回收了：这个 WebView 已经废了，
                // 必须销毁重建，否则永远白屏（而且不会触发任何回调）
                Log.e(TAG, "WebView 渲染进程挂了，重建");
                BootLog.append(MainActivity.this, "[shell] WebView 渲染进程被回收，重建");
                if (rootLayout != null) {
                    rootLayout.removeView(view);
                }
                view.destroy();
                if (webView == view) {
                    webView = null;
                }
                pageReady = false;
                pageFailed = false;
                pageRetryPending = false;
                pageRetryCount = 0;
                blankReloadCount = 0;
                failedGeneration = -1;
                pageLoadGeneration++;
                uiHandler.removeCallbacks(retryHome);
                removeDiagnostic();
                showSplash();
                if (startupState == START_READY) {
                    installWebView();
                }
                return true;
            }
        });

        // 网页里选图要能打开系统相册/文件选择器
        // params.createIntent() 在一些 ROM 上解析不出来，就自己拼一个，
        // 顺便支持多选（参考图一次放好几张）和 .gz/.json 这类备份文件
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view,
                                             ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) {
                    fileCallback.onReceiveValue(null);
                }
                fileCallback = callback;

                Intent intent = buildFileChooserIntent(params);
                if (intent == null) {
                    fileCallback = null;
                    toast("这台设备没有可用的相册/文件选择器");
                    return false;
                }
                try {
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST);
                    return true;
                } catch (Exception e) {
                    Log.w(TAG, "打开选择器失败", e);
                    fileCallback = null;
                    toast("打不开相册，试试从文件管理器选");
                    return false;
                }
            }
        });

        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        rootLayout.addView(webView, 0, params);

        ensurePhotoPermissionOnce();
        loadHome();
    }

    private void toast(String text) {
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    /** 看看有没有应用能处理这个 Intent（Android 11+ 需要 manifest 里的 queries 才看得见） */
    private boolean canHandle(Intent intent) {
        try {
            List<ResolveInfo> list = getPackageManager()
                    .queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY);
            return list != null && !list.isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    private Intent buildFileChooserIntent(WebChromeClient.FileChooserParams params) {
        boolean multiple = params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;

        // 从 accept 里挑 mime 类型；带 .gz/.json 这种扩展名的就直接放开成 */*
        List<String> types = new ArrayList<>();
        boolean anyExtension = false;
        String[] accepts = params.getAcceptTypes();
        if (accepts != null) {
            for (String accept : accepts) {
                if (accept == null) {
                    continue;
                }
                String value = accept.trim();
                if (value.isEmpty()) {
                    continue;
                }
                if (value.startsWith(".")) {
                    anyExtension = true;
                    continue;
                }
                int slash = value.indexOf('/');
                if (slash > 0) {
                    types.add(value);
                }
            }
        }
        if (anyExtension || types.isEmpty()) {
            types.clear();
            types.add("*/*");
        }

        // 只挑图片时，优先走「相册」那种带分类的界面，而不是「最近/文件」的文件选择器。
        // Android 13+ 有系统照片选择器（能按相册分类、能多选、不用权限）。
        if (types.size() == 1 && types.get(0).startsWith("image/")
                && Build.VERSION.SDK_INT >= 33) {
            Intent picker = new Intent(MediaStore.ACTION_PICK_IMAGES);
            if (multiple) {
                // 不设这个上限就只能选一张
                picker.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX,
                        MediaStore.getPickImagesMaxLimit());
            }
            if (canHandle(picker)) {
                return picker;
            }
        }

        // 老系统（或没有照片选择器）：单张图且给了相册权限时直接叫相册
        if (!multiple && types.size() == 1 && types.get(0).startsWith("image/")
                && hasPhotoPermission()) {
            Intent gallery = new Intent(Intent.ACTION_PICK);
            gallery.setType("image/*");
            if (canHandle(gallery)) {
                return gallery;
            }
        }

        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(types.size() == 1 ? types.get(0) : "*/*");
        if (types.size() > 1) {
            intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
        }
        if (multiple) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        if (canHandle(intent)) {
            return intent;
        }

        // 兜底 1：老式的「选内容」
        Intent legacy = new Intent(Intent.ACTION_GET_CONTENT);
        legacy.addCategory(Intent.CATEGORY_OPENABLE);
        legacy.setType(types.size() == 1 ? types.get(0) : "*/*");
        if (types.size() > 1) {
            legacy.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
        }
        if (multiple) {
            legacy.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        if (canHandle(legacy)) {
            return legacy;
        }

        // 兜底 2：相册专用入口（只挑图片时用）
        if (types.size() == 1 && types.get(0).startsWith("image/")) {
            Intent pick = new Intent(Intent.ACTION_PICK);
            pick.setType("image/*");
            if (canHandle(pick)) {
                return pick;
            }
        }
        return null;
    }

    // ---------- 相册权限 ----------

    private String photoPermissionName() {
        if (Build.VERSION.SDK_INT >= 33) {
            return Manifest.permission.READ_MEDIA_IMAGES;
        }
        return Manifest.permission.READ_EXTERNAL_STORAGE;
    }

    private boolean hasPhotoPermission() {
        return checkSelfPermission(photoPermissionName()) == PackageManager.PERMISSION_GRANTED;
    }

    /** 装好第一次进来问一次；之后不再主动骚扰，点选图时还会再问 */
    private void ensurePhotoPermissionOnce() {
        if (hasPhotoPermission()) {
            return;
        }
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (prefs.getBoolean("photo_permission_asked", false)) {
            return;
        }
        prefs.edit().putBoolean("photo_permission_asked", true).apply();
        requestPhotoPermission();
    }

    private void requestPhotoPermission() {
        if (hasPhotoPermission()) {
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                requestPermissions(new String[]{Manifest.permission.READ_MEDIA_IMAGES},
                        PHOTO_PERMISSION_REQUEST);
            } else if (Build.VERSION.SDK_INT >= 29) {
                requestPermissions(new String[]{Manifest.permission.READ_EXTERNAL_STORAGE},
                        PHOTO_PERMISSION_REQUEST);
            } else {
                requestPermissions(new String[]{
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE
                }, PHOTO_PERMISSION_REQUEST);
            }
        } catch (Exception e) {
            Log.w(TAG, "请求相册权限失败", e);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != PHOTO_PERMISSION_REQUEST) {
            return;
        }
        boolean granted = grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        Log.i(TAG, granted ? "相册权限已授予" : "相册权限被拒绝");
        if (!granted) {
            toast("不给相册权限也能选图，只是每次要自己在系统选择器里找");
        }
    }

    // ---------- 保存图片到相册 ----------

    private void saveImageToAlbumAsync(String src, String mime, String name) {
        if (src == null || src.isEmpty()) {
            return;
        }
        new Thread(() -> {
            boolean ok;
            String message;
            try {
                byte[] bytes = readImageBytes(src);
                if (bytes == null || bytes.length == 0) {
                    throw new IOException("图片是空的");
                }
                String type = (mime != null && mime.startsWith("image/")) ? mime : guessMime(src);
                String fileName = (name != null && !name.isEmpty()) ? name : buildImageName(type);
                Uri saved = writeImageToAlbum(bytes, type, fileName);
                ok = saved != null;
                message = ok ? "已存到相册 Pictures/Nocturne" : "保存失败";
            } catch (Exception e) {
                Log.w(TAG, "保存图片失败", e);
                ok = false;
                message = "保存失败：" + (e.getMessage() == null ? e.toString() : e.getMessage());
            }
            final boolean success = ok;
            final String text = message;
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript(
                            "window.__nocturneSaved && window.__nocturneSaved(" 
                                    + (success ? "true" : "false") + "," + jsString(text) + ")",
                            null);
                }
                toast(text);
            });
        }, "save-image").start();
    }

    /** 把 JS 字符串安全地塞进 evaluateJavascript */
    private String jsString(String value) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '"' || c == '\\') {
                sb.append('\\').append(c);
            } else if (c == '\n') {
                sb.append("\\n");
            } else if (c < 0x20) {
                sb.append(' ');
            } else {
                sb.append(c);
            }
        }
        return sb.append('"').toString();
    }

    private byte[] readImageBytes(String src) throws IOException {
        if (src.startsWith("data:")) {
            int comma = src.indexOf(',');
            if (comma < 0) {
                throw new IOException("图片数据不完整");
            }
            String meta = src.substring(5, comma);
            String payload = src.substring(comma + 1);
            if (meta.contains("base64")) {
                return Base64.decode(payload, Base64.DEFAULT);
            }
            return URLDecoder.decode(payload, "UTF-8").getBytes("UTF-8");
        }

        String url = src;
        if (url.startsWith("//")) {
            url = "http:" + url;
        }
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", "Nocturne/Android");
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie != null) {
            conn.setRequestProperty("Cookie", cookie);
        }
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IOException("HTTP " + code);
            }
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                }
                return out.toByteArray();
            }
        } finally {
            conn.disconnect();
        }
    }

    private Uri writeImageToAlbum(byte[] bytes, String mime, String name) throws IOException {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME, name);
            values.put(MediaStore.Images.Media.MIME_TYPE, mime);
            values.put(MediaStore.Images.Media.RELATIVE_PATH,
                    Environment.DIRECTORY_PICTURES + "/Nocturne");
            values.put(MediaStore.Images.Media.IS_PENDING, 1);
            Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
            if (uri == null) {
                throw new IOException("相册不接受这个文件");
            }
            try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                if (out == null) {
                    throw new IOException("写不进相册");
                }
                out.write(bytes);
            } catch (IOException e) {
                getContentResolver().delete(uri, null, null);
                throw e;
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Images.Media.IS_PENDING, 0);
            getContentResolver().update(uri, done, null, null);
            return uri;
        }

        File dir = new File(Environment.getExternalStoragePublicDirectory(
                Environment.DIRECTORY_PICTURES), "Nocturne");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("建不了相册目录");
        }
        File file = new File(dir, name);
        try (OutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        }
        MediaScannerConnection.scanFile(this, new String[]{file.getAbsolutePath()},
                new String[]{mime}, null);
        return Uri.fromFile(file);
    }

    private String guessMime(String src) {
        String lower = src.toLowerCase(Locale.US);
        if (lower.contains(".jpg") || lower.contains(".jpeg")) {
            return "image/jpeg";
        }
        if (lower.contains(".webp")) {
            return "image/webp";
        }
        if (lower.contains(".gif")) {
            return "image/gif";
        }
        return "image/png";
    }

    private String buildImageName(String mime) {
        String ext = "png";
        if ("image/jpeg".equals(mime)) {
            ext = "jpg";
        } else if ("image/webp".equals(mime)) {
            ext = "webp";
        } else if ("image/gif".equals(mime)) {
            ext = "gif";
        }
        String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date());
        return "nocturne-" + stamp + "." + ext;
    }

    private void downloadWithSystem(String url, String userAgent,
                                    String contentDisposition, String mime) {
        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            String fileName = URLUtil.guessFileName(url, contentDisposition, mime);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) {
                request.addRequestHeader("Cookie", cookie);
            }
            if (userAgent != null) {
                request.addRequestHeader("User-Agent", userAgent);
            }
            DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (manager != null) {
                manager.enqueue(request);
                toast("开始下载到 Download");
                return;
            }
        } catch (Exception e) {
            Log.w(TAG, "系统下载失败", e);
        }
        toast("这个文件请在浏览器里下载");
    }

    /** 网页里调 window.NocturneAndroid.xxx() */
    public class AndroidBridge {
        @JavascriptInterface
        public void saveImage(String src) {
            saveImageToAlbumAsync(src, null, null);
        }

        /** 下载新版本安装包：交给系统下载器，下完点通知安装 */
        @JavascriptInterface
        public void downloadApk(String url) {
            if (url == null || url.isEmpty()) {
                toast("下载地址是空的");
                return;
            }
            runOnUiThread(() -> {
                toast("开始下载安装包…");
                downloadWithSystem(url, null, null, "application/vnd.android.package-archive");
            });
        }

        @JavascriptInterface
        public void saveImageAs(String src, String name) {
            saveImageToAlbumAsync(src, null, name);
        }

        @JavascriptInterface
        public void requestPhotoPermission() {
            runOnUiThread(() -> MainActivity.this.requestPhotoPermission());
        }

        @JavascriptInterface
        public boolean hasPhotoPermission() {
            return MainActivity.this.hasPhotoPermission();
        }
    }

    private void loadHome() {
        if (webView == null) {
            return;
        }
        pageLoadGeneration++;
        pageLoadStartElapsed = SystemClock.elapsedRealtime();
        webView.loadUrl(HOME_URL);
    }

    private void showSplash() {
        if (splashView != null) {
            splashView.setVisibility(TextView.VISIBLE);
        }
    }

    private void hideSplash() {
        if (splashView != null && splashView.getVisibility() == TextView.VISIBLE) {
            splashView.setVisibility(TextView.GONE);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        uiHandler.removeCallbacks(startupTick);
        uiHandler.post(startupTick);
        // 从后台回来还是白的（进程被系统杀过、渲染进程没了）：重新加载一次
        if (webView == null) {
            if (startupState == START_READY) {
                installWebView();
            }
            return;
        }
        if (startupState == START_READY && !pageReady && !pageFailed && !pageRetryPending) {
            blankReloadCount = 0;
            showSplash();
            loadHome();
        }
    }

    @Override
    protected void onPause() {
        uiHandler.removeCallbacks(startupTick);
        uiHandler.removeCallbacks(retryHome);
        pageRetryPending = false;
        super.onPause();
    }

    /** 页面加载失败/空白后的重试；只重试页面，不碰 node */
    private final Runnable retryHome = () -> {
        pageRetryPending = false;
        if (startupState == START_READY && webView != null && !pageReady && !pageFailed) {
            loadHome();
        }
    };

    /** 启动期间每 300ms 看一次状态：服务就绪就建 WebView；失败就出诊断 */
    private final Runnable startupTick = new Runnable() {
        @Override
        public void run() {
            if (isFinishing() || isDestroyed()) {
                return;
            }
            onStartupTick();
            long delay = (startupState == START_READY && pageReady) ? 1000L : 300L;
            uiHandler.postDelayed(this, delay);
        }
    };

    private void onStartupTick() {
        int state = startupState;
        if (state == START_IDLE) {
            beginStartup();
            return;
        }
        if (state == START_READY) {
            if (diagnosticView != null && "slow".equals(diagnosticKey)) {
                removeDiagnostic();
            }
            if (webView == null) {
                installWebView();
            }
            // WebView 可能卡住：既不 onPageFinished 也不 onReceivedError，别让用户一直看占位
            if (webView != null && !pageReady && !pageFailed && !pageRetryPending
                    && pageLoadStartElapsed > 0
                    && SystemClock.elapsedRealtime() - pageLoadStartElapsed >= PAGE_STALL_MS) {
                showPageFailureDiagnostic("页面加载超时，WebView 没有反应");
            }
            return;
        }
        if (state == START_FAILED) {
            if (diagnosticView == null || !diagnosticKey.startsWith("failed:")) {
                showFailureDiagnostic();
            }
            return;
        }
        // 正在解包 / 正在等 node：先静静等；超过一分钟再给一个不拦路的提示
        long elapsed = startupBeginElapsed > 0
                ? SystemClock.elapsedRealtime() - startupBeginElapsed : 0;
        if (elapsed >= SLOW_START_MS && !slowDiagnosticDismissed
                && (diagnosticView == null || "slow".equals(diagnosticKey))) {
            showSlowDiagnostic(state, elapsed);
        }
        updateSplashText(state, elapsed);
    }

    private void updateSplashText(int state, long elapsedMs) {
        if (splashView == null) {
            return;
        }
        long sec = elapsedMs / 1000;
        if (state == START_PREPARING) {
            splashView.setText(sec >= 5
                    ? "正在准备运行文件…（首次启动或刚升级后会久一点）"
                    : "Nocturne 正在启动…");
        } else if (state == START_LAUNCHING) {
            splashView.setText(sec >= 8 ? "正在启动本地服务…" : "Nocturne 正在启动…");
        }
    }

    private void showSlowDiagnostic(int state, long elapsedMs) {
        String phase = state == START_PREPARING ? "正在准备运行文件" : "本地服务还在启动";
        String detail = phase + "，已经等了 " + (elapsedMs / 1000) + " 秒。"
                + "这不是报错：服务一就绪会自动进入页面，不用重新打开。";
        showDiagnostic("slow", "启动有点慢", detail, false, true, true);
    }

    private void showFailureDiagnostic() {
        String reason = startupFailure == null || startupFailure.isEmpty()
                ? "本地服务没有起来" : startupFailure;
        String title = pageReady ? "本地服务退出了" : "Nocturne 没启动起来";
        String detail = reason + "。点「重新启动应用」会换一个新进程再试一次。";
        showDiagnostic("failed:" + reason, title, detail, false, true, false);
    }

    /** WebView 主框架加载出错（此时 node 已经确认在跑） */
    private void onMainFrameLoadFailed() {
        if (startupState != START_READY || pageReady || pageFailed) {
            return; // node 退出由启动轮询兜底；页面已经出来后的偶发失败不打断用户
        }
        if (pageRetryCount >= PAGE_RETRY_MAX) {
            showPageFailureDiagnostic("首页加载失败（本地服务没有响应）");
            return;
        }
        if (pageRetryPending) {
            return;
        }
        pageRetryCount++;
        if (webView != null) {
            webView.setVisibility(View.INVISIBLE);
        }
        showSplash();
        pageRetryPending = true;
        uiHandler.removeCallbacks(retryHome);
        uiHandler.postDelayed(retryHome, PAGE_RETRY_DELAY_MS);
    }

    private void onWebPageFinished(WebView view, String url) {
        if (webView == null || webView != view || pageReady) {
            return;
        }
        if (startupState != START_READY) {
            return;
        }
        if (failedGeneration == pageLoadGeneration) {
            return; // 这是加载失败后 WebView 自己显示的 error 页，不算成功
        }
        if (url == null || !url.startsWith(SERVER_ORIGIN)) {
            return;
        }
        view.evaluateJavascript(
                "(function(){try{var b=document.body;return (b&&b.innerText)?b.innerText.trim().length:0;}catch(e){return 0;}})()",
                value -> {
                    if (webView != view || pageReady || startupState != START_READY) {
                        return;
                    }
                    int length = 0;
                    if (value != null && !"null".equals(value)) {
                        String digits = value.replaceAll("[^0-9]", "");
                        try {
                            length = digits.isEmpty() ? 0 : Integer.parseInt(digits);
                        } catch (NumberFormatException ignored) {
                            length = 0;
                        }
                    }
                    if (length > 0) {
                        onPageRendered();
                        return;
                    }
                    // 页面加载完了但正文是空的：可能是脚本还在跑/WebView 抽风，重载两次
                    if (blankReloadCount < BLANK_RELOAD_MAX) {
                        blankReloadCount++;
                        pageRetryPending = true;
                        uiHandler.removeCallbacks(retryHome);
                        uiHandler.postDelayed(retryHome, 800);
                    } else {
                        showPageFailureDiagnostic("页面加载完了但是空的");
                    }
                });
    }

    private void onPageRendered() {
        pageReady = true;
        pageFailed = false;
        pageRetryPending = false;
        pageRetryCount = 0;
        blankReloadCount = 0;
        uiHandler.removeCallbacks(retryHome);
        if (webView != null) {
            webView.setVisibility(View.VISIBLE);
        }
        removeDiagnostic();
        hideSplash();
        BootLog.ready(this);
    }

    private void showPageFailureDiagnostic(String reason) {
        if (pageReady || startupState != START_READY) {
            return;
        }
        pageFailed = true;
        pageRetryPending = false;
        uiHandler.removeCallbacks(retryHome);
        if (webView != null) {
            webView.setVisibility(View.INVISIBLE);
        }
        showSplash();
        String detail = (reason == null || reason.isEmpty() ? "页面没有显示出来" : reason)
                + "。本地服务本身在运行，可以先点「重新加载页面」；还不行就重新启动应用。";
        showDiagnostic("page", "页面没有加载出来", detail, true, true, false);
    }

    /** 进程内只调一次 node::Start；它在同一个进程里不能进第二次 */
    private static void startNode(Context app, String mainJs) {
        long startedAt = System.currentTimeMillis();
        BootLog.append(app, "[shell] 进 startNode");
        appendNodeLog(app, "开始启动 node（入口 " + mainJs + "）");
        int code;
        try {
            code = startNodeWithArguments(new String[]{"node", mainJs});
        } catch (Throwable t) {
            code = -1;
            appendNodeLog(app, "node 启动就崩了: " + Log.getStackTraceString(t));
            BootLog.append(app, "[shell] node 启动抛异常");
        }
        long ran = System.currentTimeMillis() - startedAt;
        BootLog.append(app, "[shell] node 退出，code=" + code);
        appendNodeLog(app, "node 退出，code=" + code + "，跑了 " + ran + " 毫秒");
        Log.i(TAG, "node 退出，code=" + code);
        setStartupFailed("本地服务退出了（code=" + code + "）");
    }

    /** 每次启动前把上一次的 boot.log 挪到 boot.prev.log，诊断里才分得清这次和上次 */
    private static void rotateNodeBootLog(Context app) {
        try {
            File dir = new File(app.getFilesDir(), "nodejs-project");
            File current = new File(dir, "boot.log");
            if (!current.exists()) {
                return;
            }
            File previous = new File(dir, "boot.prev.log");
            if (previous.exists()) {
                previous.delete();
            }
            if (!current.renameTo(previous)) {
                current.delete();
            }
        } catch (Exception e) {
            Log.w(TAG, "轮转 boot.log 失败", e);
        }
    }

    /** 往 boot.log 追加一行（和 main.js 写的同一个文件） */
    private static void appendNodeLog(Context app, String line) {
        File log = new File(new File(app.getFilesDir(), "nodejs-project"), "boot.log");
        try {
            File parent = log.getParentFile();
            if (parent != null) {
                parent.mkdirs();
            }
            try (FileOutputStream out = new FileOutputStream(log, true)) {
                out.write((new java.util.Date().toString() + " [shell] " + line + "\n").getBytes("UTF-8"));
            }
        } catch (IOException e) {
            Log.e(TAG, "写日志失败", e);
        }
    }

    /** 轮询 /api/health（公开接口，不需要登录）；服务真能应答才建 WebView */
    private static void startHealthProbe(Context app) {
        synchronized (STARTUP_LOCK) {
            if (healthProbeRunning) {
                return;
            }
            healthProbeRunning = true;
        }
        Thread probe = new Thread(() -> {
            try {
                while (startupState == START_LAUNCHING || startupState == START_READY) {
                    // node 里监听失败 / server.js 加载失败时，心跳定时器会让进程
                    // 一直活着（不退出），只能从 boot.log 认出这种致命错误。
                    String fatal = fatalBootLogReason(app);
                    if (fatal != null) {
                        setStartupFailed(fatal);
                        return;
                    }
                    if (probeHealth()) {
                        boolean accepted;
                        synchronized (STARTUP_LOCK) {
                            accepted = startupState == START_LAUNCHING;
                            if (accepted) {
                                startupState = START_READY;
                            }
                        }
                        if (accepted) {
                            BootLog.append(app, "[shell] 本地服务就绪（/api/health 通过）");
                        }
                        return;
                    }
                    if (startupState == START_FAILED) {
                        return;
                    }
                    try {
                        Thread.sleep(HEALTH_POLL_MS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
            } finally {
                synchronized (STARTUP_LOCK) {
                    healthProbeRunning = false;
                }
            }
        }, "health-probe");
        probe.setDaemon(true);
        probe.start();
    }

    /** 启动期从 boot.log 里认致命错误；正常启动时这些字样不会出现 */
    private static String fatalBootLogReason(Context app) {
        try {
            File log = new File(new File(app.getFilesDir(), "nodejs-project"), "boot.log");
            if (!log.isFile()) {
                return null;
            }
            String text = new String(java.nio.file.Files.readAllBytes(log.toPath()), "UTF-8");
            if (text.contains("监听失败")) {
                return "本地端口 8787 监听失败（可能被其他程序占用）";
            }
            if (text.contains("server.js 加载失败")) {
                return "server.js 加载失败";
            }
        } catch (Exception e) {
            // 读不到日志就继续等，健康检查还能兜底
        }
        return null;
    }

    private static boolean probeHealth() {
        HttpURLConnection conn = null;
        InputStream in = null;
        try {
            URL url = new URL(HEALTH_URL);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(800);
            conn.setReadTimeout(800);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            if (conn.getResponseCode() != 200) {
                return false;
            }
            in = conn.getInputStream();
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[1024];
            int read;
            while ((read = in.read(buffer)) != -1 && out.size() < 4096) {
                out.write(buffer, 0, read);
            }
            String body = new String(out.toByteArray(), "UTF-8");
            return body.contains("\"ok\":true") && body.contains("Nocturne");
        } catch (Exception e) {
            return false;
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (IOException ignored) {
                }
            }
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    /**
     * 重新启动应用：node::Start 一个进程只能进一次，所以「重试」只能是换新进程。
     * 先挂一个 600ms 后的闹钟兜底，再立刻起一次并杀掉旧进程。
     */
    private void restartApp() {
        BootLog.append(this, "[shell] 用户点了重新启动应用");
        Intent launch = new Intent(this, MainActivity.class);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        // 两条路都试：闹钟负责「进程没了以后再拉起」，立刻 startActivity 负责大多数情况。
        // 就算闹钟这条失败，也别耽误立刻拉一次；反过来也一样。
        try {
            PendingIntent pending = PendingIntent.getActivity(this, 0, launch,
                    PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_IMMUTABLE);
            AlarmManager alarms = (AlarmManager) getSystemService(ALARM_SERVICE);
            if (alarms != null) {
                long triggerAt = System.currentTimeMillis() + 600L;
                try {
                    if (Build.VERSION.SDK_INT >= 31) {
                        if (alarms.canScheduleExactAlarms()) {
                            alarms.setExact(AlarmManager.RTC, triggerAt, pending);
                        } else {
                            alarms.set(AlarmManager.RTC, triggerAt, pending);
                        }
                    } else {
                        alarms.setExact(AlarmManager.RTC, triggerAt, pending);
                    }
                } catch (SecurityException e) {
                    alarms.set(AlarmManager.RTC, triggerAt, pending);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "挂重启闹钟失败", e);
            BootLog.append(this, "[shell] 挂重启闹钟失败: " + e);
        }
        try {
            startActivity(launch);
        } catch (Exception e) {
            Log.w(TAG, "立刻重启失败", e);
            BootLog.append(this, "[shell] 立刻重启失败: " + e);
        }
        finishAffinity();
        android.os.Process.killProcess(android.os.Process.myPid());
    }

    /** 原生诊断页：不依赖 WebView，WebView 坏了也能看日志、复制、重试 */
    private void showDiagnostic(String key, String title, String detail,
                                boolean allowReload, boolean allowRestart, boolean allowWait) {
        if (rootLayout == null) {
            return;
        }
        String safeKey = key == null ? "" : key;
        if (diagnosticView != null && safeKey.equals(diagnosticKey)) {
            return;
        }
        if (diagnosticView != null) {
            rootLayout.removeView(diagnosticView);
            diagnosticView = null;
        }
        diagnosticKey = safeKey;

        final String log = buildDiagnosticLog();

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Color.parseColor("#F7F7F7"));

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(20), dp(36), dp(20), dp(36));

        TextView titleView = new TextView(this);
        titleView.setText(title);
        titleView.setTextSize(20);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setTextColor(Color.parseColor("#1C1C1E"));
        box.addView(titleView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView detailView = new TextView(this);
        detailView.setText(detail);
        detailView.setTextSize(13);
        detailView.setTextColor(Color.parseColor("#6E6E73"));
        detailView.setLineSpacing(dp(3), 1f);
        LinearLayout.LayoutParams detailParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        detailParams.topMargin = dp(8);
        box.addView(detailView, detailParams);

        if (allowWait) {
            Button wait = new Button(this);
            wait.setText("继续等待（服务就绪后会自动进入）");
            wait.setOnClickListener(v -> {
                slowDiagnosticDismissed = true;
                removeDiagnostic();
            });
            addDiagnosticButton(box, wait);
        }
        if (allowReload) {
            Button reload = new Button(this);
            reload.setText("重新加载页面");
            reload.setOnClickListener(v -> {
                removeDiagnostic();
                pageFailed = false;
                pageRetryCount = 0;
                blankReloadCount = 0;
                failedGeneration = -1;
                pageRetryPending = false;
                showSplash();
                loadHome();
            });
            addDiagnosticButton(box, reload);
        }
        if (allowRestart) {
            Button restart = new Button(this);
            restart.setText("重新启动应用");
            restart.setOnClickListener(v -> restartApp());
            addDiagnosticButton(box, restart);
        }
        Button copy = new Button(this);
        copy.setText("复制日志");
        copy.setOnClickListener(v -> {
            ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (clipboard != null) {
                clipboard.setPrimaryClip(ClipData.newPlainText("Nocturne 启动日志", log));
                toast("日志已复制");
            }
        });
        addDiagnosticButton(box, copy);

        TextView logView = new TextView(this);
        logView.setText(log);
        logView.setTextSize(11);
        logView.setTypeface(Typeface.MONOSPACE);
        logView.setTextColor(Color.parseColor("#3A3A3C"));
        logView.setTextIsSelectable(true);
        logView.setBackgroundColor(Color.parseColor("#FFFFFF"));
        logView.setPadding(dp(12), dp(12), dp(12), dp(12));
        LinearLayout.LayoutParams logParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        logParams.topMargin = dp(16);
        box.addView(logView, logParams);

        scroll.addView(box);
        rootLayout.addView(scroll, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        diagnosticView = scroll;
    }

    private void addDiagnosticButton(LinearLayout box, Button button) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(12);
        box.addView(button, params);
    }

    private void removeDiagnostic() {
        if (diagnosticView != null && rootLayout != null) {
            rootLayout.removeView(diagnosticView);
        }
        diagnosticView = null;
        diagnosticKey = "";
    }

    private int dp(int value) {
        return Math.round(getResources().getDisplayMetrics().density * value);
    }

    private String buildDiagnosticLog() {
        File dir = new File(getFilesDir(), "nodejs-project");
        StringBuilder sb = new StringBuilder();
        sb.append("状态：").append(startupStateText())
                .append(" · 已等待 ").append(startupElapsedSeconds()).append(" 秒\n\n");

        String shell = readTail(new File(getFilesDir(), "shell.log"), 6000);
        sb.append("—— 壳的启动记录 ——\n");
        sb.append(shell.isEmpty() ? "(还没有记录)\n" : shell);
        String shellPrev = readTail(new File(getFilesDir(), "shell.prev.log"), 2000);
        if (!shellPrev.isEmpty()) {
            sb.append("\n—— 上一次壳记录 ——\n").append(shellPrev);
        }

        String boot = readTail(new File(dir, "boot.log"), 12000);
        String bootPrev = readTail(new File(dir, "boot.prev.log"), 4000);
        sb.append("\n—— node 本次启动 ——\n");
        sb.append(boot.isEmpty() ? "(boot.log 是空的，node 可能根本没跑起来)\n" : boot);
        if (!bootPrev.isEmpty()) {
            sb.append("\n—— node 上一次启动 ——\n").append(bootPrev);
        }

        String crash = BootLog.readCrash(this);
        if (!crash.isEmpty()) {
            sb.append("\n—— 上次崩溃 ——\n").append(crash).append("\n");
        }
        if (!nativeError.isEmpty()) {
            sb.append("\n—— 原生库错误 ——\n").append(nativeError).append("\n");
        }
        return sb.toString();
    }

    private static String startupStateText() {
        switch (startupState) {
            case START_PREPARING:
                return "准备运行文件";
            case START_LAUNCHING:
                return "等待本地服务";
            case START_READY:
                return "本地服务就绪";
            case START_FAILED:
                return "启动失败";
            default:
                return "未开始";
        }
    }

    private long startupElapsedSeconds() {
        long begin = startupBeginElapsed;
        if (begin <= 0) {
            return 0;
        }
        return Math.max(0, (SystemClock.elapsedRealtime() - begin) / 1000L);
    }

    private static String readTail(File file, int maxChars) {
        if (file == null || !file.isFile()) {
            return "";
        }
        try {
            String text = new String(java.nio.file.Files.readAllBytes(file.toPath()), "UTF-8");
            if (text.length() <= maxChars) {
                return text;
            }
            return "…（只显示最后 " + maxChars + " 个字符）\n" + text.substring(text.length() - maxChars);
        } catch (Exception e) {
            return "(读不到 " + file.getName() + ": " + e + ")\n";
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (startupState == START_READY && webView == null) {
            installWebView();
        }
    }

    @Override
    protected void onDestroy() {
        uiHandler.removeCallbacks(startupTick);
        uiHandler.removeCallbacks(retryHome);
        pageRetryPending = false;
        fileCallback = null;
        diagnosticView = null;
        diagnosticKey = "";
        if (webView != null) {
            if (rootLayout != null) {
                rootLayout.removeView(webView);
            }
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST && fileCallback != null) {
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    results = new Uri[clip.getItemCount()];
                    for (int i = 0; i < clip.getItemCount(); i++) {
                        results[i] = clip.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(results);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView != null && webView.canGoBack()) {
            webView.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    /**
     * 把 assets/nodejs-project.zip 解到 filesDir。
     * 版本变了才重解；重解时保留 data/ —— 那里是聊天记录和图片。
     */
    private static void prepareProject(Context context, File projectDir) throws IOException {
        String version = buildVersion(context);
        File marker = new File(context.getFilesDir(), "nodejs-project.version");
        boolean fresh = !projectDir.isDirectory() || !marker.isFile();
        String installed = "";
        if (marker.isFile()) {
            installed = new String(java.nio.file.Files.readAllBytes(marker.toPath())).trim();
        }

        if (!fresh && version.equals(installed)) {
            Log.i(TAG, "项目已是最新（" + version + "）");
            return;
        }

        Log.i(TAG, "解包项目 " + version);
        // 只删代码，不动 data
        File[] children = projectDir.listFiles();
        if (children != null) {
            for (File child : children) {
                if (!"data".equals(child.getName())) {
                    deleteRecursively(child);
                }
            }
        }
        projectDir.mkdirs();

        try (InputStream in = context.getAssets().open("nodejs-project.zip");
             java.util.zip.ZipInputStream zip = new java.util.zip.ZipInputStream(in)) {
            java.util.zip.ZipEntry entry;
            byte[] buffer = new byte[64 * 1024];
            while ((entry = zip.getNextEntry()) != null) {
                String name = entry.getName();
                if (name.startsWith("__MACOSX") || name.contains("..")) {
                    continue;
                }
                File target = new File(projectDir, name);
                if (entry.isDirectory()) {
                    target.mkdirs();
                    continue;
                }
                File parent = target.getParentFile();
                if (parent != null) {
                    parent.mkdirs();
                }
                try (OutputStream out = new FileOutputStream(target)) {
                    int read;
                    while ((read = zip.read(buffer)) != -1) {
                        out.write(buffer, 0, read);
                    }
                }
            }
        }

        java.nio.file.Files.write(marker.toPath(), version.getBytes());
    }

    private static String buildVersion(Context context) {
        try {
            android.content.pm.PackageInfo info = context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0);
            return String.valueOf(info.versionCode) + "-" + info.versionName;
        } catch (Exception e) {
            return "1";
        }
    }

    private static void deleteRecursively(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        file.delete();
    }
}
