package com.dsc.android

import org.junit.Assert.*
import org.junit.Test

class UpdateVersionTest {
  @Test fun semverAndAndroidCodeRemainMonotonic() {
    assertEquals(1, compareUpdateVersions("1.0.0-beta.10", "1.0.0-beta.2"))
    assertEquals(1, compareUpdateVersions("1.0.0", "1.0.0-rc.9"))
    assertEquals(0, compareUpdateVersions("1.0.0+one", "1.0.0+two"))
    assertNull(compareUpdateVersions("not-a-version", "1.0.0"))
    assertEquals(3_000_167L, updateVersionCode("3.0.167"))
    assertEquals(-1L, updateVersionCode("3.0.168-rc.1"))
    assertTrue(updateVersionCode("3.1.0") > updateVersionCode("3.0.9999"))
    assertEquals(2_099_999_999L, updateVersionCode("2099.99.9999"))
    assertEquals(1, compareUpdateVersions("v3.1.0", "3.0.9999"))
    assertEquals(1, compareUpdateVersions("3.1.0-beta.99999999999999999999", "3.1.0-beta.10"))
    for (bad in listOf("3.100.0", "3.0.10000", "2100.0.0", "3.00.1", "3.0.193-rc.01", "3.0.193+build..1")) {
      assertEquals(-1L, updateVersionCode(bad))
      assertNull(compareUpdateVersions(bad, "3.0.193"))
    }
  }
}
