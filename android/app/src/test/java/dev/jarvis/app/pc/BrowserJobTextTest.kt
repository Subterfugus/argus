package dev.jarvis.app.pc

import dev.jarvis.app.net.BrowserJobState
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BrowserJobTextTest {
    @Test
    fun titleNamesThePcAndHowManyJobs() {
        val s = BrowserJobState(active = true, task = "book a table", steps = 1)
        assertEquals("Argus is working in Home-PC's browser", BrowserJobText.title("Home-PC", s))
        assertEquals("Argus is working in your PC's browser", BrowserJobText.title("your PC", s))
        assertEquals("Argus is doing 2 jobs in your PC's browser", BrowserJobText.title("your PC", s.copy(more = 1)))
    }

    @Test
    fun progressLeads() {
        val s = BrowserJobState(active = true, task = "book a  table\nfor two at 7", steps = 4, step = "Clicking “Book a table”")
        assertEquals("Step 4 · Book a table for two at 7", BrowserJobText.detail(s))
        assertEquals("Starting · Book a table for two at 7", BrowserJobText.detail(s.copy(steps = 0)))
        assertEquals("Step 1 · A job", BrowserJobText.detail(s.copy(task = " ", steps = 1)))
        assertEquals("Clicking “Book a table”", BrowserJobText.step(s))
        assertNull(BrowserJobText.step(s.copy(step = "  ")))
        assertNull(BrowserJobText.step(s.copy(step = null)))
    }

    @Test
    fun readsCoresStateAndIgnoresWhatItDoesntKnow() {
        val json = Json { ignoreUnknownKeys = true }
        val s = json.decodeFromString<BrowserJobState>(
            """{"active":true,"task":"find the opening hours","steps":2,"step":"Reading the page","conversationId":"c1","browser":"chrome","later":true}""",
        )
        assertEquals("c1", s.conversationId)
        assertEquals("chrome", s.browser)
        assertEquals(0, s.more)
    }

    @Test
    fun aStopThatDidntReachThePcSaysWhatToDoThere() {
        // Take over is only the built-in browser's; Argus's Chrome has none.
        assertEquals("Your PC didn't answer. Press Take over in Argus's browser there.", BrowserJobText.stopFailed("app"))
        assertEquals("Your PC didn't answer. Stop the reply in Argus on your PC.", BrowserJobText.stopFailed("chrome"))
        assertEquals("Your PC didn't answer. Stop the reply in Argus on your PC.", BrowserJobText.stopFailed(null))
    }
}
