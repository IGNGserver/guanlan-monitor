package com.dsc.android

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.ApplicationInfo
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.jakewharton.retrofit2.converter.kotlinx.serialization.asConverterFactory
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query

private val Context.dataStore: DataStore<Preferences> by preferencesDataStore(name = "dsc_android_settings")

interface DeviceStateApi : com.dsc.android.alerts.AlertApi {
  @POST("/api/auth/login")
  suspend fun login(@Body payload: LoginRequestDto): LoginResponseDto

  @POST("/api/auth/logout")
  suspend fun logout(): LoginResponseDto

  @GET("/api/auth/session")
  suspend fun session(): LoginResponseDto

  @GET("/api/instances")
  suspend fun devices(): List<DeviceSummaryDto>

  @GET("/api/overview/metrics")
  suspend fun overviewMetrics(@Query("window") window: String, @Query("pointBudget") pointBudget: Int? = null): OverviewMetricsDto

  @retrofit2.http.DELETE("/api/devices/{deviceId}")
  suspend fun deleteDevice(@Path("deviceId") deviceId: String): Map<String, Boolean>

  @retrofit2.http.PUT("/api/devices/reorder")
  suspend fun reorderDevices(@retrofit2.http.Body payload: DeviceReorderPayloadDto): Map<String, Boolean>

  @retrofit2.http.PUT("/api/devices/group")
  suspend fun updateDeviceGroup(@retrofit2.http.Body payload: DeviceGroupUpdatePayloadDto): DeviceGroupUpdateResponseDto

  @GET("/api/devices/{deviceId}/metrics")
  suspend fun metrics(
    @Path("deviceId") deviceId: String,
    @Query("window") window: String,
    @Query("pointBudget") pointBudget: Int? = null
  ): MetricsDto

  @GET("/api/devices/{deviceId}/traffic-calendar")
  suspend fun trafficCalendar(
    @Path("deviceId") deviceId: String,
    @Query("mode") mode: String,
    @Query("anchor") anchor: String,
    @Query("selectedStart") selectedStart: String? = null
  ): TrafficCalendarDto

  @GET("/api/devices/{deviceId}/metric-config")
  suspend fun metricConfig(@Path("deviceId") deviceId: String): DeviceMetricConfigDto

  @GET("/api/devices/{deviceId}/live")
  suspend fun liveConnection(@Path("deviceId") deviceId: String): LiveConnectionDto

  @GET("/api/devices/{deviceId}/live/metrics")
  suspend fun liveMetrics(@Path("deviceId") deviceId: String): LiveSnapshotDto<LiveMetricsDto>

  @GET("/api/devices/{deviceId}/live/processes")
  suspend fun liveProcesses(@Path("deviceId") deviceId: String): LiveSnapshotDto<LiveProcessesDto>

  @GET("/api/devices/{deviceId}/live/docker")
  suspend fun liveDocker(@Path("deviceId") deviceId: String): LiveSnapshotDto<LiveDockerDto>

  /** 与删除设备同权限：丢弃该设备的实时登记，让重装后的 Agent 能重新登记。 */
  @POST("/api/devices/{deviceId}/live/reset")
  suspend fun resetLiveCredentials(@Path("deviceId") deviceId: String): LoginResponseDto

  @retrofit2.http.PUT("/api/devices/{deviceId}/metric-config")
  suspend fun saveMetricConfig(
    @Path("deviceId") deviceId: String,
    @Body payload: DeviceMetricConfigPayloadDto
  ): DeviceMetricConfigDto

}

class InMemoryCookieJar : CookieJar {
  private val cookies = mutableMapOf<String, List<Cookie>>()

  @Synchronized override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
    this.cookies[url.host] = cookies
  }

  @Synchronized override fun loadForRequest(url: HttpUrl): List<Cookie> = cookies[url.host].orEmpty().filter { it.matches(url) }

}

internal class InvalidServerUrlException(message: String) : IllegalArgumentException(message)

internal object ServerUrlPolicy {
  fun parse(value: String): HttpUrl {
    val trimmed = value.trim()
    if (trimmed.isBlank()) {
      throw InvalidServerUrlException("请输入中枢地址")
    }

    val withScheme = if (trimmed.contains("://")) trimmed else "http://$trimmed"
    val parsed = runCatching { withScheme.toHttpUrl() }
      .getOrElse { throw InvalidServerUrlException("中枢地址格式不正确") }
    if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) {
      throw InvalidServerUrlException("中枢地址不能包含用户名或密码")
    }

    if (parsed.scheme != "http" && parsed.scheme != "https") {
      throw InvalidServerUrlException("中枢地址必须使用 HTTP 或 HTTPS")
    }
    return parsed
  }

  fun normalize(value: String): String =
    parse(value).toString().removeSuffix("/")

}

interface ConnectionSettings {
  fun settings(): Flow<ServerConfig>
  suspend fun save(config: ServerConfig)
  suspend fun clear()
}

@Serializable
data class UiPreferences(
  val collapsedGroups: Set<String> = emptySet(),
  val compactDeviceList: Boolean = false,
  val groupScopedSort: Boolean = true,
  val dismissedUpdateVersion: String? = null
)

interface UiPreferencesStore {
  fun read(): UiPreferences
  fun write(preferences: UiPreferences)
}

class SharedPreferencesUiPreferencesStore(application: Application) : UiPreferencesStore {
  private val prefs: SharedPreferences =
    application.getSharedPreferences("dsc_android_ui_preferences", Context.MODE_PRIVATE)
  private val json = Json { ignoreUnknownKeys = true }
  private val key = "ui_preferences_v1"

  override fun read(): UiPreferences = runCatching {
    val raw = prefs.getString(key, null) ?: return UiPreferences()
    json.decodeFromString<UiPreferences>(raw)
  }.getOrDefault(UiPreferences())

  override fun write(preferences: UiPreferences) {
    runCatching {
      prefs.edit().putString(key, json.encodeToString(preferences)).apply()
    }
  }
}

class SettingsRepository(private val application: Application) : ConnectionSettings {
  private val baseUrlKey = stringPreferencesKey("base_url")
  private val encryptedPreferences: SharedPreferences by lazy {
    val masterKey = MasterKey.Builder(application)
      .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
      .build()
    EncryptedSharedPreferences.create(
      application,
      "dsc_android_secure_settings",
      masterKey,
      EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
      EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    )
  }
  private val accessKeyKey = "access_key"
  private val connectionKey = "connection_v2"
  private val lock = Mutex()
  private val json = Json { ignoreUnknownKeys = true }

  override fun settings(): Flow<ServerConfig> = callbackFlow {
    lock.withLock { migrateIfNeeded() }
    val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
      if (key == connectionKey) trySend(readRecord())
    }
    encryptedPreferences.registerOnSharedPreferenceChangeListener(listener)
    trySend(readRecord())
    awaitClose { encryptedPreferences.unregisterOnSharedPreferenceChangeListener(listener) }
  }.distinctUntilChanged().flowOn(Dispatchers.IO)

  override suspend fun save(config: ServerConfig) = withContext(Dispatchers.IO) { lock.withLock {
    migrateIfNeeded()
    val next = connectionRecord(readRecord(), config.copy(baseUrl = normalizeServerUrl(config.baseUrl)))
    check(encryptedPreferences.edit().putString(connectionKey, json.encodeToString(next)).remove(accessKeyKey).commit()) { "settings_write_failed" }
  } }

  override suspend fun clear() = save(ServerConfig())

  private fun readRecord(): ServerConfig = runCatching {
    json.decodeFromString<ServerConfig>(encryptedPreferences.getString(connectionKey, "{}").orEmpty())
  }.getOrDefault(ServerConfig())

  private suspend fun migrateIfNeeded() {
    if (encryptedPreferences.contains(connectionKey)) return
    val preferences = application.dataStore.data.catch { error ->
      if (error is IOException) emit(emptyPreferences()) else throw error
    }.first()
    val legacy = ServerConfig(normalizeServerUrl(preferences[baseUrlKey].orEmpty()), encryptedPreferences.getString(accessKeyKey, "").orEmpty())
    check(encryptedPreferences.edit().putString(connectionKey, json.encodeToString(connectionRecord(ServerConfig(), legacy))).remove(accessKeyKey).commit()) { "settings_write_failed" }
    application.dataStore.edit { it.remove(baseUrlKey) }
  }

  private fun normalizeServerUrl(value: String): String {
    val trimmed = value.trim()
    if (trimmed.isBlank()) return ""
    return runCatching {
      val parsed = ServerUrlPolicy.parse(trimmed)
      val normalized = if (parsed.port in setOf(4000, 3101, 3100)) {
        parsed.newBuilder().port(38472).build()
      } else {
        parsed
      }
      normalized.toString().removeSuffix("/")
    }.getOrDefault(trimmed)
  }
}

class ApiFactory(private val application: Application) {
  private val json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
  }

  private val isDebuggable: Boolean =
    (application.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

  fun create(baseUrl: String): Triple<DeviceStateApi, InMemoryCookieJar, OkHttpClient> {
    val cookieJar = InMemoryCookieJar()
    val clientBuilder = OkHttpClient.Builder()
      .cookieJar(cookieJar)
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(15, TimeUnit.SECONDS)
      .writeTimeout(15, TimeUnit.SECONDS)
      .callTimeout(15, TimeUnit.SECONDS)
      .retryOnConnectionFailure(false)
    // Same session and dispatcher. Do not follow redirects or log incident IDs and cursors.
    val alertClient = clientBuilder.followRedirects(false).build()
    clientBuilder.followRedirects(true)
    if (isDebuggable) {
      clientBuilder.addInterceptor(HttpLoggingInterceptor().apply { level = HttpLoggingInterceptor.Level.BASIC })
    }
    val client = clientBuilder.build()

    val retrofit = Retrofit.Builder()
      .baseUrl(resolveApiBaseUrl(baseUrl))
      .callFactory(object : okhttp3.Call.Factory {
        override fun newCall(request: okhttp3.Request): okhttp3.Call =
          if (request.url.encodedPath.startsWith("/api/admin/alerts/")) alertClient.newCall(request)
          else client.newCall(request)
      })
      .addConverterFactory(json.asConverterFactory("application/json".toMediaType()))
      .build()

    return Triple(retrofit.create(DeviceStateApi::class.java), cookieJar, client)
  }

  fun resolveApiBaseUrl(value: String): String {
    val normalized = ServerUrlPolicy.normalize(value)
    return if (normalized.endsWith("/")) normalized else "$normalized/"
  }
}
