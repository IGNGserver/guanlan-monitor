package com.dsc.android.update

import java.io.File
import java.time.Instant
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class UpdateSelectorTest {
  private val installed = InstalledBuild("3.0.192", 3_000_192L, UpdateChannel.Prerelease)

  private fun asset(
    version: String,
    name: String = canonicalApkName(version),
    size: Long = 42,
    code: Long? = null
  ) = buildJsonObject {
    put("name", name)
    put("state", "uploaded")
    put("size", size)
    put("digest", "sha256:${"A".repeat(64)}")
    put("browser_download_url", "https://github.com/$UPDATE_REPOSITORY/releases/download/v$version/$name")
    if (code != null) put("versionCode", code)
  }

  private fun release(
    version: String,
    preview: Boolean = false,
    apk: Boolean = true,
    assets: List<JsonElement> = if (apk) listOf(asset(version)) else emptyList(),
    body: String = ""
  ) = buildJsonObject {
    put("tag_name", "v$version")
    put("draft", false)
    put("prerelease", preview)
    put("published_at", "2026-12-22T00:00:00Z")
    put("html_url", "https://invalid.example/release")
    put("body", body)
    put("assets", JsonArray(assets))
  }

  private fun feed(vararg releases: JsonElement) = parseUpdateFeed(buildJsonObject {
    put("schemaVersion", 1)
    put("repository", UPDATE_REPOSITORY)
    put("generatedAt", "2026-12-23T00:00:00Z")
    put("releases", JsonArray(releases.toList()))
  }.toString())

  @Test fun sharedMobileContractInEitherFeedOrder() {
    val fixture = generateSequence(File("").absoluteFile) { it.parentFile }
      .map { it.resolve("tests/mobile-contracts/updates.json") }.first { it.isFile }
    val cases = Json.parseToJsonElement(fixture.readText()).jsonArray
    assertTrue(cases.isNotEmpty())
    for (row in cases.map { it.jsonObject }) {
      val build = InstalledBuild(
        row.getValue("installed").jsonPrimitive.content, row.getValue("installedCode").jsonPrimitive.long,
        UpdateChannel.from(row.getValue("channel").jsonPrimitive.content)
      )
      val sub = UpdateChannel.from(row.getValue("subscription").jsonPrimitive.content)
      val releases = row.getValue("releases").jsonArray.map { input ->
        val item = input.jsonObject
        release(
          item.getValue("version").jsonPrimitive.content,
          item.getValue("prerelease").jsonPrimitive.boolean,
          item.getValue("apk").jsonPrimitive.boolean
        )
      }
      val expected = row.getValue("expected").jsonPrimitive.contentOrNull
      listOf(releases, releases.reversed()).forEach { order ->
        val result = selectAndroidUpdate(feed(*order.toTypedArray()), build, sub)
        assertEquals(row.toString(), expected, result.info.latestVersion)
        assertEquals(expected != null, result.info.available)
        assertEquals(build.channel.key, result.info.currentChannel)
      }
    }
  }

  @Test fun promotionAndNoCompatiblePackageAreInformativeButCannotInstall() {
    val promoted = selectAndroidUpdate(feed(release("3.0.192")), installed, UpdateChannel.Stable)
    assertEquals(CheckState.Promoted, promoted.status)
    assertNull(promoted.info.assetUrl)
    val incomplete = release("3.0.195", apk = false, body = "发布公告")
    val unavailable = selectAndroidUpdate(feed(incomplete), installed, UpdateChannel.Stable)
    assertEquals(CheckState.NoCompatiblePackage, unavailable.status)
    assertFalse(unavailable.info.available)
    assertEquals("发布公告", unavailable.notes?.body)
    val fallback = selectAndroidUpdate(feed(incomplete, release("3.0.193")), installed, UpdateChannel.Stable)
    assertEquals("3.0.193", fallback.info.latestVersion)
    assertEquals("发布公告", fallback.skippedRelease?.body)
    assertEquals(CheckState.Failed, selectAndroidUpdate(feed(incomplete), installed.copy(version = "dev"), UpdateChannel.Stable).status)
  }

  @Test fun metadataNeedsExplicitStrictlyHigherCodeAndCannotSmugglePreviewIntoStable() {
    val rc = "3.0.194-rc.1"
    val valid = feed(release(rc, assets = listOf(asset(rc, code = 3_000_193))))
    assertFalse(selectAndroidUpdate(valid, installed, UpdateChannel.Stable).info.available)
    val preview = selectAndroidUpdate(valid, installed, UpdateChannel.Prerelease)
    assertEquals("preview", preview.info.latestChannel)
    assertEquals(3_000_193L, preview.info.versionCode)
    for (code in listOf(null, 0L, installed.code, 2_100_000_001L)) {
      val invalid = feed(release(rc, assets = listOf(asset(rc, code = code))))
      assertFalse(selectAndroidUpdate(invalid, installed, UpdateChannel.Prerelease).info.available)
    }
  }

  @Test fun invalidItemsAreIsolatedAndCanonicalStableAssetWinsTies() {
    val v = "3.0.193"
    val old = asset(v, "DeviceStateConsole-Android-v$v.apk")
    val canonical = asset(v)
    val bad = listOf(
      JsonNull, JsonObject(emptyMap()), asset(v, size = 0), asset(v, size = MAX_APK_BYTES + 1),
      JsonObject(canonical + ("size" to JsonPrimitive("42"))),
      JsonObject(canonical + ("versionCode" to JsonPrimitive(3.5))),
      JsonObject(canonical + ("digest" to JsonPrimitive("sha256:incomplete"))),
      JsonObject(canonical + ("state" to JsonPrimitive("new"))),
      JsonObject(canonical + ("browser_download_url" to JsonPrimitive("https://github.com/$UPDATE_REPOSITORY/releases/download/v$v/wrong.apk")))
    )
    val invalid = feed(JsonNull, release(v, assets = bad), JsonObject(release("3.0.200") + ("draft" to JsonPrimitive(true))))
    assertFalse(selectAndroidUpdate(invalid, installed, UpdateChannel.Stable).info.available)
    val inputs = listOf(release(v, true), release(v, assets = listOf(old)), release(v, assets = bad + canonical))
    listOf(inputs, inputs.reversed()).forEach {
      val result = selectAndroidUpdate(feed(*it.toTypedArray()), installed, UpdateChannel.Prerelease)
      assertEquals("stable", result.info.latestChannel)
      assertEquals(canonicalApkName(v), result.info.assetName)
      assertEquals("a".repeat(64), result.info.sha256)
    }
  }

  @Test fun longNotesAreBoundedAndOnlyLinkToTheRepository() {
    val result = selectAndroidUpdate(
      feed(release("3.0.193", body = "章".repeat(16_001))), installed, UpdateChannel.Stable
    )
    assertEquals(16_000, result.notes?.body?.length)
    assertTrue(requireNotNull(result.notes).truncated)
    assertEquals(Instant.parse("2026-12-22T00:00:00Z"), result.notes?.publishedAt)
    assertEquals("https://github.com/$UPDATE_REPOSITORY/releases/tag/v3.0.193", result.info.notesUrl)
    assertEquals(result.info.notesUrl, result.info.releaseUrl)
    assertThrows(IllegalArgumentException::class.java) {
      ReleaseNotes("invalid", "", null, "../../another-repository", false)
    }
  }

  @Test fun invalidRootCannotReplaceTheCachedIndex() {
    listOf(
      """{"schemaVersion":"1","repository":"$UPDATE_REPOSITORY","generatedAt":"2026-01-01T00:00:00Z","releases":[]}""",
      """{"schemaVersion":1,"repository":"other/project","generatedAt":"2026-01-01T00:00:00Z","releases":[]}""",
      """{"schemaVersion":1,"repository":"$UPDATE_REPOSITORY","generatedAt":"bad","releases":[]}""",
      """{"schemaVersion":1,"repository":"$UPDATE_REPOSITORY","generatedAt":"2026-01-01T00:00:00Z","releases":{}}"""
    ).forEach { payload -> assertThrows(Exception::class.java) { parseUpdateFeed(payload) } }
  }
}
