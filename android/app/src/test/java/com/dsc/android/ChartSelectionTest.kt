package com.dsc.android

import java.io.File
import java.time.Instant
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ChartSelectionTest {
  private val window = ChartWindow(MetricWindow.OneMinute, 0L, 60_000L)
  private fun point(second: Long, value: Double = second.toDouble()) =
    SamplePointDto(Instant.ofEpochSecond(second).toString(), value)

  @Test fun sharedContractUsesTheLastValidCorrectionAndBreaksAtTwoBuckets() {
    val cases = Json.parseToJsonElement(File("../../tests/mobile-contracts/charts.json").readText()).jsonArray
    assertTrue(cases.isNotEmpty())
    for (record in cases) {
      val data = record.jsonObject
      val samples = data.getValue("samples").jsonArray.map { row ->
        point(row.jsonArray[0].jsonPrimitive.long, row.jsonArray[1].jsonPrimitive.double)
      }
      val series = PreparedChartSeries(samples, window, data.getValue("bucket").jsonPrimitive.long * 1000)
      val segments = data.getValue("segments").jsonArray.map { row ->
        row.jsonArray.map { it.jsonPrimitive.long * 1000 }
      }
      assertEquals(segments, series.segments.map { segment -> segment.map { it.millis } })
      assertEquals(
        data.getValue("value").jsonPrimitive.doubleOrNull,
        series.nearest(data.getValue("cursor").jsonPrimitive.long * 1000)?.value
      )
    }
  }

  @Test fun multiSeriesSelectionPreservesTimeDoesNotBridgeOutagesAndPrefersEarlierTies() {
    val regular = PreparedChartSeries(listOf(point(0), point(10), point(30)), window, 10_000)
    val sparse = PreparedChartSeries(listOf(point(20)), window)
    val data = PreparedChartData(listOf(regular, sparse))
    assertEquals(10_000L, data.cursor(15_000L))
    assertEquals(20_000L, data.cursor(20_000L))
    assertNull(regular.nearest(20_000L))
    assertNull(sparse.nearest(20_001L))
    assertEquals(40_000L, PreparedChartData(listOf(sparse)).cursor(40_000L))
    assertEquals(17_000L, data.cursor(17_000L))
    assertEquals(10_000L, data.adjacent(17_000L, -1))
    assertEquals(20_000L, data.adjacent(17_000L, 1))
    assertNull(data.adjacent(30_000L, 1))
    val refreshed = PreparedChartSeries(listOf(point(10), point(20, 12.0), point(30)), window)
    assertEquals(12.0, refreshed.nearest(data.cursor(20_000L))!!.value, 0.0)
    assertEquals(30_000L, window.timeAt(50f, 100f))
    assertEquals(0L, window.timeAt(-5f, 100f))
  }

  @Test fun samplingUsesEffectiveCadenceAndKeepsRealLongOutages() {
    val sampled = ChartWindow(MetricWindow.OneDay, 0, 86_400_000, SamplingDto("minmax", 120))
    val points = listOf(0L, 600L, 1200L, 3000L, 3600L).map { point(it) }
    val series = PreparedChartSeries(points, sampled)
    assertEquals(600_000L, series.intervalMillis)
    assertEquals(listOf(3, 2), series.segments.map { it.size })
    assertNull(series.nearest(2_100_000L))
    assertEquals(5, PreparedChartSeries(points, sampled.copy(sampling = null)).segments.size)
    val raw = PreparedChartSeries(listOf(point(0), point(1), point(10)), window)
    assertEquals(1_000L, raw.intervalMillis)
    assertEquals(listOf(2, 1), raw.segments.map { it.size })
  }

  @Test fun invalidAndOutOfWindowSamplesDoNotDistortAxesOrDisplaceValidReadings() {
    val series = PreparedChartSeries(
      listOf(
        point(-1, 800.0), point(1, 5.0), point(1, Double.NaN), point(2, 0.0),
        point(60, Double.NEGATIVE_INFINITY), SamplePointDto("broken", 700.0), point(61, 600.0)
      ), window
    )
    assertEquals(2, series.stats!!.count)
    assertEquals(5.0, series.stats!!.peak, 0.0)
    assertEquals(0.0, series.stats!!.latest, 0.0)
    assertEquals(2.5, series.stats!!.average, 0.0)
  }

  @Test fun displayThinningKeepsExtremaAndEndpointsWithoutChangingStatistics() {
    val raw = List(1_000) { index ->
      ChartSample(index.toLong(), when (index) {
        371 -> -1000.0
        372 -> 1200.0
        else -> 0.0
      })
    }
    val points = raw.thinChartSegment(48)
    assertTrue(points.size <= 48)
    assertTrue(points.zipWithNext().all { (left, right) -> left.millis < right.millis })
    assertEquals(raw.first(), points.first())
    assertEquals(raw.last(), points.last())
    assertTrue(raw[371] in points && raw[372] in points)
    assertEquals(1000, raw.size)
  }
}
