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
   * Read Android 14+ (API 34+) native Material 3 semantic color roles for the requested polarity
   * (`"dark"` or `"light"`). Resolved by system resource name so the bridge compiles cleanly across
   * any compileSdk while automatically inheriting system contrast levels and wallpaper styles
   * (Tonal Spot, Monochrome, Vibrant, Expressive) on API 34+ devices.
   */
  private fun readSemanticScheme(context: Context, suffix: String): JSONObject? {
    if (Build.VERSION.SDK_INT < 34) return null
    val roles = arrayOf(
      "primary" to "system_primary_",
      "onPrimary" to "system_on_primary_",
      "primaryContainer" to "system_primary_container_",
      "onPrimaryContainer" to "system_on_primary_container_",
      "secondary" to "system_secondary_",
      "onSecondary" to "system_on_secondary_",
      "secondaryContainer" to "system_secondary_container_",
      "onSecondaryContainer" to "system_on_secondary_container_",
      "tertiary" to "system_tertiary_",
      "onTertiary" to "system_on_tertiary_",
      "tertiaryContainer" to "system_tertiary_container_",
      "onTertiaryContainer" to "system_on_tertiary_container_",
      "surface" to "system_surface_",
      "surfaceDim" to "system_surface_dim_",
      "surfaceBright" to "system_surface_bright_",
      "surfaceContainerLowest" to "system_surface_container_lowest_",
      "surfaceContainerLow" to "system_surface_container_low_",
      "surfaceContainer" to "system_surface_container_",
      "surfaceContainerHigh" to "system_surface_container_high_",
      "surfaceContainerHighest" to "system_surface_container_highest_",
      "onSurface" to "system_on_surface_",
      "onSurfaceVariant" to "system_on_surface_variant_",
      "outline" to "system_outline_",
      "outlineVariant" to "system_outline_variant_",
      "error" to "system_error_",
      "onError" to "system_on_error_",
      "errorContainer" to "system_error_container_",
      "onErrorContainer" to "system_on_error_container_",
    )
    val resources = context.resources
    val out = JSONObject()
    for ((key, prefix) in roles) {
      @Suppress("DiscouragedApi")
      val resId = resources.getIdentifier(prefix + suffix, "color", "android")
      if (resId != 0) {
        try {
          out.put(key, hexColor(context, resId))
        } catch (_: Throwable) {}
      }
    }
    return if (out.length() > 0) out else null
  }

  /**
   * Read the current Monet system tonal palette (and API 34+ M3 semantic schemes) as JSON.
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
          "400" to android.R.color.system_accent2_400,
          "500" to android.R.color.system_accent2_500,
          "600" to android.R.color.system_accent2_600,
          "700" to android.R.color.system_accent2_700,
          "800" to android.R.color.system_accent2_800,
          "900" to android.R.color.system_accent2_900,
        ),
      )
      val accent3 = readTones(
        context,
        arrayOf(
          "10" to android.R.color.system_accent3_10,
          "50" to android.R.color.system_accent3_50,
          "100" to android.R.color.system_accent3_100,
          "200" to android.R.color.system_accent3_200,
          "300" to android.R.color.system_accent3_300,
          "400" to android.R.color.system_accent3_400,
          "500" to android.R.color.system_accent3_500,
          "600" to android.R.color.system_accent3_600,
          "700" to android.R.color.system_accent3_700,
          "800" to android.R.color.system_accent3_800,
          "900" to android.R.color.system_accent3_900,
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
      val payload = JSONObject()
        .put("supported", true)
        .put("api", Build.VERSION.SDK_INT)
        .put("accent1", accent1)
        .put("accent2", accent2)
        .put("accent3", accent3)
        .put("neutral1", neutral1)
        .put("neutral2", neutral2)
      readSemanticScheme(context, "dark")?.let { payload.put("schemeDark", it) }
      readSemanticScheme(context, "light")?.let { payload.put("schemeLight", it) }
      payload.toString()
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
