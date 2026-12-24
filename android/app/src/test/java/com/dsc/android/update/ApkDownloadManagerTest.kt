package com.dsc.android.update

import com.dsc.android.BuildConfig
import com.dsc.android.DeviceUpdateSource
import com.dsc.android.UpdateInfoDto
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import okhttp3.*
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

internal fun fixtureUpdate(bytes: ByteArray = byteArrayOf(1, 2, 3)): UpdateInfoDto {
  val version = "999.0.1"
  val name = canonicalApkName(version)
  return UpdateInfoDto(
    available = true, currentVersion = BuildConfig.RELEASE_VERSION, latestVersion = version, latestChannel = "stable",
    versionCode = 999_000_001L, releaseTag = "v$version", assetName = name,
    assetUrl = "https://github.com/$UPDATE_REPOSITORY/releases/download/v$version/$name",
    assetSize = bytes.size.toLong(),
    sha256 = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
  )
}

class ApkDownloadManagerTest {
  @get:Rule val temp = TemporaryFolder()

  private class Source(client: OkHttpClient) : DeviceUpdateSource {
    override var channel = "preview"
    override val downloadClient = client
    override suspend fun check(manual: Boolean) = fixtureUpdate()
    var validations = 0
    var reject = false
    override fun validatePackage(file: File, update: UpdateInfoDto) {
      assertTrue(file.isFile)
      assertEquals("apk", file.extension)
      assertEquals(update.assetSize, file.length())
      validations++
      if (reject) error("fixture identity mismatch")
    }
  }

  private fun source(reply: (Interceptor.Chain) -> ResponseBody): Source =
    Source(OkHttpClient.Builder().addInterceptor { chain ->
      assertNull(chain.request().header("Authorization"))
      assertNull(chain.request().header("Cookie"))
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
        .message("fixture").code(200).body(reply(chain)).build()
    }.build())

  private fun unknownLength(bytes: ByteArray) = object : ResponseBody() {
    private val buffer = Buffer().write(bytes)
    override fun contentType(): MediaType? = null
    override fun contentLength() = -1L
    override fun source() = buffer
  }

  @Test fun chunkedDownloadUsesManifestSizeAndRechecksBeforeReuse() = runBlocking {
    val bytes = ByteArray(512 * 1024 + 7) { it.toByte() }
    val info = fixtureUpdate(bytes)
    var requests = 0
    val source = source { requests++; unknownLength(bytes) }
    val manager = ApkDownloadManager(temp.root, source)
    val events = mutableListOf<DownloadProgress>()
    val file = manager.download(1, info) { events += it }
    assertEquals(temp.root.resolve("updates/verified"), file.parentFile)
    assertArrayEquals(bytes, file.readBytes())
    assertTrue(events.any { it.bytes in 1 until bytes.size.toLong() })
    assertTrue(events.last().verifying)
    assertEquals(info.assetSize, events.last().bytes)
    assertEquals(1, source.validations)
    assertEquals(file, manager.cached(info))
    assertEquals(2, source.validations)
    assertEquals(1, requests)
    file.writeBytes(ByteArray(bytes.size))
    assertNull(manager.cached(info))
    assertFalse(file.exists())
    assertEquals(2, source.validations)
  }

  @Test fun fastDownloadsCoalesceIntermediateProgressWithoutLosingFinalSize() = runBlocking {
    val bytes = ByteArray(128 * 1024 * 18) { it.toByte() }
    val manager = ApkDownloadManager(temp.root, source { unknownLength(bytes) }, now = { 1000L })
    val events = mutableListOf<DownloadProgress>()
    manager.download(8, fixtureUpdate(bytes)) { events += it }
    assertEquals(1, events.count { it.bytes > 0 && !it.verifying })
    assertEquals(DownloadProgress(bytes.size.toLong(), 1, verifying = true), events.last())
  }

  @Test fun sizeDigestIdentityAndSpaceFailuresNeverPublishFiles() = runBlocking {
    val info = fixtureUpdate()
    val bytes = byteArrayOf(1, 2, 3)
    suspend fun verifyFailure(expected: UpdateProblem, source: Source, space: Long = Long.MAX_VALUE) {
      val failure = runCatching {
        ApkDownloadManager(temp.root, source, freeSpace = { space }).download(1, info) {}
      }.exceptionOrNull()
      assertEquals(expected, (failure as? UpdateFailure)?.problem)
      assertFalse(temp.root.walkTopDown().any { it.isFile })
    }
    verifyFailure(UpdateProblem.Manifest, source { bytes.copyOf(2).toResponseBody() })
    verifyFailure(UpdateProblem.Manifest, source { unknownLength(bytes.copyOf(4)) })
    verifyFailure(UpdateProblem.Manifest, source { unknownLength(bytes.copyOf(2)) })
    verifyFailure(UpdateProblem.Integrity, source { byteArrayOf(3, 2, 1).toResponseBody() })
    verifyFailure(UpdateProblem.Identity, source { bytes.toResponseBody() }.apply { reject = true })
    verifyFailure(UpdateProblem.Space, source { error("must not open HTTP") }, 8 * 1024 * 1024L)
  }

  @Test fun cancellingABlockedCallReleasesSocketAndDeletesPartial() = runBlocking {
    val entered = CountDownLatch(1)
    val cancelled = CountDownLatch(1)
    val source = source { chain ->
      entered.countDown()
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (!chain.call().isCanceled() && System.nanoTime() < deadline) Thread.yield()
      if (chain.call().isCanceled()) cancelled.countDown()
      throw IOException("no response")
    }
    val manager = ApkDownloadManager(temp.root, source)
    val task = async(start = CoroutineStart.UNDISPATCHED) { manager.download(1, fixtureUpdate()) {} }
    assertTrue(entered.await(5, TimeUnit.SECONDS))
    task.cancelAndJoin()
    assertTrue(cancelled.await(1, TimeUnit.SECONDS))
    assertFalse(temp.root.walkTopDown().any { it.isFile })
  }

  @Test fun cleanupOnlyTouchesStaleFilesOwnedByThisUpdater() = runBlocking {
    val source = source { byteArrayOf(1, 2, 3).toResponseBody() }
    var time = System.currentTimeMillis()
    val manager = ApkDownloadManager(temp.root, source, now = { time })
    val apk = manager.download(7, fixtureUpdate()) {}
    val other = temp.root.resolve("updates/other.apk").apply { writeText("synthetic") }
    manager.prune()
    assertTrue(apk.exists())
    time += 8 * 24 * 3600_000L
    manager.prune()
    assertFalse(apk.exists())
    assertTrue(other.exists())
  }

  @Test fun everyRedirectIsCheckedEvenWhenInjectedClientWouldAutoFollow() {
    var calls = 0
    val source = Source(OkHttpClient.Builder().addInterceptor { chain ->
      calls++
      val next = if (calls == 1) "https://release-assets.githubusercontent.com/update.apk" else "https://untrusted.invalid/file"
      Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).message("fixture")
        .code(302).header("Location", next).body("".toResponseBody()).build()
    }.build())
    val error = assertThrows(UpdateFailure::class.java) { source.openDownload(requireNotNull(fixtureUpdate().assetUrl)) }
    assertEquals(UpdateProblem.Address, error.problem)
    assertEquals(2, calls)
  }
}
