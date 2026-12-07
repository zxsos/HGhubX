package com.hghubx.app

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject

class SourceBrowserActivity : AppCompatActivity() {
  private var webView: WebView? = null
  private var backButton: TextView? = null
  private var hostView: TextView? = null
  private var progressBar: ProgressBar? = null
  private var fullscreenContainer: FrameLayout? = null
  private var customVideoView: View? = null
  private var customViewCallback: WebChromeClient.CustomViewCallback? = null
  private var allowedOrigins: List<String> = emptyList()
  private var initialUrl: String = ""
  private var cleanedUp = false

  override fun onCreate(savedInstanceState: Bundle?) {
    ensureIsolatedDataDir()
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val url = intent?.getStringExtra(EXTRA_URL)?.trim().orEmpty()
    val title = intent?.getStringExtra(EXTRA_TITLE)?.trim().orEmpty()
    val origins = intent?.getStringArrayListExtra(EXTRA_ORIGINS)?.toList().orEmpty()
    val backLabel = intent?.getStringExtra(EXTRA_BACK)?.trim().takeUnless { it.isNullOrEmpty() } ?: "Back"
    val reloadLabel = intent?.getStringExtra(EXTRA_RELOAD)?.trim().takeUnless { it.isNullOrEmpty() } ?: "Reload"
    val closeLabel = intent?.getStringExtra(EXTRA_CLOSE)?.trim().takeUnless { it.isNullOrEmpty() } ?: "Close"

    if (url.isEmpty() || origins.isEmpty() || !isUrlAllowed(url, origins, true)) {
      finish()
      return
    }
    initialUrl = url
    allowedOrigins = origins

    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }

    val root = FrameLayout(this).apply {
      setBackgroundColor(Color.parseColor("#12141C"))
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }

    val column = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      )
    }

    val topChrome = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(Color.parseColor("#171C24"))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT,
      )
    }

    val barRow = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      minimumHeight = dp(48)
      setPadding(dp(8), 0, dp(8), 0)
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        dp(48),
      )
    }

    val backBtn = buildActionButton("‹ $backLabel", bold = false).apply {
      isEnabled = false
      alpha = 0.38f
      setOnClickListener {
        val wv = webView
        if (wv != null && wv.canGoBack()) {
          wv.goBack()
        }
      }
    }
    backButton = backBtn
    barRow.addView(backBtn)

    val reloadBtn = buildActionButton(reloadLabel, bold = false).apply {
      setOnClickListener {
        val wv = webView ?: return@setOnClickListener
        if (!wv.url.isNullOrEmpty()) wv.reload() else wv.loadUrl(initialUrl)
      }
    }
    barRow.addView(reloadBtn)

    val centerBox = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      setPadding(dp(8), 0, dp(8), 0)
      layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
    }
    val titleTv = TextView(this).apply {
      text = title
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.END
      gravity = Gravity.CENTER
    }
    val hostTv = TextView(this).apply {
      text = runCatching { Uri.parse(url).host.orEmpty() }.getOrDefault("")
      setTextColor(Color.parseColor("#AEB6C4"))
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
      maxLines = 1
      ellipsize = TextUtils.TruncateAt.MIDDLE
      gravity = Gravity.CENTER
    }
    hostView = hostTv
    centerBox.addView(titleTv)
    centerBox.addView(hostTv)
    barRow.addView(centerBox)

    val closeBtn = buildActionButton(closeLabel, bold = true).apply {
      setOnClickListener { closeAndFinish() }
    }
    barRow.addView(closeBtn)
    topChrome.addView(barRow)

    val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
      max = 100
      progress = 0
      visibility = View.INVISIBLE
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(2))
    }
    progressBar = progress
    topChrome.addView(progress)
    column.addView(topChrome)

    val wv = WebView(this).apply {
      setBackgroundColor(Color.parseColor("#12141C"))
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        0,
        1f,
      )
      settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        mediaPlaybackRequiresUserGesture = false
        setSupportMultipleWindows(false)
        javaScriptCanOpenWindowsAutomatically = false
        allowFileAccess = false
        allowContentAccess = false
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        builtInZoomControls = false
        displayZoomControls = false
        useWideViewPort = true
        loadWithOverviewMode = true
      }
      webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
          val req = request ?: return true
          val target = req.url?.toString().orEmpty()
          return !isUrlAllowed(target, allowedOrigins, req.isForMainFrame)
        }

        @Deprecated("Deprecated in Java")
        override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
          return !isUrlAllowed(url.orEmpty(), allowedOrigins, true)
        }

        override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
          super.doUpdateVisitedHistory(view, url, isReload)
          syncNavState(view)
        }

        override fun onPageFinished(view: WebView?, url: String?) {
          super.onPageFinished(view, url)
          syncNavState(view)
        }
      }
      webChromeClient = object : WebChromeClient() {
        override fun onProgressChanged(view: WebView?, newProgress: Int) {
          val bar = progressBar ?: return
          bar.progress = newProgress
          bar.visibility = if (newProgress >= 99) View.INVISIBLE else View.VISIBLE
        }

        override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
          if (view == null) {
            callback?.onCustomViewHidden()
            return
          }
          if (customVideoView != null) {
            callback?.onCustomViewHidden()
            return
          }
          customVideoView = view
          customViewCallback = callback
          fullscreenContainer?.apply {
            removeAllViews()
            addView(
              view,
              FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
              ),
            )
            visibility = View.VISIBLE
          }
          column.visibility = View.INVISIBLE
          setSystemBarsImmersive(true)
        }

        override fun onHideCustomView() {
          exitVideoFullscreen()
        }
      }
    }
    webView = wv
    try {
      wv.resumeTimers()
    } catch (_: Throwable) {}
    CookieManager.getInstance().apply {
      setAcceptCookie(true)
      setAcceptThirdPartyCookies(wv, true)
    }
    column.addView(wv)
    root.addView(column)

    val fsOverlay = FrameLayout(this).apply {
      setBackgroundColor(Color.BLACK)
      visibility = View.GONE
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      )
    }
    fullscreenContainer = fsOverlay
    root.addView(fsOverlay)

    ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
      topChrome.setPadding(bars.left, bars.top, bars.right, 0)
      column.setPadding(0, 0, 0, bars.bottom)
      insets
    }

    setContentView(root)

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          if (customVideoView != null) {
            exitVideoFullscreen()
            return
          }
          val activeWv = webView
          if (activeWv != null && activeWv.canGoBack()) {
            activeWv.goBack()
            return
          }
          closeAndFinish()
        }
      },
    )

    wv.loadUrl(url)
  }

  private fun buildActionButton(label: String, bold: Boolean): TextView {
    return TextView(this).apply {
      text = label
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      if (bold) {
        typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      }
      gravity = Gravity.CENTER
      minHeight = dp(40)
      setPadding(dp(10), dp(6), dp(10), dp(6))
    }
  }

  private fun syncNavState(view: WebView?) {
    val canBack = view?.canGoBack() == true
    backButton?.apply {
      isEnabled = canBack
      alpha = if (canBack) 1f else 0.38f
    }
    val host = runCatching { Uri.parse(view?.url.orEmpty()).host.orEmpty() }.getOrDefault("")
    if (host.isNotEmpty()) {
      hostView?.text = host
    }
  }

  private fun exitVideoFullscreen() {
    val view = customVideoView ?: return
    fullscreenContainer?.apply {
      removeView(view)
      visibility = View.GONE
    }
    customVideoView = null
    try {
      customViewCallback?.onCustomViewHidden()
    } catch (_: Throwable) {}
    customViewCallback = null
    webView?.parent?.let { (it as? View)?.visibility = View.VISIBLE }
    setSystemBarsImmersive(false)
  }

  private fun setSystemBarsImmersive(immersive: Boolean) {
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    if (immersive) {
      controller.systemBarsBehavior =
        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(WindowInsetsCompat.Type.systemBars())
    } else {
      controller.show(WindowInsetsCompat.Type.systemBars())
      controller.isAppearanceLightStatusBars = false
      controller.isAppearanceLightNavigationBars = false
    }
  }

  private fun closeAndFinish() {
    cleanupWebView()
    finish()
  }

  private fun cleanupWebView() {
    if (cleanedUp) return
    cleanedUp = true
    exitVideoFullscreen()
    val wv = webView
    webView = null
    if (wv != null) {
      try {
        (wv.parent as? ViewGroup)?.removeView(wv)
        wv.stopLoading()
        wv.loadUrl("about:blank")
        wv.clearHistory()
        wv.clearCache(true)
      } catch (_: Throwable) {}
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && isolatedDirApplied) {
          CookieManager.getInstance().removeAllCookies(null)
          CookieManager.getInstance().flush()
          WebStorage.getInstance().deleteAllData()
        } else {
          CookieManager.getInstance().removeSessionCookies(null)
        }
      } catch (_: Throwable) {}
      try {
        wv.destroy()
      } catch (_: Throwable) {}
    }
  }

  override fun onPause() {
    super.onPause()
    val wv = webView
    if (wv != null && !cleanedUp) {
      try {
        wv.onPause()
        wv.pauseTimers()
      } catch (_: Throwable) {}
    }
  }

  override fun onResume() {
    super.onResume()
    val wv = webView
    if (wv != null && !cleanedUp) {
      try {
        wv.resumeTimers()
        wv.onResume()
      } catch (_: Throwable) {}
    }
  }

  override fun onDestroy() {
    cleanupWebView()
    super.onDestroy()
  }

  private fun dp(value: Int): Int {
    return (value * resources.displayMetrics.density + 0.5f).toInt()
  }

  companion object {
    private const val EXTRA_URL = "hg_sb_url"
    private const val EXTRA_TITLE = "hg_sb_title"
    private const val EXTRA_ORIGINS = "hg_sb_origins"
    private const val EXTRA_BACK = "hg_sb_back"
    private const val EXTRA_RELOAD = "hg_sb_reload"
    private const val EXTRA_CLOSE = "hg_sb_close"

    @Volatile private var dataDirInitialized = false
    @Volatile private var isolatedDirApplied = false

    private fun ensureIsolatedDataDir() {
      if (dataDirInitialized) return
      synchronized(this) {
        if (dataDirInitialized) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          try {
            WebView.setDataDirectorySuffix("source_browser")
            isolatedDirApplied = true
          } catch (_: Throwable) {}
        }
        dataDirInitialized = true
      }
    }

    fun launch(context: Context, payloadJson: String): Boolean {
      return try {
        val obj = JSONObject(payloadJson)
        val url = obj.optString("url", "").trim()
        val title = obj.optString("title", "").trim()
        val originsArr = obj.optJSONArray("allowedOrigins") ?: return false
        val origins = ArrayList<String>(originsArr.length())
        for (i in 0 until originsArr.length()) {
          val item = originsArr.optString(i, "").trim()
          if (item.isNotEmpty()) origins.add(item)
        }
        if (url.isEmpty() || origins.isEmpty() || !isUrlAllowed(url, origins, true)) {
          return false
        }
        val labels = obj.optJSONObject("labels")
        val back = labels?.optString("back", "")?.trim().orEmpty()
        val reload = labels?.optString("reload", "")?.trim().orEmpty()
        val close = labels?.optString("close", "")?.trim().orEmpty()

        val intent = Intent(context, SourceBrowserActivity::class.java).apply {
          putExtra(EXTRA_URL, url)
          putExtra(EXTRA_TITLE, title)
          putStringArrayListExtra(EXTRA_ORIGINS, origins)
          putExtra(EXTRA_BACK, back)
          putExtra(EXTRA_RELOAD, reload)
          putExtra(EXTRA_CLOSE, close)
        }
        context.startActivity(intent)
        true
      } catch (_: Throwable) {
        false
      }
    }

    private fun isBlockedHost(rawHost: String?): Boolean {
      val host = rawHost?.lowercase()?.trim('.') ?: return true
      if (host.isEmpty()) return true
      if (host == "localhost" || host.endsWith(".localhost") ||
          host == "local" || host.endsWith(".local") ||
          host == "internal" || host.endsWith(".internal") ||
          host == "home.arpa" || host.endsWith(".home.arpa")) {
        return true
      }
      if (host.contains(':')) return true
      val parts = host.split('.')
      if (parts.size == 4 && parts.all { it.isNotEmpty() && it.length <= 3 && it.all(Char::isDigit) }) {
        val octets = parts.map { it.toIntOrNull() ?: return true }
        if (octets.any { it !in 0..255 }) return true
        if (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19)) return false
        if (octets[0] == 0 || octets[0] == 10 || octets[0] == 127) return true
        if (octets[0] == 169 && octets[1] == 254) return true
        if (octets[0] == 172 && octets[1] in 16..31) return true
        if (octets[0] == 192 && octets[1] == 168) return true
        if (octets[0] == 100 && octets[1] in 64..127) return true
        if (octets[0] >= 224) return true
      }
      return false
    }

    private fun originEntryMatches(uri: Uri, rawEntry: String): Boolean {
      val entry = rawEntry.trim().trimEnd('/')
      if (entry.isEmpty()) return false
      val lowerEntry = entry.lowercase()
      val host = uri.host?.lowercase()?.trim('.') ?: return false
      if (host.isEmpty()) return false
      if (lowerEntry.startsWith("https://*.")) {
        if (uri.port != -1 && uri.port != 443) return false
        val baseDomain = lowerEntry.removePrefix("https://*.").trim('.')
        if (baseDomain.isEmpty()) return false
        val suffix = ".$baseDomain"
        if (host.length <= suffix.length || !host.endsWith(suffix)) return false
        val sub = host.substring(0, host.length - suffix.length)
        return sub.isNotEmpty() && !sub.startsWith('.') && !sub.endsWith('.')
      }
      val allowed = runCatching { Uri.parse(entry) }.getOrNull() ?: return false
      if (allowed.scheme?.lowercase() != "https") return false
      val allowedHost = allowed.host?.lowercase()?.trim('.') ?: return false
      if (host != allowedHost) return false
      val targetPort = if (uri.port == -1) 443 else uri.port
      val allowedPort = if (allowed.port == -1) 443 else allowed.port
      return targetPort == allowedPort
    }

    private fun isAllowedAboutUrl(trimmed: String): Boolean {
      val lower = trimmed.lowercase()
      return lower == "about:blank" ||
        lower.startsWith("about:blank#") ||
        lower.startsWith("about:blank?") ||
        lower == "about:srcdoc" ||
        lower.startsWith("about:srcdoc#") ||
        lower.startsWith("about:srcdoc?")
    }

    private fun isChallengeSubframeUrl(uri: Uri): Boolean {
      if (uri.port != -1 && uri.port != 443) return false
      val host = uri.host?.lowercase()?.trim('.').orEmpty()
      if (host == "challenges.cloudflare.com" || host.endsWith(".challenges.cloudflare.com")) {
        return true
      }
      if (host == "newassets.hcaptcha.com" ||
        host == "assets.hcaptcha.com" ||
        host == "js.hcaptcha.com" ||
        host == "hcaptcha.com"
      ) {
        return true
      }
      val path = uri.path.orEmpty()
      return (host == "www.google.com" ||
        host == "www.recaptcha.net" ||
        host == "www.gstatic.com") &&
        (path == "/recaptcha" || path.startsWith("/recaptcha/"))
    }

    fun isUrlAllowed(rawUrl: String, allowedOrigins: List<String>, isMainFrame: Boolean): Boolean {
      val trimmed = rawUrl.trim()
      if (isAllowedAboutUrl(trimmed)) return true
      if (!isMainFrame && trimmed.lowercase().startsWith("blob:")) {
        val inner = trimmed.substring(5)
        if (inner.startsWith("null/")) return true
        val innerUri = runCatching { Uri.parse(inner) }.getOrNull() ?: return false
        if (innerUri.scheme?.lowercase() != "https") return false
        return isUrlAllowed(inner, allowedOrigins, false)
      }
      val uri = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return false
      if (uri.scheme?.lowercase() != "https") return false
      if (!uri.userInfo.isNullOrEmpty()) return false
      if (isBlockedHost(uri.host)) return false
      if (!isMainFrame && isChallengeSubframeUrl(uri)) {
        return true
      }
      return allowedOrigins.any { originEntryMatches(uri, it) }
    }
  }
}
