package com.dsc.android

import android.content.Context
import androidx.core.content.FileProvider
import com.dsc.android.update.InstalledBuild
import com.dsc.android.update.UpdateChannel
import com.dsc.android.update.UpdateFeedRepository
import com.dsc.android.update.retryAt
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DeviceUpdatesTest {
  private val context: Context get() = RuntimeEnvironment.getApplication()
  private val prefs get() = context.getSharedPreferences("device_updates", Context.MODE_PRIVATE)
  @Before fun clearPreferences() { prefs.edit().clear().commit() }
  private fun release(version: String, preview: Boolean) = """{"tag_name":"v$version","html_url":"https://github.com/IGNGserver/guanlan-monitor/releases/tag/v$version","draft":false,"prerelease":$preview,"assets":[{"name":"DeviceStateConsole-Android-v$version.apk","size":100,"state":"uploaded","browser_download_url":"https://github.com/IGNGserver/guanlan-monitor/releases/download/v$version/DeviceStateConsole-Android-v$version.apk","digest":"sha256:${"a".repeat(64)}"}]}"""
  private fun feed() = """{"schemaVersion":1,"repository":"IGNGserver/guanlan-monitor","generatedAt":"2026-10-25T12:00:00Z","releases":[${release("999.0.0", false)},${release("999.1.0", true)}]}"""

  @Test fun selectionAndEtagWorkWithoutHubCredentials() = runTest {
    var calls = 0
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      calls++
      assertEquals("raw.githubusercontent.com", chain.request().url.host)
      assertNull(chain.request().header("Authorization")); assertNull(chain.request().header("Cookie"))
      if (calls == 2) assertEquals("\"feed1\"", chain.request().header("If-None-Match"))
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("fixture")
        .code(if (calls == 1) 200 else 304).header("ETag", "\"feed1\"").body((if (calls == 1) feed() else "").toResponseBody()).build()
    }.build()
    val service = DeviceUpdates(context, client)
    service.channel = "stable"
    assertEquals("999.0.0", service.check(true).latestVersion)
    service.channel = "preview"
    assertEquals("999.1.0", service.check(true).latestVersion)
    assertEquals(1, calls)
    prefs.edit().putLong("nextRequest", 0).putLong("nextAuto", 0).commit()
    assertEquals("999.1.0", DeviceUpdates(context, client).check(true).latestVersion)
    assertEquals(2, calls)
  }

  @Test fun retryAfterSurvivesRestartAndOversizedFeedIsRejected() = runTest {
    var calls = 0
    val limited = OkHttpClient.Builder().addInterceptor { chain -> calls++
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("limited").code(429).header("Retry-After", "3600").body("".toResponseBody()).build()
    }.build()
    assertFalse(DeviceUpdates(context, limited).check(true).available)
    assertFalse(DeviceUpdates(context, limited).check(true).available)
    assertEquals(1, calls)
    assertTrue(prefs.getLong("nextRequest", 0) > System.currentTimeMillis() + 3500_000)
    prefs.edit().clear().commit()
    val large = OkHttpClient.Builder().addInterceptor { chain -> Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("large").code(200).body(" ".repeat(4 * 1024 * 1024 + 1).toResponseBody()).build() }.build()
    assertFalse(DeviceUpdates(context, large).check(true).available)
    assertNull(prefs.getString("feed", null))
  }

  @Test fun corruptCacheDropsEtagAndAnOversizedResponseRetainsGoodData() = runTest {
    var calls = 0
    prefs.edit().putString("feed", "invalid").putString("etag", "stale").commit()
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      calls++
      val response = Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("fixture")
      if (calls == 1) {
        assertNull(chain.request().header("If-None-Match"))
        response.header("ETag", "first").body(feed().toResponseBody()).build()
      } else {
        assertEquals("first", chain.request().header("If-None-Match"))
        response.header("ETag", "second").body("x".repeat(4 * 1024 * 1024 + 1).toResponseBody()).build()
      }
    }.build()
    val service = DeviceUpdates(context, client)
    service.channel = "stable"
    val first = service.inspect(true)
    assertFalse(first.fromCache)
    prefs.edit().putLong("nextRequest", 0).commit()
    val second = service.inspect(true)
    assertTrue(second.fromCache)
    assertEquals("999.0.0", second.info.latestVersion)
    assertNotNull(second.retryAt)
    assertEquals(first.checkedAt, second.checkedAt)
    assertEquals(feed(), prefs.getString("feed", null))
    assertEquals("first", prefs.getString("etag", null))
  }

  @Test fun channelAliasesMigrateAndInvalidPreferencesFailClosed() {
    val updates = DeviceUpdates(context)
    assertEquals(if (BuildConfig.RELEASE_CHANNEL == "stable") "stable" else "preview", updates.channel)
    for (channel in listOf("test", "preview", "prerelease")) {
      prefs.edit().putString("channel", channel).commit()
      assertEquals("preview", updates.channel)
      assertEquals("preview", prefs.getString("channel", null))
    }
    prefs.edit().putString("channel", "invalid").commit()
    assertEquals("stable", updates.channel)
    assertEquals("stable", prefs.getString("channel", null))
    prefs.edit().putInt("channel", 2).commit()
    assertEquals("stable", updates.channel)
    assertEquals("stable", prefs.getString("channel", null))
  }

  @Test fun concurrentChecksShareOneIndexButSelectForEachSubscription() = runTest {
    var time = 1_800_000_000_000L
    var calls = 0
    val client = OkHttpClient.Builder().addInterceptor { chain ->
      ++calls
      val builder = Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("fixture")
      if (calls == 1) builder.header("ETag", "old")
      if (calls == 2) assertEquals("old", chain.request().header("If-None-Match"))
      if (calls == 3) assertNull(chain.request().header("If-None-Match"))
      builder.code(200).body(feed().toResponseBody()).build()
    }.build()
    val repository = UpdateFeedRepository(prefs, client, now = { time }, jitter = { 1_000L })
    val installed = InstalledBuild("3.0.193", 3_000_193L, UpdateChannel.Stable)
    val stable = async { repository.load(true, installed, UpdateChannel.Stable) }
    val preview = async { repository.load(true, installed, UpdateChannel.Prerelease) }
    assertEquals("999.0.0", stable.await().info.latestVersion)
    assertEquals("999.1.0", preview.await().info.latestVersion)
    assertEquals(1, calls)
    time += 6 * 3600_000L
    assertTrue(repository.load(false, installed, UpdateChannel.Stable).fromCache)
    assertEquals(1, calls)
    time += 1_000L
    assertFalse(repository.load(false, installed, UpdateChannel.Stable).fromCache)
    assertNull(prefs.getString("etag", null))
    time += 60_000L
    repository.load(true, installed, UpdateChannel.Stable)
    assertEquals(3, calls)
  }

  @Test fun serverCooldownAcceptsDatesAndHonorsTheLaterDeadline() {
    val now = java.time.Instant.parse("2026-12-23T00:00:00Z").toEpochMilli()
    assertEquals(now + 120_000, retryAt(now, "Wed, 23 Dec 2026 00:02:00 GMT", null))
    assertEquals(now + 3600_000, retryAt(now, "120", (now / 1000 + 3600).toString()))
    assertEquals(0L, retryAt(now, "-1", Long.MAX_VALUE.toString()))
  }

  @Test fun packageRedirectsRejectInsecureOrUntrustedDestinations() {
    var calls = 0
    val client = OkHttpClient.Builder().followRedirects(false).addInterceptor { chain -> calls++
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("redirect").code(302)
        .header("Location", "http://evil.invalid/package.apk").body("".toResponseBody()).build()
    }.build()
    val source = object : DeviceUpdateSource {
      override var channel = "preview"
      override val downloadClient = client
      override suspend fun check(manual: Boolean) = UpdateInfoDto()
      override fun validatePackage(file: File, update: UpdateInfoDto) {}
    }
    assertThrows(IllegalStateException::class.java) { source.openDownload("https://github.com/IGNGserver/guanlan-monitor/releases/download/v1.0.0/package.apk") }
    assertEquals(1, calls)
    assertThrows(IllegalStateException::class.java) { source.openDownload("http://github.com/IGNGserver/guanlan-monitor/releases/download/v1.0.0/package.apk") }
    assertEquals(1, calls)
  }

  @Test fun onlyVerifiedUpdateDirectoryIsShareable() {
    fun share(path: String) = FileProvider.getUriForFile(
      context, "${context.packageName}.fileprovider", context.cacheDir.resolve(path)
    )
    assertEquals("content", share("updates/verified/test.apk").scheme)
    for (privatePath in listOf("private.json", "updates/unverified.apk", "updates/download.part", "updates/verified/../staging.apk")) {
      assertThrows(IllegalArgumentException::class.java) { share(privatePath) }
    }
  }
}
