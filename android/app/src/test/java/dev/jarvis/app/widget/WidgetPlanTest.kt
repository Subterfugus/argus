package dev.jarvis.app.widget

import dev.jarvis.app.net.CalendarAlarmInfo
import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.TimerKinds
import dev.jarvis.app.net.UserList
import dev.jarvis.app.reminders.BackupItem
import dev.jarvis.app.reminders.BackupPlan
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetPlanTest {
    private val zone = ZoneId.of("America/New_York")
    private fun at(d: Int, h: Int, m: Int = 0) = LocalDateTime.of(2026, 11, d, h, m).atZone(zone).toInstant().toEpochMilli()
    private val now = at(24, 9) // Tue Nov 24, 9:00
    /** The JDK puts a narrow no-break space before AM/PM. */
    private fun cap(n: WidgetPlan.Next, now: Long, zone: ZoneId) = WidgetPlan.caption(n, now, zone, Locale.US).replace(' ', ' ')

    private fun reminder(label: String, due: Long, kind: String = TimerKinds.REMINDER, key: String = "r~$due") =
        BackupItem(key = key, timerId = "t", seriesId = "s", kind = kind, label = label, dueAt = due)
    private fun event(title: String, start: Long, allDay: Boolean = false, end: Long? = null) =
        CalendarEvent(id = title, title = title, start = start, end = end, allDay = allDay)

    @Test
    fun soonestOfRemindersEventsAndAlarm() {
        val n = WidgetPlan.next(
            listOf(reminder("Call mum", at(24, 15))),
            listOf(event("Dentist", at(24, 11)), event("Past", at(24, 8))),
            alarmAt = at(25, 7), now = now, zone = zone,
        )!!
        assertEquals(WidgetPlan.Kind.EVENT, n.kind)
        assertEquals("Dentist", n.title)
        assertEquals("Calendar · 11:00 AM", cap(n, now, zone))

        val alarm = WidgetPlan.next(emptyList(), emptyList(), at(25, 7), now, zone)!!
        assertEquals("Alarm · Tomorrow 7:00 AM", cap(alarm, now, zone))
    }

    /**
     * Seen on the test phone: a PC timer cancelled a few minutes before it was due sat on the widget as
     * "Calendar · 2:40 PM  Timer (cancelled)". Entries Argus set to go off (feed "alarms") aren't events: pending PC
     * reminders and timers come from the backups, this phone's alarms from its alarm clock, and another phone's alarm,
     * or one cancelled, fired or missed, isn't this phone's next thing at all.
     */
    @Test
    fun alarmEntriesOnTheCalendarAreNotEvents() {
        fun entry(title: String, start: Long, state: String, kind: String = "timer", allDay: Boolean = false) =
            CalendarEvent(id = "alarms:$title", feedId = "alarms", title = title, start = start, end = start, allDay = allDay, alarm = CalendarAlarmInfo(kind = kind, id = "x", state = state))
        val events = listOf(
            entry("Timer (cancelled)", at(24, 10), CalendarAlarmInfo.CANCELLED),
            entry("Alarm", at(24, 10, 30), CalendarAlarmInfo.PENDING, kind = CalendarAlarmInfo.PHONE_ALARM),
            entry("Reminder", at(24, 10, 45), CalendarAlarmInfo.PENDING, kind = "reminder"),
            entry("All day", at(24, 0), CalendarAlarmInfo.PENDING, allDay = true),
            event("Dentist", at(24, 11)),
        )
        val n = WidgetPlan.next(emptyList(), events, null, now, zone)!!
        assertEquals("Dentist", n.title)
        assertNull(WidgetPlan.next(emptyList(), events.dropLast(1), null, now, zone))
    }

    @Test
    fun skipsCalendarAlertCopiesRoutinesTestsAndPast() {
        val items = listOf(
            reminder("Alert copy", at(24, 10), kind = BackupPlan.CALENDAR),
            reminder("Routine", at(24, 10), kind = TimerKinds.ROUTINE),
            reminder("Test", at(24, 10), key = "phone-test-1~1"),
            reminder("Gone", at(24, 8)),
            reminder("", at(24, 12), kind = TimerKinds.TIMER),
        )
        val n = WidgetPlan.next(items, emptyList(), null, now, zone)!!
        assertEquals(WidgetPlan.Kind.TIMER, n.kind)
        assertEquals("Timer", n.title)
        assertNull(WidgetPlan.next(emptyList(), emptyList(), null, now, zone))
        // Beyond a week: not shown.
        assertNull(WidgetPlan.next(listOf(reminder("Later", at(24, 9) + 8L * 86_400_000)), emptyList(), null, now, zone))
    }

    @Test
    fun allDayEventsOnlyBeforeAnythingTimedThatDay() {
        val holiday = event("Thanksgiving", at(26, 0), allDay = true, end = at(27, 0))
        // Something timed today wins over Thursday's all-day event.
        assertEquals("Lunch", WidgetPlan.next(emptyList(), listOf(holiday, event("Lunch", at(24, 12))), null, now, zone)!!.title)
        // Nothing timed until Friday: the all-day event shows, by day only.
        val n = WidgetPlan.next(emptyList(), listOf(holiday, event("Gym", at(27, 18))), null, now, zone)!!
        assertEquals("Thanksgiving", n.title)
        assertEquals("Calendar · Thu", cap(n, now, zone))
        // Today's all-day event, still running: "Today".
        val today = event("Off work", at(24, 0), allDay = true, end = at(25, 0))
        assertEquals("Calendar · Today", cap(WidgetPlan.next(emptyList(), listOf(today), null, now, zone)!!, now, zone))
    }

    @Test
    fun refreshesJustAfterTheItemOrAtMidnight() {
        val n = WidgetPlan.Next(WidgetPlan.Kind.REMINDER, "x", at(24, 15))
        assertEquals(at(24, 15) + 1_000, WidgetPlan.refreshAt(n, now, zone))
        assertEquals(at(25, 0) + 1_000, WidgetPlan.refreshAt(null, now, zone))
        assertEquals(at(25, 0) + 1_000, WidgetPlan.refreshAt(WidgetPlan.Next(WidgetPlan.Kind.ALARM, "Alarm", at(26, 7)), now, zone))
        // Never sooner than a minute.
        assertTrue(WidgetPlan.refreshAt(WidgetPlan.Next(WidgetPlan.Kind.REMINDER, "x", now + 5), now, zone) >= now + 60_000)
    }

    @Test
    fun onlyAClockAppsAlarmIsAnAlarm() {
        val clocks = setOf("com.sec.android.app.clockpackage", "com.google.android.deskclock")
        val at = at(24, 20)
        // Any app may set the system's "next alarm clock": an ad-blocker's 8:15 PM notification isn't an alarm.
        assertNull(WidgetPlan.clockAlarm(at, "com.example.adskipper", clocks))
        assertNull(WidgetPlan.clockAlarm(at, null, clocks))
        assertEquals(at, WidgetPlan.clockAlarm(at, "com.sec.android.app.clockpackage", clocks))
        // No clock app found at all: can't tell, so keep it as before.
        assertEquals(at, WidgetPlan.clockAlarm(at, "com.example.any", emptySet()))
        assertNull(WidgetPlan.clockAlarm(null, "com.google.android.deskclock", clocks))
    }

    @Test
    fun picksTheLastListElseShoppingElseFirst() {
        val lists = listOf(UserList("a", "Packing"), UserList("b", "Shopping list"), UserList("c", "Films"))
        assertEquals("c", WidgetPlan.pickList(lists, "c")!!.id)
        assertEquals("b", WidgetPlan.pickList(lists, "gone")!!.id)
        assertEquals("a", WidgetPlan.pickList(listOf(UserList("a", "Packing")), null)!!.id)
        assertNull(WidgetPlan.pickList(emptyList(), "a"))
    }
}
