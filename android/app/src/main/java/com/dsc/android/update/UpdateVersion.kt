package com.dsc.android.update

/** Build, subscription and release channels use the same vocabulary but are independent values. */
enum class UpdateChannel(val key: String, val label: String) {
  Stable("stable", "稳定版"),
  Prerelease("preview", "预发布版");

  companion object {
    fun from(value: String?): UpdateChannel = when (value) {
      "preview", "test", "prerelease" -> Prerelease
      else -> Stable
    }
  }
}

internal data class InstalledBuild(val version: String, val code: Long, val channel: UpdateChannel)

/**
 * Android uses the original 2099.99.9999 layout. SemVer suffixes have no
 * reserved space in that layout, so such assets need an explicit manifest code.
 */
internal class UpdateVersion private constructor(
  val name: String,
  val baseCode: Long,
  private val identifiers: List<String>
) : Comparable<UpdateVersion> {
  val prerelease get() = identifiers.isNotEmpty()
  val inferredCode get() = baseCode.takeUnless { prerelease || '+' in name }

  override fun compareTo(other: UpdateVersion): Int {
    baseCode.compareTo(other.baseCode).let { if (it != 0) return it }
    if (prerelease != other.prerelease) return if (prerelease) -1 else 1
    for (index in 0 until minOf(identifiers.size, other.identifiers.size)) {
      val a = identifiers[index]
      val b = other.identifiers[index]
      if (a == b) continue
      val numericA = a.all { it in '0'..'9' }
      val numericB = b.all { it in '0'..'9' }
      return when {
        numericA != numericB -> if (numericA) -1 else 1
        numericA && a.length != b.length -> a.length.compareTo(b.length)
        else -> a.compareTo(b).coerceIn(-1, 1)
      }
    }
    return identifiers.size.compareTo(other.identifiers.size)
  }

  companion object {
    private val pattern = Regex(
      """v?(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]{0,3})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"""
    )

    fun parse(value: String): UpdateVersion? {
      if (value.length > 200) return null
      val match = pattern.matchEntire(value) ?: return null
      val (major, minor, patch, suffix) = match.destructured
      if (major.toInt() > 2099) return null
      val parts = if (suffix.isEmpty()) emptyList() else suffix.split('.')
      if (parts.any { it.length > 1 && it.startsWith('0') && it.all { ch -> ch in '0'..'9' } }) return null
      val code = major.toLong() * 1_000_000 + minor.toLong() * 10_000 + patch.toLong()
      return UpdateVersion(value.removePrefix("v"), code, parts)
    }
  }
}
