package com.dsc.android

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import com.dsc.android.ui.oneui.OneUiDarkColors
import com.dsc.android.ui.oneui.OneUiExtraDarkColors
import com.dsc.android.ui.oneui.OneUiLightColors
import java.io.File
import kotlinx.serialization.json.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ColorContrastTest {
  private fun contrast(label: String, a: Color, b: Color, minimum: Double = 4.5) {
    val first = a.luminance()
    val second = b.luminance()
    val ratio = (maxOf(first, second) + 0.05) / (minOf(first, second) + 0.05)
    assertTrue("$label $ratio < $minimum", ratio >= minimum)
  }

  @Test fun sharedSemanticPaletteMatchesBothNativeClients() {
    val fixture = Json.parseToJsonElement(File("../../tests/mobile-contracts/colors.json").readText()).jsonObject
    listOf(OneUiLightColors, OneUiDarkColors).forEachIndexed { index, palette ->
      val colors = mapOf(
        "BrandAccent" to palette.accent, "FocusRing" to palette.focusRing, "Canvas" to palette.canvas,
        "GroupSurface" to palette.group, "TextPrimary" to palette.textPrimary, "TextSecondary" to palette.textSecondary,
        "ActionFill" to palette.actionFill, "ActionLabel" to palette.actionLabel, "OnlineContent" to palette.onlineContent,
        "OfflineContent" to palette.offlineContent, "WarningContent" to palette.warningContent,
        "TextTertiary" to palette.textTertiary, "ChartCrosshair" to palette.chartCrosshair,
        "CriticalContent" to palette.criticalContent
      ) + palette.chartSeries.mapIndexed { i, color -> "Series$i" to color }
      assertEquals(fixture.keys, colors.keys)
      colors.forEach { (key, color) ->
        assertEquals(key, fixture.getValue(key).jsonArray[index].jsonPrimitive.content.toInt(16), color.toArgb() and 0xFFFFFF)
      }
    }
  }

  @Test fun readableTextAndInteractiveBoundariesInAllThreePalettes() {
    for (colors in listOf(OneUiLightColors, OneUiDarkColors, OneUiExtraDarkColors)) {
      contrast("primary", colors.actionLabel, colors.actionFill)
      contrast("pressed", colors.actionLabel, colors.actionPressed)
      contrast("disabled", colors.textSecondary, colors.sunken)
      contrast("online", colors.onlineContent, colors.onlineSoft)
      contrast("offline", colors.offlineContent, colors.offlineSoft)
      contrast("critical", colors.criticalContent, colors.criticalSoft)
      contrast("warning", colors.warningContent, colors.warningSoft)
      contrast("tooltip", colors.chartTooltipText, colors.chartTooltipSurface)
      contrast("axis", colors.chartAxisLabel, colors.chartTrack)
      contrast("crosshair", colors.chartCrosshair, colors.chartTrack, 3.0)
      contrast("focus", colors.focusRing, colors.sunken, 3.0)
      for (surface in listOf(colors.group, colors.canvas, colors.raised)) {
        contrast("primary", colors.textPrimary, surface)
        contrast("secondary", colors.textSecondary, surface)
        contrast("supporting", colors.textTertiary, surface)
        contrast("link", colors.accentSoftContent, surface)
      }
    }
  }
}
