package com.hghubx.app

import android.app.Service
import android.app.UiModeManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.ResultReceiver
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

internal object BrowserFetchPolicy {
  private var suffixReady = false

  fun ensureIsolatedDataDir() {
    if (suffixReady) return
    suffixReady = true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      try {
        WebView.setDataDirectorySuffix("source_browser")
      } catch (_: Throwable) {
        // Already configured in this `:source_browser` process.
      }
    }
  }

  fun isTvDevice(context: Context): Boolean {
    val uiMode = context.getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
    if (uiMode != null && uiMode.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION) {
      return true
    }
    return context.packageManager?.hasSystemFeature(PackageManager.FEATURE_LEANBACK) == true
  }

  fun isBlockedHost(rawHost: String?): Boolean {
    val host = rawHost?.trim()?.lowercase()?.trimEnd('.') ?: return true
    if (host.isEmpty()) return true
    if (host == "localhost" || host.endsWith(".localhost") ||
      host == "local" || host.endsWith(".local") ||
      host == "internal" || host.endsWith(".internal") ||
      host == "home.arpa" || host.endsWith(".home.arpa") ||
      host.contains(":")
    ) {
      return true
    }
    val parts = host.split('.')
    if (parts.size == 4 && parts.all { it.length in 1..3 && it.all(Char::isDigit) }) {
      val o = parts.map { it.toIntOrNull() ?: return true }
      if (o.any { it !in 0..255 }) return true
      if (o[0] == 198 && (o[1] == 18 || o[1] == 19)) return false
      if (o[0] == 0 || o[0] == 10 || o[0] == 127) return true
      if (o[0] == 169 && o[1] == 254) return true
      if (o[0] == 172 && o[1] in 16..31) return true
      if (o[0] == 192 && o[1] == 168) return true
      if (o[0] == 100 && o[1] in 64..127) return true
      if (o[0] >= 224) return true
    }
    return false
  }

  private fun originMatches(uri: Uri, entry: String): Boolean {
    val trimmed = entry.trim().trimEnd('/')
    if (trimmed.isEmpty()) return false
    val lower = trimmed.lowercase()
    val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
    if (host.isEmpty()) return false
    if (lower.startsWith("https://*.")) {
      if (uri.port != -1 && uri.port != 443) return false
      val base = lower.removePrefix("https://*.").trimEnd('.')
      if (base.isEmpty()) return false
      val suffix = ".$base"
      if (host.length <= suffix.length || !host.endsWith(suffix)) return false
      val sub = host.substring(0, host.length - suffix.length)
      return sub.isNotEmpty() && !sub.startsWith('.') && !sub.endsWith('.')
    }
    val allowed = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return false
    if (!allowed.scheme.equals("https", ignoreCase = true)) return false
    val allowedHost = allowed.host?.lowercase()?.trimEnd('.') ?: return false
    if (host != allowedHost) return false
    val targetPort = if (uri.port == -1) 443 else uri.port
    val allowedPort = if (allowed.port == -1) 443 else allowed.port
    return targetPort == allowedPort
  }

  fun isUrlAllowed(rawUrl: String?, origins: List<String>, isMainFrame: Boolean): Boolean {
    val trimmed = rawUrl?.trim().orEmpty()
    if (trimmed == "about:blank") return true
    val uri = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return false
    if (!uri.scheme.equals("https", ignoreCase = true)) return false
    if (!uri.userInfo.isNullOrEmpty()) return false
    if (isBlockedHost(uri.host)) return false
    val lowerHost = uri.host?.lowercase().orEmpty()
    if (!isMainFrame && lowerHost == "challenges.cloudflare.com" && (uri.port == -1 || uri.port == 443)) {
      return true
    }
    return origins.any { originMatches(uri, it) }
  }

  fun looksLikeChallenge(status: Int, title: String, html: String): Boolean {
    val t = title.trim().lowercase()
    if (t.contains("just a moment") ||
      t.contains("attention required") ||
      t.contains("checking your browser") ||
      t.contains("请稍候") ||
      t.contains("安全检查") ||
      t.contains("ddos-guard")
    ) {
      return true
    }
    val h = (if (html.length > 32768) html.substring(0, 32768) else html).lowercase()
    if (h.contains("__cf_chl_opt") ||
      h.contains("cf-browser-verification") ||
      h.contains("cf_chl_prog") ||
      h.contains("cdn-cgi/challenge-platform") ||
      h.contains("challenges.cloudflare.com/turnstile") ||
      h.contains("id=\"challenge-running\"") ||
      h.contains("id=\"challenge-stage\"") ||
      h.contains("id=\"cf-challenge-running\"")
    ) {
      return true
    }
    if ((status == 403 || status == 429 || status == 503) &&
      (h.contains("verify you are human") ||
        h.contains("enable javascript and cookies to continue") ||
        h.contains("cf-turnstile") ||
        h.contains("h-captcha") ||
        h.contains("g-recaptcha"))
    ) {
      return true
    }
    return false
  }

  fun buildSnapshotScript(waitForSelector: String?): String {
    val selJson = if (waitForSelector.isNullOrBlank()) "null" else JSONObject.quote(waitForSelector)
    return "(function(sel){try{var d=document.documentElement;var h=d?d.outerHTML:'';var oversized=h.length>2162688;var found=!sel;if(sel){try{found=Boolean(document.querySelector(sel));}catch(_){found=false;}}return JSON.stringify({url:String(location.href||''),title:String(document.title||''),readyState:String(document.readyState||''),html:oversized?'':h,selectorFound:found,oversized:oversized});}catch(e){return JSON.stringify({url:'',title:'',readyState:'',html:'',selectorFound:false,oversized:false});}})($selJson)"
  }

  fun unwrapEvalJson(raw: String?): JSONObject? {
    if (raw.isNullOrBlank() || raw == "null") return null
    return try {
      val first = JSONTokener(raw).nextValue()
      when (first) {
        is String -> JSONObject(first)
        is JSONObject -> first
        else -> null
      }
    } catch (_: Throwable) {
      null
    }
  }

  fun readCookiesObject(url: String): JSONObject {
    val out = JSONObject()
    val raw = runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull() ?: return out
    for (part in raw.split(';')) {
      val item = part.trim()
      val eq = item.indexOf('=')
      if (eq <= 0) continue
      val name = item.substring(0, eq).trim()
      val value = item.substring(eq + 1).trim()
      if (name.isNotEmpty() && value.isNotEmpty()) {
        out.put(name, value)
      }
    }
    return out
  }

  fun injectCookies(url: String, cookiesObj: JSONObject?) {
    if (cookiesObj == null || cookiesObj.length() == 0) return
    val cm = runCatching { CookieManager.getInstance() }.getOrNull() ?: return
    cm.setAcceptCookie(true)
    val keys = cookiesObj.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      val v = cookiesObj.optString(k, "")
      if (k.isNotEmpty() && v.isNotEmpty()) {
        cm.setCookie(url, "$k=$v; Path=/; Secure")
      }
    }
    runCatching { cm.flush() }
  }

  fun configureWebView(wv: WebView) {
    wv.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      databaseEnabled = false
      allowFileAccess = false
      allowContentAccess = false
      setSupportMultipleWindows(false)
      javaScriptCanOpenWindowsAutomatically = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      mediaPlaybackRequiresUserGesture = true
    }
    runCatching {
      CookieManager.getInstance().setAcceptCookie(true)
      CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true)
    }
  }

  fun buildResultJson(
    ok: Boolean,
    status: Int,
    url: String,
    html: String = "",
    cookies: JSONObject = JSONObject(),
    oversized: Boolean = false,
    error: String? = null,
  ): String {
    val obj = JSONObject()
    obj.put("ok", ok)
    obj.put("status", status)
    obj.put("url", url)
    obj.put("html", html)
    obj.put("cookies", cookies)
    obj.put("oversized", oversized)
    if (!error.isNullOrEmpty()) obj.put("error", error)
    return obj.toString()
  }
}

class SourceBrowserFetchService : Service() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var activeWebView: WebView? = null
  private var activePoll: Runnable? = null

  override fun onCreate() {
    BrowserFetchPolicy.ensureIsolatedDataDir()
    super.onCreate()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val action = intent?.action ?: return START_NOT_STICKY
    if (action == ACTION_CLEAR) {
      clearIsolatedStorage()
      stopSelf()
      return START_NOT_STICKY
    }
    if (action != ACTION_FETCH) {
      return START_NOT_STICKY
    }
    val payloadJson = intent.getStringExtra(EXTRA_PAYLOAD) ?: return START_NOT_STICKY
    val receiver = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(EXTRA_RECEIVER, ResultReceiver::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableExtra(EXTRA_RECEIVER)
    } ?: return START_NOT_STICKY

    startFetch(payloadJson, receiver)
    return START_NOT_STICKY
  }

  private fun clearIsolatedStorage() {
    activePoll?.let { mainHandler.removeCallbacks(it) }
    activePoll = null
    activeWebView?.let { wv ->
      runCatching {
        wv.stopLoading()
        wv.clearHistory()
        wv.clearCache(true)
        wv.destroy()
      }
    }
    activeWebView = null
    runCatching {
      CookieManager.getInstance().removeAllCookies(null)
      CookieManager.getInstance().flush()
    }
    runCatching { WebStorage.getInstance().deleteAllData() }
  }

  private fun deliver(receiver: ResultReceiver, resultJson: String) {
    val bundle = Bundle().apply { putString(EXTRA_RESULT_JSON, resultJson) }
    receiver.send(RESULT_OK, bundle)
  }

  private fun startFetch(payloadJson: String, receiver: ResultReceiver) {
    val obj = runCatching { JSONObject(payloadJson) }.getOrNull()
    if (obj == null) {
      deliver(receiver, BrowserFetchPolicy.buildResultJson(false, 0, "", error = "error.sourceBrowserFetchFailed"))
      return
    }
    val url = obj.optString("url", "").trim()
    val title = obj.optString("title", "").trim()
    val originsArr = obj.optJSONArray("allowedOrigins") ?: JSONArray()
    val origins = buildList {
      for (i in 0 until originsArr.length()) {
        val item = originsArr.optString(i, "").trim()
        if (item.isNotEmpty()) add(item)
      }
    }
    val timeoutMs = obj.optLong("timeoutMs", 15000L).coerceIn(5000L, 30000L)
    val waitMs = obj.optLong("waitMs", 0L).coerceIn(0L, 5000L)
    val waitForSelector = obj.optString("waitForSelector", "").trim().takeIf { it.isNotEmpty() }
    val interactive = obj.optBoolean("interactive", true)

    if (url.isEmpty() || !BrowserFetchPolicy.isUrlAllowed(url, origins, true)) {
      deliver(receiver, BrowserFetchPolicy.buildResultJson(false, 0, url, error = "error.sourceBrowserFetchFailed"))
      return
    }

    activePoll?.let { mainHandler.removeCallbacks(it) }
    activePoll = null

    val wv = activeWebView ?: WebView(applicationContext).also {
      BrowserFetchPolicy.configureWebView(it)
      activeWebView = it
    }
    BrowserFetchPolicy.injectCookies(url, obj.optJSONObject("cookies"))

    var settled = false
    var loadFinished = false
    var lastStatus = 0
    var challengeFirstSeen = 0L
    val startMs = System.currentTimeMillis()
    val deadlineMs = startMs + timeoutMs
    val snapshotScript = BrowserFetchPolicy.buildSnapshotScript(waitForSelector)

    fun finish(resultJson: String) {
      if (settled) return
      settled = true
      activePoll?.let { mainHandler.removeCallbacks(it) }
      activePoll = null
      deliver(receiver, resultJson)
    }

    wv.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val target = request?.url?.toString()
        val isMain = request?.isForMainFrame ?: true
        return !BrowserFetchPolicy.isUrlAllowed(target, origins, isMain)
      }

      override fun onReceivedHttpError(
        view: WebView?,
        request: WebResourceRequest?,
        errorResponse: WebResourceResponse?,
      ) {
        if (request?.isForMainFrame == true && errorResponse != null) {
          lastStatus = errorResponse.statusCode
        }
      }

      override fun onReceivedError(
        view: WebView?,
        request: WebResourceRequest?,
        error: WebResourceError?,
      ) {
        if (request?.isForMainFrame == true && lastStatus == 0) {
          lastStatus = 502
        }
      }

      override fun onPageFinished(view: WebView?, finishedUrl: String?) {
        loadFinished = true
      }
    }

    val poller = object : Runnable {
      override fun run() {
        if (settled) return
        val now = System.currentTimeMillis()
        if (now >= deadlineMs) {
          finish(BrowserFetchPolicy.buildResultJson(false, lastStatus, url, error = "error.sourceBrowserFetchTimeout"))
          return
        }
        if (!loadFinished && (now - startMs) < 1500L) {
          mainHandler.postDelayed(this, 450L)
          return
        }
        wv.evaluateJavascript(snapshotScript) { raw ->
          if (settled) return@evaluateJavascript
          val snap = BrowserFetchPolicy.unwrapEvalJson(raw)
          if (snap == null) {
            mainHandler.postDelayed(this, 450L)
            return@evaluateJavascript
          }
          val oversized = snap.optBoolean("oversized", false)
          val finalUrl = snap.optString("url", "")
          val pageTitle = snap.optString("title", "")
          val ready = snap.optString("readyState", "")
          val html = snap.optString("html", "")
          val selectorFound = snap.optBoolean("selectorFound", true)

          if (oversized) {
            finish(BrowserFetchPolicy.buildResultJson(false, if (lastStatus > 0) lastStatus else 200, finalUrl, oversized = true))
            return@evaluateJavascript
          }
          if (finalUrl.isEmpty() || finalUrl == "about:blank" || (ready != "complete" && ready != "interactive")) {
            mainHandler.postDelayed(this, 450L)
            return@evaluateJavascript
          }

          if (BrowserFetchPolicy.looksLikeChallenge(lastStatus, pageTitle, html)) {
            val tNow = System.currentTimeMillis()
            if (challengeFirstSeen == 0L) {
              challengeFirstSeen = tNow
              mainHandler.postDelayed(this, 450L)
              return@evaluateJavascript
            }
            if ((tNow - challengeFirstSeen) < 2500L) {
              mainHandler.postDelayed(this, 450L)
              return@evaluateJavascript
            }
            if (!interactive) {
              finish(BrowserFetchPolicy.buildResultJson(false, lastStatus, finalUrl, error = "error.sourceBrowserFetchTimeout"))
              return@evaluateJavascript
            }
            if (BrowserFetchPolicy.isTvDevice(applicationContext)) {
              finish(
                BrowserFetchPolicy.buildResultJson(
                  false,
                  lastStatus,
                  finalUrl,
                  error = "error.sourceBrowserFetchInteractiveUnsupportedTv",
                ),
              )
              return@evaluateJavascript
            }
            // Escalate to visible interactive Activity in the same `:source_browser` process so
            // the user completes verification directly and shares the isolated CookieManager.
            settled = true
            activePoll?.let { mainHandler.removeCallbacks(it) }
            activePoll = null
            val actIntent = Intent(applicationContext, SourceBrowserFetchActivity::class.java).apply {
              addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
              putExtra(EXTRA_PAYLOAD, payloadJson)
              putExtra(EXTRA_RECEIVER, receiver)
              putExtra(EXTRA_TITLE, title)
            }
            try {
              startActivity(actIntent)
            } catch (_: Throwable) {
              deliver(receiver, BrowserFetchPolicy.buildResultJson(false, lastStatus, finalUrl, error = "error.sourceBrowserFetchUnavailable"))
            }
            return@evaluateJavascript
          }

          if (!selectorFound) {
            mainHandler.postDelayed(this, 450L)
            return@evaluateJavascript
          }

          if (waitMs > 0L) {
            mainHandler.postDelayed({
              if (settled) return@postDelayed
              wv.evaluateJavascript(snapshotScript) { raw2 ->
                val s2 = BrowserFetchPolicy.unwrapEvalJson(raw2)
                val fUrl = s2?.optString("url", finalUrl).takeUnless { it.isNullOrEmpty() } ?: finalUrl
                val fHtml = s2?.optString("html", html) ?: html
                val fOver = s2?.optBoolean("oversized", false) ?: false
                val cookies = BrowserFetchPolicy.readCookiesObject(fUrl)
                finish(BrowserFetchPolicy.buildResultJson(true, if (lastStatus > 0) lastStatus else 200, fUrl, fHtml, cookies, fOver))
              }
            }, waitMs)
            return@evaluateJavascript
          }

          val cookies = BrowserFetchPolicy.readCookiesObject(finalUrl)
          finish(BrowserFetchPolicy.buildResultJson(true, if (lastStatus > 0) lastStatus else 200, finalUrl, html, cookies, false))
        }
      }
    }

    activePoll = poller
    wv.loadUrl(url)
    mainHandler.postDelayed(poller, 450L)
  }

  override fun onDestroy() {
    activePoll?.let { mainHandler.removeCallbacks(it) }
    activePoll = null
    super.onDestroy()
  }

  companion object {
    const val ACTION_FETCH = "com.hghubx.app.action.BROWSER_FETCH"
    const val ACTION_CLEAR = "com.hghubx.app.action.BROWSER_FETCH_CLEAR"
    const val EXTRA_PAYLOAD = "payload"
    const val EXTRA_RECEIVER = "receiver"
    const val EXTRA_RESULT_JSON = "resultJson"
    const val EXTRA_TITLE = "title"
    const val RESULT_OK = 1

    fun enqueueFetch(context: Context, payloadJson: String, receiver: ResultReceiver): Boolean {
      return try {
        val intent = Intent(context, SourceBrowserFetchService::class.java).apply {
          action = ACTION_FETCH
          putExtra(EXTRA_PAYLOAD, payloadJson)
          putExtra(EXTRA_RECEIVER, receiver)
        }
        context.startService(intent) != null
      } catch (_: Throwable) {
        false
      }
    }

    fun clearSessions(context: Context) {
      try {
        val intent = Intent(context, SourceBrowserFetchService::class.java).apply {
          action = ACTION_CLEAR
        }
        context.startService(intent)
      } catch (_: Throwable) {
        // Service not running or blocked in background.
      }
    }
  }
}

class SourceBrowserFetchActivity : AppCompatActivity() {
  private val handler = Handler(Looper.getMainLooper())
  private var webView: WebView? = null
  private var receiver: ResultReceiver? = null
  private var settled = false
  private var pollTask: Runnable? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    BrowserFetchPolicy.ensureIsolatedDataDir()
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val payloadJson = intent?.getStringExtra(SourceBrowserFetchService.EXTRA_PAYLOAD).orEmpty()
    receiver = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent?.getParcelableExtra(SourceBrowserFetchService.EXTRA_RECEIVER, ResultReceiver::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent?.getParcelableExtra(SourceBrowserFetchService.EXTRA_RECEIVER)
    }

    val obj = runCatching { JSONObject(payloadJson) }.getOrNull()
    val url = obj?.optString("url", "")?.trim().orEmpty()
    val title = intent?.getStringExtra(SourceBrowserFetchService.EXTRA_TITLE)?.trim()
      ?.takeUnless { it.isEmpty() } ?: obj?.optString("title", "")?.trim().orEmpty()
    val originsArr = obj?.optJSONArray("allowedOrigins") ?: JSONArray()
    val origins = buildList {
      for (i in 0 until originsArr.length()) {
        val item = originsArr.optString(i, "").trim()
        if (item.isNotEmpty()) add(item)
      }
    }
    val waitForSelector = obj?.optString("waitForSelector", "")?.trim()?.takeIf { it.isNotEmpty() }

    if (url.isEmpty() || !BrowserFetchPolicy.isUrlAllowed(url, origins, true)) {
      finishWithResult(BrowserFetchPolicy.buildResultJson(false, 0, url, error = "error.sourceBrowserFetchFailed"))
      return
    }

    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }

    val column = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(Color.parseColor("#12141C"))
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }

    val topChrome = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setBackgroundColor(Color.parseColor("#171C24"))
      setPadding(dp(12), dp(8), dp(8), dp(8))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      )
    }

    val titleTv = TextView(this).apply {
      text = title
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    val closeBtn = TextView(this).apply {
      text = "✕"
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      gravity = Gravity.CENTER
      setPadding(dp(12), dp(8), dp(12), dp(8))
      setOnClickListener {
        finishWithResult(BrowserFetchPolicy.buildResultJson(false, 0, url, error = "error.sourceBrowserFetchCancelled"))
      }
    }
    topChrome.addView(titleTv)
    topChrome.addView(closeBtn)
    column.addView(topChrome)

    val wv = WebView(this).apply {
      setBackgroundColor(Color.parseColor("#12141C"))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        0,
        1f,
      )
      BrowserFetchPolicy.configureWebView(this)
    }
    webView = wv
    column.addView(wv)
    setContentView(column)

    ViewCompat.setOnApplyWindowInsetsListener(column) { _, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      topChrome.setPadding(dp(12) + bars.left, bars.top + dp(8), dp(8) + bars.right, dp(8))
      column.setPadding(0, 0, 0, bars.bottom)
      insets
    }

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        finishWithResult(BrowserFetchPolicy.buildResultJson(false, 0, url, error = "error.sourceBrowserFetchCancelled"))
      }
    })

    var lastStatus = 0
    val deadlineMs = System.currentTimeMillis() + 90_000L
    val snapshotScript = BrowserFetchPolicy.buildSnapshotScript(waitForSelector)

    wv.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val target = request?.url?.toString()
        val isMain = request?.isForMainFrame ?: true
        return !BrowserFetchPolicy.isUrlAllowed(target, origins, isMain)
      }

      override fun onReceivedHttpError(
        view: WebView?,
        request: WebResourceRequest?,
        errorResponse: WebResourceResponse?,
      ) {
        if (request?.isForMainFrame == true && errorResponse != null) {
          lastStatus = errorResponse.statusCode
        }
      }
    }

    val poller = object : Runnable {
      override fun run() {
        if (settled || isFinishing || isDestroyed) return
        if (System.currentTimeMillis() >= deadlineMs) {
          finishWithResult(BrowserFetchPolicy.buildResultJson(false, lastStatus, url, error = "error.sourceBrowserFetchTimeout"))
          return
        }
        wv.evaluateJavascript(snapshotScript) { raw ->
          if (settled) return@evaluateJavascript
          val snap = BrowserFetchPolicy.unwrapEvalJson(raw)
          if (snap != null) {
            val oversized = snap.optBoolean("oversized", false)
            val finalUrl = snap.optString("url", "")
            val pageTitle = snap.optString("title", "")
            val ready = snap.optString("readyState", "")
            val html = snap.optString("html", "")
            val selectorFound = snap.optBoolean("selectorFound", true)
            if (oversized) {
              finishWithResult(BrowserFetchPolicy.buildResultJson(false, if (lastStatus > 0) lastStatus else 200, finalUrl, oversized = true))
              return@evaluateJavascript
            }
            if (finalUrl.isNotEmpty() && finalUrl != "about:blank" &&
              (ready == "complete" || ready == "interactive") &&
              !BrowserFetchPolicy.looksLikeChallenge(lastStatus, pageTitle, html) &&
              selectorFound
            ) {
              val cookies = BrowserFetchPolicy.readCookiesObject(finalUrl)
              finishWithResult(BrowserFetchPolicy.buildResultJson(true, if (lastStatus > 0) lastStatus else 200, finalUrl, html, cookies, false))
              return@evaluateJavascript
            }
          }
          handler.postDelayed(this, 500L)
        }
      }
    }
    pollTask = poller
    wv.loadUrl(url)
    handler.postDelayed(poller, 800L)
  }

  private fun finishWithResult(resultJson: String) {
    if (settled) return
    settled = true
    pollTask?.let { handler.removeCallbacks(it) }
    pollTask = null
    receiver?.let { r ->
      val bundle = Bundle().apply { putString(SourceBrowserFetchService.EXTRA_RESULT_JSON, resultJson) }
      r.send(SourceBrowserFetchService.RESULT_OK, bundle)
    }
    receiver = null
    finish()
  }

  override fun onDestroy() {
    if (!settled) {
      finishWithResult(BrowserFetchPolicy.buildResultJson(false, 0, "", error = "error.sourceBrowserFetchCancelled"))
    }
    webView?.let { wv ->
      runCatching {
        wv.stopLoading()
        (wv.parent as? ViewGroup)?.removeView(wv)
        wv.destroy()
      }
    }
    webView = null
    super.onDestroy()
  }

  private fun dp(value: Int): Int {
    return TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      value.toFloat(),
      resources.displayMetrics,
    ).toInt()
  }
}
