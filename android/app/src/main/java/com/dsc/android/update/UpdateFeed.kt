package com.dsc.android.update

import java.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal const val UPDATE_REPOSITORY = "IGNGserver/guanlan-monitor"
internal const val FEED_URL = "https://raw.githubusercontent.com/$UPDATE_REPOSITORY/updates/updates.json"
internal const val MAX_FEED_BYTES = 4 * 1024 * 1024
internal const val MAX_APK_BYTES = 256L * 1024 * 1024
internal val SHA256_HEX = Regex("[0-9a-fA-F]{64}")

data class ReleaseNotes(
  val title: String,
  val body: String,
  val publishedAt: Instant?,
  val tag: String,
  val truncated: Boolean
) {
  init { require(UpdateVersion.parse(tag) != null) }
  // Only open the known repository page, never markup, html_url or asset links in the body.
  val url: String get() = "https://github.com/$UPDATE_REPOSITORY/releases/tag/${tag.replace("+", "%2B")}"
}

internal data class ApkAsset(
  val name: String,
  val url: String,
  val size: Long,
  val sha256: String,
  val code: Long,
  val canonical: Boolean
)

internal data class AndroidRelease(
  val version: UpdateVersion,
  val channel: UpdateChannel,
  val notes: ReleaseNotes,
  val assets: List<ApkAsset>
)

internal fun parseUpdateFeed(text: String): List<AndroidRelease> {
  require(text.length <= MAX_FEED_BYTES && text.toByteArray().size <= MAX_FEED_BYTES)
  val root = Json.parseToJsonElement(text) as? JsonObject ?: error("更新清单格式不正确")
  require(root.integer("schemaVersion") == 1L && root.text("repository") == UPDATE_REPOSITORY)
  Instant.parse(requireNotNull(root.text("generatedAt")))
  val releases = root["releases"] as? JsonArray ?: error("缺少发布列表")
  return releases.mapNotNull { (it as? JsonObject)?.release() }
}

// Read with strict types at each level. A malformed item cannot discard its valid siblings.
private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonObject.integer(key: String): Long? = (this[key] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
private fun JsonObject.flag(key: String): Boolean? = (this[key] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull

private fun JsonObject.release(): AndroidRelease? {
  if (flag("draft") != false) return null
  val tag = text("tag_name") ?: return null
  val version = UpdateVersion.parse(tag) ?: return null
  val pre = flag("prerelease") ?: return null
  val channel = if (pre || version.prerelease) UpdateChannel.Prerelease else UpdateChannel.Stable
  val published = text("published_at")?.let { runCatching { Instant.parse(it) }.getOrNull() }
  if ("published_at" in this && published == null) return null
  val body = text("body").orEmpty()
  val limited = body.take(16_000).trimEnd { it.isHighSurrogate() }
  val lines = limited.lineSequence().take(241).toList()
  val notes = ReleaseNotes(
    title = text("name")?.trim()?.take(160)?.ifEmpty { tag } ?: tag,
    body = lines.take(240).joinToString("\n").trim(),
    publishedAt = published,
    tag = tag,
    truncated = body.length >= 16_000 || lines.size > 240
  )
  val assets = (this["assets"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.asset(tag, version) }
  return AndroidRelease(version, channel, notes, assets)
}

internal fun canonicalApkName(version: String) = "guanlan-android-v$version.apk"
internal fun validApkName(name: String, version: String) =
  name == canonicalApkName(version) || name == "DeviceStateConsole-Android-v$version.apk"

internal fun trustedAssetUrl(raw: String, tag: String, name: String): Boolean {
  val url = raw.toHttpUrlOrNull() ?: return false
  return url.isHttps && url.host == "github.com" && url.port == 443 &&
    url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null &&
    url.pathSegments == listOf("IGNGserver", "guanlan-monitor", "releases", "download", tag, name)
}

private fun JsonObject.asset(tag: String, version: UpdateVersion): ApkAsset? {
  val name = text("name") ?: return null
  if (!validApkName(name, version.name) || text("state") != "uploaded") return null
  val size = integer("size")?.takeIf { it in 1..MAX_APK_BYTES } ?: return null
  val digest = text("digest")?.takeIf { it.startsWith("sha256:") }?.removePrefix("sha256:") ?: return null
  if (!digest.matches(SHA256_HEX)) return null
  val code = (if ("versionCode" in this) integer("versionCode") else version.inferredCode)
    ?.takeIf { it in 1..2_100_000_000L } ?: return null
  val url = text("browser_download_url") ?: return null
  if (!trustedAssetUrl(url, tag, name)) return null
  return ApkAsset(name, url, size, digest.lowercase(), code, name == canonicalApkName(version.name))
}
