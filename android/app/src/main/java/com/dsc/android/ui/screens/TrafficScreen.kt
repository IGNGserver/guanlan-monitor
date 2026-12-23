package com.dsc.android.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Storage
import androidx.compose.material.icons.rounded.SwapHoriz
import androidx.compose.runtime.Composable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.animation.AnimatedContent
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.dsc.android.AppState
import com.dsc.android.RemoteDataSource
import com.dsc.android.TrafficCalendarCellDto
import com.dsc.android.TrafficCalendarMode
import com.dsc.android.TrafficRangeRecordDto
import com.dsc.android.ui.oneui.OneUiExpandable
import com.dsc.android.ui.oneui.oneUiSlideSwitch
import com.dsc.android.ui.oneui.OneUiErrorState
import com.dsc.android.ui.oneui.OneUiGroup
import com.dsc.android.ui.oneui.OneUiSurfaceLevel
import com.dsc.android.ui.oneui.oneUiSurface
import com.dsc.android.ui.oneui.OneUiGroupHeader
import com.dsc.android.ui.oneui.OneUiIcon
import com.dsc.android.ui.oneui.OneUiIconButton
import com.dsc.android.ui.oneui.OneUiListDivider
import com.dsc.android.ui.oneui.OneUiListItem
import com.dsc.android.ui.oneui.OneUiPill
import com.dsc.android.ui.oneui.OneUiPillTone
import com.dsc.android.ui.oneui.OneUiReading
import com.dsc.android.ui.oneui.OneUiSegmentedRow
import com.dsc.android.ui.oneui.OneUiSkeleton
import com.dsc.android.ui.oneui.OneUiStatusPillBar
import com.dsc.android.ui.oneui.OneUiStatusPillItem
import com.dsc.android.ui.oneui.OneUiSyncProgress
import com.dsc.android.ui.oneui.OneUiText
import com.dsc.android.ui.oneui.OneUiTextRole
import com.dsc.android.ui.oneui.OneUiTheme
import com.dsc.android.ui.oneui.OneUiTopBar
import com.dsc.android.ui.oneui.formatBytes
import com.dsc.android.ui.oneui.formatDate
import com.dsc.android.ui.oneui.formatDateInclusive
import com.dsc.android.ui.oneui.formatTime
import com.dsc.android.ui.oneui.oneUiContentWidth
import com.dsc.android.ui.oneui.oneUiListContentPadding
import com.dsc.android.ui.oneui.oneUiPressable
import com.dsc.android.ui.oneui.oneUiStaleDim
import com.dsc.android.ui.oneui.relativeTimeLabel
import com.dsc.android.ui.oneui.rememberNowMillis
import com.dsc.android.ui.oneui.rememberOneUiCollapse
import com.dsc.android.ui.oneui.trafficCalendarColumns
import com.dsc.android.ui.oneui.trafficCellAnnouncement
import com.dsc.android.ui.shell.GuanlanActions
import kotlin.math.max
import kotlinx.coroutines.launch

/**
 * 流量日历（构）。
 *
 * 保留原有的区间选择、翻页与记录列表语义，但按 One UI 的日历页重排：
 * 顶部是“周期 + 区间”读数区，日历作为一张热力表，明细作为设置式列表，
 * 日/周/月切换下沉到底部拇指区。
 */
@Composable
fun TrafficScreen(
  state: AppState,
  actions: GuanlanActions,
  embedded: Boolean
) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  val listState = rememberLazyListState()
  val collapse = rememberOneUiCollapse(listState)
  // 折叠后点紧凑标题回到大标题：滚动动画需要协程作用域（交）
  val topBarScope = rememberCoroutineScope()
  val now = rememberNowMillis()
  val deviceId = state.selectedDeviceId
  val selectedDevice = state.devices.find { it.deviceId == deviceId }
  val traffic = state.trafficCalendar
  // 可见加载进行中且屏上仍有日历：进入陈旧态——交互照常，数据降存在感（交）
  val stale = state.loadingTraffic && traffic != null
  val syncing = state.refreshing || state.loadingTraffic
  val modes = TrafficCalendarMode.entries.map { it.label }
  val modeIndex = TrafficCalendarMode.entries.indexOf(state.trafficMode).coerceAtLeast(0)
  // transitionSpec 不在组合上下文里，动效必须先在这里取好
  val motion = OneUiTheme.motion
  var switcherOpen by remember { mutableStateOf(false) }
  val currentGroup = selectedDevice?.normalizedGroup()
  val orderedDevices = remember(state.devices) {
    state.devices.sortedWith(compareBy<com.dsc.android.DeviceSummaryDto> { it.sortOrder ?: Int.MAX_VALUE }.thenBy { it.hostname })
  }
  val existingGroups = remember(orderedDevices) {
    orderedDevices.mapNotNull { it.normalizedGroup() }.distinct()
  }
  val peerDevices = remember(orderedDevices, currentGroup, existingGroups) {
    if (existingGroups.isEmpty()) emptyList() else orderedDevices.filter { it.normalizedGroup() == currentGroup }
  }
  val trafficPills = remember(state.dataSource, state.loggingIn, state.refreshing, state.cacheSavedAt, state.trafficError, traffic != null, now / 30_000) {
    buildList {
      if (state.trafficError != null && traffic != null) {
        add(OneUiStatusPillItem(
          key = "traffic-error", label = "流量刷新失败，显示上次数据", value = "重试",
          tone = OneUiPillTone.Warning, onClick = actions.onRefresh
        ))
      }
      if (state.dataSource == RemoteDataSource.Cache && !state.loggingIn && !state.refreshing) {
        add(
          OneUiStatusPillItem(
            key = "traffic-cache",
            label = "离线缓存",
            value = "${relativeTimeLabel(state.cacheSavedAt, now)} · 重试",
            tone = OneUiPillTone.Warning,
            icon = Icons.Rounded.Storage,
            onClick = actions.onRefresh
          )
        )
      }
    }
  }
  // 双栏的右栏也有显式返回出口：从设备详情进入流量日历后，点返回直接回到该设备的详情页（交）
  val backIcon: @Composable () -> Unit = {
    OneUiIconButton(contentDescription = "返回上一页", onClick = actions.onSystemBack) {
      OneUiIcon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = null, tint = colors.textPrimary)
    }
  }

  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.canvas)
  ) {
    Column(
      modifier = Modifier.fillMaxSize(),
      // 宽屏上正文按可读行长居中，紧凑态不受影响（适）
      horizontalAlignment = Alignment.CenterHorizontally
    ) {
      Box {
        OneUiTopBar(
          title = selectedDevice?.hostname ?: "流量记录",
          subtitle = buildString {
            append("流量日历")
            currentGroup?.let { append(" · $it") }
          },
          collapse = collapse,
          onCollapsedTitleClick = { topBarScope.launch { listState.animateScrollToItem(0) } },
          large = !embedded,
          navigationIcon = backIcon,
          actions = {
            if (state.devices.size > 1) {
              OneUiIconButton(contentDescription = "切换设备", onClick = { switcherOpen = true }) {
                OneUiIcon(Icons.Rounded.SwapHoriz, contentDescription = null, tint = colors.textPrimary)
              }
            }
            OneUiIconButton(
              contentDescription = "刷新",
              onClick = { if (!state.refreshing) actions.onRefresh() },
              enabled = !state.refreshing,
              spinning = state.refreshing
            ) {
              OneUiIcon(Icons.Rounded.Refresh, contentDescription = null, tint = colors.textPrimary)
            }
          }
        )
        // 顶栏下缘的同步进度线：覆盖式、不占布局，同步期间照常滚动、切换周期（交）
        OneUiSyncProgress(visible = syncing, modifier = Modifier.align(Alignment.BottomCenter))
      }

      if (trafficPills.isNotEmpty() || peerDevices.size > 1) {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .oneUiContentWidth(metrics)
            .padding(horizontal = metrics.screenMargin)
            .padding(bottom = metrics.spaceXs),
          verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          if (trafficPills.isNotEmpty()) {
            OneUiStatusPillBar(pills = trafficPills)
          }
          if (peerDevices.size > 1) {
            InGroupPeerSwitcherRow(
              groupLabel = currentGroup ?: "未分组",
              peers = peerDevices,
              currentDeviceId = deviceId,
              onOpenSwitcher = { switcherOpen = true },
              onSelectDevice = { targetId ->
                if (targetId != deviceId) actions.onOpenTraffic(targetId)
              },
              showCpuInChip = false
            )
          }
        }
      }

      BoxWithConstraints(
        modifier = Modifier
          .weight(1f)
          .fillMaxWidth()
          .oneUiContentWidth(metrics)
      ) {
        val wideSplit = maxWidth >= 600.dp
        Column(modifier = Modifier.fillMaxSize()) {
          LazyColumn(
            state = listState,
            modifier = Modifier
              .weight(1f)
              .fillMaxWidth(),
            contentPadding = oneUiListContentPadding(),
            verticalArrangement = Arrangement.spacedBy(metrics.groupGap)
          ) {
            if (traffic == null) {
              val error = state.trafficError ?: if (state.dataSource == RemoteDataSource.Cache || !state.authenticated) {
                "当前离线，尚无此设备的流量缓存"
              } else "此时间范围内暂无流量数据"
              if (state.loadingTraffic || state.refreshing || state.loggingIn) {
                item(key = "traffic-skeleton") {
                  Column(verticalArrangement = Arrangement.spacedBy(metrics.cardGap)) {
                    OneUiSkeleton(height = 108.dp)
                    OneUiSkeleton(height = 188.dp)
                  }
                }
              } else {
                // 失败不能停在骨架屏上假装还在加载：错误要留在页面上并给出重试（交）
                item(key = "traffic-error") {
                  OneUiErrorState(
                    title = "没能读取流量数据",
                    description = error,
                    onRetry = actions.onRefresh
                  )
                }
              }
            } else if (wideSplit) {
              item(key = "traffic-wide-split") {
                Row(
                  modifier = Modifier.fillMaxWidth(),
                  horizontalArrangement = Arrangement.spacedBy(metrics.cardGap),
                  verticalAlignment = Alignment.Top
                ) {
                  Column(
                    modifier = Modifier.weight(1.08f),
                    verticalArrangement = Arrangement.spacedBy(metrics.cardGap)
                  ) {
                    TrafficHeader(
                      title = traffic.title,
                      rangeStart = traffic.rangeStart,
                      rangeEnd = traffic.rangeEnd,
                      traffic = traffic,
                      stale = stale,
                      onShiftAnchor = actions.onShiftTrafficAnchor,
                      modes = modes,
                      selectedModeIndex = modeIndex,
                      onSelectMode = { index -> actions.onSelectTrafficMode(TrafficCalendarMode.entries[index]) }
                    )
                    AnimatedContent(
                      targetState = state.trafficMode,
                      transitionSpec = {
                        oneUiSlideSwitch(
                          forwardToRight = TrafficCalendarMode.entries.indexOf(targetState) >=
                            TrafficCalendarMode.entries.indexOf(initialState),
                          motion = motion
                        )
                      },
                      label = "oneui_traffic_mode"
                    ) { mode ->
                      Box(modifier = Modifier.oneUiStaleDim(stale)) {
                        TrafficCalendar(traffic.cells, mode, actions.onSelectTrafficCell)
                      }
                    }
                  }
                  Column(
                    modifier = Modifier.weight(0.92f),
                    verticalArrangement = Arrangement.spacedBy(metrics.spaceXs)
                  ) {
                    OneUiGroupHeader(label = "范围记录", description = "最多展示最近 36 条上报记录")
                    Box(modifier = Modifier.oneUiStaleDim(stale)) {
                      TrafficRecords(traffic.records.asReversed().take(36))
                    }
                  }
                }
              }
            } else {
              item(key = "traffic-header") {
                TrafficHeader(
                  title = traffic.title,
                  rangeStart = traffic.rangeStart,
                  rangeEnd = traffic.rangeEnd,
                  traffic = traffic,
                  stale = stale,
                  onShiftAnchor = actions.onShiftTrafficAnchor
                )
              }
              item(key = "traffic-calendar") {
                // 日/周/月是同一页的内容切换：横向轻推 + 淡入淡出（动）
                AnimatedContent(
                  targetState = state.trafficMode,
                  transitionSpec = {
                    oneUiSlideSwitch(
                      forwardToRight = TrafficCalendarMode.entries.indexOf(targetState) >=
                        TrafficCalendarMode.entries.indexOf(initialState),
                      motion = motion
                    )
                  },
                  label = "oneui_traffic_mode"
                ) { mode ->
                  Box(modifier = Modifier.oneUiStaleDim(stale)) {
                    TrafficCalendar(traffic.cells, mode, actions.onSelectTrafficCell)
                  }
                }
              }
              item(key = "traffic-records-header") {
                OneUiGroupHeader(label = "范围记录", description = "最多展示最近 36 条上报记录")
              }
              item(key = "traffic-records") {
                Box(modifier = Modifier.oneUiStaleDim(stale)) {
                  TrafficRecords(traffic.records.asReversed().take(36))
                }
              }
            }
          }

          if (!wideSplit) {
            // 紧凑宽度下统计周期切换放在底部拇指区（构 + 交），并且不吃在手势条下面
            Column(
              modifier = Modifier
                .fillMaxWidth()
                .oneUiSurface(
                  colors.raised,
                  OneUiTheme.shapes.dock,
                  colors = colors,
                  level = OneUiSurfaceLevel.Raised
                )
                .navigationBarsPadding()
                .padding(horizontal = metrics.screenMargin, vertical = metrics.spaceS),
              verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
              OneUiText(
                text = "统计周期",
                role = OneUiTextRole.ChartLabel,
                color = colors.textTertiary,
                weight = FontWeight.SemiBold
              )
              OneUiSegmentedRow(
                options = modes,
                selectedIndex = modeIndex,
                onSelect = { index -> actions.onSelectTrafficMode(TrafficCalendarMode.entries[index]) }
              )
            }
          }
        }
      }
    }
  }

  if (switcherOpen) {
    GroupedDeviceSwitcherSheet(
      devices = orderedDevices,
      currentDeviceId = deviceId,
      currentGroup = currentGroup,
      hasNamedGroups = existingGroups.isNotEmpty(),
      onDismiss = { switcherOpen = false },
      onSelectDevice = { targetId ->
        switcherOpen = false
        if (targetId != deviceId) actions.onOpenTraffic(targetId)
      }
    )
  }
}

@Composable
private fun TrafficHeader(
  title: String,
  rangeStart: String,
  rangeEnd: String,
  traffic: com.dsc.android.TrafficCalendarDto,
  stale: Boolean,
  onShiftAnchor: (Int) -> Unit,
  modes: List<String>? = null,
  selectedModeIndex: Int = 0,
  onSelectMode: ((Int) -> Unit)? = null
) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  OneUiGroup {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = metrics.groupPadding, vertical = metrics.spaceM),
      verticalArrangement = Arrangement.spacedBy(metrics.spaceM)
    ) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.spaceS)) {
        Column(modifier = Modifier.weight(1f)) {
          OneUiText(text = title, role = OneUiTextRole.Title)
          OneUiText(
            text = "${formatDate(rangeStart)} 至 ${formatDateInclusive(rangeEnd)}",
            role = OneUiTextRole.RowSubtitle,
            color = colors.textSecondary,
            modifier = Modifier.padding(top = 2.dp)
          )
        }
        // 翻页箭头贴着读数区：One UI 日历的换月操作就在标题右侧（件）
        Row(horizontalArrangement = Arrangement.spacedBy(metrics.spaceXxs)) {
          OneUiIconButton(contentDescription = "上一个区间", onClick = { onShiftAnchor(-1) }) {
            OneUiIcon(Icons.Rounded.KeyboardArrowLeft, contentDescription = null, size = metrics.iconFilledSize)
          }
          OneUiIconButton(contentDescription = "下一个区间", onClick = { onShiftAnchor(1) }) {
            OneUiIcon(Icons.Rounded.KeyboardArrowRight, contentDescription = null, size = metrics.iconFilledSize)
          }
        }
      }
      if (modes != null && onSelectMode != null) {
        OneUiSegmentedRow(
          options = modes,
          selectedIndex = selectedModeIndex,
          onSelect = onSelectMode
        )
      }
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .oneUiStaleDim(stale),
        horizontalArrangement = Arrangement.spacedBy(metrics.spaceL),
        verticalAlignment = Alignment.Bottom
      ) {
        OneUiReading(value = formatBytes(traffic.totalRxBytes + traffic.totalTxBytes), unit = "合计", label = "区间总量")
        OneUiReading(value = formatBytes(traffic.totalRxBytes), unit = "接收", label = "下行")
        OneUiReading(value = formatBytes(traffic.totalTxBytes), unit = "发送", label = "上行")
      }
    }
  }
}

@Composable
private fun TrafficCalendar(
  cells: List<TrafficCalendarCellDto>,
  mode: TrafficCalendarMode,
  onSelectCell: (String) -> Unit
) {
  val colors = OneUiTheme.colors
  val shapes = OneUiTheme.shapes
  val metrics = OneUiTheme.metrics
  if (cells.isEmpty()) return
  val maxValue = max(cells.maxOf { it.totalRxBytes + it.totalTxBytes }, 1.0)
  // 日=日历格（7 列）、周=本月覆盖的周（3 列）、月=12 个月（4 列），
  // 三种格子的数量与含义不同，用同一个列数会把月视图排成 7+5 的残局（构）
  val columns = trafficCalendarColumns(mode)

  OneUiGroup {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 10.dp, vertical = 10.dp),
      verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      cells.chunked(columns).forEach { rowCells ->
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          rowCells.forEach { cell ->
            val ratio = ((cell.totalRxBytes + cell.totalTxBytes) / maxValue).toFloat()
            val selected = cell.isSelected
            // label 由中枢按模式给出（日=「05」、周=「09/01」、月=「9月」），
            // 客户端不再改写它：按区间起点取 dayOfMonth 会让 12 个月格全部显示「1」
            val label = cell.label
            val total = formatBytes(cell.totalRxBytes + cell.totalTxBytes)
            val cellHeight = if (mode == TrafficCalendarMode.Month) metrics.touchTarget else metrics.calendarCellHeight
            Box(
              modifier = Modifier
                .weight(1f)
                .height(cellHeight)
                .background(
                  color = if (selected) colors.accent else colors.sunken,
                  shape = shapes.tile
                )
                .then(
                  if (cell.isCurrentPeriod && !selected) {
                    Modifier.border(2.dp, colors.accent, shapes.tile)
                  } else {
                    Modifier
                  }
                )
                .semantics {
                  contentDescription = trafficCellAnnouncement(
                    label = label,
                    rangeStart = cell.rangeStart,
                    total = total,
                    isCurrentPeriod = cell.isCurrentPeriod,
                    isSelected = selected
                  )
                }
                .oneUiPressable(
                  onClick = { onSelectCell(cell.rangeStart) },
                  shape = shapes.tile,
                  minHeight = null,
                  selected = selected,
                  stateLabel = if (selected) "已选中" else null
                ),
              contentAlignment = Alignment.Center
            ) {
              Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(2.dp)
              ) {
                OneUiText(
                  text = label,
                  role = OneUiTextRole.ChartLabel,
                  color = when {
                    selected -> colors.textOnAccent
                    cell.isInPrimaryScope -> colors.textPrimary
                    else -> colors.textTertiary
                  },
                  weight = if (selected || cell.isCurrentPeriod) FontWeight.SemiBold else FontWeight.Medium,
                  maxLines = 1
                )
                if (mode == TrafficCalendarMode.Month) {
                  Box(
                    modifier = Modifier
                      .width((8 + 24 * ratio.coerceIn(0f, 1f)).dp)
                      .height(3.dp)
                      .background(
                        if (cell.isInPrimaryScope) {
                          colors.accent.copy(alpha = 0.30f + 0.70f * ratio)
                        } else {
                          colors.hairline
                        },
                        shapes.badge
                      )
                  )
                } else {
                  OneUiText(
                    text = total,
                    role = OneUiTextRole.ChartLabel,
                    color = if (selected) colors.textOnAccent else colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.Center
                  )
                }
              }
            }
          }
          repeat((columns - rowCells.size).coerceAtLeast(0)) {
            Spacer(Modifier.weight(1f))
          }
        }
      }
    }
  }
}

@Composable
private fun TrafficRecords(records: List<TrafficRangeRecordDto>) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  if (records.isEmpty()) {
    OneUiGroup {
      OneUiListItem(
        title = "该区间暂无记录",
        subtitle = "换一个日期或统计周期试试。"
      )
    }
    return
  }
  // 记录最多 36 条：先给最近 6 条，其余用“更多信息”纵向展开，而不是把面板拉成一列长跑（构 + 动）
  var expanded by rememberSaveable(records) { mutableStateOf(false) }
  val row: @Composable (TrafficRangeRecordDto) -> Unit = { record ->
    OneUiListItem(
      title = formatTime(record.timestamp),
      subtitle = "接收 ${formatBytes(record.rxBytes)} · 发送 ${formatBytes(record.txBytes)}",
      trailing = { OneUiPill(label = "合计", value = formatBytes(record.totalBytes)) }
    )
  }
  val hiddenCount = (records.size - 6).coerceAtLeast(0)
  OneUiGroup {
    records.take(6).forEachIndexed { index, record ->
      if (index > 0) OneUiListDivider()
      row(record)
    }
    OneUiExpandable(expanded = expanded) {
      records.drop(6).forEach { record ->
        OneUiListDivider()
        row(record)
      }
    }
    if (hiddenCount > 0) {
      OneUiListDivider()
      OneUiListItem(
        title = if (expanded) "收起记录" else "展开其余 $hiddenCount 条记录",
        subtitle = if (expanded) null else "该区间最多保留最近 36 条上报",
        onClick = { expanded = !expanded },
        trailing = {
          OneUiText(
            text = if (expanded) "收起" else "展开",
            role = OneUiTextRole.ChartLabel,
            color = colors.accent,
            weight = FontWeight.SemiBold
          )
        },
        colors = colors,
        metrics = metrics
      )
    }
  }
}
