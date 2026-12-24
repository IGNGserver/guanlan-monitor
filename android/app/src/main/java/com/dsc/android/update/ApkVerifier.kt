package com.dsc.android.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import com.dsc.android.BuildConfig
import com.dsc.android.UpdateInfoDto
import com.dsc.android.compareUpdateVersions
import java.io.File

enum class UpdateProblem(val description: String) {
  Network("网络连接中断，下载未完成"),
  Timeout("下载超时，请检查网络后重试"),
  Space("可用存储空间不足，请清理空间后重试"),
  File("无法读写更新缓存，请重新下载"),
  Manifest("更新包与发布信息不一致，已停止下载"),
  Address("更新包跳转地址不可信，已停止下载"),
  Integrity("更新包完整性校验失败，已删除损坏文件"),
  Identity("无法确认更新包的包名、版本或签名，已阻止安装"),
  Permission("请允许安装来自观澜的应用，返回后会继续安装"),
  SettingsUnavailable("无法打开权限页面，请在系统设置中允许安装来自观澜的应用"),
  Installer("无法打开系统安装器，请检查设备设置后重试");

  val recheck get() = this in setOf(Manifest, Address, Integrity, Identity)
}

internal class UpdateFailure(val problem: UpdateProblem) : IllegalStateException(problem.description)

internal fun requireCandidate(info: UpdateInfoDto, subscription: UpdateChannel) {
  val version = info.latestVersion?.let(UpdateVersion::parse)
  val tag = info.releaseTag
  val name = info.assetName
  val expected = info.assetSize
  val code = info.versionCode
  if (!info.available || version == null || version.name != info.latestVersion ||
    compareUpdateVersions(version.name, BuildConfig.RELEASE_VERSION) != 1 ||
    code == null || code <= BuildConfig.VERSION_CODE || code > 2_100_000_000L ||
    tag == null || UpdateVersion.parse(tag)?.name != version.name ||
    info.latestChannel !in listOf("stable", "preview") ||
    (subscription == UpdateChannel.Stable && (info.latestChannel != "stable" || version.prerelease)) ||
    name == null || !validApkName(name, version.name) ||
    expected == null || expected !in 1..MAX_APK_BYTES || info.sha256?.matches(SHA256_HEX) != true
  ) throw UpdateFailure(UpdateProblem.Manifest)
  if (!trustedAssetUrl(info.assetUrl.orEmpty(), tag, name)) throw UpdateFailure(UpdateProblem.Address)
}

internal data class ApkIdentity(
  val name: String,
  val version: String?,
  val code: Long,
  val signers: Set<List<Byte>>
)

private fun PackageInfo.identity() = ApkIdentity(
  packageName, versionName, longVersionCode,
  signingInfo?.apkContentsSigners.orEmpty().map { it.toByteArray().toList() }.toSet()
)

internal fun verifyIdentity(current: ApkIdentity, incoming: ApkIdentity, info: UpdateInfoDto) {
  // No implicit trust in certificate histories or signer subsets.
  if (incoming.name != current.name ||
    incoming.code <= current.code || incoming.code != info.versionCode ||
    incoming.version != info.latestVersion ||
    compareUpdateVersions(incoming.version.orEmpty(), current.version.orEmpty()) != 1 ||
    current.signers.isEmpty() || current.signers.any { it.isEmpty() } || current.signers != incoming.signers
  ) throw UpdateFailure(UpdateProblem.Identity)
}

internal fun verifyArchive(context: Context, file: File, info: UpdateInfoDto) {
  val pm = context.packageManager
  val flags = PackageManager.GET_SIGNING_CERTIFICATES
  val incoming = pm.getPackageArchiveInfo(file.absolutePath, flags) ?: throw UpdateFailure(UpdateProblem.Identity)
  val current = pm.getPackageInfo(context.packageName, flags)
  if (incoming.packageName != context.packageName || current.versionName != BuildConfig.RELEASE_VERSION) {
    throw UpdateFailure(UpdateProblem.Identity)
  }
  verifyIdentity(current.identity(), incoming.identity(), info)
}
