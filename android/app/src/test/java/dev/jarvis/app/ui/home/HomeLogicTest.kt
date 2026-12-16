package dev.jarvis.app.ui.home

import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConversationSummary
import dev.jarvis.app.net.TimerInfo
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeLogicTest {
    private val zone = ZoneId.of("Europe/London")
    private val now = LocalDateTime.of(2026, 11, 18, 14, 0).atZone(zone).toInstant().toEpochMilli()
    private fun at(min: Long) = now + min * 60_000
    // Newer JDKs put a narrow no-break space before AM/PM.
    private fun cd(dueAt: Long) = NextUp.countdown(dueAt, now, zone, Locale.US).replace(' ', ' ')

    @Test
    fun countdowns() {
        assertEquals("now", cd(now + 10_000))
        assertEquals("in under a minute", cd(now + 45_000))
        assertEquals("in 40 min", cd(at(40)))
        assertEquals("in 2 min", cd(now + 61_000))
        assertEquals("in 2 h", cd(at(120)))
        assertEquals("in 2 h 5 min", cd(at(125)))
        assertEquals("at 9:30 PM", cd(at(7 * 60 + 30)))
        assertEquals("tomorrow at 8:00 AM", cd(at(18 * 60)))
        assertEquals("Sat at 8:00 AM", cd(at(2 * 24 * 60 + 18 * 60)))
        assertEquals("Dec 3", cd(at(15L * 24 * 60)))
    }

    @Test
    fun scheduledCallsReadAsCalls() {
        val call = dev.jarvis.app.net.ScheduledCall(purpose = "wake me up", kind = "wake")
        assertEquals("Call: Wake up", NextUp.label(TimerInfo("c1", kind = "routine", label = "Wake up", prompt = "wake me up", call = call)))
        assertEquals("Call: wake me up", NextUp.label(TimerInfo("c2", kind = "routine", call = call)))
        assertEquals("Wake up", NextUp.label(TimerInfo("r1", kind = "routine", label = "Wake up")))
        // A PC that sends `call` to an app that predates it still decodes (it's ignored there), and this app reads it.
        val json = """{"id":"c3","kind":"routine","label":"Briefing","dueAt":1,"call":{"purpose":"my briefing","kind":"briefing"}}"""
        val t = dev.jarvis.app.net.WireJson.decodeFromString(TimerInfo.serializer(), json)
        assertEquals("briefing", t.call?.kind)
    }

    @Test
    fun pickSoonestPending() {
        val list = listOf(
            TimerInfo("late", label = "Gym", dueAt = at(300)),
            TimerInfo("soon", label = "Call the dentist", dueAt = at(40)),
            TimerInfo("past", label = "Old", dueAt = at(-5)),
        )
        assertEquals("soon", NextUp.pick(list, now)?.id)
        assertNull(NextUp.pick(emptyList(), now))
        // A paused routine isn't "next up", however soon its old time is.
        val paused = list + TimerInfo("paused", kind = "routine", label = "Review", dueAt = at(10), paused = true)
        assertEquals("soon", NextUp.pick(paused, now)?.id)
    }

    @Test
    fun reminderThatCallsSaysSo() {
        assertEquals("Calls you if unanswered", NextUp.note(TimerInfo("r", kind = "reminder", label = "Pills", callAfterMin = 10)))
        assertNull(NextUp.note(TimerInfo("r", kind = "reminder", label = "Pills")))
        assertNull(NextUp.note(TimerInfo("r", kind = "reminder", label = "Pills", callAfterMin = 0)))
        // A scheduled call is already labelled "Call: …".
        val call = dev.jarvis.app.net.ScheduledCall(purpose = "wake me up", kind = "wake")
        assertNull(NextUp.note(TimerInfo("c", kind = "routine", call = call, callAfterMin = 10)))
    }

    @Test
    fun labelsFallBack() {
        assertEquals("Timer", NextUp.label(TimerInfo("a", kind = "timer")))
        assertEquals("Brief me", NextUp.label(TimerInfo("b", kind = "routine", prompt = "Brief me")))
        assertEquals("Reminder", NextUp.label(TimerInfo("c", kind = "reminder", label = "  ")))
    }

    private fun conv(id: String, updatedMinAgo: Long, settledAt: Long? = null, count: Int = 2) =
        ConversationSummary(id, title = id, updatedAt = now - updatedMinAgo * 60_000, messageCount = count, settledAt = settledAt)

    @Test
    fun handoffCandidate() {
        val list = listOf(conv("old", 30), conv("recent", 3), conv("newest-settled", 1, settledAt = now), conv("empty", 0, count = 0))
        assertEquals("recent", Handoff.candidate(list, now)?.id)
        assertNull(Handoff.candidate(listOf(conv("old", 11)), now))
        assertNull(Handoff.candidate(listOf(conv("recent", 3)), now, exclude = "recent"))
    }

    private fun msg(role: String, source: String?) = ChatMessage("m", "c", role, "hi", 0, source = source)

    @Test
    fun handoffOnlyFromPc() {
        assertTrue(Handoff.fromPc(listOf(msg("user", "desktop-voice"), msg("assistant", null))))
        assertTrue(Handoff.fromPc(listOf(msg("user", "pc-text"))))
        assertFalse(Handoff.fromPc(listOf(msg("user", "phone-text"), msg("assistant", null))))
        assertFalse(Handoff.fromPc(listOf(msg("user", "phone-share"))))
        assertFalse(Handoff.fromPc(listOf(msg("assistant", null))))
    }
}
