package com.dsc.android

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import com.dsc.android.ui.oneui.OneUiTheme
import com.dsc.android.alerts.AlertCenterState
import com.dsc.android.alerts.AlertCommand
import com.dsc.android.alerts.AlertEvent
import com.dsc.android.alerts.Incident
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.geometry.Offset
import com.dsc.android.ui.oneui.OneUiTrendChart
import com.dsc.android.ui.oneui.ChartSeriesModel
import com.dsc.android.ui.screens.OnboardingScreen
import androidx.compose.runtime.CompositionLocalProvider
import com.dsc.android.ui.update.LocalUpdateController
import com.dsc.android.ui.update.PreviewUpdates
import com.dsc.android.update.UpdateCheck
import com.dsc.android.update.UpdateUiState
import com.dsc.android.ui.oneui.GuanlanTheme
import com.dsc.android.ui.oneui.OneUiAppearanceSetting
import com.dsc.android.ui.screens.AttentionScreen
import com.dsc.android.ui.screens.DetailTab
import com.dsc.android.ui.screens.DeviceDetailScreen
import com.dsc.android.ui.screens.DeviceListScreen
import com.dsc.android.ui.screens.TrafficScreen
import com.dsc.android.ui.shell.GuanlanActions
import com.dsc.android.ui.shell.GuanlanApp
import java.io.File
import java.time.Instant
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * 页面渲染冒烟测试：用假数据把各一级页面真实画一遍（Robolectric 原生图形），
 * 组合期崩溃、布局异常会在这里暴露；截图写到 build/screenshots/ 供人工核对，不做像素比对。
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w400dp-h1500dp-xhdpi")
class ScreenRenderTest {
  @get:Rule
  val compose = createAndroidComposeRule<ComponentActivity>()

  private val now: Instant = Instant.now()
  private fun ago(seconds: Long) = now.minusSeconds(seconds).toString()

  private fun wave(points: Int, stepSeconds: Long, base: Double, amplitude: Double, phase: Double = 0.0): List<SamplePointDto> =
    (0 until points).map { index ->
      val t = index.toDouble() / points * Math.PI * 4 + phase
      SamplePointDto(ago((points - index) * stepSeconds), (base + amplitude * Math.sin(t) + amplitude * 0.3 * Math.sin(t * 3.7)).coerceAtLeast(0.0))
    }

  private val devices = listOf(
    DeviceSummaryDto("nas", "nas-main", "linux", "3.0.158", status = "online", lastSeenAt = ago(8), cpuUsagePercent = 23.4, memoryUsagePercent = 61.0, memoryUsedBytes = 10_000_000_000, memoryTotalBytes = 16_000_000_000, diskUsagePercent = 72.0, diskUsedBytes = 2_900_000_000_000, diskTotalBytes = 4_000_000_000_000, sortOrder = 0, group = "存储与网络"),
    DeviceSummaryDto("ws", "workstation", "windows", "3.0.158", status = "online", lastSeenAt = ago(4), cpuUsagePercent = 91.2, gpuUsagePercent = 64.0, memoryUsagePercent = 93.5, memoryUsedBytes = 30_000_000_000, memoryTotalBytes = 32_000_000_000, diskUsagePercent = 48.0, sortOrder = 1, group = "开发设备"),
    DeviceSummaryDto("pi", "pi-garage", "linux", "3.0.150", status = "offline", lastSeenAt = ago(3 * 3600), sortOrder = 2)
  )

  private val overview = OverviewMetricsDto(
    window = MetricWindow.OneHour.value,
    instances = listOf(
      OverviewInstanceSeriesDto("nas", "nas-main", wave(60, 60, 25.0, 12.0), wave(60, 60, 9.8e9, 4e8).map { it }, emptyList(), wave(60, 60, 2.4e6, 1.8e6), wave(60, 60, 6e5, 4e5, 1.0)),
      OverviewInstanceSeriesDto("ws", "workstation", wave(60, 60, 80.0, 15.0, 2.0), wave(60, 60, 2.9e10, 1e9), emptyList(), wave(60, 60, 8e6, 6e6), wave(60, 60, 1e6, 8e5, 2.0))
    )
  )

  private val metrics = MetricsDto(
    status = "online",
    lastSeenAt = ago(4),
    window = MetricWindow.OneHour.value,
    device = DeviceDetailDto("ws", "workstation", "windows", "win32", "x64", cpuModel = "AMD Ryzen 9 7950X", agentVersion = "3.0.158", status = "online", lastSeenAt = ago(4)),
    latest = DeviceLatestDto(
      cpuUsagePercent = 91.2,
      cpuFrequencyMHz = 4870.0,
      cpuTemperatureC = 88.0,
      memoryUsedBytes = 30_000_000_000,
      memoryTotalBytes = 32_000_000_000,
      memoryAvailableBytes = 2_000_000_000,
      memoryCachedBytes = 4_000_000_000,
      memoryCommittedBytes = 38_000_000_000,
      memoryCommitLimitBytes = 42_000_000_000,
      swapUsedBytes = 3_000_000_000,
      swapTotalBytes = 10_000_000_000,
      diskUsedBytes = 960_000_000_000,
      diskTotalBytes = 2_000_000_000_000,
      system = SystemStatsDto(processCount = 312, threadCount = 4820, handleCount = 182000),
      gpus = listOf(GpuDto("gpu0", "RTX 4080", 64.0, memoryUsedBytes = 9_000_000_000, memoryTotalBytes = 16_000_000_000, temperatureC = 71.0)),
      disks = listOf(DiskDto("c", "C:", "C:\\", temperatureC = 44.0, healthStatus = "caution", healthReason = "重映射扇区计数上升", totalBytes = 2_000_000_000_000, usedBytes = 960_000_000_000))
    ),
    series = DeviceMetricSeriesDto(
      cpuUsagePercent = wave(60, 60, 80.0, 15.0, 2.0),
      cpuFrequencyMHz = wave(60, 60, 4600.0, 300.0),
      cpuTemperatureC = wave(60, 60, 82.0, 6.0, 2.0),
      gpuUsagePercent = wave(60, 60, 55.0, 25.0),
      gpuMemoryUsagePercent = wave(60, 60, 56.0, 3.0),
      gpuTemperatureC = wave(60, 60, 68.0, 4.0),
      memoryUsagePercent = wave(60, 60, 90.0, 4.0),
      swapUsagePercent = wave(60, 60, 28.0, 6.0),
      memoryUsedBytes = wave(60, 60, 2.9e10, 1e9),
      memoryCachedBytes = wave(60, 60, 4e9, 3e8),
      memoryAvailableBytes = wave(60, 60, 2e9, 8e8),
      memoryCommittedBytes = wave(60, 60, 3.8e10, 1e9),
      systemProcessCount = wave(60, 60, 310.0, 6.0),
      diskReadBytesPerSec = wave(60, 60, 4e7, 3e7),
      diskWriteBytesPerSec = wave(60, 60, 1.2e7, 9e6, 1.5),
      networkRxBytesPerSec = wave(60, 60, 8e6, 6e6),
      networkTxBytesPerSec = wave(60, 60, 1e6, 8e5, 2.0)
    )
  )

  private val processes = LiveUiState(
    deviceId = "ws",
    topic = LiveTopic.Processes,
    intervalSeconds = 2,
    sessionId = "s1",
    receivedAt = ago(1),
    lastConfirmedMillis = System.currentTimeMillis(),
    processes = LiveProcessesDto(
      observedAt = ago(1),
      totalCount = 312,
      truncated = true,
      items = listOf(
        LiveProcessDto("1", 4120, 1, "blender.exe", cpuPercent = 62.3, gpuPercent = 81.0, memoryBytes = 6.2e9, threads = 96),
        LiveProcessDto("2", 1880, 1, "chrome.exe", cpuPercent = 8.4, gpuPercent = 3.0, memoryBytes = 2.1e9, threads = 44),
        LiveProcessDto("3", 920, 1, "MsMpEng.exe", cpuPercent = 4.1, gpuPercent = null, memoryBytes = 3.4e8, threads = 61),
        LiveProcessDto("4", 7, 0, "System", cpuPercent = null, gpuPercent = null, memoryBytes = 1.2e8, threads = 280)
      )
    )
  )

  private val docker = LiveUiState(
    deviceId = "ws",
    topic = LiveTopic.Docker,
    intervalSeconds = 2,
    sessionId = "s2",
    receivedAt = ago(1),
    lastConfirmedMillis = System.currentTimeMillis(),
    docker = LiveDockerDto(
      observedAt = ago(1),
      engineId = "engine-fixture",
      totalCount = 6,
      truncated = false,
      statsCandidates = 4,
      statsRead = 4,
      items = listOf(
        LiveContainerDto("aaa111222333", "guanlan-hub-1", "ghcr.io/igngserver/guanlan-hub:3.0.181", "running", "Up 2 hours (unhealthy)", "guanlan", 11.2, 5.1e8, 2.0e9, 4.8e9, 1.9e9, 8.4e8, 2.1e9),
        LiveContainerDto("bbb111222333", "guanlan-mysql-1", "mysql:8.4", "running", "Up 14 days", "guanlan", 3.1, 6.8e8, null, 1.2e9, 5.4e8, 3.0e8, 9.2e8),
        LiveContainerDto("ccc111222333", "media-jellyfin-1", "jellyfin/jellyfin:10.10", "running", "Up 5 days", "media", 24.5, 1.8e9, 4.0e9),
        LiveContainerDto("ddd111222333", "backup-job-1", "restic/restic:0.17", "exited", "Exited (0) 2 days ago", "backup"),
        LiveContainerDto("eee111222333", "watchtower", "containrrr/watchtower:latest", "running", "Up 21 days", null, 0.2, 2.8e7, null),
        LiveContainerDto("fff111222333", "temp-bench", "alpine:3.20", "exited", "Exited (0) 3 days ago", null)
      )
    ),
    dockerRates = mapOf(
      "aaa111222333" to ContainerRates(networkRx = 10_240.0, networkTx = 7_168.0, blockRead = 0.0, blockWrite = 4_096.0),
      "bbb111222333" to ContainerRates(networkRx = 2_048.0, networkTx = 1_024.0, blockRead = 0.0, blockWrite = 1_024.0)
    )
  )

  private val baseState = AppState(
    serverConfig = ServerConfig("http://nas:38472", "key"),
    loading = false,
    authenticated = true,
    dataSource = RemoteDataSource.Live,
    devices = devices,
    overviewMetrics = overview,
    overviewWindow = MetricWindow.OneHour,
    selectedWindow = MetricWindow.OneHour,
    selectedDeviceId = "ws",
    metrics = metrics,
    attentionMetrics = mapOf("ws" to metrics),
    attentionCheckedAt = ago(20),
    currentScreen = AppScreen.DeviceList
  )

  private val actions = GuanlanActions(
    onSaveServerConfig = { _, _ -> }, onRetrySettings = {}, onLogout = {}, onSystemBack = {}, onOpenDevice = { _, _ -> },
    onDeleteDevice = {}, onReorderDevices = {}, onClearFocusedBlock = {}, onOpenTraffic = {}, onOpenDeviceEditor = {},
    onShowDeviceList = {}, onShowSettings = {}, onShowAttention = {}, onSelectOverviewWindow = {}, onSelectWindow = {},
    onSelectTrafficMode = {}, onSelectTrafficCell = {}, onShiftTrafficAnchor = {}, onOpenBlockEditor = { _, _ -> },
    onOpenInstanceEditor = { _, _, _ -> }, onCloseMetricConfigEditor = {}, onToggleMetric = {}, onToggleBlock = {},
    onToggleDeviceInstance = { _, _ -> }, onToggleInstanceMetric = { _, _ -> }, onSaveMetricConfig = {}, onRefresh = {},
    onConsumeMessage = {}
  )

  private fun render(
    name: String, appearance: OneUiAppearanceSetting = OneUiAppearanceSetting.Light,
    interact: () -> Unit = {}, content: @androidx.compose.runtime.Composable () -> Unit
  ) {
    compose.setContent {
      GuanlanTheme(appearance = appearance, reduceMotionOverride = true) {
        Box(Modifier.fillMaxSize().background(OneUiTheme.colors.canvas)) { content() }
      }
    }
    compose.waitForIdle()
    interact()
    compose.waitForIdle()
    // captureToImage 在 Robolectric 下等不到硬件重绘帧，直接把视图树画到软件 Canvas 上
    val root = compose.activity.window.decorView
    val bitmap = Bitmap.createBitmap(root.width.coerceAtLeast(1), root.height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
    root.draw(Canvas(bitmap))
    val dir = File("build/screenshots").apply { mkdirs() }
    File(dir, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
  }

  @Test
  @Config(sdk = [34], qualifiers = "w400dp-h850dp-xhdpi")
  fun loginBeforeSetup() = render("00-login") {
    OnboardingScreen(AppState(loading = false), actions)
  }

  @Test
  @Config(sdk = [34], qualifiers = "w400dp-h850dp-xhdpi")
  fun retryAfterRevocation() = render("00-login-error", OneUiAppearanceSetting.Dark) {
    OnboardingScreen(AppState(loading = false, connectionFailure = ConnectionFailure(
      "会话已失效，请重新连接", ConnectionField.AccessKey, ConnectionState.AuthenticationRequired
    )), actions)
  }

  @Test
  fun extraDarkProjection() = render("02-overview-extra-dark", OneUiAppearanceSetting.ExtraDark) {
    DeviceListScreen(state = baseState, actions = actions, embedded = false)
  }

  @Test
  fun emptyDirectory() = render("11-empty") {
    DeviceListScreen(state = baseState.copy(devices = emptyList(), overviewMetrics = null,
      selectedDeviceId = null, metrics = null, attentionMetrics = emptyMap()), actions = actions, embedded = false)
  }

  @Test
  fun offlineDirectoryKeepsTheAgeOfTheLastSnapshot() = render("11b-offline-cache", interact = {
    compose.onNodeWithContentDescription("离线缓存 15 分钟前", substring = true).assertExists()
  }) {
    DeviceListScreen(
      state = baseState.copy(authenticated = false, dataSource = RemoteDataSource.Cache, cacheSavedAt = ago(900)),
      actions = actions,
      embedded = false
    )
  }

  @Test
  fun hubAlertsWithoutDevices() {
    val incident = Incident(
      "first", "备份超时", "backup", "test", "future-level", "firing",
      acknowledged = false, silenced = false, occurrenceCount = 1, lastSeenAt = ago(3), revision = 2
    )
    val center = AlertCenterState(
      visible = true, items = listOf(incident), detail = incident,
      timeline = listOf(AlertEvent("first-event", "future-event", ago(5)))
    )
    var selected: AlertCommand? = null
    render("12-hub-alerts", interact = {
      compose.onNodeWithText("中枢告警").assertExists()
      compose.onNodeWithText("未知级别", substring = true).assertExists()
      compose.onNodeWithText("其他事件").assertExists()
      compose.onNodeWithText("确认告警").performClick()
      check(selected == AlertCommand.ToggleAcknowledgment)
    }) {
      AttentionScreen(
        state = baseState.copy(currentScreen = AppScreen.Attention, devices = emptyList(), alertCenter = center),
        actions = actions.copy(onAlert = { selected = it }), embedded = false
      )
    }
  }

  @Test
  fun partialCoverage() = render("12-partial-coverage") {
    AttentionScreen(state = baseState.copy(currentScreen = AppScreen.Attention, attentionCoverage = AttentionCoverage(
      checked = setOf("ws"), failed = setOf("nas"), lastSuccess = mapOf("ws" to ago(20))
    )), actions = actions, embedded = false)
  }

  @Test
  @Config(sdk = [34], qualifiers = "w400dp-h320dp-xhdpi")
  fun noHistoricalReadings() = render("13-empty-chart") {
    OneUiTrendChart(listOf(ChartSeriesModel("CPU", emptyList())), chartWindow(), { "—" }, "CPU")
  }

  @Test
  @Config(sdk = [34], qualifiers = "w400dp-h320dp-xhdpi")
  fun singleSeriesKeepsGapsAndTheLatestZero() = render("13b-single-series", interact = {
    compose.onNodeWithText("0%").assertExists()
  }) {
    val samples = wave(60, 60, 50.0, 25.0).filterIndexed { i, _ -> i !in 17..24 }
    val mostRecent = samples.dropLast(1) + samples.last().copy(value = 0.0)
    OneUiTrendChart(
      listOf(ChartSeriesModel("CPU", mostRecent)), chartWindow(),
      { value -> value?.let { "${it.toInt()}%" } ?: "—" }, "CPU", fixedMaxValue = 100.0
    )
  }

  private fun chartWindow() = ChartWindow(MetricWindow.OneHour, now.toEpochMilli() - 3_600_000L, now.toEpochMilli())

  @Test
  @Config(sdk = [34], qualifiers = "w400dp-h320dp-xhdpi")
  fun horizontalDragPinsSharedTimeForTwoSeries() {
    var historical = false
    val series = listOf(
      ChartSeriesModel("CPU", wave(60, 60, 50.0, 25.0).filterIndexed { i, _ -> i !in 13..18 }),
      ChartSeriesModel("内存", wave(60, 60, 70.0, 10.0, 0.6), 1)
    )
    render("14-linked-crosshair", OneUiAppearanceSetting.Dark, interact = {
      compose.onNodeWithContentDescription("负载对比", substring = true).performTouchInput {
        swipe(Offset(width * 0.8f, height * 0.55f), Offset(width * 0.45f, height * 0.55f), 400)
      }
      compose.waitForIdle()
      org.junit.Assert.assertTrue(historical)
      compose.onNodeWithText("回到最新", substring = true).assertExists()
    }) {
      OneUiTrendChart(series, chartWindow(), { value -> value?.let { "${it.toInt()}%" } ?: "—" }, "负载对比",
        fixedMaxValue = 100.0, onCursorChange = { _, _, live -> historical = !live })
    }
  }

  @Test
  fun overview() = render("01-overview") { DeviceListScreen(state = baseState, actions = actions, embedded = false) }

  @Test
  fun overviewDark() = render("02-overview-dark", OneUiAppearanceSetting.Dark) { DeviceListScreen(state = baseState, actions = actions, embedded = false) }

  @Test
  fun overviewCollapsedGroupsAndStatusPills() = render("02b-overview-collapsed-pills") {
    val info = UpdateInfoDto(available = true, latestVersion = "3.0.180", currentVersion = "3.0.175", assetSize = 18_500_000)
    val updates = PreviewUpdates(UpdateUiState(result = UpdateCheck(info)))
    CompositionLocalProvider(LocalUpdateController provides updates) {
      DeviceListScreen(
        state = baseState.copy(
          dataSource = RemoteDataSource.Cache, cacheSavedAt = ago(180),
          collapsedGroups = setOf("存储与网络", "开发设备", "__ungrouped__")
        ),
        actions = actions,
        embedded = false
      )
    }
  }

  @Test
  fun overviewCompactRows() = render("02c-overview-compact-rows") {
    DeviceListScreen(
      state = baseState.copy(compactDeviceList = true),
      actions = actions,
      embedded = false
    )
  }

  @Test
  fun overviewSingleGroupFocusAndManage() {
    val multiGroupDevices = devices + listOf(
      DeviceSummaryDto("ws2", "mac-studio", "macos", "3.0.175", status = "online", lastSeenAt = ago(6), cpuUsagePercent = 44.0, memoryUsagePercent = 58.0, memoryUsedBytes = 37_000_000_000, memoryTotalBytes = 64_000_000_000, diskUsagePercent = 55.0, diskUsedBytes = 1_100_000_000_000, diskTotalBytes = 2_000_000_000_000, sortOrder = 3, group = "开发设备")
    )
    val multiOverview = overview.copy(
      instances = overview.instances + OverviewInstanceSeriesDto("ws2", "mac-studio", wave(60, 60, 42.0, 18.0, 0.8), wave(60, 60, 3.6e10, 2e9), emptyList(), wave(60, 60, 3.2e6, 2.0e6), wave(60, 60, 8e5, 4e5))
    )
    render("02d-overview-single-group-focus") {
      DeviceListScreen(
        state = baseState.copy(devices = multiGroupDevices, overviewMetrics = multiOverview),
        actions = actions,
        embedded = false,
        initialGroupFilter = "开发设备"
      )
    }
  }

  private fun darkThreePeerFixtures(): Pair<List<DeviceSummaryDto>, OverviewMetricsDto> {
    val devGroupDevices = listOf(
      DeviceSummaryDto("u1", "ubuntu-dev", "linux", "3.0.178", status = "online", lastSeenAt = ago(5), cpuUsagePercent = 31.6, memoryUsagePercent = 52.0, memoryUsedBytes = 6_200_000_000, memoryTotalBytes = 12_000_000_000, diskUsagePercent = 58.0, diskUsedBytes = 140_000_000_000, diskTotalBytes = 240_000_000_000, sortOrder = 0, group = "开发设备"),
      DeviceSummaryDto("m1", "macos-dev", "macos", "3.0.178", status = "online", lastSeenAt = ago(6), cpuUsagePercent = 10.5, memoryUsagePercent = 36.0, memoryUsedBytes = 4_100_000_000, memoryTotalBytes = 12_000_000_000, diskUsagePercent = 49.0, diskUsedBytes = 110_000_000_000, diskTotalBytes = 220_000_000_000, sortOrder = 1, group = "开发设备"),
      DeviceSummaryDto("a1", "arch-dev", "linux", "3.0.178", status = "online", lastSeenAt = ago(7), cpuUsagePercent = 0.5, memoryUsagePercent = 22.0, memoryUsedBytes = 1_200_000_000, memoryTotalBytes = 5_500_000_000, diskUsagePercent = 38.0, diskUsedBytes = 54_000_000_000, diskTotalBytes = 140_000_000_000, sortOrder = 2, group = "开发设备")
    )
    val devOverview = OverviewMetricsDto(
      window = MetricWindow.FiveMinutes.value,
      instances = listOf(
        OverviewInstanceSeriesDto("u1", "ubuntu-dev", wave(20, 15, 22.0, 10.0, 0.2), wave(20, 15, 6.2e9, 2e8), emptyList(), wave(20, 15, 1.2e5, 4e4), wave(20, 15, 6e5, 2e5)),
        OverviewInstanceSeriesDto("m1", "macos-dev", wave(20, 15, 12.0, 6.0, 1.4), wave(20, 15, 4.1e9, 1e8), emptyList(), wave(20, 15, 3e4, 1e4), wave(20, 15, 2.5e5, 8e4)),
        OverviewInstanceSeriesDto("a1", "arch-dev", wave(20, 15, 0.6, 0.4, 2.6), wave(20, 15, 1.2e9, 5e7), emptyList(), wave(20, 15, 4e3, 2e3), wave(20, 15, 5e4, 2e4))
      )
    )
    return devGroupDevices to devOverview
  }

  @Test
  fun overviewShellDarkWithFloatingNav() {
    val (devGroupDevices, devOverview) = darkThreePeerFixtures()
    render("02f-overview-shell-dark", OneUiAppearanceSetting.Dark) {
      GuanlanApp(
        state = baseState.copy(
          devices = devices + devGroupDevices,
          overviewMetrics = devOverview,
          overviewWindow = MetricWindow.FiveMinutes
        ),
        actions = actions
      )
    }
  }

  @Test
  fun overviewSingleGroupFocusDarkThreePeers() {
    val (devGroupDevices, devOverview) = darkThreePeerFixtures()
    render("02g-overview-single-group-focus-dark", OneUiAppearanceSetting.Dark) {
      DeviceListScreen(
        state = baseState.copy(
          devices = devices + devGroupDevices,
          overviewMetrics = devOverview,
          overviewWindow = MetricWindow.FiveMinutes
        ),
        actions = actions,
        embedded = false,
        initialGroupFilter = "开发设备"
      )
    }
  }

  @Test
  fun overviewStructuredManageMode() = render("02e-overview-manage-mode") {
    DeviceListScreen(
      state = baseState,
      actions = actions,
      embedded = false,
      initialEditMode = true
    )
  }

  @Test
  fun offlineAttentionNamesTheDeviceOnceAndOpensItsOverview() {
    var opened: String? = null
    val samples = listOf(
      devices.last().copy(hostname = "Lab node", group = "甲"),
      devices.last().copy(deviceId = "other", hostname = "Lab node", group = "乙", lastSeenAt = null)
    )
    render("03b-offline-attention", interact = {
      compose.onNodeWithText("设备离线").assertDoesNotExist()
      compose.onNodeWithText("2 台离线").assertExists()
      compose.onNodeWithText("甲 · 记录 3 小时前").assertExists()
      compose.onNodeWithText("乙 · 暂无记录时间").performClick()
      compose.runOnIdle { org.junit.Assert.assertEquals("other", opened) }
      compose.onNodeWithText("硬盘 55/65 °C", substring = true).assertExists()
    }) {
      AttentionScreen(
        state = baseState.copy(currentScreen = AppScreen.Attention, devices = samples),
        actions = actions.copy(onOpenDevice = { id, block ->
          org.junit.Assert.assertNull(block)
          opened = id
        }),
        embedded = false
      )
    }
  }

  @Test
  fun filteredOfflineAttentionOmitsTheSelectedGroup() = render("03e-offline-group", interact = {
    compose.onNodeWithText("甲 (1)").performClick()
    compose.onNodeWithText("记录 3 小时前").assertExists()
    compose.onNodeWithText("甲 · 记录 3 小时前").assertDoesNotExist()
    compose.onNodeWithText("Other station").assertDoesNotExist()
  }) {
    val samples = listOf(devices.last().copy(group = "甲"),
      devices.last().copy(group = "乙", hostname = "Other station", deviceId = "other"))
    AttentionScreen(
      state = baseState.copy(currentScreen = AppScreen.Attention, devices = samples),
      actions = actions, embedded = false
    )
  }

  @Test
  @Config(sdk = [34], qualifiers = "w360dp-h850dp-xhdpi")
  fun offlineTrendLargeText() = render("03f-offline-large", OneUiAppearanceSetting.Dark, interact = {
    compose.onNodeWithText("离线 · 记录 3 小时前 · Linux").assertExists()
    compose.onNodeWithText("恢复上报后", substring = true).assertDoesNotExist()
  }) {
    val sample = devices.last().copy(hostname = "Long synthetic station name", group = "设备实验室的长分组名称")
    CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.5f)) {
      DeviceListScreen(state = baseState.copy(devices = listOf(sample)), actions = actions, embedded = false)
    }
  }

  @Test
  fun offlineTrendUsesOnlyItsHeader() = render("03c-offline-trend", interact = {
    compose.onNodeWithText("离线 · 记录 3 小时前 · Linux").assertExists()
    compose.onNodeWithText("恢复上报后", substring = true).assertDoesNotExist()
  }) {
    DeviceListScreen(state = baseState.copy(devices = listOf(devices.last())), actions = actions, embedded = false)
  }

  @Test
  fun offlineCompactAndUnknownRemainDistinct() = render("03d-offline-compact", interact = {
    compose.onNodeWithText("离线 · 记录 3 小时前").assertExists()
    compose.onNodeWithText("状态未知 · 时间异常").assertExists()
  }) {
    val unknown = devices.last().copy(deviceId = "new", hostname = "New", status = "unknown", lastSeenAt = ago(-1200))
    DeviceListScreen(
      state = baseState.copy(devices = listOf(devices.last(), unknown), compactDeviceList = true),
      actions = actions,
      embedded = false
    )
  }

  @Test
  fun attention() = render("03-attention") {
    AttentionScreen(state = baseState.copy(currentScreen = AppScreen.Attention), actions = actions, embedded = false)
  }

  @Test
  fun deviceOverview() = render("04-device-overview") {
    DeviceDetailScreen(state = baseState.copy(currentScreen = AppScreen.DeviceDetail), actions = actions, embedded = false)
  }

  @Test
  fun deviceMemory() = render("05-device-memory") {
    DeviceDetailScreen(state = baseState.copy(currentScreen = AppScreen.DeviceDetail, focusedBlock = DeviceBlockKey.Memory), actions = actions, embedded = false)
  }

  @Test
  fun deviceProcesses() = render("06-device-processes") {
    DeviceDetailScreen(
      state = baseState.copy(currentScreen = AppScreen.DeviceDetail, live = processes),
      actions = actions,
      embedded = false,
      initialTab = DetailTab.Processes
    )
  }

  @Test
  fun deviceContainers() = render("06b-device-containers") {
    DeviceDetailScreen(
      state = baseState.copy(currentScreen = AppScreen.DeviceDetail, live = docker),
      actions = actions,
      embedded = false,
      initialTab = DetailTab.Containers
    )
  }

  @Test
  fun deviceContainersDark() = render("06c-device-containers-dark", OneUiAppearanceSetting.Dark) {
    DeviceDetailScreen(
      state = baseState.copy(currentScreen = AppScreen.DeviceDetail, live = docker),
      actions = actions,
      embedded = false,
      initialTab = DetailTab.Containers
    )
  }

  @Test
  fun deviceHardware() = render("07-device-hardware") {
    DeviceDetailScreen(state = baseState.copy(currentScreen = AppScreen.DeviceDetail), actions = actions, embedded = false, initialTab = DetailTab.Hardware)
  }

  @Test
  @Config(sdk = [34], qualifiers = "w1024dp-h768dp-xhdpi")
  fun tabletLandscapeTwoPaneShell() = render("08-tablet-landscape-shell") {
    GuanlanApp(state = baseState.copy(currentScreen = AppScreen.DeviceList), actions = actions)
  }

  @Test
  @Config(sdk = [34], qualifiers = "w1024dp-h768dp-xhdpi")
  fun tabletLandscapeSettings() = render("09-tablet-landscape-settings") {
    GuanlanApp(state = baseState.copy(currentScreen = AppScreen.Settings), actions = actions)
  }

  @Test
  @Config(sdk = [34], qualifiers = "w1024dp-h768dp-xhdpi")
  fun tabletLandscapeTraffic() {
    val traffic = TrafficCalendarDto(
      mode = "day",
      anchor = ago(0),
      title = "2026 年 10 月",
      rangeStart = ago(86400 * 30),
      rangeEnd = ago(0),
      totalRxBytes = 128_000_000_000.0,
      totalTxBytes = 42_000_000_000.0,
      cells = (1..30).map { day ->
        TrafficCalendarCellDto(
          key = "day-$day",
          label = "%02d".format(day),
          rangeStart = ago((30 - day) * 86400L),
          rangeEnd = ago((29 - day) * 86400L),
          totalRxBytes = day * 2_000_000_000.0,
          totalTxBytes = day * 500_000_000.0,
          isInPrimaryScope = true,
          isCurrentPeriod = day == 30,
          isSelected = day == 29
        )
      },
      records = listOf(
        TrafficRangeRecordDto(ago(3600), 1_200_000_000.0, 300_000_000.0, 1_500_000_000.0),
        TrafficRangeRecordDto(ago(7200), 900_000_000.0, 210_000_000.0, 1_110_000_000.0)
      )
    )
    render("10-tablet-landscape-traffic") {
      TrafficScreen(
        state = baseState.copy(currentScreen = AppScreen.Traffic, trafficCalendar = traffic),
        actions = actions,
        embedded = true
      )
    }
  }
}
