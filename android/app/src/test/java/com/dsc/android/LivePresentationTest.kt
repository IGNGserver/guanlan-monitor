package com.dsc.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LivePresentationTest {
  private fun process(pid: Long, cpu: Double?, name: String = "p$pid", gpu: Double? = null) =
    LiveProcessDto(id = "$pid", pid = pid, name = name, cpuPercent = cpu, gpuPercent = gpu)

  @Test
  fun errorCodeComesFromHubBody() {
    assertEquals("device_not_connected", liveErrorCodeFromBody("""{"error":"device_not_connected"}"""))
    assertNull(liveErrorCodeFromBody("<html>502</html>"))
    assertNull(liveErrorCodeFromBody(null))
  }

  @Test
  fun failuresSayWhatTheyDoNotMean() {
    val denied = describeLiveFailure("docker_permission_denied")
    assertTrue("权限不足不能读成没有容器：${denied.detail}", denied.detail.contains("不代表没有容器"))
    assertTrue(describeLiveFailure("collection_busy").transient)
    assertFalse(describeLiveFailure("device_not_connected").transient)
    assertEquals("查询未完成", describeLiveFailure("something_new").title)
  }

  @Test
  fun liveIsOnlyClaimedForConfirmedFreshResults() {
    assertEquals(LiveTone.Live, liveStatus(false, hasResult = true, expired = false, failure = null, ageSeconds = 0).tone)
    assertEquals(LiveTone.Stale, liveStatus(false, hasResult = true, expired = false, failure = describeLiveFailure("collection_busy"), ageSeconds = 3).tone)
    assertEquals(LiveTone.Stale, liveStatus(false, hasResult = false, expired = true, failure = null, ageSeconds = 9).tone)
    assertEquals(LiveTone.Unavailable, liveStatus(false, hasResult = false, expired = false, failure = describeLiveFailure("device_not_connected"), ageSeconds = 0).tone)
    assertEquals(LiveTone.Paused, liveStatus(true, hasResult = true, expired = false, failure = null, ageSeconds = 0).tone)
  }

  @Test
  fun resultsExpireAfterTwoIntervalsOrSixSeconds() {
    assertFalse(liveExpired(lastConfirmedMillis = 1_000, nowMillis = 6_500, intervalSeconds = 1, paused = false))
    assertTrue(liveExpired(lastConfirmedMillis = 1_000, nowMillis = 7_500, intervalSeconds = 1, paused = false))
    assertFalse(liveExpired(lastConfirmedMillis = 1_000, nowMillis = 20_000, intervalSeconds = 10, paused = false))
    assertFalse("暂停时不算过期", liveExpired(lastConfirmedMillis = 1_000, nowMillis = 60_000, intervalSeconds = 1, paused = true))
  }

  @Test
  fun unknownValuesSortLastInBothDirections() {
    val items = listOf(process(1, null), process(2, 10.0), process(3, 50.0))
    assertEquals(listOf(3L, 2L, 1L), sortProcesses(items, ProcessSortKey.Cpu, descending = true).map { it.pid })
    assertEquals(listOf(2L, 3L, 1L), sortProcesses(items, ProcessSortKey.Cpu, descending = false).map { it.pid })
  }

  @Test
  fun heldOrderKeepsPositionsAndAppendsNewRows() {
    assertEquals(listOf("a", "c", "d"), holdOrder(listOf("a", "b", "c"), listOf("d", "c", "a")))
  }

  @Test
  fun containerHealthFindsTheOnesWorthLookingAt() {
    fun c(state: String, status: String = "") = LiveContainerDto(id = state, name = state, state = state, status = status)
    assertEquals(ContainerHealth.Problem, containerHealth(c("running", "Up 3 hours (unhealthy)")))
    assertEquals(ContainerHealth.Problem, containerHealth(c("restarting")))
    assertEquals(ContainerHealth.Running, containerHealth(c("running", "Up 3 hours")))
    assertEquals(ContainerHealth.Stopped, containerHealth(c("exited")))
    assertEquals("不健康", containerStateLabel(c("running", "Up (unhealthy)")))
  }

  @Test
  fun containerRatesIgnoreRestartsAndEngineChanges() {
    val before = LiveDockerDto(observedAt = "2026-10-18T00:00:00Z", engineId = "e1", items = listOf(LiveContainerDto(id = "x", name = "x", networkRxBytes = 1_000.0, blockReadBytes = 5_000.0)))
    val after = LiveDockerDto(observedAt = "2026-10-18T00:00:02Z", engineId = "e1", items = listOf(LiveContainerDto(id = "x", name = "x", networkRxBytes = 3_000.0, blockReadBytes = 10.0)))
    val rates = containerRates(before, after).getValue("x")
    assertEquals(1_000.0, rates.networkRx!!, 1e-9)
    assertNull("计数器回退（容器重启）不能算出负速率", rates.blockRead)
    assertNull(containerRates(before.copy(engineId = "e2"), after).getValue("x").networkRx)
  }

  @Test
  fun sessionChangeRestartsTheCurve() {
    val first = appendLiveSample(emptyList(), LiveSample(1_000, LiveMetricsDto(observedAt = "t")), sessionChanged = false)
    val second = appendLiveSample(first, LiveSample(2_000, LiveMetricsDto(observedAt = "t")), sessionChanged = false)
    assertEquals(2, second.size)
    assertEquals(1, appendLiveSample(second, LiveSample(3_000, LiveMetricsDto(observedAt = "t")), sessionChanged = true).size)
    val old = appendLiveSample(second, LiveSample(200_000, LiveMetricsDto(observedAt = "t")), sessionChanged = false)
    assertEquals("超出 2 分钟的点要丢掉", 1, old.size)
  }

  @Test
  fun containersGroupByComposeProjectAndReportPartialSampling() {
    fun c(
      id: String,
      project: String?,
      state: String = "running",
      status: String = "Up",
      cpu: Double? = null,
      mem: Double? = null
    ) = LiveContainerDto(id = id, name = id, image = "img:1", state = state, status = status, project = project, cpuPercent = cpu, memoryBytes = mem)

    val rates = mapOf(
      "b" to ContainerRates(networkRx = 120.0, networkTx = 40.0, blockRead = null, blockWrite = 10.0),
      "d" to ContainerRates(networkRx = 80.0, networkTx = null, blockRead = null, blockWrite = 25.0)
    )
    val groups = groupContainers(
      listOf(
        c("a", null, cpu = 1.0, mem = 10.0),
        c("b", "web", cpu = 2.0, mem = null),
        c("c", "app", state = "exited", status = "Exited (0)"),
        c("d", "web", cpu = 3.0, mem = 5.0),
        c("e", "web", state = "running", status = "Up (unhealthy)")
      ),
      rates
    )
    assertEquals(listOf("app", "web", null), groups.map { it.project })
    assertNull("未采样不能当成 0", groups[0].cpuPercent)
    assertEquals(ContainerGroupTone.Stopped, groups[0].tone)
    assertTrue("全停止 Compose 组默认折叠", isGroupDefaultCollapsed(groups[0]))
    assertEquals(5.0, groups[1].cpuPercent!!, 1e-9)
    assertEquals(5.0, groups[1].memoryBytes!!, 1e-9)
    assertEquals(2, groups[1].runningCount)
    assertEquals(1, groups[1].problemCount)
    assertEquals(ContainerGroupTone.Problem, groups[1].tone)
    assertTrue("组内有未采样的运行中容器时应标注部分采样", groups[1].partialStats)
    assertEquals(200.0, groups[1].networkRxRate!!, 1e-9)
    assertEquals(40.0, groups[1].networkTxRate!!, 1e-9)
    assertNull(groups[1].blockReadRate)
    assertEquals(35.0, groups[1].blockWriteRate!!, 1e-9)
    assertFalse("异常组不能默认折叠", isGroupDefaultCollapsed(groups[1]))
    assertFalse("独立容器不默认折叠", isGroupDefaultCollapsed(groups[2]))
  }

  @Test
  fun containerGroupOpenStateHonoursSearchAndManualToggles() {
    val stopped = groupContainers(listOf(LiveContainerDto(id = "1", name = "b-1", state = "exited", project = "backup"))).first()
    val active = groupContainers(listOf(LiveContainerDto(id = "2", name = "m-1", state = "running", project = "media"))).first()
    val toggles = mapOf(active.key to false)
    assertFalse(isContainerGroupOpen(stopped, toggles, searching = false))
    assertFalse(isContainerGroupOpen(active, toggles, searching = false))
    assertTrue(isContainerGroupOpen(stopped, toggles, searching = true))
    assertTrue(isContainerGroupOpen(active, toggles, searching = true))
    assertTrue(isContainerGroupOpen(stopped, mapOf(stopped.key to true), searching = false))
  }

  @Test
  fun containerAndGroupSortingPrioritizesProblemsAndKeepsUnknownsLast() {
    fun c(id: String, name: String, project: String?, state: String = "running", status: String = "Up", cpu: Double? = null, mem: Double? = null) =
      LiveContainerDto(id = id, name = name, image = "img:1", state = state, status = status, project = project, cpuPercent = cpu, memoryBytes = mem)

    val members = listOf(
      c("1", "z-ok", "alpha", cpu = 5.0, mem = 100.0),
      c("2", "a-stopped", "alpha", state = "exited", status = "Exited (0)"),
      c("3", "m-bad", "alpha", state = "restarting", status = "Restarting", cpu = 1.0)
    )
    assertEquals(listOf("3", "1", "2"), sortContainers(members, ContainerSortKey.Smart).map { it.id })
    assertEquals(listOf("1", "3", "2"), sortContainers(members, ContainerSortKey.Cpu).map { it.id })
    assertEquals(listOf("2", "3", "1"), sortContainers(members, ContainerSortKey.Name).map { it.id })

    val groups = groupContainers(
      listOf(
        c("1", "solo", null, cpu = 99.0),
        c("2", "z-ok", "zebra", cpu = 2.0, mem = 500.0),
        c("3", "cold", "archive", state = "exited", status = "Exited (0)"),
        c("4", "bad", "media", status = "Up (unhealthy)", cpu = 10.0, mem = 200.0)
      )
    )
    assertEquals(listOf("media", "zebra", "archive", null), sortContainerGroups(groups, ContainerSortKey.Smart).map { it.project })
    assertEquals(listOf("media", "zebra", "archive", null), sortContainerGroups(groups, ContainerSortKey.Cpu).map { it.project })
    assertEquals(listOf("zebra", "media", "archive", null), sortContainerGroups(groups, ContainerSortKey.Memory).map { it.project })
    assertEquals(listOf("archive", "media", "zebra", null), sortContainerGroups(groups, ContainerSortKey.Name).map { it.project })
  }

  @Test
  fun containerDisplayNameAndImageSplittingKeepExactText() {
    assertEquals(ContainerDisplayName("guanlan-", "hub-1"), splitContainerDisplayName("guanlan-hub-1", "guanlan"))
    assertEquals(ContainerDisplayName("media_", "jellyfin_1"), splitContainerDisplayName("media_jellyfin_1", "media"))
    assertEquals(ContainerDisplayName(null, "custom-name"), splitContainerDisplayName("custom-name", "guanlan"))
    assertEquals(ContainerDisplayName(null, "guanlan-"), splitContainerDisplayName("guanlan-", "guanlan"))
    assertEquals(ContainerDisplayName(null, "watchtower"), splitContainerDisplayName("watchtower", null))

    assertEquals(ImageDisplayParts("ghcr.io/igngserver/", "guanlan-hub", "v3.0.181"), splitImageDisplay("ghcr.io/igngserver/guanlan-hub:v3.0.181"))
    assertEquals(ImageDisplayParts("localhost:5000/", "my-app", null), splitImageDisplay("localhost:5000/my-app"))
    assertEquals(ImageDisplayParts(null, "mysql", "8.4"), splitImageDisplay("mysql:8.4"))
    assertEquals(ImageDisplayParts(null, "sha256:abcdef123456", null), splitImageDisplay("sha256:abcdef123456"))
    assertEquals(ImageDisplayParts("repo/", "app", "@sha256:1234"), splitImageDisplay("repo/app@sha256:1234"))

    val sample = LiveContainerDto(id = "abcdef1234567890", name = "guanlan-redis-1", image = "redis:7-alpine", project = "guanlan")
    assertTrue(matchesContainer(sample, "guanlan"))
    assertTrue(matchesContainer(sample, "alpine"))
    assertTrue(matchesContainer(sample, "abcdef12"))
    assertFalse(matchesContainer(sample, "postgres"))
  }
}
