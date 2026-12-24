package com.dsc.android.update

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import com.dsc.android.ui.oneui.OneUiTheme
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.dsc.android.UpdateInfoDto
import com.dsc.android.ui.oneui.GuanlanTheme
import com.dsc.android.ui.oneui.OneUiAppearanceSetting
import com.dsc.android.ui.update.PreviewUpdates
import com.dsc.android.ui.update.UpdateHost
import com.dsc.android.ui.update.UpdateSection
import java.io.File
import java.time.Instant
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w400dp-h880dp-xhdpi")
class UpdateSectionTest {
  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  @Test fun nativeNotesStayReadableDuringDownloadAndPromotionHasNoInstallAction() {
    val notes = ReleaseNotes(
      "移动端体验更新", "## 本次更新\n- 设备列表滚动更流畅\n- 图表可按时间查看读数",
      Instant.parse("2026-12-23T00:00:00Z"), "v3.0.194", false
    )
    val info = fixtureUpdate().copy(latestVersion = "3.0.194", assetSize = 18_500_000L, publishedAt = notes.publishedAt.toString())
    val controller = PreviewUpdates(UpdateUiState(
      channel = UpdateChannel.Prerelease,
      result = UpdateCheck(info, notes = notes),
      transfer = TransferState.Downloading, bytes = 9_250_000
    ))
    compose.setContent {
      UpdateHost(controller) {
        GuanlanTheme(appearance = OneUiAppearanceSetting.Dark, reduceMotionOverride = true) {
          Column(Modifier.fillMaxSize().background(OneUiTheme.colors.canvas).verticalScroll(rememberScrollState())) {
            UpdateSection()
          }
        }
      }
    }
    compose.onNodeWithText("已下载 50%", substring = true).assertExists()
    compose.onNodeWithContentDescription("取消下载").assertExists()
    compose.onNodeWithContentDescription("展开更新说明").performClick()
    compose.onNodeWithContentDescription("查看完整发布页").assertExists()
    compose.onNodeWithText("• 设备列表滚动更流畅", substring = true).assertExists()
    compose.waitForIdle()
    val root = compose.activity.window.decorView
    val bitmap = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
    root.draw(Canvas(bitmap))
    val dir = File("build/screenshots").apply { mkdirs() }
    dir.resolve("mobile-update-download-dark.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    bitmap.recycle()
    compose.runOnIdle {
      controller.state.value = UpdateUiState(result = UpdateCheck(
        UpdateInfoDto(message = "当前版本已转为稳定发布"), CheckState.Promoted, notes
      ))
    }
    compose.onNodeWithText("当前版本已转为稳定发布").assertExists()
    compose.onNodeWithContentDescription("下载并安装").assertDoesNotExist()
    compose.onNodeWithContentDescription("安装更新").assertDoesNotExist()
    compose.onNodeWithContentDescription("取消下载").assertDoesNotExist()
  }
}
