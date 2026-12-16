package dev.jarvis.app.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ToolLineTextTest {
    @Test
    fun aJobsProgressIsKeptApartFromItsTask() {
        // core: browser/tools.ts and computer/screen-use.ts send these as the call's label after each step.
        val (head, tail) = ToolLineText.split("Working in the browser: Find a table for two at 7 on Friday at Luigi's an… · step 2, Clicking “Reservations”")
        assertEquals("Working in the browser: Find a table for two at 7 on Friday at Luigi's an…", head)
        assertEquals(" · step 2, Clicking “Reservations”", tail)
        assertEquals(" · step 12", ToolLineText.split("Working in the browser: book it · step 12").second)
        assertEquals(" · step 9, type “=SUM(B2:B13)”", ToolLineText.split("Using your screen: add a Total row · step 9, type “=SUM(B2:B13)”").second)
    }

    @Test
    fun otherLabelsStayWhole() {
        val plain = ToolLineText.split("Working in the browser: Find a table for two")
        assertEquals("Working in the browser: Find a table for two", plain.first)
        assertNull(plain.second)
        assertNull(ToolLineText.split("Searching the web · stepping stones").second)
        assertNull(ToolLineText.split(" · step 3").second)
        assertNull(ToolLineText.split("").second)
    }
}
