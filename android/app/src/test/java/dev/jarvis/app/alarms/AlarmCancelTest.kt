package dev.jarvis.app.alarms

import dev.jarvis.app.alarms.AlarmCancel.Mode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlarmCancelTest {
    private val clock = { h: Int, m: Int -> "%02d:%02d".format(h, m) }

    @Test fun byTimeThenLabelThenNext() {
        assertEquals(AlarmCancel.Plan(Mode.TIME, 7, 0), AlarmCancel.plan(7, null, "Gym", repeating = false))
        assertEquals(AlarmCancel.Plan(Mode.TIME, 18, 30), AlarmCancel.plan(18, 30, null, repeating = false))
        assertEquals(AlarmCancel.Plan(Mode.LABEL, label = "Gym"), AlarmCancel.plan(null, null, " Gym ", repeating = false))
        assertEquals(AlarmCancel.Plan(Mode.NEXT), AlarmCancel.plan(null, null, "  ", repeating = false))
        assertEquals(AlarmCancel.Plan(Mode.NEXT), AlarmCancel.plan(null, 15, null, repeating = false))
    }

    @Test fun aRepeatingAlarmOpensTheList() {
        val p = AlarmCancel.plan(7, 0, null, repeating = true)!!
        assertEquals(Mode.SHOW_LIST, p.mode)
        assertFalse(p.dismisses)
        assertEquals(
            "Opened your alarms — switch off the 07:00 one there (the clock app only skips one ring of a repeating alarm).",
            AlarmCancel.doneText(p, clock),
        )
        assertEquals("Opened your alarms — switch off the “Gym” one there (the clock app only skips one ring of a repeating alarm).",
            AlarmCancel.doneText(AlarmCancel.plan(null, null, "Gym", repeating = true)!!, clock))
        assertEquals("The clock app couldn't open your alarms.", AlarmCancel.notFoundText(p))
    }

    @Test fun samsungsClockOnlyOpensItsList() {
        assertTrue(AlarmCancel.listOnly("com.sec.android.app.clockpackage"))
        assertFalse(AlarmCancel.listOnly("com.google.android.deskclock"))
        assertFalse(AlarmCancel.listOnly(null))
        assertEquals(
            "Opened your alarms. Switch off the 06:45 alarm there: this phone's clock app doesn't let Argus turn alarms off.",
            AlarmCancel.doneText(AlarmCancel.plan(6, 45, null, false)!!, clock, listOnly = true),
        )
        // A repeating alarm already opens the list and says why.
        val rep = AlarmCancel.plan(7, 0, null, repeating = true)!!
        assertEquals(AlarmCancel.doneText(rep, clock), AlarmCancel.doneText(rep, clock, listOnly = true))
    }

    @Test fun badTimesAreRefused() {
        assertNull(AlarmCancel.plan(24, 0, null, false))
        assertNull(AlarmCancel.plan(-1, 0, null, false))
        assertNull(AlarmCancel.plan(7, 60, null, false))
    }

    @Test fun whatItSays() {
        assertTrue(AlarmCancel.plan(7, 0, null, false)!!.dismisses)
        assertEquals("Asked the clock app to turn off the 07:00 alarm.", AlarmCancel.doneText(AlarmCancel.plan(7, 0, null, false)!!, clock))
        assertEquals("Asked the clock app to turn off the “Gym” alarm.", AlarmCancel.doneText(AlarmCancel.plan(null, null, "Gym", false)!!, clock))
        assertEquals("Asked the clock app to turn off your next alarm.", AlarmCancel.doneText(AlarmCancel.plan(null, null, null, false)!!, clock))
        assertEquals("The clock app couldn't turn off alarms.", AlarmCancel.notFoundText(AlarmCancel.plan(null, null, null, false)!!))
    }
}
