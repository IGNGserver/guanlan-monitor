package com.dsc.android.ui.update

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.dsc.android.update.UpdateChannel
import com.dsc.android.update.UpdateController
import com.dsc.android.update.UpdateInstaller
import com.dsc.android.update.UpdateUiState
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

private class AndroidInstaller(private val context: Context, private val lifecycle: Lifecycle) : UpdateInstaller {
  override fun isResumed() = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
  override fun hasPermission() = runCatching { context.packageManager.canRequestPackageInstalls() }.getOrDefault(false)

  override fun openSettings(): Boolean = isResumed() && (runCatching {
    val uri = Uri.fromParts("package", context.packageName, null)
    context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, uri))
  }.isSuccess || runCatching { context.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS)) }.isSuccess)

  override fun openInstaller(file: File): Boolean = isResumed() && runCatching {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    context.startActivity(Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, "application/vnd.android.package-archive")
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    })
  }.isSuccess
}

/** Single Activity-level consumer. The ViewModel never holds the Activity or a content URI. */
@Composable
fun UpdateHost(controller: UpdateController, content: @Composable () -> Unit) {
  val context = LocalContext.current
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  LaunchedEffect(controller, context, lifecycle) {
    lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
      val installer = AndroidInstaller(context, lifecycle)
      controller.onResumed(installer)
      controller.state.map { it.installRequest }.distinctUntilChanged().collect { id ->
        if (id != null) controller.deliverInstall(id, installer)
      }
    }
  }
  CompositionLocalProvider(LocalUpdateController provides controller, content = content)
}

val LocalUpdateController = staticCompositionLocalOf<UpdateController> { PreviewUpdates() }

/** For isolated screen previews and screenshot tests without a Hub or network client. */
class PreviewUpdates(initial: UpdateUiState = UpdateUiState()) : UpdateController {
  override val state = MutableStateFlow(initial)
  override fun check(manual: Boolean) = Unit
  override fun setChannel(channel: UpdateChannel) = Unit
  override fun download() = Unit
  override fun cancelDownload() = Unit
  override fun retry() = Unit
  override fun dismissNotice() = Unit
  override fun requestInstall() = Unit
  override fun onResumed(installer: UpdateInstaller) = Unit
  override suspend fun deliverInstall(request: Long, installer: UpdateInstaller) = Unit
}
