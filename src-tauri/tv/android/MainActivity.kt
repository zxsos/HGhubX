package com.hghubx.tv

import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONObject

class MainActivity : TauriActivity() {
  @Volatile private var pendingUpdateInstall = false
  @Volatile private var pendingDeepLink: String? = null
  private var mainWebView: WebView? = null
  private var webViewTimersPaused = false
  private lateinit var browserFetchClient: BrowserFetchClient

  private fun captureDeepLink(intent: Intent?) {
    try {
      val raw = intent?.dataString ?: return
      if (raw.startsWith("hghubx://", ignoreCase = true)) {
        pendingDeepLink = raw
        deliverDeepLink()
      }
    } catch (_: Throwable) {}
  }

  private fun deliverDeepLink() {
    val link = pendingDeepLink ?: return
    val wv = mainWebView ?: return
    try {
      val quoted = JSONObject.quote(link)
      val js = "(function(){window.__HG_DEEP_LINK__=" + quoted +
        ";window.dispatchEvent(new CustomEvent('hg:deep-link',{detail:" + quoted + "}));})();"
      wv.post { try { wv.evaluateJavascript(js, null) } catch (_: Throwable) {} }
      for (delay in longArrayOf(400L, 1400L)) {
        wv.postDelayed({
          try {
            val cur = pendingDeepLink ?: return@postDelayed
            val q = JSONObject.quote(cur)
            wv.evaluateJavascript("(function(){if(window.__HG_DEEP_LINK_HANDLED__===" + q + ")return;window.__HG_DEEP_LINK__=" + q + ";window.dispatchEvent(new CustomEvent('hg:deep-link',{detail:" + q + "}));})();", null)
          } catch (_: Throwable) {}
        }, delay)
      }
    } catch (_: Throwable) {}
  }

  private fun cachedUpdateFile(): File? {
    val canonicalDir = File(cacheDir.canonicalFile, "updates").canonicalFile
    if (!canonicalDir.isDirectory) return null
    val candidates = canonicalDir.listFiles { entry ->
      entry.isFile &&
        entry.name.startsWith("hghubx-tv-update") &&
        entry.name.endsWith(".apk")
    } ?: return null
    return candidates
      .map { it.canonicalFile }
      .filter { it.parentFile == canonicalDir && it.isFile }
      .sortedByDescending { it.lastModified() }
      .firstOrNull()
  }

  private fun canRequestInstall(): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()

  private fun launchPackageInstaller(apk: File): String {
    val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apk)
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, "application/vnd.android.package-archive")
      clipData = ClipData.newRawUri(apk.name, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    try {
      for (info in packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)) {
        val pkg = info.activityInfo?.packageName ?: continue
        grantUriPermission(pkg, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
    } catch (_: Throwable) {}
    startActivity(intent)
    return "launched"
  }

  private fun installOnUiThread(): String {
    val apk = cachedUpdateFile() ?: return "missing"
    if (!apk.isFile || apk.length() <= 4L) return "missing"
    if (!canRequestInstall()) {
      pendingUpdateInstall = true
      try {
        startActivity(
          Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:$packageName")
          )
        )
        return "permission_requested"
      } catch (_: Exception) {
        pendingUpdateInstall = false
      }
    }
    return try {
      launchPackageInstaller(apk)
    } catch (_: Exception) {
      "failed"
    }
  }

  inner class TvApkInstaller {
    @JavascriptInterface
    fun canInstall(): Boolean = canRequestInstall()

    @JavascriptInterface
    fun hasCachedUpdate(): Boolean {
      val apk = cachedUpdateFile() ?: return false
      return apk.isFile && apk.length() > 4L
    }

    @JavascriptInterface
    fun installCachedUpdate(): String {
      if (Looper.myLooper() == Looper.getMainLooper()) {
        return installOnUiThread()
      }
      var outcome = "failed"
      val latch = CountDownLatch(1)
      runOnUiThread {
        try {
          outcome = installOnUiThread()
        } finally {
          latch.countDown()
        }
      }
      latch.await(3, TimeUnit.SECONDS)
      return outcome
    }
  }

  private fun dirBytes(file: File?, depth: Int = 0): Long {
    if (file == null || depth > 8) return 0L
    val list = file.listFiles() ?: return if (file.isFile) file.length() else 0L
    var total = 0L
    for (child in list) {
      if (child.isDirectory) total += dirBytes(child, depth + 1)
      else if (child.isFile) total += child.length()
    }
    return total
  }

  inner class TvCacheBridge(private val webView: WebView) {
    @JavascriptInterface
    fun clearWebCache(): Long {
      return try {
        val root = cacheDir
        val before = dirBytes(root)
        val latch = CountDownLatch(1)
        webView.post {
          try {
            webView.clearCache(true)
          } finally {
            latch.countDown()
          }
        }
        latch.await(3, TimeUnit.SECONDS)
        try { Thread.sleep(180) } catch (_: InterruptedException) {}
        val after = dirBytes(root)
        (before - after).coerceAtLeast(0L)
      } catch (_: Throwable) {
        -1L
      }
    }
  }

  inner class TvAppBridge {
    @JavascriptInterface
    fun moveToBackground(): Boolean {
      if (isFinishing || isDestroyed) return false
      runOnUiThread {
        try {
          if (!isFinishing && !isDestroyed) moveTaskToBack(true)
        } catch (_: Throwable) {}
      }
      return true
    }

    @JavascriptInterface
    fun browserFetch(payloadJson: String): Boolean {
      if (isFinishing || isDestroyed || !::browserFetchClient.isInitialized) return false
      return browserFetchClient.browserFetch(payloadJson)
    }

    @JavascriptInterface
    fun clearBrowserFetch(sourceId: String) {
      if (isFinishing || isDestroyed || !::browserFetchClient.isInitialized) return
      browserFetchClient.clearBrowserFetch(sourceId)
    }

    @JavascriptInterface
    fun getLanInterfacesJson(): String {
      if (isFinishing || isDestroyed) return "[]"
      return LanNetworkBridge.getLanInterfacesJson(this@MainActivity)
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    mainWebView = webView
    webViewTimersPaused = false
    try { webView.resumeTimers() } catch (_: Throwable) {}
    webView.addJavascriptInterface(TvApkInstaller(), "HGhubXTvInstaller")
    webView.addJavascriptInterface(TvCacheBridge(webView), "__HG_CACHE__")
    webView.addJavascriptInterface(TvAppBridge(), "__HG_ANDROID__")
    deliverDeepLink()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    captureDeepLink(intent)
  }

  override fun onStart() {
    super.onStart()
    if (webViewTimersPaused) {
      webViewTimersPaused = false
      try { mainWebView?.resumeTimers() } catch (_: Throwable) {}
    }
  }

  override fun onResume() {
    super.onResume()
    if (webViewTimersPaused) {
      webViewTimersPaused = false
      try { mainWebView?.resumeTimers() } catch (_: Throwable) {}
    }
    if (pendingUpdateInstall) {
      pendingUpdateInstall = false
      if (canRequestInstall()) {
        val apk = cachedUpdateFile()
        if (apk != null && apk.isFile && apk.length() > 4L) {
          try {
            launchPackageInstaller(apk)
          } catch (_: Exception) {}
        }
      }
    }
  }

  override fun onStop() {
    if (::browserFetchClient.isInitialized) {
      browserFetchClient.pauseIdleSessions()
    }
    if (!isFinishing && !isDestroyed) {
      mainWebView?.let { wv ->
        try { wv.onPause() } catch (_: Throwable) {}
        if (!webViewTimersPaused) {
          webViewTimersPaused = true
          try { wv.pauseTimers() } catch (_: Throwable) {}
        }
      }
    }
    super.onStop()
  }

  override fun onDestroy() {
    webViewTimersPaused = false
    if (::browserFetchClient.isInitialized) {
      browserFetchClient.destroy()
    }
    mainWebView = null
    super.onDestroy()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    browserFetchClient = BrowserFetchClient(
      activity = this,
      webViewProvider = { mainWebView },
      allowInteractive = false,
    )
    captureDeepLink(intent)

    try {
      // Android 15/16 can enforce edge-to-edge. Give the native content container
      // sole ownership of reported system-bar, cutout and keyboard insets instead
      // of relying on decor fitting or interpreting a zero cutout as no bars.
      WindowCompat.setDecorFitsSystemWindows(window, false)
      val content = findViewById<View>(android.R.id.content) ?: return
      content.fitsSystemWindows = false
      ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
        val safe = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or
            WindowInsetsCompat.Type.displayCutout() or
            WindowInsetsCompat.Type.ime()
        )
        view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
        // The WebView already occupies the fitted content area. Do not expose the
        // same insets again as CSS safe-area padding inside that smaller viewport.
        WindowInsetsCompat.CONSUMED
      }
      ViewCompat.requestApplyInsets(content)
    } catch (_: Throwable) {}
  }
}
