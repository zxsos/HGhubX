package com.hghubx.app

import android.app.Activity
import android.content.Context
import android.os.Build
import android.view.Window
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import java.util.Locale
import org.json.JSONObject

/**
 * Android Material You (API 31+) Monet palette reader and system bar light/dark icon controller.
 *
 * Uses only Android platform resources (`android.R.color.system_*`) and AndroidX Core helpers
 * already bundled with the Tauri Android template — zero extra Gradle/Maven dependencies.
 */
object DynamicColorBridge {
  private const val UNSUPPORTED_JSON = """{"supported":false}"""

  fun isSupported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

  private fun hexColor(context: Context, resId: Int): String {
    val color = ContextCompat.getColor(context, resId)
    return String.format(Locale.US, "#%06x", color and 0xFFFFFF)
  }

  private fun readTones(context: Context, entries: Array<Pair<String, Int>>): JSONObject {
    val out = JSONObject()
    for ((tone, resId) in entries) {
      out.put(tone, hexColor(context, resId))
    }
    return out
  }

  /**
   * Read the current Monet system tonal palette as JSON.
   * Returns `{"supported":false}` cleanly on Android < 12 (API < 31) or if lookup fails.
   */
  fun readPaletteJson(context: Context): String {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return UNSUPPORTED_JSON
    return try {
      val accent1 = readTones(
        context,
        arrayOf(
          "10" to android.R.color.system_accent1_10,
          "50" to android.R.color.system_accent1_50,
          "100" to android.R.color.system_accent1_100,
          "200" to android.R.color.system_accent1_200,
          "300" to android.R.color.system_accent1_300,
          "400" to android.R.color.system_accent1_400,
          "500" to android.R.color.system_accent1_500,
          "600" to android.R.color.system_accent1_600,
          "700" to android.R.color.system_accent1_700,
          "800" to android.R.color.system_accent1_800,
          "900" to android.R.color.system_accent1_900,
        ),
      )
      val accent2 = readTones(
        context,
        arrayOf(
          "10" to android.R.color.system_accent2_10,
          "50" to android.R.color.system_accent2_50,
          "100" to android.R.color.system_accent2_100,
          "200" to android.R.color.system_accent2_200,
          "300" to android.R.color.system_accent2_300,
          "500" to android.R.color.system_accent2_500,
          "600" to android.R.color.system_accent2_600,
          "700" to android.R.color.system_accent2_700,
          "800" to android.R.color.system_accent2_800,
          "900" to android.R.color.system_accent2_900,
        ),
      )
      val neutral1 = readTones(
        context,
        arrayOf(
          "0" to android.R.color.system_neutral1_0,
          "10" to android.R.color.system_neutral1_10,
          "50" to android.R.color.system_neutral1_50,
          "100" to android.R.color.system_neutral1_100,
          "200" to android.R.color.system_neutral1_200,
          "700" to android.R.color.system_neutral1_700,
          "800" to android.R.color.system_neutral1_800,
          "900" to android.R.color.system_neutral1_900,
          "1000" to android.R.color.system_neutral1_1000,
        ),
      )
      val neutral2 = readTones(
        context,
        arrayOf(
          "50" to android.R.color.system_neutral2_50,
          "100" to android.R.color.system_neutral2_100,
          "200" to android.R.color.system_neutral2_200,
          "300" to android.R.color.system_neutral2_300,
          "400" to android.R.color.system_neutral2_400,
          "500" to android.R.color.system_neutral2_500,
          "600" to android.R.color.system_neutral2_600,
          "700" to android.R.color.system_neutral2_700,
          "800" to android.R.color.system_neutral2_800,
          "900" to android.R.color.system_neutral2_900,
        ),
      )
      JSONObject()
        .put("supported", true)
        .put("api", Build.VERSION.SDK_INT)
        .put("accent1", accent1)
        .put("accent2", accent2)
        .put("neutral1", neutral1)
        .put("neutral2", neutral2)
        .toString()
    } catch (_: Throwable) {
      UNSUPPORTED_JSON
    }
  }

  /**
   * Synchronize status bar and navigation bar icon contrast with the resolved app theme.
   * Works on all Android versions regardless of Material You support or toggle state.
   */
  fun applySystemBarTheme(window: Window, dark: Boolean) {
    try {
      WindowCompat.getInsetsController(window, window.decorView).apply {
        isAppearanceLightStatusBars = !dark
        isAppearanceLightNavigationBars = !dark
      }
    } catch (_: Throwable) {}
  }

  /**
   * Push the current Monet palette snapshot into the WebView on the UI thread so wallpaper
   * changes and cold-start loads update `window.__HG_DYNAMIC_COLOR__` live.
   */
  fun pushToWebView(activity: Activity, webView: WebView?) {
    if (webView == null || activity.isFinishing || activity.isDestroyed) return
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
      try {
        val quoted = JSONObject.quote(readPaletteJson(activity))
        val js = "(function(){try{var p=JSON.parse($quoted);window.__HG_DYNAMIC_COLOR__=p;" +
          "window.dispatchEvent(new CustomEvent('hg:dynamic-color',{detail:p}));}catch(e){}})();"
        webView.evaluateJavascript(js, null)
      } catch (_: Throwable) {}
    }
  }
}
