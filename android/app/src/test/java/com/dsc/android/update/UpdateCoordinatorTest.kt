package com.dsc.android.update

import android.app.Application
import android.content.Context
import com.dsc.android.DeviceUpdateSource
import com.dsc.android.SharedPreferencesUiPreferencesStore
import com.dsc.android.UiPreferences
import com.dsc.android.UpdateInfoDto
import java.io.File
import kotlin.coroutines.Continuation
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class UpdateCoordinatorTest {
  private val application: Application get() = RuntimeEnvironment.getApplication()
  private val source = Source()
  private val transfer = Transfer()
  private val installer = Installer()

  @Before fun clearPreferences() {
    application.getSharedPreferences("device_updates", Context.MODE_PRIVATE).edit().clear().commit()
    SharedPreferencesUiPreferencesStore(application).write(UiPreferences())
  }

  private class Source : DeviceUpdateSource {
    override var channel = "preview"
    override val downloadClient = OkHttpClient()
    var answer: suspend () -> UpdateInfoDto = { fixtureUpdate() }
    override suspend fun check(manual: Boolean) = answer()
    override fun validatePackage(file: File, update: UpdateInfoDto) = Unit
  }

  private class Transfer : ApkTransfer {
    val file = File("synthetic.apk")
    val callbacks = mutableListOf<(DownloadProgress) -> Unit>()
    var resumeLater: Continuation<File>? = null
    var hang = false
    var tampered = false
    var checks = 0
    var cachedFile: File? = null

    override suspend fun cached(info: UpdateInfoDto) = cachedFile
    override suspend fun download(id: Long, info: UpdateInfoDto, progress: (DownloadProgress) -> Unit): File {
      callbacks.add(progress)
      if (hang) return suspendCoroutine { resumeLater = it }
      progress(DownloadProgress(2, 1))
      return file
    }
    override suspend fun revalidate(file: File, info: UpdateInfoDto) {
      checks++
      if (tampered) throw UpdateFailure(UpdateProblem.Integrity)
    }
  }

  private class Installer : UpdateInstaller {
    var resumed = true
    var granted = false
    var settingsAvailable = true
    var installerAvailable = true
    var settingsCalls = 0
    var installerCalls = 0
    override fun isResumed() = resumed
    override fun hasPermission() = granted
    override fun openSettings(): Boolean { settingsCalls++; return settingsAvailable }
    override fun openInstaller(file: File): Boolean { installerCalls++; return installerAvailable }
  }

  @Test fun obsoleteCheckCannotOverwriteLatestChannel() = runTest {
    val updates = UpdateCoordinator(application, this, source, transfer)
    lateinit var late: Continuation<UpdateInfoDto>
    source.answer = { suspendCoroutine { late = it } }
    updates.check(true)
    runCurrent()
    source.answer = { fixtureUpdate() }
    updates.setChannel(UpdateChannel.Stable)
    runCurrent()
    late.resume(fixtureUpdate().copy(latestChannel = "preview"))
    runCurrent()
    assertEquals(UpdateChannel.Stable, updates.state.value.channel)
    assertEquals("stable", updates.state.value.info?.latestChannel)
    assertFalse(updates.state.value.checking)
  }

  @Test fun cancelRetryAndStaleCallbacksCannotCollide() = runTest {
    val updates = UpdateCoordinator(application, this, source, transfer)
    updates.check(false)
    runCurrent()
    transfer.hang = true
    updates.download()
    updates.download()
    runCurrent()
    assertEquals(1, transfer.callbacks.size)
    val stale = transfer.callbacks.single()
    stale(DownloadProgress(1, 1))
    assertTrue(updates.state.value.progress in 0.32f..0.34f)
    updates.setChannel(UpdateChannel.Stable)
    assertEquals(UpdateChannel.Prerelease, updates.state.value.channel)
    updates.cancelDownload()
    assertEquals(TransferState.Cancelled, updates.state.value.transfer)
    transfer.hang = false
    updates.retry()
    runCurrent()
    val ready = updates.state.value
    assertEquals(TransferState.ReadyToInstall, ready.transfer)
    assertNotNull(ready.installRequest)
    stale(DownloadProgress(0, 1, verifying = true))
    requireNotNull(transfer.resumeLater).resume(transfer.file)
    runCurrent()
    assertEquals(ready, updates.state.value)
  }

  @Test fun permissionReturnContinuesOnceAndReopeningReusesVerifiedFile() = runTest {
    val updates = UpdateCoordinator(application, this, source, transfer)
    updates.check(false)
    runCurrent()
    updates.download()
    runCurrent()
    val first = requireNotNull(updates.state.value.installRequest)
    installer.resumed = false
    updates.deliverInstall(first, installer)
    assertEquals(0, installer.settingsCalls)
    installer.resumed = true
    updates.deliverInstall(first, installer)
    assertEquals(TransferState.AwaitingPermission, updates.state.value.transfer)
    updates.onResumed(installer)
    assertNull(updates.state.value.installRequest)
    assertEquals(UpdateProblem.Permission, updates.state.value.problem)
    updates.requestInstall()
    updates.deliverInstall(requireNotNull(updates.state.value.installRequest), installer)
    assertEquals(2, installer.settingsCalls)
    installer.granted = true
    updates.onResumed(installer)
    val granted = requireNotNull(updates.state.value.installRequest)
    updates.onResumed(installer)
    updates.deliverInstall(granted, installer)
    updates.deliverInstall(granted, installer)
    updates.onResumed(installer)
    assertEquals(1, installer.installerCalls)
    assertEquals(TransferState.InstallerOpened, updates.state.value.transfer)
    assertNull(updates.state.value.installRequest)
    updates.retry()
    updates.deliverInstall(requireNotNull(updates.state.value.installRequest), installer)
    assertEquals(2, installer.installerCalls)
    assertEquals(2, transfer.checks)
    assertEquals(1, transfer.callbacks.size)
  }

  @Test fun processRecoveryRequiresTapAndFailedInstallerPreservesPackage() = runTest {
    transfer.cachedFile = transfer.file
    val updates = UpdateCoordinator(application, this, source, transfer)
    updates.check(false)
    runCurrent()
    assertEquals(TransferState.ReadyToInstall, updates.state.value.transfer)
    assertNull(updates.state.value.installRequest)
    installer.settingsAvailable = false
    updates.requestInstall()
    updates.deliverInstall(requireNotNull(updates.state.value.installRequest), installer)
    assertEquals(UpdateProblem.SettingsUnavailable, updates.state.value.problem)
    installer.granted = true
    installer.installerAvailable = false
    updates.retry()
    updates.deliverInstall(requireNotNull(updates.state.value.installRequest), installer)
    assertEquals(UpdateProblem.Installer, updates.state.value.problem)
    assertEquals(TransferState.ReadyToInstall, updates.state.value.transfer)
    assertTrue(transfer.callbacks.isEmpty())
  }

  @Test fun modifiedFileIsRejectedBeforeOpeningInstaller() = runTest {
    val updates = UpdateCoordinator(application, this, source, transfer)
    updates.check(false)
    runCurrent()
    updates.download()
    runCurrent()
    installer.granted = true
    transfer.tampered = true
    updates.deliverInstall(requireNotNull(updates.state.value.installRequest), installer)
    assertEquals(0, installer.installerCalls)
    assertNull(updates.state.value.installRequest)
    assertEquals(UpdateProblem.Integrity, updates.state.value.problem)
  }

  @Test fun oldDismissalBindsOnceToAssetAndDoesNotHideReplacement() = runTest {
    val info = fixtureUpdate()
    SharedPreferencesUiPreferencesStore(application).write(UiPreferences(dismissedUpdateVersion = info.latestVersion))
    val updates = UpdateCoordinator(application, this, source, transfer)
    updates.check(false)
    runCurrent()
    assertFalse(updates.state.value.showNotice)
    source.answer = { info.copy(latestChannel = "preview") }
    updates.check(true)
    runCurrent()
    assertTrue(updates.state.value.showNotice)
    updates.dismissNotice()
    assertFalse(updates.state.value.showNotice)
    source.answer = { fixtureUpdate(byteArrayOf(4, 5, 6)).copy(latestChannel = "preview") }
    updates.check(true)
    runCurrent()
    assertTrue(updates.state.value.showNotice)
  }
}
