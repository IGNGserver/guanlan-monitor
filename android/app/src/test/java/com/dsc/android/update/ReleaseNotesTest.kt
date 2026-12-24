package com.dsc.android.update

import com.dsc.android.ui.update.noteText
import org.junit.Assert.*
import org.junit.Test

class ReleaseNotesTest {
  @Test fun headingsAndBulletsRenderAsTextAndNeverCreateActiveLinks() {
    val notes = noteText("## 新功能\n- 图表联动\n* 自动更新\n[说明](https://invalid.example/)\n<script>inert</script>")
    assertTrue(notes.text.startsWith("新功能\n• 图表联动\n• 自动更新"))
    assertEquals(1, notes.spanStyles.size)
    assertTrue(notes.getStringAnnotations(0, notes.length).isEmpty())
    assertEquals("", noteText("").text)
  }
}
