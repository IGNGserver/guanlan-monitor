package com.dsc.android.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.Error
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.ReportProblem
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.dsc.android.AppState
import com.dsc.android.alerts.AlertCommand
import com.dsc.android.ui.oneui.OneUiButton
import com.dsc.android.ui.oneui.OneUiButtonVariant
import com.dsc.android.AttentionItem
import com.dsc.android.AttentionSeverity
import com.dsc.android.DeviceSummaryDto
import com.dsc.android.RemoteDataSource
import com.dsc.android.ui.oneui.OneUiNotice
import com.dsc.android.ui.oneui.OneUiNoticeTone
import com.dsc.android.collectAttention
import com.dsc.android.recordAgeLabel
import com.dsc.android.ui.oneui.OneUiEmptyState
import com.dsc.android.ui.oneui.OneUiFilterChip
import com.dsc.android.ui.oneui.OneUiGroup
import com.dsc.android.ui.oneui.OneUiGroupHeader
import com.dsc.android.ui.oneui.OneUiIcon
import com.dsc.android.ui.oneui.OneUiIconButton
import com.dsc.android.ui.oneui.OneUiIconTone
import com.dsc.android.ui.oneui.OneUiLeadingIcon
import com.dsc.android.ui.oneui.OneUiListDivider
import com.dsc.android.ui.oneui.OneUiListItem
import com.dsc.android.ui.oneui.OneUiSurfaceLevel
import com.dsc.android.ui.oneui.OneUiText
import com.dsc.android.ui.oneui.OneUiTextRole
import com.dsc.android.ui.oneui.OneUiTheme
import com.dsc.android.ui.oneui.OneUiTopBar
import com.dsc.android.ui.oneui.oneUiContentWidth
import com.dsc.android.ui.oneui.oneUiHorizontalFadingEdge
import com.dsc.android.ui.oneui.oneUiListContentPadding
import com.dsc.android.ui.oneui.oneUiSurface
import com.dsc.android.ui.oneui.relativeTimeLabel
import com.dsc.android.ui.oneui.rememberNowMillis
import com.dsc.android.ui.oneui.rememberOneUiCollapse
import com.dsc.android.ui.shell.GuanlanActions
import kotlinx.coroutines.launch

/**
 * 关注（构）：把散在各设备里的问题按「严重 → 警告 → 离线」排成一张清单。
 * 每一行回答三件事：哪台、什么、离阈值多远；点一下直达对应类别的图表。
 */
@Composable
fun AttentionScreen(state: AppState, actions: GuanlanActions, embedded: Boolean) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  val window = OneUiTheme.window
  val listState = rememberLazyListState()
  val collapse = rememberOneUiCollapse(listState)
  val scope = rememberCoroutineScope()
  val now = rememberNowMillis()

  val devices = remember(state.devices) {
    state.devices.sortedWith(compareBy<DeviceSummaryDto> { it.sortOrder ?: Int.MAX_VALUE }.thenBy { it.hostname })
  }
  val devicesById = remember(devices) { devices.associateBy { it.deviceId } }
  val allGroupSections = remember(devices) { buildDeviceGroupSections(devices, emptyMap()) }
  val hasNamedGroups = remember(allGroupSections) { allGroupSections.any { !it.isUngrouped } }
  var groupFilter by rememberSaveable { mutableStateOf(GROUP_FILTER_ALL) }
  val activeGroupFilter = if (groupFilter != GROUP_FILTER_ALL && allGroupSections.none { it.key == groupFilter }) {
    GROUP_FILTER_ALL
  } else {
    groupFilter
  }
  val allItems = remember(state.devices, state.attentionMetrics, now / 30_000) { collectAttention(devices, state.attentionMetrics, now) }
  val items = remember(allItems, activeGroupFilter, devicesById) {
    if (activeGroupFilter == GROUP_FILTER_ALL) allItems
    else allItems.filter { devicesById[it.deviceId]?.matchesGroup(activeGroupFilter) == true }
  }
  val groups = remember(items) { items.groupBy { it.severity } }
  val scopeDevices = remember(devices, activeGroupFilter) { devices.filter { it.matchesGroup(activeGroupFilter) } }
  val onlineIds = remember(scopeDevices) { scopeDevices.filter { it.status == "online" }.map { it.deviceId } }
  val coverage = state.attentionCoverage
  val covered = onlineIds.count { it in coverage.checked }
  val failed = onlineIds.count { it in coverage.failed }
  val complete = state.dataSource == RemoteDataSource.Live && coverage.complete(onlineIds)
  val alerts = items.filter { it.severity.isAlert }
  val affected = alerts.map { it.deviceId }.distinct().size
  val progress = "已检查 $covered / ${onlineIds.size} 台在线设备"

  Box(modifier = Modifier.fillMaxSize().background(colors.canvas)) {
    Column(modifier = Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
      OneUiTopBar(
        title = "需要关注",
        subtitle = when {
          scopeDevices.isEmpty() -> "暂无设备"
          !complete -> progress
          items.isEmpty() -> "没有需要处理的问题"
          alerts.isEmpty() -> groups.entries.joinToString(" · ") { (severity, entries) -> "${entries.size} 台${severity.label}" }
          else -> "$affected 台设备 · ${alerts.size} 条告警 · ${relativeTimeLabel(state.attentionCheckedAt ?: state.cacheSavedAt, now)}"
        },
        collapse = collapse,
        onCollapsedTitleClick = { scope.launch { listState.animateScrollToItem(0) } },
        large = !embedded,
        actions = {
          OneUiIconButton(
            contentDescription = "重新检查",
            onClick = {
              if (!state.refreshing) {
                actions.onRefresh()
                actions.onAlert(AlertCommand.Refresh)
              }
            },
            enabled = !state.refreshing,
            spinning = state.refreshing
          ) {
            OneUiIcon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.textPrimary)
          }
        }
      )

      if (hasNamedGroups) {
        val groupScroll = rememberScrollState()
        Box(
          modifier = Modifier
            .fillMaxWidth()
            .oneUiContentWidth(metrics)
            .padding(horizontal = metrics.screenMargin)
            .padding(bottom = metrics.spaceXs)
        ) {
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .oneUiHorizontalFadingEdge(groupScroll)
              .horizontalScroll(groupScroll),
            horizontalArrangement = Arrangement.spacedBy(metrics.spaceXs),
            verticalAlignment = Alignment.CenterVertically
          ) {
            OneUiFilterChip(
              label = "全部 (${allItems.size})",
              selected = activeGroupFilter == GROUP_FILTER_ALL,
              onClick = { groupFilter = GROUP_FILTER_ALL }
            )
            allGroupSections.forEach { section ->
              val sectionIssues = allItems.count { item ->
                devicesById[item.deviceId]?.matchesGroup(section.key) == true
              }
              OneUiFilterChip(
                label = "${section.name} ($sectionIssues)",
                selected = activeGroupFilter == section.key,
                onClick = { groupFilter = section.key }
              )
            }
          }
        }
      }

      LazyColumn(
        state = listState,
        modifier = Modifier
          .weight(1f)
          .fillMaxWidth()
          .oneUiContentWidth(metrics),
        contentPadding = oneUiListContentPadding(),
        verticalArrangement = Arrangement.spacedBy(metrics.groupGap)
      ) {
        val center = state.alertCenter
        if (center.visible) {
          item(key = "hub-alerts") { AlertHeader(center, actions.onAlert) }
          items(
            count = center.items.size,
            key = { index -> "hub-alert:" + center.items[index].incidentId },
            contentType = { "hub-alert" }
          ) { index ->
            AlertRow(center.items[index], center, now, actions.onAlert)
          }
          if (center.next != null) {
            item(key = "more-alerts") {
              OneUiButton(
                "加载更多告警", { actions.onAlert(AlertCommand.LoadMore) },
                enabled = !center.busy, variant = OneUiButtonVariant.Text
              )
            }
          }
          item(key = "device-checks") { OneUiGroupHeader(label = "本地设备检查") }
        }
        item(key = "counts") {
          SeverityCounts(
            critical = groups[AttentionSeverity.Critical].orEmpty().size,
            warning = groups[AttentionSeverity.Warning].orEmpty().size,
            offline = groups[AttentionSeverity.Offline].orEmpty().size
          )
        }

        if (!complete && scopeDevices.isNotEmpty()) {
          item(key = "incomplete", contentType = "coverage") {
            OneUiNotice(
              title = progress,
              description = when {
                state.dataSource != RemoteDataSource.Live -> "当前离线，正在显示上次数据。重新连接后可继续检查。"
                failed > 0 -> "$failed 台检查失败，已保留上次读数。可点按右上角重新检查。"
                coverage.running -> "正在检查温度、硬盘健康和存储池。"
                else -> "部分设备尚未完成检查，请重新检查。"
              },
              tone = if (coverage.running && failed == 0) OneUiNoticeTone.Info else OneUiNoticeTone.Warning
            )
          }
        }

        if (items.isEmpty() && (scopeDevices.isEmpty() || complete)) {
          item(key = "all-clear", contentType = "empty") {
            OneUiEmptyState(
              title = if (scopeDevices.isEmpty()) "暂无设备" else "设备检查正常",
              description = if (scopeDevices.isEmpty()) {
                "中枢收到设备上报后，这里会汇总离线、高负载、过热和硬盘健康等问题。"
              } else {
                "已检查的 ${scopeDevices.size} 台设备均未触发告警。"
              },
              icon = Icons.Rounded.CheckCircle
            )
          }
        }

        AttentionSeverity.entries.forEach { severity ->
          val group = groups[severity].orEmpty()
          if (group.isEmpty()) return@forEach
          item(key = "group:${severity.name}", contentType = "header") {
            OneUiGroupHeader(label = "${severity.label} · ${group.size}", description = severityHint(severity))
          }
          val columns = if (!embedded && window.widthDp >= 840.dp) 2 else 1
          items(
            count = (group.size + columns - 1) / columns,
            key = { index -> "issue:${group[index * columns].key}" },
            contentType = { "issue:$columns" }
          ) { index ->
            Row(horizontalArrangement = Arrangement.spacedBy(metrics.cardGap)) {
              repeat(columns) { column ->
                val issue = group.getOrNull(index * columns + column)
                if (issue == null) {
                  Spacer(Modifier.weight(1f))
                } else {
                  OneUiGroup(modifier = Modifier.weight(1f)) {
                    val stale = issue.deviceId in onlineIds && (issue.deviceId !in coverage.checked || state.dataSource != RemoteDataSource.Live)
                    val device = devicesById[issue.deviceId]
                    val offline = issue.severity == AttentionSeverity.Offline
                    AttentionRow(
                      issue = issue,
                      groupName = device?.normalizedGroup()?.takeIf {
                        activeGroupFilter == GROUP_FILTER_ALL || (offline && issue.hostname.isBlank())
                      },
                      record = if (offline) recordAgeLabel(device?.lastSeenAt, now) else null,
                      staleLabel = if (stale && issue.deviceId in state.attentionMetrics) {
                        "上次检查 ${relativeTimeLabel(coverage.lastSuccess[issue.deviceId] ?: state.cacheSavedAt, now)}"
                      } else null,
                      onClick = { actions.onOpenDevice(issue.deviceId, issue.block) }
                    )
                  }
                }
              }
            }
          }
        }

        item(key = "coverage") {
          OneUiText(
            text = "占用率取最新值，温度优先用传感器阈值。默认警告/严重温度为 CPU 85/95、显卡 83/90、硬盘 55/65 °C。",
            role = OneUiTextRole.ChartLabel,
            color = colors.textTertiary,
            maxLines = Int.MAX_VALUE,
            modifier = Modifier.padding(horizontal = metrics.spaceXs)
          )
        }
        item(key = "bottom-spacer") { Spacer(Modifier.height(metrics.thumbZone)) }
      }
    }
  }
}

@Composable
private fun SeverityCounts(critical: Int, warning: Int, offline: Int) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  Row(horizontalArrangement = Arrangement.spacedBy(metrics.cardGap)) {
    listOf(
      Triple("严重", critical, if (critical > 0) colors.criticalContent else colors.textTertiary),
      Triple("警告", warning, if (warning > 0) colors.warningContent else colors.textTertiary),
      Triple("离线", offline, if (offline > 0) colors.offlineContent else colors.textTertiary)
    ).forEach { (label, count, tint) ->
      Column(
        modifier = Modifier
          .weight(1f)
          .oneUiSurface(colors.group, OneUiTheme.shapes.card, colors = colors, level = OneUiSurfaceLevel.Group)
          .padding(horizontal = metrics.spaceM, vertical = metrics.spaceS),
        verticalArrangement = Arrangement.spacedBy(2.dp)
      ) {
        OneUiText(text = count.toString(), role = OneUiTextRole.Figure, color = tint, maxLines = 1)
        OneUiText(text = label, role = OneUiTextRole.ChartLabel, color = colors.textSecondary)
      }
    }
  }
}

@Composable
private fun AttentionRow(
  issue: AttentionItem,
  groupName: String?,
  record: String?,
  staleLabel: String?,
  onClick: () -> Unit
) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  OneUiListItem(
    title = if (record != null) issue.hostname.ifBlank { "未命名设备" } else issue.title,
    subtitle = if (record != null) {
      listOfNotNull(groupName, record).joinToString(" · ")
    } else {
      listOfNotNull(issue.hostname, groupName, issue.detail, staleLabel).joinToString(" · ")
    },
    onClick = onClick,
    leading = {
      OneUiLeadingIcon(
        icon = when (issue.severity) {
          AttentionSeverity.Critical -> Icons.Rounded.Error
          AttentionSeverity.Warning -> Icons.Rounded.ReportProblem
          AttentionSeverity.Offline -> Icons.Rounded.CloudOff
          AttentionSeverity.Unknown -> Icons.Rounded.ReportProblem
        },
        contentDescription = issue.severity.label,
        tone = when (issue.severity) {
          AttentionSeverity.Critical -> OneUiIconTone.Critical
          AttentionSeverity.Warning -> OneUiIconTone.Warning
          AttentionSeverity.Offline -> OneUiIconTone.Offline
          AttentionSeverity.Unknown -> OneUiIconTone.Neutral
        }
      )
    },
    trailing = {
      Row(verticalAlignment = Alignment.CenterVertically) {
        OneUiText(
          text = issue.block?.label ?: "概览",
          role = OneUiTextRole.ChartLabel,
          color = colors.accent,
          weight = FontWeight.SemiBold
        )
        OneUiIcon(Icons.AutoMirrored.Rounded.KeyboardArrowRight, contentDescription = null, tint = colors.accent, size = metrics.iconFilledSize)
      }
    }
  )
}

private fun severityHint(severity: AttentionSeverity): String = when (severity) {
  AttentionSeverity.Critical -> "已越过临界值，建议立即处理"
  AttentionSeverity.Warning -> "接近上限或状态需注意"
  AttentionSeverity.Offline -> "恢复上报后移除"
  AttentionSeverity.Unknown -> "中枢没有提供明确的在线状态"
}
