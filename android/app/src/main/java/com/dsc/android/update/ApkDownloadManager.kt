package com.dsc.android.update

import com.dsc.android.DeviceUpdateSource
import com.dsc.android.UpdateInfoDto
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketException
import java.net.UnknownHostException
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call

internal data class DownloadProgress(val bytes: Long, val attempt: Int, val verifying: Boolean = false)

internal interface ApkTransfer {
  suspend fun prune() = Unit
  suspend fun cached(info: UpdateInfoDto): File?
  suspend fun download(id: Long, info: UpdateInfoDto, progress: (DownloadProgress) -> Unit): File
  suspend fun revalidate(file: File, info: UpdateInfoDto)
}

internal class ApkDownloadManager(
  root: File,
  private val source: DeviceUpdateSource,
  private val freeSpace: (File) -> Long = { it.usableSpace },
  private val now: () -> Long = System::currentTimeMillis
) : ApkTransfer {
  private val staging = root.resolve("updates")
  private val verified = staging.resolve("verified")

  override suspend fun prune() {
    withContext(Dispatchers.IO) {
      val cutoff = now() - 7 * 24 * 3600_000L
      val owned = Regex("(?:[a-f0-9]{64}-)?[0-9]+-[a-f0-9-]{36}\\.(part|apk)")
      for (dir in listOf(staging, verified)) {
        dir.listFiles()?.filter { it.isFile && it.name.matches(owned) && it.lastModified() < cutoff }
          ?.forEach { it.delete() }
      }
    }
  }

  override suspend fun cached(info: UpdateInfoDto): File? = withContext(Dispatchers.IO) {
    requireCandidate(info, UpdateChannel.from(source.channel))
    val apk = verified.listFiles()?.firstOrNull {
      it.isFile && it.extension == "apk" && it.name.startsWith("${info.sha256}-")
    } ?: return@withContext null
    try {
      revalidate(apk, info)
      apk
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      null
    }
  }

  override suspend fun download(id: Long, info: UpdateInfoDto, progress: (DownloadProgress) -> Unit): File {
    requireCandidate(info, UpdateChannel.from(source.channel))
    val token = "$id-${UUID.randomUUID()}"
    val partial = staging.resolve("$token.part")
    val archive = staging.resolve("$token.apk")
    val apk = verified.resolve("${info.sha256}-$token.apk")
    var delivered = false
    try {
      withContext(Dispatchers.IO) {
        if (!verified.mkdirs() && !verified.isDirectory) throw UpdateFailure(UpdateProblem.File)
        val expected = requireNotNull(info.assetSize)
        for (attempt in 1..3) {
          currentCoroutineContext().ensureActive()
          if (freeSpace(staging) < expected + 8 * 1024 * 1024L) throw UpdateFailure(UpdateProblem.Space)
          try {
            progress(DownloadProgress(0, attempt))
            copyBody(info, partial, expected, attempt, progress)
            break
          } catch (e: IOException) {
            partial.delete()
            currentCoroutineContext().ensureActive()
            val transient = e is SocketException || e is InterruptedIOException || e is UnknownHostException
            if (!transient || attempt == 3) throw UpdateFailure(
              when (e) {
                is InterruptedIOException -> UpdateProblem.Timeout
                else -> UpdateProblem.Network
              }
            )
            delay((500L shl (attempt - 1)) + Random.nextLong(200))
          }
        }
        currentCoroutineContext().ensureActive()
        requireCandidate(info, UpdateChannel.from(source.channel))
        // Some package parsers require the .apk suffix. Keep this file outside FileProvider.
        if (!partial.renameTo(archive)) throw UpdateFailure(UpdateProblem.File)
        validatePackage(archive, info)
        currentCoroutineContext().ensureActive()
        if (!archive.renameTo(apk)) throw UpdateFailure(UpdateProblem.File)
      }
      delivered = true
      return apk
    } finally {
      // If cancellation wins the dispatcher handoff after rename, no unowned APK remains.
      if (!delivered) withContext(NonCancellable + Dispatchers.IO) {
        partial.delete()
        archive.delete()
        apk.delete()
      }
    }
  }

  private suspend fun copyBody(
    info: UpdateInfoDto, partial: File, expected: Long, attempt: Int, progress: (DownloadProgress) -> Unit
  ) {
    val context = currentCoroutineContext()
    suspendCancellableCoroutine<Unit> { continuation ->
      val active = AtomicReference<Call?>()
      continuation.invokeOnCancellation { active.get()?.cancel() }
      continuation.resumeWith(runCatching {
        source.openDownload(requireNotNull(info.assetUrl)) { call ->
          active.set(call)
          if (!continuation.isActive) call.cancel()
        }.use { response ->
          if (response.code != 200) throw UpdateFailure(UpdateProblem.Network)
          val encoding = response.header("Content-Encoding")
          if (encoding != null && !encoding.equals("identity", ignoreCase = true)) throw UpdateFailure(UpdateProblem.Manifest)
          val body = response.body ?: throw UpdateFailure(UpdateProblem.Network)
          val length = body.contentLength()
          if (length >= 0 && length != expected) throw UpdateFailure(UpdateProblem.Manifest)
          val digest = MessageDigest.getInstance("SHA-256")
          var copied = 0L
          var lastProgressAt: Long? = null
          val buffer = ByteArray(128 * 1024)
          body.byteStream().use { input ->
            val stream = try { partial.outputStream() } catch (_: IOException) { throw UpdateFailure(UpdateProblem.File) }
            stream.use { output ->
              while (true) {
                context.ensureActive()
                val read = input.read(buffer)
                if (read == -1) break
                if (read > expected - copied) throw UpdateFailure(UpdateProblem.Manifest)
                try { output.write(buffer, 0, read) } catch (_: IOException) { throw UpdateFailure(UpdateProblem.File) }
                digest.update(buffer, 0, read)
                copied += read
                // Publish the first chunk immediately, then at most ten times per
                // second regardless of link speed. Verification always emits the final size.
                val time = now()
                val previous = lastProgressAt
                if (copied < expected && (previous == null || time < previous || time - previous >= 100)) {
                  progress(DownloadProgress(copied, attempt))
                  lastProgressAt = time
                }
              }
            }
          }
          if (copied != expected || partial.length() != expected) throw UpdateFailure(UpdateProblem.Manifest)
          progress(DownloadProgress(copied, attempt, verifying = true))
          checkDigest(digest, info)
        }
      })
    }
  }

  override suspend fun revalidate(file: File, info: UpdateInfoDto) = withContext(Dispatchers.IO) {
    requireCandidate(info, UpdateChannel.from(source.channel))
    if (file.canonicalFile.parentFile != verified.canonicalFile || !file.isFile) {
      throw UpdateFailure(UpdateProblem.Manifest)
    }
    try {
      if (file.length() != info.assetSize) throw UpdateFailure(UpdateProblem.Manifest)
      val digest = MessageDigest.getInstance("SHA-256")
      file.inputStream().use { input ->
        val buffer = ByteArray(128 * 1024)
        while (true) {
          currentCoroutineContext().ensureActive()
          val read = input.read(buffer)
          if (read == -1) break
          digest.update(buffer, 0, read)
        }
      }
      checkDigest(digest, info)
      validatePackage(file, info)
    } catch (invalid: UpdateFailure) {
      file.delete()
      throw invalid
    }
  }

  private fun checkDigest(digest: MessageDigest, info: UpdateInfoDto) {
    val actual = digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
    if (!actual.equals(info.sha256, ignoreCase = true)) throw UpdateFailure(UpdateProblem.Integrity)
  }

  private fun validatePackage(file: File, info: UpdateInfoDto) {
    try {
      source.validatePackage(file, info)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      throw UpdateFailure(UpdateProblem.Identity)
    }
  }
}
