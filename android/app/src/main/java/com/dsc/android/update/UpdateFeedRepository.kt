package com.dsc.android.update

import android.content.SharedPreferences
import com.dsc.android.UpdateInfoDto
import java.io.ByteArrayOutputStream
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.ResponseBody

private const val COOL_DOWN = 60_000L
private const val AUTO_INTERVAL = 6 * 3600_000L

/** The cached resource is the public feed, never a channel-specific decision. */
internal class UpdateFeedRepository(
  private val prefs: SharedPreferences,
  client: OkHttpClient,
  private val now: () -> Long = System::currentTimeMillis,
  private val jitter: () -> Long = { Random.nextLong(30 * 60_000L) }
) {
  private val http = client.newBuilder().followRedirects(false).followSslRedirects(false).build()

  suspend fun load(manual: Boolean, installed: InstalledBuild, channel: UpdateChannel): UpdateCheck =
    withContext(Dispatchers.IO) {
      mutex.withLock {
        val time = now()
        val text = runCatching { prefs.getString("feed", null) }.getOrNull()
        val cached = text?.let { runCatching { parseUpdateFeed(it) }.getOrNull() }
        if (cached == null && (prefs.contains("feed") || prefs.contains("etag"))) {
          check(prefs.edit().remove("feed").remove("etag").remove("checkedAt").remove("nextAuto").commit())
        }
        val cachedTag = runCatching { prefs.getString("etag", null) }.getOrNull()
          ?.takeIf { tag -> tag.length in 1..512 && tag.all { it in ' '..'~' } }
        if (cachedTag == null && prefs.contains("etag")) prefs.edit().remove("etag").apply()

        fun previous(warning: String? = null, retry: Long? = null): UpdateCheck {
          if (cached == null) return UpdateCheck(
            info = UpdateInfoDto(
              currentVersion = installed.version, currentChannel = installed.channel.key,
              message = "暂时无法检查更新，请稍后重试"
            ),
            status = CheckState.Failed, retryAt = retry
          )
          return selectAndroidUpdate(cached, installed, channel).copy(
            fromCache = true, checkedAt = prefs.getLong("checkedAt", 0).takeIf { it > 0 },
            retryAt = retry, warning = warning
          )
        }

        val nextRequest = prefs.getLong("nextRequest", 0)
        if (!manual && cached != null && prefs.getInt("failures", 0) == 0 &&
          time < prefs.getLong("nextAuto", 0)) return@withLock previous()
        if (time < nextRequest) return@withLock previous("请稍后再检查，当前显示上次结果", nextRequest)

        check(prefs.edit().putLong("nextRequest", time + COOL_DOWN).commit())
        var serverWait = 0L
        try {
          val builder = Request.Builder().url(FEED_URL).header("Accept", "application/json")
          if (cached != null && cachedTag != null) builder.header("If-None-Match", cachedTag)
          val call = http.newCall(builder.build())
          // The cancellation hook closes the socket even when execute/read is blocked.
          val reply = suspendCancellableCoroutine<Reply> { continuation ->
            continuation.invokeOnCancellation { call.cancel() }
            continuation.resumeWith(runCatching {
              call.execute().use { response ->
                val etag = response.header("ETag")
                when (response.code) {
                  304 -> Reply(requireNotNull(text), requireNotNull(cached), etag ?: cachedTag)
                  200 -> {
                    val payload = readLimited(requireNotNull(response.body))
                    Reply(payload, parseUpdateFeed(payload), etag)
                  }
                  else -> {
                    serverWait = retryAt(time, response.header("Retry-After"), response.header("X-RateLimit-Reset"))
                    error("更新服务暂不可用")
                  }
                }
              }
            })
          }
          currentCoroutineContext().ensureActive()
          val checkedAt = now()
          val result = selectAndroidUpdate(reply.releases, installed, channel)
          check(prefs.edit().putString("feed", reply.body).putString("etag", reply.etag)
            .putInt("failures", 0).putLong("checkedAt", checkedAt)
            .putLong("nextAuto", checkedAt + AUTO_INTERVAL + jitter()).commit())
          result.copy(checkedAt = checkedAt)
        } catch (cancelled: CancellationException) {
          // A cancelled first request must not strand a new subscription without an index.
          if (cached == null) prefs.edit().putLong("nextRequest", nextRequest).apply()
          throw cancelled
        } catch (_: Exception) {
          currentCoroutineContext().ensureActive()
          val failures = (prefs.getInt("failures", 0) + 1).coerceIn(1, 10)
          val retry = maxOf(serverWait, now() + minOf(AUTO_INTERVAL, COOL_DOWN * (1L shl failures)))
          check(prefs.edit().putInt("failures", failures).putLong("nextRequest", retry).commit())
          previous("更新服务暂不可用，显示上次检查结果", retry)
        }
      }
    }

  private data class Reply(val body: String, val releases: List<AndroidRelease>, val etag: String?)

  private fun readLimited(body: ResponseBody): String = body.byteStream().use { input ->
    require(body.contentLength() <= MAX_FEED_BYTES)
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(16 * 1024)
    while (true) {
      val read = input.read(buffer)
      if (read == -1) break
      require(read <= MAX_FEED_BYTES - output.size())
      output.write(buffer, 0, read)
    }
    output.toString("UTF-8")
  }

  private companion object {
    // Multiple activity instances share one preference file and one request budget.
    val mutex = Mutex()
  }
}

internal fun retryAt(now: Long, retryAfter: String?, reset: String?): Long {
  val seconds = retryAfter?.toLongOrNull()?.takeIf { it in 0..(Long.MAX_VALUE - now) / 1000 }
  val date = retryAfter?.let {
    runCatching { ZonedDateTime.parse(it, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli() }.getOrNull()
  }
  val epoch = reset?.toLongOrNull()?.takeIf { it in 0..Long.MAX_VALUE / 1000 }
  return maxOf(seconds?.let { now + it * 1000 } ?: 0, date ?: 0, epoch?.times(1000) ?: 0)
}
