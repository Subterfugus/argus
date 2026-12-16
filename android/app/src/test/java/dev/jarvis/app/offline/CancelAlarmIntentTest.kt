package dev.jarvis.app.offline

import dev.jarvis.app.offline.PhoneIntent.CancelAlarm
import dev.jarvis.app.offline.PhoneIntent.CancelTimer
import java.time.LocalDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CancelAlarmIntentTest {
    private val evening = LocalDateTime.of(2026, 11, 24, 17, 0)
    private val night = LocalDateTime.of(2026, 11, 24, 22, 0)

    private fun p(s: String, now: LocalDateTime = night) = IntentParser.parse(s, now)

    @Test fun aTimeSaidIsCarried() {
        assertEquals(CancelAlarm(7, 0, meridiemSaid = true), p("cancel my 7am alarm"))
        assertEquals(CancelAlarm(7, 0, meridiemSaid = true), p("cancel my seven am alarm"))
        assertEquals(CancelAlarm(19, 0, meridiemSaid = true), p("turn off the 7 pm alarm"))
        assertEquals(CancelAlarm(18, 45, meridiemSaid = true), p("delete the 18:45 alarm"))
        assertEquals(CancelAlarm(7, 0, meridiemSaid = true), p("cancel tomorrow morning's alarm at 7"))
    }

    @Test fun noAmOrPmIsTheNextTimeTheClockShowsIt() {
        // At 10 pm the next 6:30 is the morning; at 5 pm it's the evening. The phone then checks the alarms it knows.
        assertEquals(CancelAlarm(6, 30, meridiemSaid = false), p("cancel the 6:30 alarm"))
        assertEquals(CancelAlarm(18, 30, meridiemSaid = false), p("cancel the 6:30 alarm", evening))
        assertEquals(CancelAlarm(6, 30, meridiemSaid = false), p("cancel the six thirty alarm"))
        assertEquals(CancelAlarm(7, 0, meridiemSaid = false), p("turn off the alarm for 7"))
    }

    @Test fun byLabel() {
        assertEquals(CancelAlarm(label = "Gym"), p("cancel the alarm called gym"))
        assertEquals(CancelAlarm(label = "Flight"), p("delete my alarm named flight"))
    }

    @Test fun noTimeIsTheNextAlarm() {
        assertEquals(CancelAlarm(), p("cancel my alarm"))
        assertEquals(CancelAlarm(), p("stop the alarm"))
        assertEquals(CancelAlarm(), p("cancel all my alarms"))
        assertEquals(CancelTimer, p("cancel the 10 minute timer"))
    }

    @Test fun settingIsUntouched() {
        val r = p("set an alarm for 6:30")
        assertTrue("$r", r is PhoneIntent.SetAlarm)
        assertFalse(p("what alarms do I have") is CancelAlarm)
    }
}
