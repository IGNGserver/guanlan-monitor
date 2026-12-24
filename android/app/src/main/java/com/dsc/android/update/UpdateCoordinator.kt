package com.dsc.android.update

import android.app.Application
import android.content.Context
import com.dsc.android.BuildConfig
import com.dsc.android.DeviceUpdateSource
import com.dsc.android.SharedPreferencesUiPreferencesStore
import com.dsc.android.UpdateInfoDto
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Activity-scoped. Nothing here belongs to the Hub connection or its resettable projections. */
class UpdateCoordinator internal constructor(
  application: Application,
  private val scope: CoroutineScope,
  private val source: DeviceUpdateSource,
  private val transfer: ApkTransfer
) : UpdateController {
  constructor(application: Application, scope: CoroutineScope, source: DeviceUpdateSource) :
    this(application, scope, source, ApkDownloadManager(application.cacheDir, source))

  private val prefs = application.getSharedPreferences("device_updates", Context.MODE_PRIVATE)
  private val legacyDismissal by lazy { SharedPreferencesUiPreferencesStore(application).read().dismissedUpdateVersion }
  private val mutable = MutableStateFlow(
    UpdateUiState(
      channel = UpdateChannel.from(source.channel),
      dismissedId = prefs.getString("dismissedAssetId", null),
      confirmedVersion = prefs.getString("installerVersion", null)?.takeIf {
        it == BuildConfig.RELEASE_VERSION && prefs.getLong("installerCode", 0) == BuildConfig.VERSION_CODE.toLong()
      }
    )
  )
  override val state = mutable.asStateFlow()
  private var sequence = 0L
  private var downloadJob: Job? = null
  private var verified: File? = null

  init {
    if (state.value.confirmedVersion != null) prefs.edit().remove("installerVersion").remove("installerCode").apply()
    scope.launch { transfer.prune() }
  }

  override fun setChannel(channel: UpdateChannel) {
    if (state.value.busy || state.value.channel == channel) return
    // Both subscriptions read the same index. Let an in-flight HTTP request fill the
    // cache, invalidate only its decision, then reselect under the repository mutex.
    ++sequence
    verified = null
    source.channel = channel.key
    mutable.value = UpdateUiState(
      channel = UpdateChannel.from(source.channel), dismissedId = state.value.dismissedId,
      confirmedVersion = state.value.confirmedVersion
    )
    check(manual = true)
  }

  override fun check(manual: Boolean) {
    val previous = state.value
    if (previous.checking || previous.busy) return
    val id = ++sequence
    mutable.value = previous.copy(checking = true)
    scope.launch {
      try {
        val result = source.inspect(manual)
        if (sequence != id) return@launch
        val info = result.info
        val notice = info.noticeId()
        val same = notice != null && notice == previous.noticeId
        val existing = if (info.available) {
          if (same && verified != null) verified else transfer.cached(info)
        } else null
        currentCoroutineContext().ensureActive()
        if (sequence != id) return@launch
        verified = existing
        if (state.value.dismissedId == null && notice != null && info.latestVersion == legacyDismissal) {
          rememberDismissal(notice)
        }
        val phase = when {
          existing != null && same && previous.transfer == TransferState.InstallerOpened -> TransferState.InstallerOpened
          existing != null -> TransferState.ReadyToInstall
          same && !manual && previous.transfer in listOf(TransferState.Cancelled, TransferState.Failed) -> previous.transfer
          else -> TransferState.Idle
        }
        mutable.update {
          it.copy(
            result = result, checking = false, transfer = phase,
            bytes = if (existing == null) 0 else info.assetSize ?: 0,
            problem = if (same && !manual && phase == previous.transfer) previous.problem else null
          )
        }
      } catch (cancelled: CancellationException) {
        if (id == sequence) mutable.update { it.copy(checking = false) }
        throw cancelled
      } catch (_: Exception) {
        if (sequence != id) return@launch
        val failed = previous.result?.copy(fromCache = true, warning = "检查失败，显示上次检查结果")
          ?: UpdateCheck(UpdateInfoDto(message = "暂时无法检查更新，请稍后重试"), CheckState.Failed)
        mutable.update { it.copy(checking = false, result = failed) }
      }
    }
  }

  override fun dismissNotice() {
    if (!state.value.busy) state.value.noticeId?.let(::rememberDismissal)
  }

  private fun rememberDismissal(id: String) {
    prefs.edit().putString("dismissedAssetId", id).apply()
    mutable.update { it.copy(dismissedId = id) }
  }

  override fun download() {
    val before = state.value
    val info = before.info?.takeIf { it.available } ?: return
    if (before.checking || before.busy) return
    if (verified != null) return requestInstall()
    val id = ++sequence
    mutable.value = before.copy(
      transfer = TransferState.Downloading, taskId = id, problem = null, bytes = 0, attempt = 1
    )
    downloadJob = scope.launch {
      try {
        val file = transfer.download(id, info) { progress ->
          // Progress arrives from IO. Both generation and phase are checked inside the CAS.
          mutable.update {
            if (it.taskId != id || it.transfer != TransferState.Downloading) it
            else it.copy(
              bytes = progress.bytes, attempt = progress.attempt,
              transfer = if (progress.verifying) TransferState.Verifying else TransferState.Downloading
            )
          }
        }
        currentCoroutineContext().ensureActive()
        if (id != sequence) return@launch
        verified = file
        val request = ++sequence
        mutable.update {
          it.copy(transfer = TransferState.ReadyToInstall, bytes = info.assetSize ?: 0, installRequest = request)
        }
      } catch (cancelled: CancellationException) {
        if (id == sequence) mutable.update { it.copy(transfer = TransferState.Cancelled, bytes = 0, problem = null) }
        throw cancelled
      } catch (error: Exception) {
        if (sequence != id) return@launch
        mutable.update {
          it.copy(transfer = TransferState.Failed, bytes = 0, problem = (error as? UpdateFailure)?.problem ?: UpdateProblem.File)
        }
      }
    }
  }

  override fun cancelDownload() {
    if (!state.value.downloading || state.value.installRequest != null) return
    val id = ++sequence
    mutable.update { it.copy(taskId = id, transfer = TransferState.Cancelled, bytes = 0, problem = null) }
    downloadJob?.cancel()
    downloadJob = null
  }

  override fun retry() {
    when {
      state.value.problem?.recheck == true -> check(manual = true)
      verified != null -> requestInstall()
      state.value.info?.available == true -> download()
      else -> check(manual = true)
    }
  }

  override fun requestInstall() {
    if (verified == null || state.value.busy || state.value.checking) return
    val id = ++sequence
    mutable.update { it.copy(transfer = TransferState.ReadyToInstall, installRequest = id, problem = null) }
  }

  override fun onResumed(installer: UpdateInstaller) {
    if (!installer.isResumed() || state.value.transfer != TransferState.AwaitingPermission) return
    val granted = installer.hasPermission()
    // Exactly one return from Settings can continue this request. Denial needs another tap.
    val request = if (granted) ++sequence else null
    mutable.update {
      it.copy(
        transfer = TransferState.ReadyToInstall, installRequest = request,
        problem = if (granted) null else UpdateProblem.Permission
      )
    }
  }

  override suspend fun deliverInstall(request: Long, installer: UpdateInstaller) {
    val file = verified ?: return
    val info = state.value.info ?: return
    if (state.value.installRequest != request || !installer.isResumed()) return
    if (!installer.hasPermission()) {
      val opened = installer.openSettings()
      mutable.update {
        it.copy(
          transfer = if (opened) TransferState.AwaitingPermission else TransferState.ReadyToInstall,
          installRequest = null, problem = if (opened) UpdateProblem.Permission else UpdateProblem.SettingsUnavailable
        )
      }
      return
    }
    mutable.update { it.copy(transfer = TransferState.Verifying) }
    try {
      transfer.revalidate(file, info)
      currentCoroutineContext().ensureActive()
    } catch (cancelled: CancellationException) {
      // A paused Activity leaves the intent pending for the next RESUMED collector.
      throw cancelled
    } catch (error: Exception) {
      if (state.value.installRequest != request) return
      verified = null
      mutable.update {
        it.copy(
          transfer = TransferState.Failed, bytes = 0, installRequest = null,
          problem = (error as? UpdateFailure)?.problem ?: UpdateProblem.File
        )
      }
      return
    }
    if (!installer.isResumed() || state.value.installRequest != request) return
    val opened = installer.hasPermission() && installer.openInstaller(file)
    if (opened) prefs.edit().putString("installerVersion", info.latestVersion)
      .putLong("installerCode", info.versionCode ?: 0).apply()
    mutable.update {
      it.copy(
        transfer = if (opened) TransferState.InstallerOpened else TransferState.ReadyToInstall,
        installRequest = null, problem = if (opened) null else UpdateProblem.Installer
      )
    }
  }
}
