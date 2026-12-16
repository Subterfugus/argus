package dev.jarvis.app.ui.calendar

import dev.jarvis.app.net.CalendarEvent
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Found on the test phone: an event saved with no alert opened in the editor on "15 min", so renaming or moving it
 * (online or offline) quietly gave it a 15-minute alert on the PC.
 */
class EventAlertTest {
    private fun event(alerts: List<Int>?, allDay: Boolean = false) =
        CalendarEvent(id = "j:ev_1", feedId = "jarvis", title = "Zz", start = 0, end = 3_600_000, allDay = allDay, source = "jarvis", eventId = "ev_1", alerts = alerts)

    @Test
    fun anEventWithNoAlertOpensOnNone() {
        assertEquals(-1, initialAlert(event(emptyList()), allDay = false))
        assertEquals(-1, initialAlert(event(null), allDay = false))
        assertEquals(-1, initialAlert(event(emptyList(), allDay = true), allDay = true))
    }

    @Test
    fun anEventKeepsItsOwnAlert() {
        assertEquals(30, initialAlert(event(listOf(30, 60)), allDay = false))
        assertEquals(0, initialAlert(event(listOf(0)), allDay = false))
    }

    @Test
    fun aNewEventStartsOnTheDefault() {
        assertEquals(15, initialAlert(null, allDay = false))
        assertEquals(-1, initialAlert(null, allDay = true))
    }
}
