package com.dsc.android

import android.app.Application
import com.dsc.android.alerts.AlertCommand
import com.dsc.android.alerts.AlertRepository
import com.dsc.android.update.UpdateController
import com.dsc.android.update.UpdateCoordinator
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.CreationExtras
import java.time.Instant
import java.time.ZonedDateTime
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.currentCoroutineContext
import android.os.SystemClock
import com.dsc.android.widget.WidgetDestination
import com.dsc.android.widget.WidgetRefreshScheduler
import com.dsc.android.widget.WidgetSnapshotStore
import com.dsc.android.widget.WidgetUpdater
import okhttp3.OkHttpClient
import retrofit2.HttpException

class MainViewModel(
  application: Application,
  private val settingsRepository: ConnectionSettings = SettingsRepository(application),
  private val remoteSnapshotCache: RemoteSnapshotCache = RemoteSnapshotCache(application),
  private val updateSource: DeviceUpdateSource? = null,
  private val createApi: (String) -> Triple<DeviceStateApi, InMemoryCookieJar, OkHttpClient> = ApiFactory(application)::create
) : AndroidViewModel(application) {
  val updates: UpdateController = UpdateCoordinator(application, viewModelScope, updateSource ?: DeviceUpdates(application))
  // 按设备缓存指标与流量：离线切换设备时，设备页/流量页仍能展示最近一次成功读到的数据（交）
  private val deviceMetricsCache = mutableMapOf<String, MetricsDto>()
  private val deviceTrafficCache = mutableMapOf<String, TrafficCalendarDto>()
  private val refreshMutex = Mutex()
  private val groupMutationMutex = Mutex()
  private val uiPreferencesStore: UiPreferencesStore = SharedPreferencesUiPreferencesStore(application)

  private val _state = MutableStateFlow(
    uiPreferencesStore.read().let { prefs ->
      AppState(
        collapsedGroups = prefs.collapsedGroups,
        compactDeviceList = prefs.compactDeviceList,
        groupScopedSort = prefs.groupScopedSort
      )
    }
  )
  val state: StateFlow<AppState> = _state.asStateFlow()

  private var api: DeviceStateApi? = null
  private var httpClient: OkHttpClient? = null
  private var refreshLoopJob: Job? = null
  private var metricsLoadJob: Job? = null
  private var trafficLoadJob: Job? = null
  private var overviewLoadJob: Job? = null
  private var attentionLoadJob: Job? = null
  private var alertJob: Job? = null
  private var liveJob: Job? = null
  private var livePreviousDocker: LiveDockerDto? = null
  private var cacheWriteJob: Job? = null
  private var trafficAnchor: String = todayAnchor()
  private var trafficSelectedStart: String? = null
  private var pendingWidgetDestination: WidgetDestination? = null
  private var appInForeground = false
  private var twoPaneActive = false
  private var connectionGeneration = 0L
  private fun newSessionScope() = CoroutineScope(
    viewModelScope.coroutineContext + SupervisorJob(viewModelScope.coroutineContext[Job])
  )
  // Includes jobs waiting for a mutex or permit. They must never pick up a later account's API.
  private var sessionScope = newSessionScope()
  private var settingsJob: Job? = null
  private var saveJob: Job? = null
  private var remoteSession = RemoteSession()
  private var loginJob: Job? = null
  private var summaryJob: Job? = null
  private var cacheReadJob: Job? = null
  private var liveAccepted = false
  private var summaryDurationMs = 0.0
  private var readFailures = 0
  private val optionalFailures = mutableMapOf<String, Int>()
  private var optionalReads = Semaphore(2)
  private fun readPolicy() = remoteReadPolicy(_state.value.serverConfig.networkMode, summaryDurationMs)
  private fun optionalFailed(key: String) { optionalFailures[key] = ((optionalFailures[key] ?: 0) + 1).coerceAtMost(4) }

  private val blockMetrics = mapOf(
    DeviceBlockKey.Cpu to listOf("cpuUsage", "cpuFrequency", "cpuTemperature"),
    DeviceBlockKey.Gpu to listOf("gpuUsage", "gpuEncode", "gpuDecode", "gpuFrequency", "gpuMemory", "gpuTemperature"),
    DeviceBlockKey.Memory to listOf("memoryUsage", "swapUsage"),
    DeviceBlockKey.Disk to listOf("diskUsage", "diskRead", "diskWrite"),
    DeviceBlockKey.Storage to listOf("storagePools"),
    DeviceBlockKey.Network to listOf("networkRxRate", "networkTxRate", "networkTraffic"),
    DeviceBlockKey.Temperature to listOf("temperatureSources"),
    DeviceBlockKey.Fan to emptyList()
  )

  init {
    observeSettings()
  }

  private fun observeSettings() {
    if (settingsJob?.isActive == true) return
    settingsJob = viewModelScope.launch {
      val timeout = launch {
        delay(8_000)
        if (_state.value.loading) {
          _state.update {
            it.copy(loading = false, connectionFailure = ConnectionFailure("读取安全配置超时，请重试", storageUnavailable = true))
          }
          settingsJob?.cancel()
          settingsJob = null
        }
      }
      settingsRepository.settings().catch {
        timeout.cancel()
        _state.update { state ->
          state.copy(
            loading = false, savingConfig = false,
            connectionFailure = ConnectionFailure("无法读取安全连接配置，请重试", storageUnavailable = true)
          )
        }
      }.collect { config ->
        timeout.cancel()
        val previous = _state.value.serverConfig
        val sameIdentity = previous.baseUrl == config.baseUrl && previous.accessKey == config.accessKey &&
          previous.cacheIdentity == config.cacheIdentity
        if (sameIdentity && !_state.value.loading) {
          _state.update { it.copy(serverConfig = config, savingConfig = false) }
          if (previous.networkMode != config.networkMode) {
            cancelOptionalReads()
            optionalReads = Semaphore(readPolicy().concurrency)
            loadForCurrentScreen()
          }
          return@collect
        }
        val replacing = previous.baseUrl.isNotBlank() && !sameIdentity
        resetSession(clearCache = replacing, keepWidgetDestination = !replacing)
        if (replacing) clearWidgetData()
        _state.value = disconnectedState(config)
        optionalReads = Semaphore(readPolicy().concurrency)
        if (config.baseUrl.isNotBlank() && config.accessKey.isNotBlank() && configureApiClient(config.baseUrl)) {
          val generation = connectionGeneration
          cacheReadJob = sessionScope.launch {
            remoteSnapshotCache.read(cacheScope(config))?.let { cached ->
              if (generation == connectionGeneration && !liveAccepted) applyCachedSnapshot(cached)
            }
          }
          login()
        }
      }
    }
  }

  private fun disconnectedState(config: ServerConfig, failure: ConnectionFailure? = null): AppState {
    val prefs = uiPreferencesStore.read()
    return AppState(
      serverConfig = config, sessionGeneration = connectionGeneration, loading = false,
      currentScreen = AppScreen.Login, connectionFailure = failure,
      collapsedGroups = prefs.collapsedGroups, compactDeviceList = prefs.compactDeviceList,
      groupScopedSort = prefs.groupScopedSort
    )
  }

  private fun resetSession(clearCache: Boolean, keepWidgetDestination: Boolean = false) {
    ++connectionGeneration
    sessionScope.cancel()
    sessionScope = newSessionScope()
    if (!keepWidgetDestination) pendingWidgetDestination = null
    stopRemoteActivity(clearCache)
    cacheReadJob = null
    deviceMetricsCache.clear()
    deviceTrafficCache.clear()
    api = null
    httpClient?.dispatcher?.cancelAll()
    httpClient = null
    remoteSession = RemoteSession()
    liveAccepted = false
    livePreviousDocker = null
    trafficAnchor = todayAnchor()
    trafficSelectedStart = null
    summaryDurationMs = 0.0
    readFailures = 0
    optionalFailures.clear()
  }

  fun onAppForeground() {
    updates.check(manual = false)
    appInForeground = true
    if (_state.value.live?.paused == false) launchLiveLoop()
    if (_state.value.authenticated) {
      handleAlert(AlertCommand.Refresh)
      startRefreshLoop()
      refresh()
    } else if (!_state.value.needsCredentials && !_state.value.savingConfig && _state.value.serverConfig.accessKey.isNotBlank()) {
      login()
    }
  }

  fun onAppBackground() {
    appInForeground = false
    stopRemoteActivity(clearCache = false)
  }

  /* ---------- 实时查看：只在对应页面可见、应用在前台时轮询 ---------- */

  fun startLive(deviceId: String, topic: LiveTopic) {
    val current = _state.value.live
    if (current != null && current.deviceId == deviceId && current.topic == topic && liveJob?.isActive == true) return
    val interval = if (current?.topic == topic) current.intervalSeconds else defaultLiveInterval(topic)
    livePreviousDocker = null
    _state.update { it.copy(live = LiveUiState(deviceId = deviceId, topic = topic, intervalSeconds = interval)) }
    launchLiveLoop()
  }

  fun stopLive() {
    liveJob?.cancel()
    liveJob = null
    livePreviousDocker = null
    _state.update { it.copy(live = null) }
  }

  fun setLivePaused(paused: Boolean) {
    val live = _state.value.live ?: return
    _state.update { it.copy(live = live.copy(paused = paused)) }
    if (paused) {
      // 暂停就是不发请求，而不是发得慢：最后一次结果留在屏上并标为已暂停
      liveJob?.cancel()
      liveJob = null
    } else {
      launchLiveLoop()
    }
  }

  fun setLiveInterval(seconds: Int) {
    val live = _state.value.live ?: return
    // 改刷新频率不丢已有的两分钟曲线
    _state.update { it.copy(live = live.copy(intervalSeconds = seconds)) }
    if (!live.paused) launchLiveLoop()
  }

  fun resetLiveCredentials() {
    val live = _state.value.live ?: return
    sessionScope.launch {
      _state.update { state -> state.copy(live = state.live?.copy(resetState = LiveResetState.Pending)) }
      val ok = remoteResult { executeWithAuthRetry { it.resetLiveCredentials(live.deviceId) } }.isSuccess
      _state.update { state ->
        state.copy(
          live = state.live?.copy(resetState = if (ok) LiveResetState.Done else LiveResetState.Failed),
          message = if (ok) "已重置实时凭据，设备会在 30 秒内重新登记" else "重置失败，请检查登录状态后重试"
        )
      }
    }
  }

  private fun launchLiveLoop() {
    liveJob?.cancel()
    val initial = _state.value.live ?: return
    if (!appInForeground || initial.paused) return
    liveJob = sessionScope.launch {
      var disconnected = false
      while (isActive) {
        val live = _state.value.live ?: break
        if (live.deviceId != initial.deviceId || live.topic != initial.topic || live.paused) break
        try {
          if (!_state.value.authenticated) throw LiveQueryException("hub_login_required")
          if (disconnected) {
            val connection = executeRead { it.liveConnection(live.deviceId) }
            updateLive(live) { it.copy(conflictAt = if (connection.state == "ready") null else connection.identityConflictAt) }
            if (connection.state != "ready") throw LiveQueryException("device_not_connected")
            if (live.topic.value !in connection.capabilities) throw LiveQueryException("device_capability_unavailable")
            disconnected = false
          }
          val snapshot = kotlinx.coroutines.withTimeoutOrNull(LIVE_QUERY_TIMEOUT_MS) {
            executeRead { api ->
              when (live.topic) {
                LiveTopic.Metrics -> api.liveMetrics(live.deviceId)
                LiveTopic.Processes -> api.liveProcesses(live.deviceId)
                LiveTopic.Docker -> api.liveDocker(live.deviceId)
              }
            }
          } ?: throw LiveQueryException("query_expired")
          if (!acceptsLiveSnapshot(snapshot, live.deviceId, live.topic)) throw LiveQueryException("device_disconnected")
          val at = System.currentTimeMillis()
          updateLive(live) { current ->
            val sessionChanged = current.sessionId != snapshot.sessionId
            val base = current.copy(
              sessionId = snapshot.sessionId,
              receivedAt = snapshot.receivedAt,
              lastConfirmedMillis = at,
              failure = null,
              conflictAt = null
            )
            when (val data = snapshot.data) {
              is LiveMetricsDto -> base.copy(metrics = data, samples = appendLiveSample(current.samples, LiveSample(at, data), sessionChanged))
              is LiveProcessesDto -> base.copy(processes = data)
              is LiveDockerDto -> {
                val rates = containerRates(if (sessionChanged) null else livePreviousDocker, data)
                livePreviousDocker = data
                base.copy(docker = data, dockerRates = rates)
              }
              else -> base
            }
          }
        } catch (error: Throwable) {
          if (error is CancellationException) throw error
          val code = liveErrorCode(error)
          val failure = describeLiveFailure(code)
          updateLive(live) { current ->
            // 设备繁忙/超时这类一过性失败保留上次结果（标为未更新）；其它失败立即移除，不拿旧数当新数
            if (failure.transient) current.copy(failure = failure)
            else current.copy(failure = failure, metrics = null, processes = null, docker = null, dockerRates = emptyMap())
          }
          if (!failure.transient) livePreviousDocker = null
          if (code in disconnectedLiveCodes && !disconnected) {
            disconnected = true
            remoteResult { executeRead { it.liveConnection(live.deviceId) } }.getOrNull()?.let { connection ->
              updateLive(live) { it.copy(conflictAt = if (connection.state == "ready") null else connection.identityConflictAt) }
            }
          }
        }
        delay((_state.value.live?.intervalSeconds ?: live.intervalSeconds) * 1000L)
      }
    }
  }

  private inline fun updateLive(target: LiveUiState, crossinline transform: (LiveUiState) -> LiveUiState) {
    _state.update { state ->
      val live = state.live
      if (live == null || live.deviceId != target.deviceId || live.topic != target.topic) state else state.copy(live = transform(live))
    }
  }

  private fun liveErrorCode(error: Throwable): String? = when (error) {
    is LiveQueryException -> error.code
    is HttpException -> {
      val body = runCatching { error.response()?.errorBody()?.string() }.getOrNull()
      liveErrorCodeFromBody(body) ?: when (error.code()) {
        401, 403 -> "hub_login_required"
        404 -> "live_hub_upgrade_required"
        408, 504 -> "request_timeout"
        else -> null
      }
    }
    is java.net.SocketTimeoutException -> "request_timeout"
    else -> null
  }

  override fun onCleared() {
    stopRemoteActivity(clearCache = false)
    super.onCleared()
  }

  /** Shared by the button and IME. A repeated value is deliberately silent in the settings flow. */
  fun connectOrRetry(baseUrl: String, accessKey: String) {
    val current = _state.value
    if (current.connectionFailure?.storageUnavailable == true) {
      retrySettings()
      return
    }
    if (current.loading || current.savingConfig || current.loggingIn || loginJob?.isActive == true || saveJob?.isActive == true) return
    fun reject(field: ConnectionField, message: String) {
      _state.update { it.copy(connectionFailure = ConnectionFailure(message, field)) }
    }
    val parsed = try {
      ServerUrlPolicy.parse(baseUrl)
    } catch (error: InvalidServerUrlException) {
      reject(ConnectionField.Address, error.message ?: "中枢地址格式不正确")
      return
    }
    if (parsed.port == 4000 || parsed.port == 3101) {
      reject(ConnectionField.Address, "请填写中枢服务端地址，默认端口为 38472")
      return
    }
    if (accessKey.isBlank()) {
      reject(ConnectionField.AccessKey, "请输入访问密钥")
      return
    }
    // Match the repository's legacy port migration before comparing the identity.
    val canonical = (if (parsed.port == 3100) parsed.newBuilder().port(38472).build() else parsed)
      .toString().removeSuffix("/")
    if (canonical == current.serverConfig.baseUrl && accessKey == current.serverConfig.accessKey) {
      if (current.authenticated) refresh() else login()
      return
    }
    _state.update { it.copy(savingConfig = true, connectionFailure = null, message = null) }
    saveJob = viewModelScope.launch {
      // The settings emission owns client replacement, so a fast login result cannot be overwritten here.
      remoteResult { settingsRepository.save(current.serverConfig.copy(baseUrl = canonical, accessKey = accessKey)) }
        .onSuccess { observeSettings() }
        .onFailure {
          _state.update { state ->
            state.copy(savingConfig = false, connectionFailure = ConnectionFailure("无法保存安全连接配置，请重试"))
          }
        }
    }
  }

  fun retrySettings() {
    if (settingsJob?.isActive == true) return
    _state.update { it.copy(loading = true, connectionFailure = null) }
    observeSettings()
  }

  private fun configureApiClient(baseUrl: String): Boolean {
    stopRemoteActivity(clearCache = false)
    return runCatching { createApi(baseUrl) }
      .onSuccess { created ->
        api = created.first
        httpClient = created.third
      }
      .onFailure {
        api = null
        httpClient = null
        _state.update {
          it.copy(
            authenticated = false,
            loggingIn = false,
            connectionFailure = ConnectionFailure("中枢地址格式不正确", ConnectionField.Address)
          )
        }
      }
      .isSuccess
  }

  fun logout() {
    val previousApi = api
    saveJob?.cancel()
    resetSession(clearCache = true)
    val resetPrefs = uiPreferencesStore.read().copy(collapsedGroups = emptySet())
    uiPreferencesStore.write(resetPrefs)
    _state.value = disconnectedState(ServerConfig()).copy(message = "已登出")
    clearWidgetData()
    viewModelScope.launch {
      val generation = connectionGeneration
      remoteResult { settingsRepository.clear() }.onFailure {
        if (generation == connectionGeneration) {
          _state.update { it.copy(message = "本机会话已退出，但安全配置清除失败，请重试登出") }
        }
      }
      remoteResult { previousApi?.logout() }
    }
  }

  private fun login() {
    val current = _state.value
    if (current.authenticated || loginJob?.isActive == true) return
    if (current.serverConfig.baseUrl.isBlank() || current.serverConfig.accessKey.isBlank()) return
    if (api == null && !configureApiClient(current.serverConfig.baseUrl)) return
    _state.update { it.copy(loggingIn = true, connectionFailure = null, message = null) }
    val generation = connectionGeneration
    loginJob = sessionScope.launch {
      remoteResult {
        val started = SystemClock.elapsedRealtime()
        val devices = executeRead { it.devices() }
        summaryDurationMs = (SystemClock.elapsedRealtime() - started).toDouble()
        devices
      }.onSuccess { devices ->
        currentCoroutineContext().ensureActive()
        if (generation != connectionGeneration) return@onSuccess
        acceptDevices(devices)
        WidgetRefreshScheduler.ensurePeriodic(getApplication())
        WidgetRefreshScheduler.requestImmediate(getApplication(), manual = false)
        startRefreshLoop()
        val destination = pendingWidgetDestination
        pendingWidgetDestination = null
        if (destination != null) {
          applyWidgetDestination(destination)
        } else {
          loadForCurrentScreen()
        }
        persistRemoteSnapshot()
      }.onFailure { error ->
        if (generation != connectionGeneration) return@onFailure
        // Authentication without a directory read is not a usable session.
        remoteSession = RemoteSession()
        val hasCache = _state.value.devices.isNotEmpty() || _state.value.dataSource == RemoteDataSource.Cache
        if (!hasCache) {
          clearScreenBackStack()
        }
        _state.update {
          it.copy(
            loggingIn = false,
            authenticated = false,
            dataSource = if (hasCache) RemoteDataSource.Cache else RemoteDataSource.Empty,
            currentScreen = if (hasCache || it.currentScreen == AppScreen.Settings) it.currentScreen else AppScreen.Login,
            transitionDirection = ScreenTransitionDirection.None,
            connectionFailure = ConnectionFailure(loginErrorMessage(error), state = ConnectionState.Offline)
          )
        }
      }
    }
  }

  fun openDevice(deviceId: String, focusBlock: DeviceBlockKey? = null) {
    if (_state.value.currentScreen != AppScreen.DeviceDetail) {
      pushCurrentScreen()
    } else {
      cancelOptionalReads()
    }
    val switchingDevice = _state.value.selectedDeviceId != deviceId
    // 换设备时优先展示这台设备的按设备缓存，读取失败也不会退回骨架屏（交）
    val cachedMetrics = deviceMetricsCache[deviceId]?.takeIf { it.window == _state.value.selectedWindow.value }
    _state.update {
      it.copy(
        selectedDeviceId = deviceId,
        focusedBlock = focusBlock,
        currentScreen = AppScreen.DeviceDetail,
        transitionDirection = ScreenTransitionDirection.Forward,
        // 顶栏标题取自已加载的快照，换设备时必须先清掉，否则会短暂显示上一台的名字（交）
        metrics = if (switchingDevice) cachedMetrics else it.metrics ?: cachedMetrics,
        trafficCalendar = if (switchingDevice) null else it.trafficCalendar,
        trafficError = if (switchingDevice) null else it.trafficError,
        metricsError = if (switchingDevice) null else it.metricsError,
        message = null
      )
    }
    loadMetrics(deviceId, _state.value.selectedWindow, showScreen = true)
  }

  /** 流量改为整页：One UI 不把一个需要日历与明细的内容塞进半屏面板。 */
  fun openTraffic(deviceId: String) {
    if (_state.value.currentScreen != AppScreen.Traffic) {
      pushCurrentScreen()
    } else {
      cancelOptionalReads()
    }
    val switchingDevice = _state.value.selectedDeviceId != deviceId
    if (switchingDevice) trafficSelectedStart = null
    val cachedTraffic = deviceTrafficCache[deviceId]?.takeIf { it.mode == _state.value.trafficMode.value && it.anchor == trafficAnchor }
    _state.update {
      it.copy(
        selectedDeviceId = deviceId,
        currentScreen = AppScreen.Traffic,
        transitionDirection = ScreenTransitionDirection.Forward,
        // 换设备时不能把上一台的日历留在屏幕上，否则标题与数字对不上（交）
        trafficCalendar = if (switchingDevice) cachedTraffic else it.trafficCalendar ?: cachedTraffic,
        metrics = if (switchingDevice) deviceMetricsCache[deviceId]?.takeIf { cached -> cached.window == it.selectedWindow.value } else it.metrics,
        trafficError = if (switchingDevice) null else it.trafficError,
        message = null
      )
    }
    loadMetrics(deviceId, _state.value.selectedWindow, showScreen = false)
    loadTraffic(deviceId, _state.value.trafficMode, showScreen = true)
  }

  /**
   * 组件点击的延迟目的地。
   *
   * 桌面组件可以在未登录时启动 App，此时不能直接打开设备页；先记住目的地，
   * 等自动登录成功并拿到设备列表后再应用。已在登录态时则立即跳转。
   */
  fun handleWidgetDestination(destination: WidgetDestination?) {
    if (destination == null) return
    if (_state.value.authenticated) {
      applyWidgetDestination(destination)
    } else {
      pendingWidgetDestination = destination
    }
  }

  private fun applyWidgetDestination(destination: WidgetDestination) {
    val deviceId = destination.deviceId
    when (destination.target) {
      WidgetDestination.TARGET_FLEET -> {
        val alreadyOnList = _state.value.currentScreen == AppScreen.DeviceList
        showDeviceList()
        if (alreadyOnList) loadForCurrentScreen()
      }
      WidgetDestination.TARGET_DEVICE -> {
        if (deviceId != null && _state.value.devices.any { it.deviceId == deviceId }) {
          openDevice(deviceId)
        } else {
          showDeviceList()
          _state.update {
            it.copy(message = if (it.devices.isEmpty()) "设备列表尚未加载，请稍后刷新" else "设备已不存在")
          }
        }
      }
      WidgetDestination.TARGET_TRAFFIC -> {
        if (deviceId != null && _state.value.devices.any { it.deviceId == deviceId }) {
          openTraffic(deviceId)
        } else {
          showDeviceList()
          _state.update {
            it.copy(message = if (it.devices.isEmpty()) "设备列表尚未加载，请稍后刷新" else "设备已不存在")
          }
        }
      }
    }
  }

  fun showDeviceList() {
    navigateBackTo(AppScreen.DeviceList)
  }

  /** 设置是目的地而不是页面内弹层；已在设置页时不重复入栈。 */
  fun showSettings() {
    if (_state.value.currentScreen == AppScreen.Settings) return
    pushCurrentScreen()
    _state.update {
      it.copy(
        currentScreen = AppScreen.Settings,
        transitionDirection = ScreenTransitionDirection.Forward,
        message = null
      )
    }
  }

  /** Snackbar 展示后回收消息，避免同一条提示在返回上一级时重复播报。 */
  fun clearMessage() {
    if (_state.value.message != null) _state.update { it.copy(message = null) }
  }

  fun clearFocusedBlock() {
    _state.update { it.copy(focusedBlock = null) }
  }

  fun handleBack() {
    val current = _state.value
    when {
      current.editingDeviceId != null -> closeMetricConfigEditor()
      current.screenBackStack.isNotEmpty() -> {
        val previous = current.screenBackStack.last()
        _state.update {
          it.copy(
            currentScreen = previous,
            screenBackStack = it.screenBackStack.dropLast(1),
            transitionDirection = ScreenTransitionDirection.Backward,
            message = null
          )
        }
      }
      current.currentScreen != AppScreen.DeviceList && current.currentScreen != AppScreen.Login -> {
        _state.update {
          it.copy(
            currentScreen = AppScreen.DeviceList,
            transitionDirection = ScreenTransitionDirection.Backward,
            message = null
          )
        }
      }
    }
    loadForCurrentScreen()
  }

  fun openDeviceEditor(deviceId: String) {
    openMetricConfig(deviceId, showMessage = false)
  }

  fun openBlockEditor(deviceId: String, blockKey: DeviceBlockKey) {
    openMetricConfig(deviceId, blockKey = blockKey, showMessage = false)
  }

  fun openInstanceEditor(deviceId: String, blockKey: DeviceBlockKey, instanceId: String) {
    openMetricConfig(deviceId, blockKey = blockKey, instanceId = instanceId, showMessage = false)
  }

  fun closeMetricConfigEditor() {
    _state.update {
      it.copy(
        editingDeviceId = null,
        editingBlockKey = null,
        editingInstanceId = null
      )
    }
  }

  fun toggleMetric(metricKey: String) {
    _state.update { current ->
      val enabled = current.metricConfigDraft.toMutableSet()
      if (!enabled.add(metricKey)) enabled.remove(metricKey)
      current.copy(metricConfigDraft = enabled.toList())
    }
  }

  fun toggleBlock(blockKey: DeviceBlockKey) {
    _state.update { current ->
      val enabled = current.metricConfigDraft.toMutableSet()
      val metrics = blockMetrics[blockKey].orEmpty()
      val fullyEnabled = metrics.all(enabled::contains)
      metrics.forEach { key ->
        if (fullyEnabled) enabled.remove(key) else enabled.add(key)
      }
      current.copy(metricConfigDraft = enabled.toList())
    }
  }

  fun toggleDeviceInstance(blockKey: DeviceBlockKey, instanceId: String) {
    _state.update { current ->
      val next = current.enabledDeviceIdsDraft.toMutableMap()
      val enabled = (next[blockKey.value] ?: getBlockInstanceIds(current.metrics, blockKey)).toMutableSet()
      if (!enabled.add(instanceId)) enabled.remove(instanceId)
      next[blockKey.value] = enabled.toList()
      current.copy(enabledDeviceIdsDraft = next)
    }
  }

  fun toggleInstanceMetric(instanceId: String, metricKey: String) {
    _state.update { current ->
      val next = current.instanceMetricConfigDraft.toMutableMap()
      val defaults = current.editingBlockKey?.let { blockMetrics[it] }.orEmpty()
      val enabled = (next[instanceId] ?: defaults).toMutableSet()
      if (!enabled.add(metricKey)) enabled.remove(metricKey)
      next[instanceId] = enabled.toList()
      current.copy(instanceMetricConfigDraft = next)
    }
  }

  fun saveMetricConfig() {
    val editingDeviceId = _state.value.editingDeviceId ?: return
    if (api == null || !_state.value.authenticated) return
    sessionScope.launch {
      _state.update { it.copy(savingMetricConfig = true, message = null) }
      remoteResult {
        executeWithAuthRetry {
          it.saveMetricConfig(
            editingDeviceId,
            DeviceMetricConfigPayloadDto(
              enabledMetrics = _state.value.metricConfigDraft,
              enabledDeviceIds = _state.value.enabledDeviceIdsDraft,
              instanceMetricConfig = _state.value.instanceMetricConfigDraft
            )
          )
        }
      }.onSuccess { saved ->
        _state.update {
          it.copy(
            metricConfig = saved,
            metricConfigDraft = saved.enabledMetrics,
            enabledDeviceIdsDraft = saved.enabledDeviceIds,
            instanceMetricConfigDraft = saved.instanceMetricConfig,
            editingDeviceId = null,
            editingBlockKey = null,
            editingInstanceId = null,
            savingMetricConfig = false,
            message = "记录项已保存"
          )
        }
        if (_state.value.selectedDeviceId == editingDeviceId) {
          loadMetrics(editingDeviceId, _state.value.selectedWindow, showScreen = false)
        }
      }.onFailure { error ->
        _state.update {
          it.copy(
            savingMetricConfig = false,
            message = userFacingError(error, "记录项保存失败")
          )
        }
      }
    }
  }

  fun selectWindow(window: MetricWindow) {
    _state.update { it.copy(selectedWindow = window, metricsError = null, metrics = it.selectedDeviceId?.let { id -> deviceMetricsCache[id] }?.takeIf { cached -> cached.window == window.value }) }
    _state.value.selectedDeviceId?.let { loadMetrics(it, window, showScreen = false) }
  }

  /** 首页趋势范围与设备页粒度互不影响。 */
  fun selectOverviewWindow(window: MetricWindow) {
    if (_state.value.overviewWindow == window) return
    _state.update { it.copy(overviewWindow = window, overviewMetrics = null, overviewError = null) }
    loadOverviewMetrics(window)
  }

  /** 关注页是一级目的地：进入时顺手刷新一次各设备指标，规则才看得到最新温度与硬盘健康。 */
  fun showAttention() {
    if (_state.value.currentScreen == AppScreen.Attention) return
    pushCurrentScreen()
    _state.update {
      it.copy(
        currentScreen = AppScreen.Attention,
        transitionDirection = ScreenTransitionDirection.Forward,
        message = null
      )
    }
    loadAttentionMetrics()
    handleAlert(AlertCommand.Refresh)
  }

  fun handleAlert(command: AlertCommand) {
    val current = _state.value
    if (!appInForeground || current.currentScreen != AppScreen.Attention ||
      !current.authenticated || current.alertCenter.busy) return
    val write = command == AlertCommand.ToggleAcknowledgment || command == AlertCommand.SilenceHour
    _state.update { it.copy(alertCenter = current.alertCenter.copy(busy = true)) }
    alertJob = sessionScope.launch {
      val result = remoteResult {
        executeRemote(read = !write) { api -> AlertRepository(api).execute(current.alertCenter, command) }
      }
      _state.update { state ->
        val alerts = result.getOrNull()?.copy(busy = false, error = null)
          ?: current.alertCenter.copy(
            visible = true, busy = false,
            error = if (write) "告警状态可能已变化，请刷新后重试。" else "无法加载中枢告警，请重新加载。"
          )
        state.copy(alertCenter = alerts)
      }
    }
  }

  fun selectTrafficMode(mode: TrafficCalendarMode) {
    trafficSelectedStart = null
    trafficAnchor = todayAnchor()
    _state.update { it.copy(trafficMode = mode, trafficCalendar = null, trafficError = null) }
    _state.value.selectedDeviceId?.let { loadTraffic(it, mode, showScreen = false) }
  }

  fun selectTrafficCell(rangeStart: String) {
    trafficSelectedStart = rangeStart
    _state.value.selectedDeviceId?.let { loadTraffic(it, _state.value.trafficMode, showScreen = false) }
  }

  fun shiftTrafficAnchor(direction: Int) {
    trafficAnchor = shiftAnchor(trafficAnchor, _state.value.trafficMode, direction)
    _state.update { it.copy(trafficCalendar = null, trafficError = null) }
    _state.value.selectedDeviceId?.let { loadTraffic(it, _state.value.trafficMode, showScreen = false) }
  }

  fun refresh() {
    val current = _state.value
    if (current.savingConfig || current.loggingIn || current.loading) return
    if (!current.authenticated) {
      if (current.needsCredentials || current.serverConfig.accessKey.isBlank()) {
        _state.update { it.copy(currentScreen = AppScreen.Login, screenBackStack = emptyList()) }
      } else login()
      return
    }
    if (summaryJob?.isActive == true || refreshMutex.isLocked) return
    summaryJob = sessionScope.launch { refreshOnce(showIndicator = true) }
  }

  private fun refreshAfterWrite() {
    summaryJob?.cancel(); summaryJob = null
    refreshLoopJob?.cancel(); refreshLoopJob = null
    cancelOptionalReads()
    refresh()
    startRefreshLoop()
  }

  private suspend fun <T> executeWithAuthRetry(block: suspend (DeviceStateApi) -> T): T {
    return executeRemote(read = false, block = block)
  }

  private suspend fun <T> executeRead(block: suspend (DeviceStateApi) -> T): T = executeRemote(read = true, block = block)

  private suspend fun <T> executeRemote(read: Boolean, block: suspend (DeviceStateApi) -> T): T {
    val currentApi = api ?: throw IllegalStateException("api_not_configured")
    val generation = connectionGeneration
    val config = _state.value.serverConfig
    val session = remoteSession
    val current = { generation == connectionGeneration && currentApi === api && session === remoteSession }
    if (config.accessKey.isBlank() || (!_state.value.authenticated && !_state.value.loggingIn)) {
      throw CancellationException("remote_not_authenticated")
    }
    try {
      return session.execute(read, current, { (it as? HttpException)?.code() == 401 }, {
        if (!currentApi.login(LoginRequestDto(config.accessKey)).ok) throw LoginRejectedException()
      }) { block(currentApi) }
    } catch (error: Throwable) {
      if (error is CancellationException) throw error
      if (!current()) throw CancellationException("remote_identity_changed")
      if (isDenied(error)) {
        denyRemote(error)
        // Session invalidation owns the result. A caller must never publish a second, stale error.
        throw CancellationException("remote_access_revoked")
      }
      throw error
    }
  }

  private fun isDenied(error: Throwable) =
    error is LoginRejectedException || (error as? HttpException)?.code() in setOf(401, 403)

  private fun denyRemote(error: Throwable) {
    val current = _state.value
    val failure = if ((error as? HttpException)?.code() == 403) {
      ConnectionFailure("当前账号没有访问权限，请更换访问密钥或联系管理员", state = ConnectionState.AccessDenied)
    } else {
      ConnectionFailure(
        if (current.authenticated) "会话已失效，请重新连接" else "访问密钥无效或已过期，请重新输入",
        ConnectionField.AccessKey, ConnectionState.AuthenticationRequired
      )
    }
    resetSession(clearCache = true)
    _state.value = disconnectedState(current.serverConfig, failure)
    clearWidgetData()
  }

  /** Apply the directory and its dependent projections atomically, including device removal. */
  private fun acceptDevices(devices: List<DeviceSummaryDto>) {
    liveAccepted = true
    readFailures = 0
    val ids = devices.mapTo(mutableSetOf()) { it.deviceId }
    val online = devices.filter { it.status == "online" }.mapTo(mutableSetOf()) { it.deviceId }
    deviceMetricsCache.keys.retainAll(ids)
    deviceTrafficCache.keys.retainAll(ids)
    val previous = _state.value
    val selected = previous.selectedDeviceId?.takeIf { it in ids }
      ?: devices.minWithOrNull(compareBy<DeviceSummaryDto> { it.sortOrder ?: Int.MAX_VALUE }.thenBy { it.hostname })?.deviceId
    val selectionChanged = selected != previous.selectedDeviceId
    if (selectionChanged) {
      stopLive()
      trafficSelectedStart = null
    }
    val removed = previous.selectedDeviceId != null && selectionChanged
    val closeDetail = removed && previous.currentScreen in setOf(AppScreen.DeviceDetail, AppScreen.Traffic)
    val now = Instant.now().toString()
    _state.update { state ->
      val coverage = state.attentionCoverage
      state.copy(
        authenticated = true, loggingIn = false, refreshing = false, connectionFailure = null,
        dataSource = RemoteDataSource.Live, cacheSavedAt = now, devices = devices, selectedDeviceId = selected,
        metrics = state.metrics?.takeIf { it.device.deviceId == selected },
        trafficCalendar = state.trafficCalendar.takeUnless { selectionChanged },
        metricsError = state.metricsError.takeUnless { selectionChanged },
        trafficError = state.trafficError.takeUnless { selectionChanged },
        focusedBlock = state.focusedBlock.takeUnless { selectionChanged },
        overviewMetrics = state.overviewMetrics?.let { overview ->
          overview.copy(instances = overview.instances.filter { it.deviceId in ids })
        },
        editingDeviceId = state.editingDeviceId?.takeIf { it in ids },
        attentionMetrics = state.attentionMetrics.filterKeys { it in online },
        attentionCoverage = coverage.copy(
          checked = coverage.checked.intersect(online), failed = coverage.failed.intersect(online),
          lastSuccess = coverage.lastSuccess.filterKeys { it in online }
        ),
        currentScreen = if (closeDetail || state.currentScreen == AppScreen.Login) AppScreen.DeviceList else state.currentScreen,
        screenBackStack = when {
          closeDetail -> emptyList()
          removed -> state.screenBackStack.filterNot { it == AppScreen.DeviceDetail || it == AppScreen.Traffic }
          state.currentScreen == AppScreen.Settings && !state.canBrowse -> listOf(AppScreen.DeviceList)
          else -> state.screenBackStack
        },
        transitionDirection = ScreenTransitionDirection.None,
        message = if (removed) "设备已从中枢移除" else null
      )
    }
    if (devices.isEmpty() && previous.devices.isNotEmpty()) {
      remoteSnapshotCache.invalidate()
      cacheWriteJob?.cancel()
      cacheWriteJob = viewModelScope.launch { remoteResult { remoteSnapshotCache.clear() } }
    }
  }

  private suspend fun refreshOnce(showIndicator: Boolean) = refreshMutex.withLock {
    if (!_state.value.authenticated || api == null) return@withLock
    val generation = connectionGeneration
    if (showIndicator) {
      _state.update { it.copy(refreshing = true, message = null) }
    }
    try {
      val started = SystemClock.elapsedRealtime()
      val devices = executeRead { it.devices() }
      val duration = (SystemClock.elapsedRealtime() - started).toDouble()
      summaryDurationMs = if (summaryDurationMs == 0.0) duration else summaryDurationMs * 0.7 + duration * 0.3
      acceptDevices(devices)
      persistRemoteSnapshot()
      WidgetRefreshScheduler.requestImmediateIfStale(getApplication())
      loadForCurrentScreen(silent = !showIndicator)
    } catch (error: Throwable) {
      if (error is CancellationException) throw error
      if (generation != connectionGeneration || isDenied(error)) return@withLock
      readFailures = (readFailures + 1).coerceAtMost(4)
      _state.update {
        it.copy(
          dataSource = if (it.devices.isEmpty()) RemoteDataSource.Empty else RemoteDataSource.Cache,
          connectionFailure = ConnectionFailure(userFacingError(error, "刷新失败，请检查中枢连接"), state = ConnectionState.Offline),
          refreshing = false,
          // 后台轮询失败不反复弹提示（页面上的离线缓存通知已经说明状态）；手动刷新才播报（交）
          message = if (showIndicator) userFacingError(error, "刷新失败，请检查中枢连接") else it.message
        )
      }
    }
  }

  fun deleteDevice(deviceId: String) {
    sessionScope.launch {
      remoteResult { executeWithAuthRetry { it.deleteDevice(deviceId) } }
        .onSuccess {
          refreshAfterWrite()
        }
        .onFailure { error ->
          _state.update { it.copy(message = userFacingError(error, "删除失败，请稍后重试")) }
        }
    }
  }

  fun reorderDevices(deviceIds: List<String>) {
    sessionScope.launch {
      remoteResult { executeWithAuthRetry { it.reorderDevices(DeviceReorderPayloadDto(deviceIds)) } }
        .onSuccess {
          refreshAfterWrite()
        }
        .onFailure { error ->
          _state.update { it.copy(message = userFacingError(error, "设备顺序保存失败，请稍后重试")) }
        }
    }
  }

  fun updateDeviceGroup(deviceIds: List<String>, group: String?) {
    if (deviceIds.isEmpty()) return
    val normalized = group?.trim()?.takeIf { it.isNotEmpty() }?.take(64)
    sessionScope.launch {
      groupMutationMutex.withLock {
        remoteResult {
          executeWithAuthRetry {
            it.updateDeviceGroup(DeviceGroupUpdatePayloadDto(deviceIds = deviceIds, group = normalized))
          }
        }
          .onSuccess {
            refreshAfterWrite()
            _state.update { it.copy(message = if (normalized != null) "已归入「$normalized」" else "已设为未分组") }
          }
          .onFailure { error ->
            _state.update { it.copy(message = userFacingError(error, "设备分组保存失败，请稍后重试")) }
            refresh()
          }
      }
    }
  }

  /**
   * 原子化同步某个设备组的成员增删差集：
   * 同时处理新加入设备（归入该组）与取消勾选的原成员（恢复为未分组），
   * 解决单次 PUT 只改已勾选项、导致取消勾选无法移出分组的交互缺陷。
   */
  fun syncGroupMembership(group: String, addedIds: List<String>, removedIds: List<String>) {
    val normalized = group.trim().takeIf { it.isNotEmpty() }?.take(64) ?: return
    val cleanAdded = addedIds.distinct()
    val cleanRemoved = removedIds.distinct().filterNot { it in cleanAdded }
    if (cleanAdded.isEmpty() && cleanRemoved.isEmpty()) return
    sessionScope.launch {
      groupMutationMutex.withLock {
        remoteResult {
          if (cleanAdded.isNotEmpty()) {
            executeWithAuthRetry {
              it.updateDeviceGroup(DeviceGroupUpdatePayloadDto(deviceIds = cleanAdded, group = normalized))
            }
          }
          if (cleanRemoved.isNotEmpty()) {
            executeWithAuthRetry {
              it.updateDeviceGroup(DeviceGroupUpdatePayloadDto(deviceIds = cleanRemoved, group = null))
            }
          }
        }
          .onSuccess {
            refreshAfterWrite()
            val detail = buildList {
              if (cleanAdded.isNotEmpty()) add("加入 ${cleanAdded.size} 台")
              if (cleanRemoved.isNotEmpty()) add("移出 ${cleanRemoved.size} 台")
            }.joinToString("，")
            _state.update { it.copy(message = "「$normalized」成员已更新（$detail）") }
          }
          .onFailure { error ->
            _state.update { it.copy(message = userFacingError(error, "分组变更保存失败，请稍后重试")) }
            refresh()
          }
      }
    }
  }

  fun toggleGroupCollapsed(groupKey: String) {
    if (groupKey.isBlank()) return
    _state.update { current ->
      val next = if (groupKey in current.collapsedGroups) {
        current.collapsedGroups - groupKey
      } else {
        current.collapsedGroups + groupKey
      }
      persistUiPreferences(current.copy(collapsedGroups = next))
      current.copy(collapsedGroups = next)
    }
  }

  fun setCollapsedGroups(collapsed: Set<String>) {
    _state.update { current ->
      persistUiPreferences(current.copy(collapsedGroups = collapsed))
      current.copy(collapsedGroups = collapsed)
    }
  }

  fun setCompactDeviceList(compact: Boolean) {
    _state.update { current ->
      if (current.compactDeviceList == compact) return@update current
      val updated = current.copy(compactDeviceList = compact)
      persistUiPreferences(updated)
      updated
    }
  }

  fun setGroupScopedSort(enabled: Boolean) {
    _state.update { current ->
      if (current.groupScopedSort == enabled) return@update current
      val updated = current.copy(groupScopedSort = enabled)
      persistUiPreferences(updated)
      updated
    }
  }

  private fun persistUiPreferences(snapshot: AppState) {
    uiPreferencesStore.write(
      UiPreferences(
        collapsedGroups = snapshot.collapsedGroups,
        compactDeviceList = snapshot.compactDeviceList,
        groupScopedSort = snapshot.groupScopedSort,
        dismissedUpdateVersion = uiPreferencesStore.read().dismissedUpdateVersion
      )
    )
  }

  private fun loadMetrics(deviceId: String, window: MetricWindow, showScreen: Boolean, silent: Boolean = false) {
    metricsLoadJob?.cancel()
    if (!_state.value.authenticated || !appInForeground) return
    metricsLoadJob = sessionScope.launch {
      // 静默路径（15 秒自动轮询）不进入可见加载态：页面不灰化、不挡交互（交）
      if (!silent || _state.value.metrics == null) {
        _state.update { it.copy(loadingMetrics = true, message = null, metricsError = null) }
      }
      try {
        val metrics = optionalReads.withPermit { executeRead { it.metrics(deviceId, window.value, readPolicy().pointBudget) } }
        check(metrics.device.deviceId == deviceId && metrics.window == window.value) { "metrics_scope_mismatch" }
        optionalFailures.remove("metrics")
        // 记入按设备缓存：离线浏览这台设备时仍能展示最近一次成功的数据（交）
        deviceMetricsCache[deviceId] = metrics
        while (deviceMetricsCache.size > 8) deviceMetricsCache.remove(deviceMetricsCache.keys.first())
        val isCurrentRequest = _state.value.selectedDeviceId == deviceId && _state.value.selectedWindow == window
        if (isCurrentRequest) {
          _state.update {
            it.copy(
              loadingMetrics = false,
              metrics = metrics,
              currentScreen = if (showScreen) AppScreen.DeviceDetail else it.currentScreen,
              metricsError = null,
              message = null
            )
          }
          persistRemoteSnapshot()
        }
      } catch (error: Throwable) {
        if (error is CancellationException) throw error
        if (isDenied(error)) return@launch
        optionalFailed("metrics")
        if (_state.value.selectedDeviceId == deviceId && _state.value.selectedWindow == window) {
          val reason = userFacingError(error, "读取指标失败，请稍后重试")
          // 失败原因要留在页面上（而不是只闪一条 3 秒的消息条），否则页面会停在骨架屏上
          // 让人以为还在加载（交：错误态必须带重试出口）。有缓存就展示缓存，只在
          // 没有缓存时才把错误态铺满页面，否则离线换设备会退回骨架屏。
          val cached = deviceMetricsCache[deviceId]?.takeIf { it.window == window.value }
          _state.update {
            it.copy(
              loadingMetrics = false,
              metrics = it.metrics ?: cached,
              metricsError = reason,
              // 静默刷新失败不弹提示：页面上的离线缓存通知已经说明了状态（交）
              message = if (silent) it.message else reason
            )
          }
        }
      }
    }
  }

  private fun loadTraffic(deviceId: String, mode: TrafficCalendarMode, showScreen: Boolean, silent: Boolean = false) {
    val requestedAnchor = trafficAnchor
    val requestedSelectedStart = trafficSelectedStart
    trafficLoadJob?.cancel()
    if (!_state.value.authenticated || !appInForeground) return
    trafficLoadJob = sessionScope.launch {
      // 静默路径（15 秒自动轮询）不进入可见加载态（交）
      if (!silent || _state.value.trafficCalendar == null) {
        _state.update { it.copy(loadingTraffic = true, message = null, trafficError = null) }
      }
      try {
        val traffic = optionalReads.withPermit { executeRead { it.trafficCalendar(deviceId, mode.value, requestedAnchor, requestedSelectedStart) } }
        optionalFailures.remove("traffic")
        // 记入按设备缓存：离线浏览这台设备时仍能展示最近一次成功的数据（交）
        deviceTrafficCache[deviceId] = traffic
        while (deviceTrafficCache.size > 8) deviceTrafficCache.remove(deviceTrafficCache.keys.first())
        val isCurrentRequest =
          _state.value.selectedDeviceId == deviceId &&
            _state.value.trafficMode == mode &&
            trafficAnchor == requestedAnchor &&
            trafficSelectedStart == requestedSelectedStart
        if (isCurrentRequest) {
          trafficSelectedStart = traffic.cells.find { it.isSelected }?.rangeStart
          _state.update {
            it.copy(
              loadingTraffic = false,
              trafficCalendar = traffic,
              currentScreen = if (showScreen) AppScreen.Traffic else it.currentScreen,
              trafficError = null,
              message = null
            )
          }
          persistRemoteSnapshot()
        }
      } catch (error: Throwable) {
        if (error is CancellationException) throw error
        if (isDenied(error)) return@launch
        optionalFailed("traffic")
        if (_state.value.selectedDeviceId == deviceId && _state.value.trafficMode == mode) {
          val reason = userFacingError(error, "读取流量失败，请稍后重试")
          // 与指标同理：有缓存就展示缓存，只在没有缓存时才把错误态铺满页面（交）
          val cached = deviceTrafficCache[deviceId]?.takeIf { it.mode == mode.value && it.anchor == requestedAnchor && it.cells.any { cell -> cell.isSelected && cell.rangeStart == requestedSelectedStart } }
          _state.update {
            it.copy(
              loadingTraffic = false,
              trafficCalendar = it.trafficCalendar ?: cached,
              trafficError = reason,
              // 静默刷新失败不弹提示：页面上的离线缓存通知已经说明了状态（交）
              message = if (silent) it.message else reason
            )
          }
        }
      }
    }
  }

  private fun loadOverviewMetrics(window: MetricWindow) {
    overviewLoadJob?.cancel()
    if (!_state.value.authenticated || !appInForeground) return
    overviewLoadJob = sessionScope.launch {
      _state.update { it.copy(loadingOverview = true) }
      try {
        val overview = optionalReads.withPermit { executeRead { it.overviewMetrics(window.value, readPolicy().pointBudget) } }
        optionalFailures.remove("overview")
        if (_state.value.overviewWindow == window) {
          _state.update {
            it.copy(
              loadingOverview = false,
              overviewError = null,
              overviewMetrics = overview,
              message = null
            )
          }
          persistRemoteSnapshot()
        }
      } catch (error: Throwable) {
        if (error is CancellationException) throw error
        if (isDenied(error)) return@launch
        optionalFailed("overview")
        if (_state.value.overviewWindow == window) {
          _state.update { it.copy(loadingOverview = false, overviewError = userFacingError(error, "趋势数据暂不可用")) }
        }
      }
    }
  }

  /**
   * 关注规则需要每台在线设备的指标快照。并发读取、单台失败不影响其它设备；
   * 失败的设备保留上一次的快照，规则宁可用稍旧的数据也不凭空清零。
   */
  private fun loadAttentionMetrics() {
    val current = _state.value
    if (current.currentScreen != AppScreen.Attention || !current.authenticated || !appInForeground) return
    if (attentionLoadJob?.isActive == true) return
    val online = current.devices.filter { it.status == "online" }.map { it.deviceId }
    _state.update {
      it.copy(attentionCoverage = AttentionCoverage(running = online.isNotEmpty(), lastSuccess = it.attentionCoverage.lastSuccess))
    }
    if (online.isEmpty()) return
    attentionLoadJob = sessionScope.launch {
      val remaining = java.util.ArrayDeque(online)
      var failed = false
      kotlinx.coroutines.coroutineScope {
        repeat(minOf(readPolicy().concurrency, online.size)) {
          launch {
            while (remaining.isNotEmpty()) {
              currentCoroutineContext().ensureActive()
              val deviceId = remaining.removeFirst()
              val snapshot = remoteResult {
                // Rules need full fidelity. Server extrema are not a substitute for a current reading.
                optionalReads.withPermit { executeRead { it.metrics(deviceId, MetricWindow.FiveMinutes.value) } }
              }.getOrNull()?.takeIf { it.device.deviceId == deviceId && it.status == "online" && it.sampling == null }
              if (snapshot == null) failed = true
              val at = Instant.now().toString()
              _state.update { state ->
                val coverage = state.attentionCoverage
                when {
                  state.devices.none { it.deviceId == deviceId && it.status == "online" } -> state
                  snapshot == null -> state.copy(attentionCoverage = coverage.copy(failed = coverage.failed + deviceId))
                  else -> state.copy(
                    attentionMetrics = state.attentionMetrics + (deviceId to snapshot),
                    attentionCheckedAt = at,
                    attentionCoverage = coverage.copy(
                      checked = coverage.checked + deviceId,
                      lastSuccess = coverage.lastSuccess + (deviceId to at)
                    )
                  )
                }
              }
            }
          }
        }
      }
      if (failed) optionalFailed("attention") else optionalFailures.remove("attention")
      _state.update { it.copy(attentionCoverage = it.attentionCoverage.copy(running = false)) }
    }
  }

  private fun openMetricConfig(
    deviceId: String,
    blockKey: DeviceBlockKey? = null,
    instanceId: String? = null,
    showMessage: Boolean
  ) {
    sessionScope.launch {
      remoteResult { executeRead { it.metricConfig(deviceId) } }
        .onSuccess { config ->
          _state.update {
            it.copy(
              metricConfig = config,
              metricConfigDraft = config.enabledMetrics,
              enabledDeviceIdsDraft = config.enabledDeviceIds,
              instanceMetricConfigDraft = config.instanceMetricConfig,
              editingDeviceId = deviceId,
              editingBlockKey = blockKey,
              editingInstanceId = instanceId,
              message = if (showMessage) null else it.message
            )
          }
        }
        .onFailure { error ->
          _state.update { it.copy(message = userFacingError(error, "读取记录项配置失败，请稍后重试")) }
        }
    }
  }

  private fun cancelOptionalReads() {
    metricsLoadJob?.cancel(); metricsLoadJob = null
    trafficLoadJob?.cancel(); trafficLoadJob = null
    overviewLoadJob?.cancel(); overviewLoadJob = null
    attentionLoadJob?.cancel(); attentionLoadJob = null
    _state.update {
      it.copy(loadingMetrics = false, loadingTraffic = false, loadingOverview = false,
        attentionCoverage = it.attentionCoverage.copy(running = false))
    }
  }

  private fun loadForCurrentScreen(silent: Boolean = false) {
    // A periodic directory refresh must not starve the tail of a large fleet.
    if (_state.value.currentScreen == AppScreen.Attention && attentionLoadJob?.isActive == true) return
    cancelOptionalReads()
    optionalReads = Semaphore(readPolicy().concurrency)
    if (!appInForeground || !_state.value.authenticated) return
    val current = _state.value
    when (current.currentScreen) {
      AppScreen.DeviceList -> {
        loadOverviewMetrics(current.overviewWindow)
        if (twoPaneActive) {
          current.selectedDeviceId?.let { loadMetrics(it, current.selectedWindow, false, silent) }
        }
      }
      AppScreen.DeviceDetail -> {
        if (twoPaneActive) loadOverviewMetrics(current.overviewWindow)
        current.selectedDeviceId?.let { loadMetrics(it, current.selectedWindow, false, silent) }
      }
      AppScreen.Traffic -> {
        if (twoPaneActive) loadOverviewMetrics(current.overviewWindow)
        current.selectedDeviceId?.let {
          loadMetrics(it, current.selectedWindow, false, silent)
          loadTraffic(it, current.trafficMode, false, silent)
        }
      }
      AppScreen.Attention -> loadAttentionMetrics()
      else -> Unit
    }
  }

  /** 双栏主从模式（平板横屏）切换时，补齐左右两栏同屏所需的并发数据读取。 */
  fun setTwoPaneActive(active: Boolean) {
    if (twoPaneActive == active) return
    twoPaneActive = active
    if (!appInForeground || !_state.value.authenticated) return
    val current = _state.value
    if (active && current.currentScreen in setOf(AppScreen.DeviceList, AppScreen.DeviceDetail, AppScreen.Traffic)) {
      if (current.overviewMetrics == null) loadOverviewMetrics(current.overviewWindow)
      if (current.currentScreen == AppScreen.DeviceList && current.metrics == null) {
        current.selectedDeviceId?.let { loadMetrics(it, current.selectedWindow, false, silent = true) }
      }
    }
  }

  fun setNetworkMode(mode: String) {
    if (_state.value.loading || _state.value.savingConfig || _state.value.connectionFailure?.storageUnavailable == true) return
    if (mode !in setOf("auto", "standard", "saver")) return
    sessionScope.launch { remoteResult { settingsRepository.save(_state.value.serverConfig.copy(networkMode = mode)) } }
  }

  private fun startRefreshLoop() {
    if (!appInForeground || !_state.value.authenticated || refreshLoopJob?.isActive == true) return
    refreshLoopJob = sessionScope.launch {
      while (isActive) {
        delay(readPolicy().pollDelay(maxOf(readFailures, optionalFailures.values.maxOrNull() ?: 0)))
        if (appInForeground && _state.value.authenticated) {
          refreshOnce(showIndicator = false)
        }
      }
    }
  }

  private fun stopRemoteActivity(clearCache: Boolean) {
    loginJob?.cancel(); loginJob = null
    summaryJob?.cancel(); summaryJob = null
    refreshLoopJob?.cancel()
    refreshLoopJob = null
    metricsLoadJob?.cancel()
    metricsLoadJob = null
    trafficLoadJob?.cancel()
    trafficLoadJob = null
    overviewLoadJob?.cancel()
    overviewLoadJob = null
    attentionLoadJob?.cancel()
    attentionLoadJob = null
    alertJob?.cancel()
    alertJob = null
    liveJob?.cancel()
    liveJob = null
    _state.update {
      it.copy(
        refreshing = false,
        loggingIn = false,
        loadingMetrics = false,
        loadingTraffic = false,
        loadingOverview = false,
        alertCenter = it.alertCenter.copy(busy = false),
        attentionCoverage = it.attentionCoverage.copy(running = false)
      )
    }
    if (clearCache) {
      remoteSnapshotCache.invalidate()
      deviceMetricsCache.clear(); deviceTrafficCache.clear()
      cacheWriteJob?.cancel()
      cacheWriteJob = viewModelScope.launch { remoteResult { remoteSnapshotCache.clear() } }
    }
  }

  private fun applyCachedSnapshot(cached: CachedRemoteSnapshot) {
    _state.update { current ->
      if (current.authenticated || current.dataSource == RemoteDataSource.Live) {
        current
      } else {
        trafficAnchor = cached.trafficCalendar?.anchor ?: todayAnchor()
        trafficSelectedStart = cached.trafficCalendar?.cells?.firstOrNull { it.isSelected }?.rangeStart
        deviceMetricsCache.clear()
        deviceMetricsCache.putAll(cached.deviceMetrics)
        deviceTrafficCache.clear()
        deviceTrafficCache.putAll(cached.deviceTraffic)
        current.copy(
          dataSource = RemoteDataSource.Cache,
          cacheSavedAt = cached.savedAt,
          devices = cached.devices,
          selectedDeviceId = cached.selectedDeviceId?.takeIf { id -> cached.devices.any { it.deviceId == id } }
            ?: cached.devices.firstOrNull()?.deviceId,
          selectedWindow = metricWindowFor(cached.selectedWindow),
          metrics = cached.metrics,
          overviewMetrics = cached.overviewMetrics,
          attentionMetrics = cached.deviceMetrics.filterValues { it.sampling == null && it.window == MetricWindow.FiveMinutes.value },
          trafficCalendar = cached.trafficCalendar,
          trafficMode = trafficModeFor(cached.trafficCalendar?.mode),
          currentScreen = if (current.currentScreen == AppScreen.Login && cached.devices.isNotEmpty()) AppScreen.DeviceList else current.currentScreen,
          screenBackStack = if (current.currentScreen == AppScreen.Settings && cached.devices.isNotEmpty()) listOf(AppScreen.DeviceList) else current.screenBackStack
        )
      }
    }
  }

  /** 登出或换中枢时清空桌面快照，避免把上一账号的主机名留在桌面上。 */
  private fun clearWidgetData() {
    val app = getApplication<Application>()
    val store = WidgetSnapshotStore(app)
    val generation = store.invalidate()
    // A cold or unavailable WorkManager must not interrupt authentication recovery.
    // Invalidate before cancelling work so even a late worker cannot republish old data.
    try {
      WidgetRefreshScheduler.cancelAll(app)
    } catch (unavailable: IllegalStateException) {
      android.util.Log.w("GuanlanWidget", "Scheduler unavailable during session change")
    }
    viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
      store.clear(generation)
      if (store.generation() == generation) WidgetUpdater.updateAll(app)
    }
  }

  private fun persistRemoteSnapshot() {
    val current = _state.value
    if (current.dataSource != RemoteDataSource.Live || current.devices.isEmpty()) return
    val savedAt = current.cacheSavedAt ?: Instant.now().toString()
    val scope = cacheScope(current.serverConfig) ?: return
    val epoch = remoteSnapshotCache.generation()
    val snapshot = CachedRemoteSnapshot(version = 2, scope = scope, savedAt = savedAt,
      devices = current.devices, selectedDeviceId = current.selectedDeviceId,
      selectedWindow = current.selectedWindow.value, metrics = current.metrics,
      overviewMetrics = current.overviewMetrics, trafficCalendar = current.trafficCalendar,
      deviceMetrics = deviceMetricsCache.toMap(), deviceTraffic = deviceTrafficCache.toMap())
    cacheWriteJob?.cancel()
    cacheWriteJob = sessionScope.launch {
      remoteResult { remoteSnapshotCache.write(snapshot, epoch) }
    }
  }

  private fun pushCurrentScreen() {
    cancelOptionalReads()
    _state.update { current ->
      if (current.screenBackStack.lastOrNull() == current.currentScreen) {
        current
      } else {
        current.copy(screenBackStack = current.screenBackStack + current.currentScreen)
      }
    }
  }

  private fun navigateBackTo(screen: AppScreen) {
    val current = _state.value
    if (current.currentScreen == screen) return
    val targetIndex = current.screenBackStack.indexOfLast { it == screen }
    val remainingStack = if (targetIndex >= 0) {
      current.screenBackStack.take(targetIndex)
    } else {
      emptyList()
    }
    _state.update {
      it.copy(
        currentScreen = screen,
        screenBackStack = remainingStack,
        transitionDirection = ScreenTransitionDirection.Backward,
        message = null
      )
    }
    loadForCurrentScreen()
  }

  private fun clearScreenBackStack() {
    _state.update { current ->
      if (current.screenBackStack.isEmpty()) current else current.copy(screenBackStack = emptyList())
    }
  }

  private fun getBlockInstanceIds(metrics: MetricsDto?, blockKey: DeviceBlockKey): List<String> {
    if (metrics == null) return emptyList()
    return when (blockKey) {
      DeviceBlockKey.Cpu -> metrics.latest.cpuPackages.map { it.id }
      DeviceBlockKey.Gpu -> metrics.latest.gpus.map { it.id }
      DeviceBlockKey.Disk -> metrics.latest.disks.map { it.id }
      DeviceBlockKey.Network -> metrics.latest.networkInterfaces.map { it.id }
      DeviceBlockKey.Memory, DeviceBlockKey.Storage, DeviceBlockKey.Temperature, DeviceBlockKey.Fan -> emptyList()
    }
  }

  companion object {
    private const val AUTO_REFRESH_INTERVAL_MS = 15_000L
    private const val ATTENTION_REFRESH_TICKS = 4
    /** 与 Web 端一致：超过 6 秒才回来的结果视为过期，不显示。 */
    private const val LIVE_QUERY_TIMEOUT_MS = 6_000L

    /** 曲线每秒一点；进程与容器表每 2 秒一次，排序变化之间要留出读的时间。 */
    private fun defaultLiveInterval(topic: LiveTopic): Int = if (topic == LiveTopic.Metrics) 1 else 2

    // 「1 分钟」已由设备页的「实时」取代；旧缓存里存的 1m 落到最短的历史粒度
    private fun metricWindowFor(value: String): MetricWindow =
      MetricWindow.fromValue(value)?.takeIf { it != MetricWindow.OneMinute } ?: MetricWindow.FiveMinutes

    private fun trafficModeFor(value: String?): TrafficCalendarMode =
      TrafficCalendarMode.entries.firstOrNull { it.value == value } ?: TrafficCalendarMode.Day

    private fun loginErrorMessage(error: Throwable): String = userFacingError(error, "无法连接到中枢")

    private fun userFacingError(error: Throwable, fallback: String): String {
      return when ((error as? HttpException)?.code()) {
        401, 403 -> "访问密钥无效或已过期，请重新输入"
        404 -> "找不到中枢服务，请检查地址和端口"
        408, 504 -> "中枢响应超时，请检查网络后重试"
        500, 502, 503 -> "中枢暂时不可用，请稍后重试"
        else -> {
          val message = error.message.orEmpty().lowercase()
          when {
            "unknownhost" in message || "unable to resolve" in message -> "找不到中枢地址，请检查网络和域名"
            "timeout" in message || "timed out" in message -> "连接中枢超时，请检查网络后重试"
            "api_not_configured" in message -> "请先填写中枢地址"
            else -> fallback
          }
        }
      }
    }

    val Factory: ViewModelProvider.Factory = object : ViewModelProvider.Factory {
      @Suppress("UNCHECKED_CAST")
      override fun <T : ViewModel> create(modelClass: Class<T>, extras: CreationExtras): T {
        val application = checkNotNull(extras[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY])
        return MainViewModel(application) as T
      }
    }

    private fun todayAnchor(): String = Instant.now().toString()

    private fun shiftAnchor(anchor: String, mode: TrafficCalendarMode, direction: Int): String {
      return runCatching {
        val date = ZonedDateTime.parse(anchor)
        when (mode) {
          TrafficCalendarMode.Month -> date.plusMonths(direction.toLong())
          TrafficCalendarMode.Week -> date.plusWeeks(direction.toLong())
          TrafficCalendarMode.Day -> date.plusDays(direction.toLong())
        }.toInstant().toString()
      }.getOrElse {
        todayAnchor()
      }
    }
  }
}

private class LoginRejectedException : Exception()
private class LiveQueryException(val code: String) : IllegalStateException(code)
