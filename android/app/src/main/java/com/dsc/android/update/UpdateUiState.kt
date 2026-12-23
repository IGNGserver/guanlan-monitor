package com.dsc.android.update

import com.dsc.android.BuildConfig
import com.dsc.android.UpdateInfoDto
import java.io.File
import kotlinx.coroutines.flow.StateFlow

enum class TransferState {
  Idle, Downloading, Verifying, ReadyToInstall, AwaitingPermission, InstallerOpened, Cancelled, Failed
}

internal fun UpdateInfoDto.noticeId(): String? = if (available && !latestVersion.isNullOrEmpty()) {
  listOf(latestVersion, latestChannel, versionCode, assetName, sha256).joinToString("|")
} else null

data class UpdateUiState(
  val channel: UpdateChannel = UpdateChannel.from(BuildConfig.RELEASE_CHANNEL),
  val result: UpdateCheck? = null,
  val checking: Boolean = false,
  val transfer: TransferState = TransferState.Idle,
  val taskId: Long = 0,
  val bytes: Long = 0,
  val attempt: Int = 1,
  val installRequest: Long? = null,
  val problem: UpdateProblem? = null,
  val dismissedId: String? = null,
  val confirmedVersion: String? = null
) {
  val info get() = result?.info
  val checkState get() = if (checking) CheckState.Checking else result?.status ?: CheckState.Idle
  val noticeId get() = info?.noticeId()
  val downloading get() = transfer == TransferState.Downloading || transfer == TransferState.Verifying
  val busy get() = downloading || installRequest != null || transfer == TransferState.AwaitingPermission
  val showNotice get() = noticeId != null && (busy || noticeId != dismissedId)
  val progress get() = info?.assetSize?.takeIf { it > 0 }?.let { (bytes.toFloat() / it).coerceIn(0f, 1f) } ?: 0f
}

interface UpdateInstaller {
  fun isResumed(): Boolean
  fun hasPermission(): Boolean
  fun openSettings(): Boolean
  fun openInstaller(file: File): Boolean
}

interface UpdateController {
  val state: StateFlow<UpdateUiState>
  fun check(manual: Boolean)
  fun setChannel(channel: UpdateChannel)
  fun download()
  fun cancelDownload()
  fun retry()
  fun dismissNotice()
  fun requestInstall()
  fun onResumed(installer: UpdateInstaller)
  suspend fun deliverInstall(request: Long, installer: UpdateInstaller)
}
