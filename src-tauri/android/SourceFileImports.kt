package com.hghubx.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.JavascriptInterface
import androidx.core.content.IntentCompat
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Holds JSON source files delivered by the system file manager or the share sheet.
 *
 * Reads only what the system granted for this one open/share operation. A message stays queued
 * until the web dialog confirms it through [ack], so a cold start, the startup overlay, the
 * source onboarding page or an Activity recreation does not lose the file.
 */
object SourceFileImports {
  private const val MAX_BYTES = 20 * 1024 * 1024
  private const val MAX_PENDING = 8
  private const val DISPLAY_NAME_LIMIT = 120
  private const val HANDLED_EXTRA = "com.hghubx.app.sourceFileHandled"

  private class Message(
    val id: String,
    val name: String,
    val input: String,
    val error: String,
    val key: String,
  ) {
    fun toJson(): String = JSONObject()
      .put("id", id).put("name", name).put("input", input).put("error", error)
      .toString()
  }

  private val lock = Any()
  private val queue = ArrayDeque<Message>()
  private val pendingReads = HashSet<String>()
  private val worker = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "hghubx-source-file").apply { isDaemon = true }
  }

  fun capture(context: Context, intent: Intent?, notify: () -> Unit) {
    val uri = sourceUri(intent) ?: return
    if (intent == null || intent.getBooleanExtra(HANDLED_EXTRA, false)) return
    // Keep a persistable grant when the provider offers one; this protects the background read
    // across a slow cold start without requiring storage permissions. Providers that only grant a
    // one-shot URI permission simply continue with that temporary grant.
    if ((intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0) {
      runCatching {
        context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
    }
    val key = uri.toString()
    synchronized(lock) {
      // An Activity recreation reuses the same Intent; a file already waiting must not queue twice.
      if (pendingReads.contains(key) || queue.any { it.key == key }) {
        intent.putExtra(HANDLED_EXTRA, true)
        return
      }
      if (queue.size + pendingReads.size >= MAX_PENDING) {
        intent.putExtra(HANDLED_EXTRA, true)
        return
      }
      val id = UUID.randomUUID().toString()
      pendingReads.add(key)
      intent.putExtra(HANDLED_EXTRA, true)
      val appContext = context.applicationContext
      worker.execute {
        val name = displayName(appContext, uri)
        val message = read(appContext, id, name, key, uri)
        synchronized(lock) {
          pendingReads.remove(key)
          queue.addLast(message)
        }
        notify()
      }
    }
  }

  private fun sourceUri(intent: Intent?): Uri? {
    if (intent == null) return null
    val action = intent.action
    if (action != Intent.ACTION_VIEW && action != Intent.ACTION_SEND) return null
    val uri = when (action) {
      Intent.ACTION_SEND -> {
        val streamed = runCatching {
          val list = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
          if (list != null) list.singleOrNull()
          else IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
            ?: intent.clipData?.takeIf { it.itemCount == 1 }?.getItemAt(0)?.uri
        }.getOrNull()
        streamed ?: intent.data
      }
      else -> intent.data
    } ?: return null
    return when (uri.scheme?.lowercase()) {
      "content" -> uri
      "file" -> uri.takeUnless {
        val path = it.path ?: return@takeUnless true
        path.startsWith("/data/") || path.startsWith("/proc/") || path.startsWith("/sys/")
      }
      else -> null
    }
  }

  private fun displayName(context: Context, uri: Uri): String {
    val fallback = Uri.decode(uri.lastPathSegment ?: "").substringAfterLast('/')
    val name = try {
      context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
        ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
    } catch (_: Throwable) {
      null
    }
    return (name ?: fallback).takeIf { it.isNotBlank() }?.take(DISPLAY_NAME_LIMIT) ?: "source.json"
  }

  private fun read(context: Context, id: String, name: String, key: String, uri: Uri): Message {
    val bytes = try {
      val stream: InputStream = context.contentResolver.openInputStream(uri)
        ?: return Message(id, name, "", "read_failed", key)
      stream.use { input ->
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          if (out.size() + count > MAX_BYTES) return Message(id, name, "", "too_large", key)
          out.write(buffer, 0, count)
        }
        out.toByteArray()
      }
    } catch (_: Throwable) {
      return Message(id, name, "", "read_failed", key)
    }
    if (bytes.isEmpty()) return Message(id, name, "", "empty", key)
    val text = try {
      StandardCharsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
        .decode(ByteBuffer.wrap(bytes)).toString()
        .trimStart('\uFEFF').trim()
    } catch (_: CharacterCodingException) {
      return Message(id, name, "", "read_failed", key)
    }
    if (text.startsWith("hghubx-src://") || text.startsWith("hghubx-bundle://")) {
      return Message(id, name, text, "", key)
    }
    if (!text.startsWith("{")) return Message(id, name, "", "invalid_json", key)
    return try {
      JSONObject(text)
      Message(id, name, text, "", key)
    } catch (_: Throwable) {
      Message(id, name, "", "invalid_json", key)
    }
  }

  fun attach(webView: android.webkit.WebView) {
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun peek(): String? = synchronized(lock) { queue.firstOrNull()?.toJson() }

      @JavascriptInterface
      fun ack(id: String) {
        synchronized(lock) {
          queue.firstOrNull()?.takeIf { it.id == id }?.let { queue.removeFirst() }
        }
      }
    }, "__HG_SOURCE_IMPORT__")
  }
}
