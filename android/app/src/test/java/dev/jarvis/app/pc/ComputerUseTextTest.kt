package dev.jarvis.app.pc

import dev.jarvis.app.net.ComputerUseState
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class ComputerUseTextTest {
    @Test
    fun titleNamesThePc() {
        assertEquals("Argus is using Home-PC's screen", ComputerUseText.title("Home-PC"))
        assertEquals("Argus is using your PC's screen", ComputerUseText.title("your PC"))
    }

    @Test
    fun progressLeadsSoACutLineStillShowsIt() {
        val s = ComputerUseState(active = true, task = "add a Total row  to the\nbudget sheet", phase = "acting", steps = 3)
        assertEquals("Step 3 · Add a Total row to the budget sheet", ComputerUseText.detail(s))
        assertEquals("Starting · Add a Total row to the budget sheet", ComputerUseText.detail(s.copy(steps = 0)))
        assertEquals("Waiting for your OK · Add a Total row to the budget sheet", ComputerUseText.detail(s.copy(phase = "asking")))
        assertEquals("Step 1 · A task", ComputerUseText.detail(s.copy(task = " ", steps = 1)))
    }

    @Test
    fun readsCoresStateAndIgnoresWhatItDoesntKnow() {
        val json = Json { ignoreUnknownKeys = true }
        val s = json.decodeFromString<ComputerUseState>(
            """{"active":true,"task":"rename the photos","phase":"thinking","steps":2,"monitor":{"x":0,"y":0,"width":1920,"height":1080},"stopKey":"Ctrl+Alt+End","conversationId":"c1"}""",
        )
        assertEquals("c1", s.conversationId)
        assertEquals(2, s.steps)
        // An idle state from core (the task ended) parses too, and is not active.
        assertFalse(json.decodeFromString<ComputerUseState>("""{"active":false,"task":"","phase":"thinking","steps":0,"stopKey":""}""").active)
    }
}
