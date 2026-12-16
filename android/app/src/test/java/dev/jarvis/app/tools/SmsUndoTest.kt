package dev.jarvis.app.tools

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SmsUndoTest {
    @Test
    fun previewIsOneQuotedLineCutWhenLong() {
        assertEquals("“Running late, 10 min”", SmsUndo.preview("  Running late,\n10 min "))
        val long = SmsUndo.preview("word ".repeat(60))
        assertTrue(long.length <= 120 + 2)
        assertTrue(long.endsWith("…”"))
    }

    @Test
    fun undoOfAnUnknownTextDoesNothing() {
        assertEquals(false, SmsUndo.undo("nope"))
    }
}
