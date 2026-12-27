package com.dsc.android

import androidx.lifecycle.ViewModelStore
import com.dsc.android.alerts.AlertCapabilities
import com.dsc.android.alerts.AlertCommand
import com.dsc.android.alerts.AlertEvent
import com.dsc.android.alerts.AlertPage
import com.dsc.android.alerts.Incident
import com.dsc.android.alerts.Silence
import com.dsc.android.update.UpdateChannel
import com.dsc.android.widget.WidgetSnapshot
import com.dsc.android.widget.WidgetSnapshotStore
import java.io.File
import java.lang.reflect.Proxy
import java.nio.file.Files
import java.time.Instant
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.resume
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.*
import okhttp3.OkHttpClient
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.HttpException
import retrofit2.Response
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import com.dsc.android.ui.shell.resolvedScreen

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class RemoteViewModelTest {
  private class FakeUpdates : DeviceUpdateSource {
    var checks = 0
    override var channel = "preview"
    override val downloadClient = OkHttpClient()
    override suspend fun check(manual: Boolean): UpdateInfoDto { checks++; return UpdateInfoDto(message = "direct feed") }
    override fun validatePackage(file: File, update: UpdateInfoDto) {}
  }
  private class Settings(config: ServerConfig) : ConnectionSettings {
    val values = MutableStateFlow(config)
    override fun settings() = values
    override suspend fun save(config: ServerConfig) { values.value = connectionRecord(values.value, config) }
    override suspend fun clear() { values.value = ServerConfig() }
  }
  private fun api(call: (String, Array<out Any?>) -> Any?): DeviceStateApi = Proxy.newProxyInstance(
    DeviceStateApi::class.java.classLoader, arrayOf(DeviceStateApi::class.java)
  ) { _, method, arguments -> call(method.name, arguments ?: emptyArray()) } as DeviceStateApi

  private val config = ServerConfig("https://hub.example", "fixture-account", "opaque-fixture-id")
  private val device = DeviceSummaryDto("a", "nas", "linux", status = "online")
  private fun metric(id: String = "a") = MetricsDto(status = "online", device = DeviceDetailDto(id, id, "linux", "linux", "amd64", status = "online"), latest = DeviceLatestDto(), series = DeviceMetricSeriesDto())

  private fun denied(code: Int) = HttpException(Response.error<Unit>(code, "".toResponseBody()))

  private suspend fun TestScope.withHub(
    settings: ConnectionSettings = Settings(config),
    respond: (String, Array<out Any?>) -> Any?,
    verify: suspend TestScope.(MainViewModel) -> Unit
  ) {
    Dispatchers.setMain(StandardTestDispatcher(testScheduler))
    val dir = Files.createTempDirectory("guanlan-session").toFile()
    val store = ViewModelStore()
    try {
      val vm = MainViewModel(RuntimeEnvironment.getApplication(), settings, RemoteSnapshotCache(File(dir, "cache.json")), FakeUpdates()) {
        Triple(api(respond), InMemoryCookieJar(), OkHttpClient())
      }
      store.put("vm", vm)
      vm.onAppForeground()
      runCurrent()
      verify(vm)
    } finally {
      store.clear()
      Dispatchers.resetMain()
      dir.deleteRecursively()
    }
  }

  @Test fun sameCredentialsRetryOnceEvenWhenTheSettingsFlowDoesNotEmit() = runTest {
    var logins = 0
    var reads = 0
    withHub(respond = { name, _ -> when (name) {
      "login" -> { logins++; LoginResponseDto(true) }
      "devices" -> if (++reads == 1) throw java.io.IOException() else listOf(device)
      "overviewMetrics" -> OverviewMetricsDto("1h")
      else -> error("unexpected $name")
    } }) { vm ->
      assertEquals(ConnectionState.Offline, vm.state.value.connectionState)
      assertEquals(AppScreen.Login, vm.state.value.resolvedScreen())
      vm.clearMessage()
      assertNotNull(vm.state.value.connectionFailure)
      repeat(3) { vm.connectOrRetry(config.baseUrl + "/", config.accessKey) }
      runCurrent()
      assertEquals(2, logins)
      assertEquals(2, reads)
      assertEquals(ConnectionState.Connected, vm.state.value.connectionState)
      assertEquals(AppScreen.DeviceList, vm.state.value.resolvedScreen())
      assertNull(vm.state.value.connectionFailure)
      assertNotNull(vm.state.value.overviewMetrics)
      advanceTimeBy(15_001)
      runCurrent()
      assertEquals(3, reads)
    }
  }

  @Test fun sameConfigurationRetriesADisconnectedDirectoryWithoutReauthenticating() = runTest {
    var logins = 0
    var reads = 0
    withHub(respond = { name, _ -> when (name) {
      "login" -> { logins++; LoginResponseDto(true) }
      "devices" -> if (++reads == 2) throw java.io.IOException() else listOf(device)
      "overviewMetrics" -> OverviewMetricsDto("1h")
      else -> error("unexpected $name")
    } }) { vm ->
      vm.refresh()
      runCurrent()
      assertEquals(ConnectionState.Offline, vm.state.value.connectionState)
      vm.connectOrRetry(config.baseUrl, config.accessKey)
      vm.connectOrRetry(config.baseUrl, config.accessKey)
      runCurrent()
      assertEquals(1, logins)
      assertEquals(3, reads)
      assertEquals(ConnectionState.Connected, vm.state.value.connectionState)
    }
  }

  @Test fun revokedSessionClearsProjectionAndRestoresOnlyAfterExplicitLogin() = runTest {
    var logins = 0
    var reads = 0
    var revoked = false
    withHub(respond = { name, _ -> when (name) {
      "login" -> { logins++; LoginResponseDto(true) }
      "devices" -> { reads++; if (revoked) throw denied(401) else listOf(device) }
      "overviewMetrics" -> OverviewMetricsDto("1h")
      "metrics" -> metric()
      else -> error("unexpected $name")
    } }) { vm ->
      vm.openDevice("a")
      runCurrent()
      assertNotNull(vm.state.value.metrics)
      val previous = vm.state.value.sessionGeneration
      revoked = true
      vm.refresh()
      runCurrent()
      assertEquals(2, logins)
      assertEquals(3, reads)
      val state = vm.state.value
      assertTrue(previous < state.sessionGeneration)
      assertEquals(ConnectionState.AuthenticationRequired, state.connectionState)
      assertEquals(AppScreen.Login, state.resolvedScreen())
      assertTrue(state.devices.isEmpty())
      assertTrue(state.screenBackStack.isEmpty())
      assertNull(state.metrics)
      assertNull(state.overviewMetrics)
      assertFalse(state.authenticated)
      vm.onAppBackground()
      vm.onAppForeground()
      vm.refresh()
      runCurrent()
      assertEquals(2, logins)
      revoked = false
      vm.connectOrRetry(config.baseUrl, config.accessKey)
      runCurrent()
      assertTrue(vm.state.value.authenticated)
      assertEquals(3, logins)
      assertEquals(4, reads)
      assertNotNull(vm.state.value.overviewMetrics)
    }
  }

  @Test fun accessDeniedDoesNotRetryOnForegroundOrPretendTheDirectoryIsEmpty() = runTest {
    var logins = 0
    withHub(respond = { name, _ ->
      check(name == "login")
      logins++
      throw denied(403)
    }) { vm ->
      assertEquals(ConnectionState.AccessDenied, vm.state.value.connectionState)
      assertEquals(AppScreen.Login, vm.state.value.resolvedScreen())
      vm.showSettings()
      assertEquals(AppScreen.Settings, vm.state.value.resolvedScreen())
      vm.handleBack()
      vm.onAppBackground()
      vm.onAppForeground()
      runCurrent()
      assertEquals(1, logins)
      assertEquals(AppScreen.Login, vm.state.value.resolvedScreen())
      assertTrue(vm.state.value.connectionFailure!!.message.contains("权限"))
    }
  }

  @Test fun rejectedLoginAndInvalidFieldsDoNotReadOrCreateAHubSession() = runTest {
    var calls = 0
    withHub(Settings(ServerConfig()), respond = { name, _ ->
      check(name == "login")
      calls++
      LoginResponseDto(false)
    }) { vm ->
      vm.connectOrRetry("https://", config.accessKey)
      assertEquals(ConnectionField.Address, vm.state.value.connectionFailure?.field)
      vm.connectOrRetry(config.baseUrl, " ")
      assertEquals(ConnectionField.AccessKey, vm.state.value.connectionFailure?.field)
      assertEquals(0, calls)
      vm.connectOrRetry(config.baseUrl, config.accessKey)
      runCurrent()
      assertEquals(1, calls)
      assertEquals(ConnectionState.AuthenticationRequired, vm.state.value.connectionState)
      assertFalse(vm.state.value.canBrowse)
    }
  }

  @Test fun alertActionsAreScopedAndAvailableWithoutDevices() = runTest {
    var incident = Incident(
      "incident", "Service interrupted", "service", "test", "future-level", "firing",
      acknowledged = false, silenced = false, occurrenceCount = 1, lastSeenAt = Instant.now().toString(), revision = 2
    )
    val token = java.util.UUID.randomUUID().toString()
    var writes = 0
    var stale = false
    withHub(respond = { name, args -> when (name) {
      "login" -> LoginResponseDto(true)
      "devices" -> emptyList<DeviceSummaryDto>()
      "overviewMetrics" -> OverviewMetricsDto("1h")
      "alertCapabilities" -> AlertCapabilities(true, token)
      "incidents" -> AlertPage(listOf(incident))
      "incident" -> incident
      "alertEvents" -> AlertPage(listOf(AlertEvent("event", "future-event", incident.lastSeenAt)))
      "acknowledge" -> {
        check(args[0] == incident.incidentId && args[2] == token)
        check(args[3] == mapOf("expectedRevision" to incident.revision))
        writes++
        if (stale) throw denied(403)
        incident = incident.copy(acknowledged = args[1] == "ack", revision = incident.revision + 1)
        Unit
      }
      "silence" -> {
        check(args[0] == token && (args[1] as Silence).incidentId == incident.incidentId)
        writes++
        incident = incident.copy(silenced = true, revision = incident.revision + 1)
        Unit
      }
      else -> error("unexpected $name")
    } }) { vm ->
      vm.showAttention()
      runCurrent()
      assertEquals(incident, vm.state.value.alertCenter.items.single())
      vm.handleAlert(AlertCommand.Expand(incident.incidentId))
      runCurrent()
      assertEquals("future-event", vm.state.value.alertCenter.timeline.single().type)
      vm.handleAlert(AlertCommand.ToggleAcknowledgment)
      vm.handleAlert(AlertCommand.ToggleAcknowledgment)
      runCurrent()
      assertEquals(1, writes)
      assertTrue(vm.state.value.alertCenter.detail!!.acknowledged)
      vm.handleAlert(AlertCommand.SilenceHour)
      runCurrent()
      assertTrue(vm.state.value.alertCenter.detail!!.silenced)
      stale = true
      vm.handleAlert(AlertCommand.ToggleAcknowledgment)
      runCurrent()
      assertEquals(3, writes)
      assertNotNull(vm.state.value.alertCenter.error)
      assertTrue(vm.state.value.authenticated)
      vm.logout()
      assertTrue(vm.state.value.alertCenter.items.isEmpty())
    }
  }

  @Test fun failedAttentionCheckDoesNotClaimAnOldReadingAsFresh() = runTest {
    var failSecond = false
    withHub(respond = { name, args -> when (name) {
      "login" -> LoginResponseDto(true)
      "devices" -> listOf(device, device.copy(deviceId = "b"))
      "overviewMetrics" -> OverviewMetricsDto("1h")
      "alertCapabilities" -> throw denied(404)
      "metrics" -> if (failSecond && args[0] == "b") throw java.io.IOException() else metric(args[0] as String)
      else -> error("unexpected $name")
    } }) { vm ->
      vm.showAttention()
      runCurrent()
      assertFalse(vm.state.value.alertCenter.visible)
      val ids = listOf("a", "b")
      assertTrue(vm.state.value.attentionCoverage.complete(ids))
      val previous = vm.state.value.attentionCoverage.lastSuccess["b"]
      assertNotNull(previous)
      failSecond = true
      vm.refresh()
      runCurrent()
      val state = vm.state.value
      assertFalse(state.attentionCoverage.running)
      assertFalse(state.attentionCoverage.complete(ids))
      assertEquals(setOf("b"), state.attentionCoverage.failed)
      assertEquals(previous, state.attentionCoverage.lastSuccess["b"])
      assertNotNull(state.attentionMetrics["b"])
    }
  }

  @Test fun deletedDeviceIsRemovedFromDetailAndAllLiveProjectionsOnRefresh() = runTest {
    var present = true
    withHub(respond = { name, _ -> when (name) {
      "login" -> LoginResponseDto(true)
      "devices" -> if (present) listOf(device) else emptyList<DeviceSummaryDto>()
      "overviewMetrics" -> OverviewMetricsDto("1h")
      "metrics" -> metric()
      else -> error("unexpected $name")
    } }) { vm ->
      vm.openDevice("a")
      runCurrent()
      assertNotNull(vm.state.value.metrics)
      present = false
      vm.refresh()
      runCurrent()
      val state = vm.state.value
      assertTrue(state.authenticated)
      assertEquals(AppScreen.DeviceList, state.resolvedScreen())
      assertNull(state.selectedDeviceId)
      assertNull(state.metrics)
      assertNull(state.live)
      assertTrue(state.devices.isEmpty())
    }
  }

  @Test fun updateCheckWorksWithoutHubConfiguration() = runTest {
    Dispatchers.setMain(StandardTestDispatcher(testScheduler))
    val dir = Files.createTempDirectory("guanlan-update-no-hub").toFile(); val store = ViewModelStore()
    try {
      val updates = FakeUpdates()
      val vm = MainViewModel(RuntimeEnvironment.getApplication(), Settings(ServerConfig()), RemoteSnapshotCache(File(dir, "cache.json")), updates) { error("updates must not create a Hub API") }
      store.put("vm", vm); runCurrent(); vm.onAppForeground(); runCurrent()
      assertEquals(1, updates.checks)
      assertEquals("direct feed", vm.updates.state.value.info?.message)
      vm.showSettings()
      assertEquals(AppScreen.Settings, vm.state.value.resolvedScreen())
      vm.updates.setChannel(UpdateChannel.Stable); runCurrent()
      assertEquals("stable", vm.updates.state.value.channel.key)
      assertEquals(2, updates.checks)
    } finally { store.clear(); Dispatchers.resetMain(); dir.deleteRecursively() }
  }

  @Test fun summaryCommitsBeforeHungOverviewAndForegroundDoesNotLogInTwice() = runTest {
    Dispatchers.setMain(StandardTestDispatcher(testScheduler))
    val dir = Files.createTempDirectory("guanlan-viewmodel").toFile(); val store = ViewModelStore()
    var logins = 0; var metrics = 0; var calendars = 0; var overviews = 0
    val overview = CompletableDeferred<OverviewMetricsDto>()
    val fake = api { name, args -> when (name) {
      "login" -> { logins++; LoginResponseDto(true) }
      "devices" -> listOf(device)
      "overviewMetrics" -> {
        overviews++
        @Suppress("UNCHECKED_CAST") val continuation = args.last() as Continuation<Any?>
        backgroundScope.launch { continuation.resume(overview.await()) }
        COROUTINE_SUSPENDED
      }
      "metrics" -> { metrics++; metric() }
      "trafficCalendar" -> { calendars++; error("unexpected calendar") }
      "updateInfo" -> UpdateInfoDto()
      else -> error("unexpected call: $name")
    } }
    try {
      val vm = MainViewModel(RuntimeEnvironment.getApplication(), Settings(config), RemoteSnapshotCache(File(dir, "cache.json")), FakeUpdates()) { Triple(fake, InMemoryCookieJar(), OkHttpClient()) }
      store.put("vm", vm); vm.onAppForeground(); runCurrent()
      assertTrue(vm.state.value.authenticated); assertEquals("a", vm.state.value.devices.single().deviceId)
      assertEquals(1, logins); assertEquals(0, metrics); assertEquals(0, calendars); assertEquals(1, overviews)
      vm.showSettings(); runCurrent(); overview.complete(OverviewMetricsDto("5m")); runCurrent()
      assertNull("cancelled overview must not fill a hidden page", vm.state.value.overviewMetrics)
      vm.onAppBackground(); vm.onAppForeground(); runCurrent()
      assertEquals(1, logins)
    } finally { store.clear(); Dispatchers.resetMain(); dir.deleteRecursively() }
  }

  @Test fun lateWidgetWorkerCannotRepublishThePreviousIdentity() = runTest {
    val old = WidgetSnapshotStore(RuntimeEnvironment.getApplication())
    val host = WidgetSnapshotStore(RuntimeEnvironment.getApplication())
    val previous = old.generation()
    assertTrue(old.write(WidgetSnapshot(updatedAt = 123), previous))
    val generation = host.invalidate()
    assertNull(old.read())
    host.clear(generation)
    assertFalse(old.write(WidgetSnapshot(updatedAt = 456), previous))
    assertTrue(host.write(WidgetSnapshot(updatedAt = 789), generation))
    assertEquals(789L, old.read()?.updatedAt)
    host.clear()
  }

  @Test fun oldLoginCannotPublishAcrossAnIdentityReplacement() = runTest {
    Dispatchers.setMain(StandardTestDispatcher(testScheduler))
    val dir = Files.createTempDirectory("guanlan-identity").toFile(); val store = ViewModelStore()
    val settings = Settings(config); val late = CompletableDeferred<LoginResponseDto>(); var first = true
    val fake = api { name, args -> when (name) {
      "login" -> if (first) {
        first = false
        @Suppress("UNCHECKED_CAST") val continuation = args.last() as Continuation<Any?>
        backgroundScope.launch { continuation.resume(late.await()) }; COROUTINE_SUSPENDED
      } else LoginResponseDto(true)
      "devices" -> listOf(device.copy(deviceId = "new-account"))
      "updateInfo" -> UpdateInfoDto()
      else -> error("unexpected: $name")
    } }
    try {
      val vm = MainViewModel(RuntimeEnvironment.getApplication(), settings, RemoteSnapshotCache(File(dir, "cache.json")), FakeUpdates()) { Triple(fake, InMemoryCookieJar(), OkHttpClient()) }
      store.put("vm", vm); runCurrent()
      settings.save(config.copy(accessKey = "new-fixture-account")); runCurrent()
      repeat(100) { runCurrent(); withContext(Dispatchers.Default) { delay(1) } }
      late.complete(LoginResponseDto(true)); runCurrent()
      assertEquals("new-account", vm.state.value.devices.single().deviceId)
      assertEquals("new-fixture-account", vm.state.value.serverConfig.accessKey)
    } finally { store.clear(); Dispatchers.resetMain(); dir.deleteRecursively() }
  }

  @Test fun attentionIsPageScopedBoundedAndAlwaysFullPrecision() = runTest {
    Dispatchers.setMain(StandardTestDispatcher(testScheduler))
    val dir = Files.createTempDirectory("guanlan-attention").toFile(); val store = ViewModelStore()
    val release = CompletableDeferred<Unit>(); var calls = 0
    val fake = api { name, args -> when (name) {
      "login" -> LoginResponseDto(true)
      "alertCapabilities" -> AlertCapabilities(false)
      "devices" -> (1..20).map { device.copy(deviceId = it.toString()) }
      "overviewMetrics" -> OverviewMetricsDto("5m")
      "metrics" -> {
        calls++; assertNull(args[2])
        @Suppress("UNCHECKED_CAST") val continuation = args.last() as Continuation<Any?>
        backgroundScope.launch { release.await(); continuation.resume(metric(args[0] as String)) }
        COROUTINE_SUSPENDED
      }
      "updateInfo" -> UpdateInfoDto()
      else -> error("unexpected: $name")
    } }
    try {
      val vm = MainViewModel(RuntimeEnvironment.getApplication(), Settings(config.copy(networkMode = "saver")), RemoteSnapshotCache(File(dir, "cache.json")), FakeUpdates()) { Triple(fake, InMemoryCookieJar(), OkHttpClient()) }
      store.put("vm", vm); vm.onAppForeground(); runCurrent(); assertEquals(0, calls)
      vm.showAttention(); runCurrent(); assertEquals(1, calls)
      vm.showSettings(); runCurrent(); release.complete(Unit); runCurrent()
      assertEquals(1, calls); assertTrue(vm.state.value.attentionMetrics.isEmpty())
    } finally { store.clear(); Dispatchers.resetMain(); dir.deleteRecursively() }
  }

  @Test fun syncGroupMembershipAppliesAdditionsAndRemovalsAndPeerSwitchKeepsSingleBackStep() = runTest {
    Dispatchers.setMain(StandardTestDispatcher(testScheduler))
    val dir = Files.createTempDirectory("guanlan-group-sync").toFile(); val store = ViewModelStore()
    val groupPayloads = mutableListOf<DeviceGroupUpdatePayloadDto>()
    val fleet = listOf(
      device.copy(deviceId = "a", hostname = "node-a", group = "宿主机"),
      device.copy(deviceId = "b", hostname = "node-b", group = "宿主机"),
      device.copy(deviceId = "c", hostname = "node-c", group = null)
    )
    val fake = api { name, args -> when (name) {
      "login" -> LoginResponseDto(true)
      "devices" -> fleet
      "overviewMetrics" -> OverviewMetricsDto("1h")
      "metrics" -> metric(args[0] as String)
      "updateDeviceGroup" -> {
        val payload = args[0] as DeviceGroupUpdatePayloadDto
        groupPayloads += payload
        DeviceGroupUpdateResponseDto(ok = true, group = payload.group)
      }
      else -> error("unexpected: $name")
    } }
    try {
      val vm = MainViewModel(RuntimeEnvironment.getApplication(), Settings(config), RemoteSnapshotCache(File(dir, "cache.json")), FakeUpdates()) { Triple(fake, InMemoryCookieJar(), OkHttpClient()) }
      store.put("vm", vm); vm.onAppForeground(); runCurrent()

      vm.syncGroupMembership("宿主机", addedIds = listOf("c"), removedIds = listOf("b"))
      runCurrent()
      assertEquals(2, groupPayloads.size)
      assertEquals(DeviceGroupUpdatePayloadDto(listOf("c"), "宿主机"), groupPayloads[0])
      assertEquals(DeviceGroupUpdatePayloadDto(listOf("b"), null), groupPayloads[1])

      // 设备页内切换同组机器不应重复压入 DeviceDetail 返回栈
      vm.openDevice("a"); runCurrent()
      vm.openDevice("b"); runCurrent()
      assertEquals(listOf(AppScreen.DeviceList), vm.state.value.screenBackStack)
      vm.handleBack(); runCurrent()
      assertEquals(AppScreen.DeviceList, vm.state.value.currentScreen)

      vm.toggleGroupCollapsed("宿主机")
      vm.setCompactDeviceList(true)
      assertTrue("宿主机" in vm.state.value.collapsedGroups)
      assertTrue(vm.state.value.compactDeviceList)
    } finally { store.clear(); Dispatchers.resetMain(); dir.deleteRecursively() }
  }
}
