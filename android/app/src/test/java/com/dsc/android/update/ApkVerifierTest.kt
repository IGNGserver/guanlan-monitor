package com.dsc.android.update

import org.junit.Assert.*
import org.junit.Test

class ApkVerifierTest {
  private val info = fixtureUpdate()
  private val current = ApkIdentity("com.dsc.android", "3.0.192", 3_000_192, setOf(listOf<Byte>(1), listOf<Byte>(2)))
  private val valid = current.copy(version = info.latestVersion, code = requireNotNull(info.versionCode))

  @Test fun bothCurrentSignersAndBothVersionChecksAreMandatory() {
    verifyIdentity(current, valid, info)
    for (bad in listOf(
      valid.copy(name = "other.android"), valid.copy(version = null), valid.copy(version = "999.0.2"),
      valid.copy(code = current.code), valid.copy(code = valid.code + 1),
      valid.copy(signers = emptySet()), valid.copy(signers = setOf(listOf<Byte>(1))),
      valid.copy(signers = setOf(listOf<Byte>(2), listOf<Byte>(3)))
    )) {
      val failure = assertThrows(UpdateFailure::class.java) { verifyIdentity(current, bad, info) }
      assertEquals(UpdateProblem.Identity, failure.problem)
    }
    assertThrows(UpdateFailure::class.java) { verifyIdentity(current.copy(signers = emptySet()), valid.copy(signers = emptySet()), info) }
    assertThrows(UpdateFailure::class.java) { verifyIdentity(current.copy(version = valid.version), valid, info) }
    assertThrows(UpdateFailure::class.java) { verifyIdentity(current.copy(code = valid.code), valid, info) }
  }

  @Test fun subscriptionAndMetadataAreCheckedAgainAtDownloadAndInstall() {
    requireCandidate(info, UpdateChannel.Stable)
    val preview = info.copy(latestChannel = "preview")
    requireCandidate(preview, UpdateChannel.Prerelease)
    for (bad in listOf(
      preview, info.copy(latestChannel = null), info.copy(available = false),
      info.copy(assetSize = MAX_APK_BYTES + 1), info.copy(versionCode = 0), info.copy(sha256 = null),
      info.copy(releaseTag = "v3.0.100"), info.copy(assetUrl = "http://github.com/a.apk"),
      info.copy(assetUrl = info.assetUrl + "?next=https://invalid.example/"), info.copy(assetName = "other.apk")
    )) assertThrows(UpdateFailure::class.java) { requireCandidate(bad, UpdateChannel.Stable) }
  }
}
