package com.dsc.android

import java.time.Instant
import kotlin.math.abs
import kotlin.math.roundToLong

internal data class ChartWindow(
  val window: MetricWindow,
  val startMillis: Long,
  val endMillis: Long,
  val sampling: SamplingDto? = null
) {
  init {
    require(endMillis > startMillis) { "chart window must have a positive duration" }
  }

  fun xFor(timestamp: String, width: Float): Float =
    xFor(parseTimestampMillis(timestamp) ?: startMillis, width)

  fun timeAt(x: Float, width: Float): Long {
    if (width <= 0 || !x.isFinite()) return startMillis
    return startMillis + ((x.toDouble() / width).coerceIn(0.0, 1.0) * (endMillis - startMillis)).roundToLong()
  }

  fun xFor(timestampMillis: Long, width: Float): Float {
    if (width <= 0f) return 0f
    val ratio = ((timestampMillis - startMillis).toDouble() / (endMillis - startMillis).toDouble())
      .coerceIn(0.0, 1.0)
    return (ratio * width).toFloat()
  }

  companion object {
    fun from(
      window: MetricWindow,
      rangeStart: String? = null,
      rangeEnd: String? = null,
      nowMillis: Long = System.currentTimeMillis(),
      sampling: SamplingDto? = null
    ): ChartWindow {
      val parsedStart = rangeStart?.let(::parseTimestampMillis)
      val parsedEnd = rangeEnd?.let(::parseTimestampMillis)
      if (parsedStart != null && parsedEnd != null && parsedEnd > parsedStart) {
        return ChartWindow(window, parsedStart, parsedEnd, sampling)
      }
      val end = nowMillis
      return ChartWindow(window, end - window.durationMillis(), end, sampling)
    }
  }
}

internal fun MetricWindow.durationMillis(): Long = when (this) {
  MetricWindow.OneMinute -> 60_000L
  MetricWindow.FiveMinutes -> 5 * 60_000L
  MetricWindow.OneHour -> 60 * 60_000L
  MetricWindow.SixHours -> 6 * 60 * 60_000L
  MetricWindow.OneDay -> 24 * 60 * 60_000L
  MetricWindow.SevenDays -> 7 * 24 * 60 * 60_000L
}

internal fun parseTimestampMillis(value: String): Long? = runCatching {
  Instant.parse(value).toEpochMilli()
}.getOrNull()

internal data class ChartSample(val millis: Long, val value: Double)

private fun normalizedSamples(points: List<SamplePointDto>): List<ChartSample> {
  // Equal instants may arrive in different time zones. Keep the last *valid* correction.
  val values = HashMap<Long, Double>(points.size)
  for (point in points) {
    if (!point.value.isFinite()) continue
    val time = parseTimestampMillis(point.timestamp) ?: continue
    values[time] = point.value
  }
  return values.map { ChartSample(it.key, it.value) }.sortedBy { it.millis }
}

private fun MetricWindow.bucketMillis(): Long? = when (this) {
  MetricWindow.OneHour, MetricWindow.SixHours, MetricWindow.OneDay -> 60_000L
  MetricWindow.SevenDays -> 3_600_000L
  MetricWindow.OneMinute, MetricWindow.FiveMinutes -> null
}

internal class PreparedChartSeries(
  points: List<SamplePointDto>,
  window: ChartWindow,
  bucketMillis: Long? = window.window.bucketMillis()
) {
  val samples = normalizedSamples(points).filter { it.millis in window.startMillis..window.endMillis }
  val stats = samples.stats()
  val intervalMillis: Long
  val segments: List<List<ChartSample>>

  init {
    val deltas = samples.zipWithNext { a, b -> b.millis - a.millis }.sorted()
    val median = if (deltas.isEmpty()) 0L else deltas[(deltas.size - 1) / 2]
    val bucket = bucketMillis?.takeIf { it > 0L }
    val target = window.sampling?.targetPoints?.takeIf { it > 0 }
    intervalMillis = when {
      bucket == null -> median
      target != null && window.endMillis - window.startMillis > bucket * target -> maxOf(bucket, median)
      else -> bucket
    }
    // Identify outages before presentation thinning. No line or fill crosses a segment boundary.
    segments = buildList {
      var start = 0
      for (i in 1 until samples.size) {
        if (samples[i].millis - samples[i - 1].millis >= intervalMillis * 2) {
          add(samples.subList(start, i))
          start = i
        }
      }
      if (start < samples.size) add(samples.subList(start, samples.size))
    }
  }

  /** A singleton with no known cadence only represents its exact timestamp. Ties prefer the earlier point. */
  fun nearest(at: Long): ChartSample? {
    val index = samples.binarySearchBy(at) { it.millis }
    if (index >= 0) return samples[index]
    val next = samples.getOrNull(-index - 1)
    val previous = samples.getOrNull(-index - 2)
    val closest = when {
      next == null -> previous
      previous == null -> next
      at - previous.millis <= next.millis - at -> previous
      else -> next
    }
    return closest?.takeIf { abs(it.millis - at) <= intervalMillis / 2 }
  }
}

/** Use every series as a touch target. A gap keeps its time cursor and reports missing values. */
internal class PreparedChartData(val series: List<PreparedChartSeries>) {
  val times = series.flatMap { track -> track.samples.map { it.millis } }.distinct().sorted()
  val latest: Long? get() = times.lastOrNull()
  val peak = series.mapNotNull { it.stats?.peak }.maxOrNull() ?: 0.0
  val low = series.mapNotNull { it.stats?.low }.minOrNull() ?: 0.0

  fun cursor(at: Long): Long {
    var selected: Long? = null
    for (track in series) {
      val time = track.nearest(at)?.millis ?: continue
      val best = selected
      if (best == null || abs(time - at) < abs(best - at) || (abs(time - at) == abs(best - at) && time < best)) {
        selected = time
      }
    }
    return selected ?: at
  }

  fun adjacent(at: Long, direction: Int): Long? {
    val index = times.binarySearch(at)
    val target = when {
      index >= 0 -> index + direction
      direction < 0 -> -index - 2
      else -> -index - 1
    }
    return times.getOrNull(target)
  }
}

/** Keep both endpoints and each local low/high pair in chronological order. */
internal fun List<ChartSample>.thinChartSegment(budget: Int): List<ChartSample> {
  if (size <= budget || size <= 4) return this
  val bins = ((budget - 2) / 2).coerceAtLeast(1)
  return buildList {
    add(this@thinChartSegment.first())
    for (bin in 0 until bins) {
      val start = 1 + bin * (this@thinChartSegment.size - 2) / bins
      val end = 1 + (bin + 1) * (this@thinChartSegment.size - 2) / bins
      val group = this@thinChartSegment.subList(start, end)
      val low = group.minBy { it.value }
      val peak = group.maxBy { it.value }
      add(if (low.millis < peak.millis) low else peak)
      if (low != peak) add(if (low.millis < peak.millis) peak else low)
    }
    add(this@thinChartSegment.last())
  }
}

internal fun splitSamplePointSegments(points: List<SamplePointDto>, chartWindow: ChartWindow): List<List<SamplePointDto>> =
  PreparedChartSeries(points, chartWindow).segments.map { segment ->
    segment.map { sample -> SamplePointDto(Instant.ofEpochMilli(sample.millis).toString(), sample.value) }
  }

/**
 * 纵轴刻度：图表必须能直接读出量级，所以刻度取 1/2/2.5/5×10ⁿ 的整齐值，
 * 而不是把数据最大值原样写在轴上。
 */
internal data class ChartAxis(val min: Double, val max: Double, val ticks: List<Double>) {
  val span: Double get() = (max - min).takeIf { it > 0.0 } ?: 1.0
  fun fraction(value: Double): Double = ((value - min) / span).coerceIn(0.0, 1.0)
}

internal fun niceAxis(
  dataMin: Double,
  dataMax: Double,
  fixedMax: Double? = null,
  includeZero: Boolean = true,
  tickCount: Int = 3,
  /** 字节类数值按 1024 进位显示，刻度也要按 1024 的整倍取，否则会出现「47.7 MB/s」这种刻度。 */
  binary: Boolean = false
): ChartAxis {
  if (binary && fixedMax == null) {
    val magnitude = maxOf(kotlin.math.abs(dataMax), kotlin.math.abs(dataMin))
    var scale = 1.0
    while (magnitude / scale >= 1024.0) scale *= 1024.0
    val scaled = niceAxis(dataMin / scale, dataMax / scale, null, includeZero, tickCount, binary = false)
    return ChartAxis(scaled.min * scale, scaled.max * scale, scaled.ticks.map { it * scale })
  }
  if (fixedMax != null) {
    val step = fixedMax / (tickCount - 1).coerceAtLeast(1)
    return ChartAxis(0.0, fixedMax, List(tickCount) { it * step })
  }
  val low = if (includeZero) minOf(0.0, dataMin) else dataMin
  val high = if (dataMax > low) dataMax else low + 1.0
  val rawStep = (high - low) / (tickCount - 1).coerceAtLeast(1)
  val step = niceStep(rawStep)
  val start = if (includeZero && low >= 0.0) 0.0 else kotlin.math.floor(low / step) * step
  var end = kotlin.math.ceil(high / step) * step
  if (end <= start) end = start + step
  val ticks = buildList {
    var tick = start
    while (tick <= end + step * 1e-6) {
      add(tick)
      tick += step
    }
  }
  return ChartAxis(start, end, ticks)
}

private fun niceStep(raw: Double): Double {
  if (raw <= 0.0 || !raw.isFinite()) return 1.0
  val exponent = kotlin.math.floor(kotlin.math.log10(raw))
  val base = Math.pow(10.0, exponent)
  val fraction = raw / base
  val nice = when {
    fraction <= 1.0 -> 1.0
    fraction <= 2.0 -> 2.0
    fraction <= 2.5 -> 2.5
    fraction <= 5.0 -> 5.0
    else -> 10.0
  }
  return nice * base
}

/**
 * 区间统计：标题位的大数字是「当前」，区间均值和峰值放在图下，
 * 均值单独做标题会把尖峰抹平（24 小时均值 8% 的机器可能每小时都打满过）。
 */
internal data class SeriesStats(
  val latest: Double,
  val average: Double,
  val peak: Double,
  val low: Double,
  val count: Int
)

internal fun seriesStats(points: List<SamplePointDto>): SeriesStats? = normalizedSamples(points).stats()

private fun List<ChartSample>.stats(): SeriesStats? {
  if (isEmpty()) return null
  return SeriesStats(
    latest = last().value, average = sumOf { it.value } / size,
    peak = maxOf { it.value }, low = minOf { it.value }, count = size
  )
}

/** Common list path: no sort, statistics or intermediate arrays for a single current reading. */
internal fun latestValue(points: List<SamplePointDto>): Double? {
  var latestTime = Long.MIN_VALUE
  var latest: Double? = null
  for (point in points) {
    if (!point.value.isFinite()) continue
    val time = parseTimestampMillis(point.timestamp) ?: continue
    if (time >= latestTime) {
      latestTime = time
      latest = point.value
    }
  }
  return latest
}

/** 把一组按时间对齐的点换算成百分比（用于把「已用字节」配合总量画成占用率）。 */
internal fun percentOf(points: List<SamplePointDto>, total: Double): List<SamplePointDto> =
  if (total <= 0.0) emptyList() else points.map { SamplePointDto(it.timestamp, it.value / total * 100.0) }
