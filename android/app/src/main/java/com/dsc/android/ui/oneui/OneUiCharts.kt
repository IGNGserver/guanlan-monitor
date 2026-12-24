@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package com.dsc.android.ui.oneui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.dsc.android.ChartAxis
import com.dsc.android.ChartWindow
import com.dsc.android.SamplePointDto
import com.dsc.android.SeriesStats
import com.dsc.android.niceAxis
import com.dsc.android.PreparedChartData
import com.dsc.android.PreparedChartSeries
import com.dsc.android.thinChartSegment
import com.dsc.android.seriesStats
import kotlin.math.max

/**
 * 图表（件）：数据可读性是这个应用的第一优先级，图表因此要做到
 * 1. 能直接读出量级——纵轴有整齐刻度，横轴有起止与中点时间；
 * 2. 能对比——同一量纲的成对指标（接收/发送、读取/写入、物理/虚拟内存）画在同一张图里；
 * 3. 能判断好坏——告警/临界阈值画成虚线，超线一眼可见且绝不与刻度文字、游标重叠；
 * 4. 不和页面滚动抢手势——只响应点按和横向拖动，竖向滑动始终交给列表。
 *
 * 图表时间、断档与游标匹配在 PreparedChartData 中统一处理。
 */

@Immutable
internal data class ChartSeriesModel(
  val label: String,
  val points: List<SamplePointDto>,
  /** OneUiColors.chartSeries 的下标；成对指标固定用 0（蓝）与 2（青），避开像告警色的橙红。 */
  val colorIndex: Int = 0
)

internal enum class ChartThresholdTone { Warning, Critical }

@Immutable
internal data class ChartThreshold(val value: Double, val label: String, val tone: ChartThresholdTone)

/** 卡片在宽度允许时并排，手机竖屏单列——两列 150dp 宽的图在手机上看不清。 */
internal val ChartCardMinWidth: Dp = 300.dp

@Composable
internal fun OneUiTrendChart(
  series: List<ChartSeriesModel>,
  chartWindow: ChartWindow,
  valueFormatter: (Double?) -> String,
  title: String,
  modifier: Modifier = Modifier,
  fixedMaxValue: Double? = null,
  includeZero: Boolean = true,
  thresholds: List<ChartThreshold> = emptyList(),
  height: Dp = OneUiTheme.metrics.chartHeight,
  showAxis: Boolean = true,
  showReadout: Boolean = true,
  showReadoutSeries: Boolean = true,
  showStats: Boolean = false,
  axisFormatter: (Double) -> String = { valueFormatter(it) },
  animationKey: Any? = chartWindow,
  onCursorChange: ((cursorMillis: Long?, values: List<Double?>, live: Boolean) -> Unit)? = null
) {
  val colors = OneUiTheme.colors
  val motion = OneUiTheme.motion
  val type = OneUiTheme.type
  val stale = LocalOneUiStaleState.current
  val textMeasurer = rememberTextMeasurer()

  val prepared = remember(series, chartWindow) {
    PreparedChartData(series.map { item -> PreparedChartSeries(item.points, chartWindow) })
  }
  val hasData = prepared.latest != null
  val dataPeak = prepared.peak
  val binary = usesBinaryUnits(valueFormatter)
  val axis = remember(prepared, fixedMaxValue, includeZero, thresholds, binary) {
    val reachable = thresholds.map { it.value }.filter { it <= max(dataPeak, 1.0) * 1.35 }
    val top = (reachable + dataPeak).max()
    val bottom = if (includeZero) prepared.low else (reachable + prepared.low).min()
    niceAxis(bottom, top, fixedMaxValue, includeZero, binary = binary)
  }
  val visibleThresholds = remember(axis, thresholds) {
    thresholds.filter { it.value in axis.min..axis.max }.sortedByDescending { it.value }
  }

  // The moving end of the window must not invalidate a selected instant on refresh.
  val identity = animationKey.takeUnless { it is ChartWindow } ?: chartWindow.window
  var selectedTime by rememberSaveable(title, identity, chartWindow.window) { mutableStateOf<Long?>(null) }
  val historical = selectedTime?.takeIf { it in chartWindow.startMillis..chartWindow.endMillis }
  val cursorMillis = historical ?: prepared.latest
  val cursorValues = remember(prepared, cursorMillis) {
    prepared.series.map { track -> cursorMillis?.let { track.nearest(it)?.value } }
  }
  val isLiveCursor = historical == null
  val cursorTimestamp = cursorMillis?.let { java.time.Instant.ofEpochMilli(it).toString() }
  val timeLabel = cursorTimestamp?.let { formatChartTime(it, chartWindow.window) }.orEmpty()
  val notifyCursor by rememberUpdatedState(onCursorChange)
  LaunchedEffect(cursorMillis, cursorValues, isLiveCursor, chartWindow.window) {
    if (isLiveCursor) selectedTime = null
    notifyCursor?.invoke(cursorMillis, cursorValues, isLiveCursor)
  }

  fun choose(localX: Float, plotWidth: Float) {
    selectedTime = prepared.cursor(chartWindow.timeAt(localX, plotWidth))
  }
  fun moveCursor(direction: Int): Boolean {
    val next = cursorMillis?.let { prepared.adjacent(it, direction) } ?: return false
    selectedTime = next
    return true
  }
  val density = LocalDensity.current
  var canvasSize by remember { mutableStateOf(IntSize.Zero) }
  val geometry = remember(prepared, axis, canvasSize, density, chartWindow) {
    with(density) {
      val left = 8.dp.toPx()
      val width = (canvasSize.width - 2f * left).coerceAtLeast(1f)
      val top = 18.dp.toPx()
      val bottom = (canvasSize.height - 12.dp.toPx()).coerceAtLeast(top + 1f)
      val budget = (width / this.density).toInt().coerceIn(120, 1024)
      prepared.series.map { track ->
        track.segments.map { segment ->
          val points = segment.thinChartSegment(budget)
          val line = Path()
          val area = Path()
          var single: Offset? = null
          points.forEachIndexed { index, point ->
            val x = left + chartWindow.xFor(point.millis, width)
            val y = bottom - axis.fraction(point.value).toFloat() * (bottom - top)
            if (index == 0) {
              line.moveTo(x, y)
              area.moveTo(x, bottom)
              if (points.size == 1) single = Offset(x, y)
            } else line.lineTo(x, y)
            area.lineTo(x, y)
            if (index == points.lastIndex) area.lineTo(x, bottom)
          }
          area.close()
          ChartPath(line, area, single)
        }
      }
    }
  }

  // 动：序列首次出现或切换粒度时描线一次；15 秒自动刷新不重播。
  val reveal = remember(identity, motion.isReduced) {
    androidx.compose.animation.core.Animatable(if (motion.isReduced) 1f else 0f)
  }
  LaunchedEffect(reveal, motion.isReduced, hasData) {
    if (motion.isReduced || !hasData) {
      reveal.snapTo(1f)
    } else {
      reveal.snapTo(0f)
      reveal.animateTo(1f, motion.tween(OneUiDuration.ChartDraw, OneUiEasing.SineInOut90))
    }
  }

  val sampled = chartWindow.sampling != null
  val summary = remember(prepared, sampled) {
    series.mapIndexed { index, item ->
      "${item.label} ${seriesSummary(prepared.series[index].stats, sampled, valueFormatter)}"
    }.joinToString("，")
  }
  val readout = series.mapIndexed { index, item ->
    "${item.label} ${cursorValues[index]?.let(valueFormatter) ?: "—"}"
  }

  Column(
    modifier = modifier
      .oneUiStaleDim()
      .semantics(mergeDescendants = true) {
        contentDescription = buildString {
          append(title)
          append("，")
          append(summary)
        }
        if (hasData) {
          stateDescription = listOf(timeLabel, readout.joinToString("，")).joinToString("，")
          customActions = listOf(
            CustomAccessibilityAction("上一个样本") { moveCursor(-1) },
            CustomAccessibilityAction("下一个样本") { moveCursor(1) },
            CustomAccessibilityAction("回到最新") { selectedTime = null; true }
          )
        }
      }
  ) {
    if (!hasData) {
      Box(
        modifier = Modifier.fillMaxWidth().height(height).background(colors.chartTrack, OneUiTheme.shapes.tile),
        contentAlignment = Alignment.Center
      ) {
        OneUiText(text = "此时间范围内暂无数据", role = OneUiTextRole.RowSubtitle, color = colors.textSecondary)
      }
      return@Column
    }
    if (showReadout && hasData) {
      ChartReadout(
        timeLabel = timeLabel,
        series = series,
        values = cursorValues,
        valueFormatter = valueFormatter,
        live = isLiveCursor,
        showSeries = showReadoutSeries,
        onLatest = { selectedTime = null }
      )
      Spacer(Modifier.height(6.dp))
    }

    val labelStyle = type.chartLabel.copy(color = colors.chartAxisLabel)
    Box(
      modifier = Modifier
        .fillMaxWidth()
        .height(height)
        .background(colors.chartTrack, OneUiTheme.shapes.tile)
    ) {
      Canvas(
        modifier = Modifier
          .fillMaxWidth()
          .height(height)
          .onSizeChanged { canvasSize = it }
          .pointerInput(prepared, chartWindow) {
            val insetPx = 8.dp.toPx()
            detectTapGestures(
              onTap = { offset ->
                val plotW = (size.width - insetPx * 2f).coerceAtLeast(1f)
                val localX = (offset.x - insetPx).coerceIn(0f, plotW)
                choose(localX, plotW)
              },
              // 双击回到「最新」：读完历史点后不必等下一次刷新
              onDoubleTap = { selectedTime = null }
            )
          }
          .pointerInput(prepared, chartWindow) {
            val insetPx = 8.dp.toPx()
            // 只吃横向拖动：竖向滑动留给外层列表，长图表页面才不会「划不动」（交）
            detectHorizontalDragGestures(
              onDragStart = { offset ->
                val plotW = (size.width - insetPx * 2f).coerceAtLeast(1f)
                val localX = (offset.x - insetPx).coerceIn(0f, plotW)
                choose(localX, plotW)
              },
              onHorizontalDrag = { change, _ ->
                val plotW = (size.width - insetPx * 2f).coerceAtLeast(1f)
                val localX = (change.position.x - insetPx).coerceIn(0f, plotW)
                choose(localX, plotW)
                change.consume()
              }
            )
          }
      ) {
        // 安全绘图区留白：顶部为 100%/高阈值标签留出独立通道，底/左右为 6dp 游标圆留足边距避免裁切
        val plotLeft = 8.dp.toPx()
        val plotRight = (size.width - 8.dp.toPx()).coerceAtLeast(plotLeft + 1f)
        val plotWidth = (plotRight - plotLeft).coerceAtLeast(1f)
        val plotTop = 18.dp.toPx()
        val plotBottom = (size.height - 12.dp.toPx()).coerceAtLeast(plotTop + 1f)
        val plotHeight = (plotBottom - plotTop).coerceAtLeast(1f)
        val xFor: (Long) -> Float = { ts -> plotLeft + chartWindow.xFor(ts, plotWidth) }
        val yFor: (Double) -> Float = { value -> plotBottom - axis.fraction(value).toFloat() * plotHeight }

        // 图层 1：水平网格线
        axis.ticks.forEach { tick ->
          val y = yFor(tick)
          drawLine(colors.chartGrid, Offset(plotLeft, y), Offset(plotRight, y), strokeWidth = 1f)
        }

        // 图层 2：告警/临界阈值虚线（常态柔和 0.55f，数据逼近阈值时提亮至 0.85f）
        visibleThresholds.forEach { threshold ->
          val y = yFor(threshold.value)
          val color = if (threshold.tone == ChartThresholdTone.Critical) colors.critical else colors.warning
          val approaching = dataPeak >= threshold.value * 0.78
          val lineAlpha = if (approaching) 0.85f else 0.55f
          drawLine(
            color = color.copy(alpha = lineAlpha),
            start = Offset(plotLeft, y),
            end = Offset(plotRight, y),
            strokeWidth = 1.2.dp.toPx(),
            pathEffect = PathEffect.dashPathEffect(floatArrayOf(5.dp.toPx(), 4.dp.toPx()))
          )
        }

        // 图层 3：折线与渐变填充
        if (hasData) {
          val stroke = if (series.size > 1) 2.2.dp.toPx() else 2.6.dp.toPx()
          clipRect(left = plotLeft - stroke, right = plotLeft + plotWidth * reveal.value + stroke) {
            series.forEachIndexed { seriesPosition, item ->
              val lineColor = colors.seriesColor(item.colorIndex)
              geometry[seriesPosition].forEach { segment ->
                segment.single?.let { point -> drawCircle(lineColor, radius = stroke, center = point) }
                if (seriesPosition == 0) {
                  val alpha = if (series.size > 1) 0.12f else 0.22f
                  drawPath(segment.area, Brush.verticalGradient(listOf(lineColor.copy(alpha = alpha), lineColor.copy(alpha = 0f))))
                }
                val dash = if (series.size > 2 && seriesPosition % 2 == 1) {
                  PathEffect.dashPathEffect(floatArrayOf(6.dp.toPx(), 3.dp.toPx()))
                } else null
                drawPath(segment.line, lineColor, style = Stroke(width = stroke, cap = StrokeCap.Round, pathEffect = dash))
              }
            }
          }
        }

        // 图层 4：陈旧态扫光
        if (stale.active) {
          val sweepPhase = stale.phase.value
          val bandWidth = size.width * 0.38f
          val bandX = (size.width + bandWidth) * sweepPhase - bandWidth
          drawRect(
            brush = Brush.horizontalGradient(listOf(Color.Transparent, colors.chartSweep, Color.Transparent), startX = bandX, endX = bandX + bandWidth),
            topLeft = Offset(bandX, 0f),
            size = Size(bandWidth, size.height)
          )
        }

        // 图层 5：游标准线与每条序列空心圆点（竖线限定在绘图区内，不盖住顶部标签）
        if (hasData) {
          val cursor = cursorMillis
          if (cursor != null) {
            val x = xFor(cursor)
            drawLine(colors.chartCrosshair, Offset(x, plotTop), Offset(x, plotBottom), strokeWidth = 1.4.dp.toPx())
            series.forEachIndexed { index, item ->
              val value = cursorValues[index] ?: return@forEachIndexed
              val y = yFor(value)
              val lineColor = colors.seriesColor(item.colorIndex)
              drawCircle(colors.group, radius = 5.5.dp.toPx(), center = Offset(x, y))
              drawCircle(lineColor, radius = 3.8.dp.toPx(), center = Offset(x, y), style = Stroke(width = 2.dp.toPx()))
            }
          }
        }

        // 图层 6：左侧 Y 轴刻度标签（最顶层绘制 + 圆角高不透明度底垫，绝不被虚线/曲线贯穿）
        if (showAxis) {
          val badgeCorner = CornerRadius(4.dp.toPx(), 4.dp.toPx())
          axis.ticks.forEach { tick ->
            val y = yFor(tick)
            drawAxisLabel(
              measurer = textMeasurer,
              text = axisFormatter(tick),
              style = labelStyle,
              x = plotLeft,
              baselineY = y,
              canvasHeight = size.height,
              backdrop = colors.chartTrack,
              cornerRadius = badgeCorner
            )
          }

          // 图层 7：右侧阈值标签（防碰撞排版，且底垫与文字使用同一最终坐标，不再错位）
          var lastBottom = -Float.MAX_VALUE
          val padH = 4.dp.toPx()
          val padV = 1.dp.toPx()
          val minGap = 3.dp.toPx()
          val topBound = 2.dp.toPx()
          visibleThresholds.forEachIndexed { thresholdIndex, threshold ->
            val y = yFor(threshold.value)
            val textColor = if (threshold.tone == ChartThresholdTone.Critical) colors.criticalContent else colors.warningContent
            val measured = textMeasurer.measure(threshold.label, labelStyle.copy(color = textColor, fontWeight = FontWeight.SemiBold))
            val preferredY = if (thresholdIndex == 0) {
              y - measured.size.height - 2.dp.toPx()
            } else {
              y + 2.dp.toPx()
            }
            var finalY = preferredY.coerceIn(topBound, (size.height - measured.size.height - topBound).coerceAtLeast(topBound))
            if (finalY < lastBottom + minGap) {
              finalY = (lastBottom + minGap).coerceAtMost((size.height - measured.size.height - topBound).coerceAtLeast(topBound))
            }
            lastBottom = finalY + measured.size.height
            val left = (plotRight - measured.size.width - 2.dp.toPx()).coerceAtLeast(plotLeft)
            drawRoundRect(
              color = colors.chartTrack.copy(alpha = 0.94f),
              topLeft = Offset(left - padH, finalY - padV),
              size = Size(measured.size.width + padH * 2f, measured.size.height + padV * 2f),
              cornerRadius = badgeCorner
            )
            drawText(measured, topLeft = Offset(left, finalY))
          }
        }

        // Use the side opposite the cursor. Dense charts retain their full legend below the plot.
        if (historical != null && height >= 130.dp && showReadout) {
          drawCursorTooltip(
            x = xFor(historical), time = timeLabel, lines = readout,
            colors = colors, style = labelStyle, measurer = textMeasurer,
            reserveThresholds = visibleThresholds.isNotEmpty()
          )
        }
      }
    }

    if (hasData) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(top = 6.dp),
        horizontalArrangement = Arrangement.SpaceBetween
      ) {
        val middle = (chartWindow.startMillis + chartWindow.endMillis) / 2
        listOf(chartWindow.startMillis, middle, chartWindow.endMillis).forEach { millis ->
          OneUiText(
            text = formatChartTime(java.time.Instant.ofEpochMilli(millis).toString(), chartWindow.window),
            role = OneUiTextRole.ChartLabel,
            color = colors.textTertiary
          )
        }
      }
    }
    if (thresholds.size != visibleThresholds.size) {
      OneUiText(
        text = thresholds.filterNot { it in visibleThresholds }.joinToString(" · ") { it.label } + "（超出图表范围）",
        role = OneUiTextRole.ChartLabel, color = colors.textSecondary
      )
    }
    if (showStats) ChartStatsRow(series, prepared, sampled, valueFormatter)
  }
}

private data class ChartPath(val line: Path, val area: Path, val single: Offset?)

private fun DrawScope.drawCursorTooltip(
  x: Float, time: String, lines: List<String>, colors: OneUiColors,
  style: TextStyle, measurer: TextMeasurer, reserveThresholds: Boolean
) {
  val inset = 6.dp.toPx()
  val gutter = 10.dp.toPx()
  val limit = (size.width * 0.56f - 2 * inset).toInt()
  if (limit < 30) return
  val labelStyle = style.copy(color = colors.chartTooltipText, fontWeight = FontWeight.SemiBold)
  val labels = (listOf(time) + lines).map { text ->
    measurer.measure(text, labelStyle, overflow = TextOverflow.Ellipsis, maxLines = 1, constraints = Constraints(maxWidth = limit))
  }
  val width = labels.maxOf { it.size.width } + inset * 2
  val height = labels.sumOf { it.size.height } + inset * 2
  val top = if (reserveThresholds) 38.dp.toPx() else inset
  // At accessibility sizes or six-series density, keep the unabridged inline readout.
  if (height + top + inset > size.height) return
  val left = (if (x + width + gutter < size.width - inset) x + gutter else x - width - gutter)
    .coerceIn(inset, (size.width - width - inset).coerceAtLeast(inset))
  drawRoundRect(colors.chartTooltipSurface, Offset(left, top), Size(width, height), CornerRadius(inset, inset))
  var baseline = top + inset
  labels.forEach { label ->
    drawText(label, topLeft = Offset(left + inset, baseline))
    baseline += label.size.height
  }
}

/**
 * 图上方的读数行：游标所在时间 + 可选序列读数。
 * 超过 2 条序列时自动折入独立 FlowRow，杜绝窄屏下横向挤爆、零间距粘连与截断。
 */
@Composable
private fun ChartReadout(
  timeLabel: String,
  series: List<ChartSeriesModel>,
  values: List<Double?>,
  valueFormatter: (Double?) -> String,
  live: Boolean,
  showSeries: Boolean = true,
  onLatest: () -> Unit
) {
  val colors = OneUiTheme.colors
  if (!showSeries) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween
    ) {
      OneUiText(
        text = if (live) "最新 · $timeLabel" else "游标 · $timeLabel",
        role = OneUiTextRole.ChartLabel,
        color = if (live) colors.textTertiary else colors.accentSoftContent,
        weight = if (live) FontWeight.Medium else FontWeight.SemiBold,
        maxLines = 1
      )
      OneUiText(
        text = if (live) "横滑比对时刻" else "回到最新",
        modifier = Modifier.oneUiPressable(onClick = if (live) null else onLatest, shape = OneUiTheme.shapes.pill),
        role = OneUiTextRole.ChartLabel,
        color = if (live) colors.textTertiary else colors.accentSoftContent,
        maxLines = 1
      )
    }
    return
  }

  val inlineSeries = series.size <= 2 && LocalDensity.current.fontScale < 1.2f
  Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      OneUiText(
        text = if (live) "最新 · $timeLabel" else "$timeLabel · 回到最新",
        role = OneUiTextRole.ChartLabel,
        color = if (live) colors.textTertiary else colors.accentSoftContent,
        weight = if (live) null else FontWeight.SemiBold,
        modifier = Modifier.weight(1f).oneUiPressable(onClick = if (live) null else onLatest, shape = OneUiTheme.shapes.pill),
        maxLines = 2
      )
      if (inlineSeries) {
        series.forEachIndexed { index, item ->
          ChartReadoutItem(
            color = colors.seriesColor(item.colorIndex),
            label = if (series.size > 1) item.label else null,
            value = values.getOrNull(index)?.let(valueFormatter) ?: "—"
          )
        }
      }
    }
    if (!inlineSeries) {
      FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)
      ) {
        series.forEachIndexed { index, item ->
          ChartReadoutItem(
            color = colors.seriesColor(item.colorIndex),
            label = item.label,
            value = values.getOrNull(index)?.let(valueFormatter) ?: "—"
          )
        }
      }
    }
  }
}

@Composable
private fun ChartReadoutItem(color: Color, label: String?, value: String) {
  val colors = OneUiTheme.colors
  Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
    Box(
      modifier = Modifier
        .size(width = 10.dp, height = 3.dp)
        .background(color, ChartSwatchShape)
    )
    if (!label.isNullOrBlank()) {
      OneUiText(text = label, role = OneUiTextRole.ChartLabel, color = colors.textSecondary, maxLines = 1)
    }
    OneUiText(
      text = value,
      role = OneUiTextRole.ChartLabel,
      color = colors.textPrimary,
      weight = FontWeight.SemiBold,
      maxLines = 1
    )
  }
}

private val ChartSwatchShape = RoundedCornerShape(2.dp)

private fun DrawScope.drawAxisLabel(
  measurer: TextMeasurer,
  text: String,
  style: TextStyle,
  x: Float,
  baselineY: Float,
  canvasHeight: Float,
  backdrop: Color,
  cornerRadius: CornerRadius
) {
  val measured = measurer.measure(text, style)
  val topMargin = 2.dp.toPx()
  val y = (baselineY - measured.size.height - 2.dp.toPx())
    .coerceIn(topMargin, (canvasHeight - measured.size.height - topMargin).coerceAtLeast(topMargin))
  val padH = 3.dp.toPx()
  val padV = 1.dp.toPx()
  drawRoundRect(
    color = backdrop.copy(alpha = 0.94f),
    topLeft = Offset((x - padH).coerceAtLeast(0f), (y - padV).coerceAtLeast(0f)),
    size = Size(measured.size.width + padH * 2f, measured.size.height + padV * 2f),
    cornerRadius = cornerRadius
  )
  drawText(measured, topLeft = Offset(x, y))
}

/** 格式化器把 1024 写成「1.0 KB」即说明它按 1024 进位。 */
internal fun usesBinaryUnits(formatter: (Double?) -> String): Boolean = formatter(1024.0).contains("KB")

private fun seriesSummary(stats: SeriesStats?, sampled: Boolean, formatter: (Double?) -> String): String {
  if (stats == null) return "无数据"
  val average = if (sampled) "已抽样" else "平均 ${formatter(stats.average)}"
  return "当前 ${formatter(stats.latest)}，$average，峰值 ${formatter(stats.peak)}，最低 ${formatter(stats.low)}"
}

/** 迷你趋势线：列表行内使用，不带坐标与交互，读数由所在行负责。 */
@Composable
internal fun OneUiSparkline(
  points: List<SamplePointDto>,
  chartWindow: ChartWindow,
  modifier: Modifier = Modifier,
  color: Color = OneUiTheme.colors.accent,
  fixedMaxValue: Double? = null,
  height: Dp = 30.dp
) {
  val colors = OneUiTheme.colors
  val prepared = remember(points, chartWindow) { PreparedChartSeries(points, chartWindow) }
  val segments = remember(prepared) { prepared.segments.map { it.thinChartSegment(120) } }
  Canvas(modifier = modifier.height(height)) {
    val baseline = size.height - 1.dp.toPx()
    drawLine(colors.chartGrid, Offset(0f, baseline), Offset(size.width, baseline), strokeWidth = 1f)
    if (prepared.samples.isEmpty()) return@Canvas
    val top = fixedMaxValue ?: max((prepared.stats?.peak ?: 0.0) * 1.1, 1e-9)
    val stroke = 1.8.dp.toPx()
    val yFor: (Double) -> Float = { value ->
      (baseline - (value / top).toFloat().coerceIn(0f, 1f) * (baseline - stroke)).coerceIn(stroke / 2f, baseline)
    }
    segments.forEach { segment ->
      if (segment.isEmpty()) return@forEach
      val path = Path()
      val fill = Path()
      segment.forEachIndexed { index, point ->
        val x = chartWindow.xFor(point.millis, size.width)
        val y = yFor(point.value)
        if (index == 0) {
          path.moveTo(x, y); fill.moveTo(x, baseline); fill.lineTo(x, y)
        } else {
          path.lineTo(x, y); fill.lineTo(x, y)
        }
      }
      if (segment.size == 1) {
        val point = segment.first()
        drawCircle(color, radius = stroke, center = Offset(chartWindow.xFor(point.millis, size.width), yFor(point.value)))
      }
      fill.lineTo(chartWindow.xFor(segment.last().millis, size.width), baseline)
      fill.close()
      drawPath(fill, Brush.verticalGradient(listOf(color.copy(alpha = 0.18f), color.copy(alpha = 0f))))
      drawPath(path, color, style = Stroke(width = stroke, cap = StrokeCap.Round))
    }
  }
}

/**
 * 图表卡（件）：标题 → 当前值（大字）+ 口径说明 → 图 → 区间均值/峰值。
 * 大数字永远是「当前」，口径写在它旁边，不再让读者猜这是均值还是最新值。
 */
@Immutable
internal data class ChartCardModel(
  val title: String,
  val series: List<ChartSeriesModel>,
  val valueFormatter: (Double?) -> String,
  val fixedMaxValue: Double? = null,
  /** 覆盖标题位读数（例如「12.3 GB / 32 GB」）；为空时取首条序列的最新值。 */
  val headline: String? = null,
  val headlineCaption: String = "当前",
  val thresholds: List<ChartThreshold> = emptyList(),
  val includeZero: Boolean = true,
  /** 读数的状态色：只在越过阈值时上色，平时保持中性，颜色才有信息量。 */
  val tone: OneUiPillTone = OneUiPillTone.Neutral,
  val note: String? = null,
  val axisFormatter: ((Double) -> String)? = null
)

@Composable
internal fun OneUiChartCard(
  card: ChartCardModel,
  chartWindow: ChartWindow,
  modifier: Modifier = Modifier,
  onClick: (() -> Unit)? = null,
  actionLabel: String = "详情",
  animationKey: Any? = chartWindow
) {
  val colors = OneUiTheme.colors
  val shapes = OneUiTheme.shapes
  val metrics = OneUiTheme.metrics
  val primary = card.series.firstOrNull()
  val primaryStats = remember(primary) { primary?.points?.let(::seriesStats) }
  val headline = card.headline ?: card.valueFormatter(primaryStats?.latest)
  val headlineColor = when (card.tone) {
    OneUiPillTone.Critical -> colors.criticalContent
    OneUiPillTone.Warning -> colors.warningContent
    else -> colors.textPrimary
  }

  Column(
    modifier = modifier
      .oneUiSurface(colors.group, shapes.card, colors = colors, level = OneUiSurfaceLevel.Group)
      .oneUiPressable(onClick = onClick, shape = shapes.card, minHeight = null)
      .padding(metrics.spaceM),
    verticalArrangement = Arrangement.spacedBy(metrics.spaceS)
  ) {
    Row(verticalAlignment = Alignment.Top) {
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        OneUiText(text = card.title, role = OneUiTextRole.RowSubtitle, color = colors.textSecondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          OneUiText(text = headline, role = OneUiTextRole.Metric, color = headlineColor, maxLines = 1, modifier = Modifier.oneUiStaleDim())
          OneUiText(
            text = card.headlineCaption,
            role = OneUiTextRole.ChartLabel,
            color = colors.textTertiary,
            modifier = Modifier.padding(bottom = 3.dp)
          )
        }
      }
      if (onClick != null) {
        OneUiText(text = "$actionLabel ›", role = OneUiTextRole.ChartLabel, color = colors.accent, weight = FontWeight.SemiBold)
      }
    }
    OneUiTrendChart(
      series = card.series,
      chartWindow = chartWindow,
      valueFormatter = card.valueFormatter,
      title = card.title,
      fixedMaxValue = card.fixedMaxValue,
      includeZero = card.includeZero,
      showStats = true,
      thresholds = card.thresholds,
      axisFormatter = card.axisFormatter ?: { compactAxisLabel(it, card.valueFormatter) },
      animationKey = animationKey,
      modifier = Modifier.fillMaxWidth()
    )
    card.note?.let { OneUiText(text = it, role = OneUiTextRole.ChartLabel, color = colors.textTertiary) }
  }
}

/** 区间统计行：每条序列的均值与峰值（读者最常问的两个问题：平时多少、最高到过多少）。 */
@Composable
private fun ChartStatsRow(
  series: List<ChartSeriesModel>, prepared: PreparedChartData, sampled: Boolean,
  valueFormatter: (Double?) -> String
) {
  val colors = OneUiTheme.colors
  val stats = remember(prepared) {
    series.mapIndexedNotNull { index, item -> prepared.series[index].stats?.let { item to it } }
  }
  if (stats.isEmpty()) return
  // 每条序列一行：「接收  均值 3.1 MB/s  峰值 9.8 MB/s」，多序列时不再折成一团
  Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
    stats.forEach { (item, value) ->
      Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
        if (series.size > 1) {
          Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically, modifier = Modifier.width(64.dp)) {
            Box(modifier = Modifier.size(width = 8.dp, height = 3.dp).background(colors.seriesColor(item.colorIndex), ChartSwatchShape))
            OneUiText(text = item.label, role = OneUiTextRole.ChartLabel, color = colors.textSecondary, maxLines = 1)
          }
        }
        if (sampled) StatChip(label = "样本低值", value = valueFormatter(value.low), color = colors.textSecondary)
        else StatChip(label = "均值", value = valueFormatter(value.average), color = colors.textSecondary)
        StatChip(label = if (sampled) "样本峰值" else "峰值", value = valueFormatter(value.peak), color = colors.textSecondary)
      }
    }
  }
}

@Composable
private fun StatChip(label: String, value: String, color: Color) {
  val colors = OneUiTheme.colors
  Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
    OneUiText(text = label, role = OneUiTextRole.ChartLabel, color = colors.textTertiary, maxLines = 1)
    OneUiText(text = value, role = OneUiTextRole.ChartLabel, color = color, weight = FontWeight.SemiBold, maxLines = 1)
  }
}

/** 轴刻度要短：「50.0%」写成「50%」，「12.0 MB/s」写成「12 MB/s」。 */
internal fun compactAxisLabel(value: Double, formatter: (Double?) -> String): String =
  formatter(value).replace(Regex("""(\d)\.0(?=\D|$)"""), "$1")

@Composable
internal fun OneUiChartCardGrid(
  cards: List<ChartCardModel>,
  chartWindow: ChartWindow,
  modifier: Modifier = Modifier,
  onCardClick: ((Int) -> Unit)? = null,
  /** 实时曲线每秒换一次时间窗，描线动画不能跟着每秒重播。 */
  animationKey: Any? = chartWindow
) {
  if (cards.isEmpty()) return
  val metrics = OneUiTheme.metrics
  BoxWithConstraints(modifier = modifier.fillMaxWidth()) {
    val spacing = metrics.cardGap
    val columns = max(1, ((maxWidth + spacing) / (ChartCardMinWidth + spacing)).toInt())
    val cellWidth = (maxWidth - spacing * (columns - 1)) / columns
    FlowRow(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(spacing),
      verticalArrangement = Arrangement.spacedBy(spacing)
    ) {
      cards.forEachIndexed { index, card ->
        OneUiChartCard(
          card = card,
          chartWindow = chartWindow,
          onClick = onCardClick?.let { callback -> { callback(index) } },
          animationKey = animationKey,
          modifier = Modifier.width(cellWidth)
        )
      }
    }
  }
}

/* ---------- 兼容层：旧的单序列 MetricCardModel 走同一套新卡片 ---------- */

internal fun MetricCardModel.toChartCard(colorIndex: Int = 0): ChartCardModel = ChartCardModel(
  title = title,
  series = listOf(ChartSeriesModel(title, points, colorIndex)),
  valueFormatter = valueFormatter,
  fixedMaxValue = fixedMaxValue,
  headline = value
)

@Composable
internal fun OneUiLineChart(
  points: List<SamplePointDto>,
  chartWindow: ChartWindow,
  valueFormatter: (Double?) -> String,
  title: String,
  modifier: Modifier = Modifier,
  fixedMaxValue: Double? = null,
  height: Dp = OneUiTheme.metrics.chartHeight,
  seriesIndex: Int = 0,
  includeZero: Boolean = true,
  thresholds: List<ChartThreshold> = emptyList()
) {
  OneUiTrendChart(
    series = listOf(ChartSeriesModel(title, points, seriesIndex)),
    chartWindow = chartWindow,
    valueFormatter = valueFormatter,
    title = title,
    modifier = modifier,
    fixedMaxValue = fixedMaxValue,
    includeZero = includeZero,
    thresholds = thresholds,
    height = height,
    axisFormatter = { compactAxisLabel(it, valueFormatter) }
  )
}

@Composable
internal fun OneUiMetricTileGrid(
  cards: List<MetricCardModel>,
  chartWindow: ChartWindow,
  modifier: Modifier = Modifier
) {
  OneUiChartCardGrid(
    cards = cards.map { it.toChartCard() },
    chartWindow = chartWindow,
    modifier = modifier
  )
}
