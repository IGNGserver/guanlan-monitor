package com.dsc.android.update

import com.dsc.android.UpdateInfoDto

enum class CheckState { Idle, Checking, Available, UpToDate, Promoted, NoCompatiblePackage, Failed }

data class UpdateCheck(
  val info: UpdateInfoDto,
  val status: CheckState = if (info.available) CheckState.Available else CheckState.UpToDate,
  val notes: ReleaseNotes? = null,
  val skippedRelease: ReleaseNotes? = null,
  val fromCache: Boolean = false,
  val checkedAt: Long? = null,
  val retryAt: Long? = null,
  val warning: String? = null
)

private val releaseOrder = compareByDescending<AndroidRelease> { it.version }
  .thenBy { it.channel != UpdateChannel.Stable }
  .thenByDescending { it.notes.publishedAt }
  .thenBy { it.notes.tag }
  .thenBy { it.notes.title }
  .thenBy { it.notes.body }

private val assetOrder = compareByDescending<ApkAsset> { it.canonical }
  .thenByDescending { it.code }
  .thenBy { it.name }
  .thenBy { it.sha256 }
  .thenBy { it.size }
  .thenBy { it.url }

internal fun selectAndroidUpdate(
  releases: List<AndroidRelease>,
  installed: InstalledBuild,
  subscription: UpdateChannel
): UpdateCheck {
  val base = UpdateInfoDto(currentVersion = installed.version, currentChannel = installed.channel.key)
  val current = UpdateVersion.parse(installed.version)
  if (current == null || installed.code !in 1..2_100_000_000L) {
    return UpdateCheck(base.copy(message = "无法确认当前版本，已停止检查更新"), CheckState.Failed)
  }
  val allowed = releases.filter {
    subscription == UpdateChannel.Prerelease || it.channel == UpdateChannel.Stable
  }.sortedWith(releaseOrder)
  val higher = allowed.takeWhile { it.version > current }
  val top = higher.firstOrNull()
  val selected = higher.mapNotNull { release ->
    release.assets.filter { it.code > installed.code }.minWithOrNull(assetOrder)?.let { release to it }
  }.minWithOrNull(
    compareByDescending<Pair<AndroidRelease, ApkAsset>> { it.first.version }
      .thenBy { it.first.channel != UpdateChannel.Stable }
      .thenBy { !it.second.canonical }
      .thenComparator { a, b -> releaseOrder.compare(a.first, b.first) }
      .thenComparator { a, b -> assetOrder.compare(a.second, b.second) }
  )
  if (selected != null) {
    val (release, asset) = selected
    val notes = release.notes
    val skipped = top?.takeIf { it.version > release.version }?.notes
    return UpdateCheck(
      info = base.copy(
        available = true, latestVersion = release.version.name, latestChannel = release.channel.key,
        releaseTag = notes.tag, releaseUrl = notes.url, notesUrl = notes.url, publishedAt = notes.publishedAt?.toString(),
        assetName = asset.name, assetUrl = asset.url, assetSize = asset.size, sha256 = asset.sha256,
        versionCode = asset.code, message = skipped?.let { "${it.tag} 暂无可安装的 Android 包，已选择下一可用版本" }
      ),
      notes = notes,
      skippedRelease = skipped
    )
  }
  if (top != null) {
    return UpdateCheck(
      base.copy(message = "${top.notes.tag} 尚无兼容且版本码更高的 Android 安装包"),
      CheckState.NoCompatiblePackage, top.notes
    )
  }
  // A release flag changing from test to stable does not create a new Android build.
  val promoted = allowed.firstOrNull {
    installed.channel == UpdateChannel.Prerelease && it.channel == UpdateChannel.Stable && it.version.compareTo(current) == 0
  }
  return if (promoted != null) {
    UpdateCheck(
      base.copy(message = "当前版本已转为稳定发布，下次将按所选通道更新，无需重新安装"),
      CheckState.Promoted, promoted.notes
    )
  } else {
    UpdateCheck(base.copy(message = "当前通道没有更高版本"))
  }
}
