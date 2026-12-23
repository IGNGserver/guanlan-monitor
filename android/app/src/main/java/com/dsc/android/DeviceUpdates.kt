package com.dsc.android

import android.content.Context
import com.dsc.android.update.InstalledBuild
import com.dsc.android.update.UpdateChannel
import com.dsc.android.update.UpdateCheck
import com.dsc.android.update.UpdateFailure
import com.dsc.android.update.UpdateFeedRepository
import com.dsc.android.update.UpdateProblem
import com.dsc.android.update.UpdateVersion
import com.dsc.android.update.verifyArchive
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

interface DeviceUpdateSource {
  var channel: String
  val downloadClient: OkHttpClient
  suspend fun check(manual: Boolean): UpdateInfoDto
  suspend fun inspect(manual: Boolean): UpdateCheck = UpdateCheck(check(manual))
  fun validatePackage(file: File, update: UpdateInfoDto)

  fun openDownload(initial: String, bindCall: (Call) -> Unit = {}): Response {
    val http = downloadClient.newBuilder().followRedirects(false).followSslRedirects(false).build()
    val allowedHosts = setOf("github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com")
    var url = initial.toHttpUrlOrNull() ?: throw UpdateFailure(UpdateProblem.Address)
    val original = url
    if (original.host != "github.com" || original.query != null || original.pathSegments.size != 6 ||
      original.pathSegments.take(4) != listOf("IGNGserver", "guanlan-monitor", "releases", "download")
    ) throw UpdateFailure(UpdateProblem.Address)
    repeat(6) {
      if (!url.isHttps || url.port != 443 || url.username.isNotEmpty() || url.password.isNotEmpty() ||
        url.host !in allowedHosts || url.fragment != null ||
        (url.host == "github.com" && url != original)) throw UpdateFailure(UpdateProblem.Address)
      val call = http.newCall(Request.Builder().url(url)
        .header("Accept", "application/octet-stream").header("Accept-Encoding", "identity").build())
      bindCall(call)
      val response = call.execute()
      if (response.code !in listOf(301, 302, 303, 307, 308)) return response
      url = response.use { it.header("Location")?.let(url::resolve) ?: throw UpdateFailure(UpdateProblem.Address) }
    }
    throw UpdateFailure(UpdateProblem.Address)
  }
}

/** Both HTTP clients are independent of all Hub sessions, cookies and credentials. */
class DeviceUpdates(
  context: Context,
  feedClient: OkHttpClient = OkHttpClient.Builder().callTimeout(20, TimeUnit.SECONDS).build()
) : DeviceUpdateSource {
  private val app = context.applicationContext
  private val prefs = app.getSharedPreferences("device_updates", Context.MODE_PRIVATE)
  private val repository = UpdateFeedRepository(prefs, feedClient)

  override val downloadClient = OkHttpClient.Builder().connectTimeout(20, TimeUnit.SECONDS)
    .readTimeout(60, TimeUnit.SECONDS).callTimeout(30, TimeUnit.MINUTES)
    .followRedirects(false).followSslRedirects(false).build()

  override var channel: String
    get() {
      if (!prefs.contains("channel")) return UpdateChannel.from(BuildConfig.RELEASE_CHANNEL).key
      val stored = runCatching { prefs.getString("channel", null) }.getOrNull()
      val normalized = UpdateChannel.from(stored).key
      if (stored != normalized) prefs.edit().putString("channel", normalized).apply()
      return normalized
    }
    set(value) { prefs.edit().putString("channel", UpdateChannel.from(value).key).apply() }

  override suspend fun check(manual: Boolean): UpdateInfoDto = inspect(manual).info

  override suspend fun inspect(manual: Boolean): UpdateCheck = withContext(Dispatchers.IO) {
    val installed = InstalledBuild(
      BuildConfig.RELEASE_VERSION, app.packageManager.getPackageInfo(app.packageName, 0).longVersionCode,
      UpdateChannel.from(BuildConfig.RELEASE_CHANNEL)
    )
    repository.load(manual, installed, UpdateChannel.from(channel))
  }

  override fun validatePackage(file: File, update: UpdateInfoDto) = verifyArchive(app, file, update)
}

internal fun updateVersionCode(value: String): Long = UpdateVersion.parse(value)?.inferredCode ?: -1L

internal fun compareUpdateVersions(left: String, right: String): Int? {
  val a = UpdateVersion.parse(left) ?: return null
  val b = UpdateVersion.parse(right) ?: return null
  return a.compareTo(b)
}
