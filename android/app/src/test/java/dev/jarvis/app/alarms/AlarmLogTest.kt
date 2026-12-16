package dev.jarvis.app.alarms

import dev.jarvis.app.calendar.CalKind
import dev.jarvis.app.calendar.CalOp
import dev.jarvis.app.calendar.CalendarSync
import dev.jarvis.app.net.CalendarAlarmInfo
import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.PhoneAlarmReport
import dev.jarvis.app.net.WireJson
import dev.jarvis.app.offline.AgendaText
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlarmLogTest {
    private val zone = ZoneId.of("Europe/London")
    private fun at(d: Int, h: Int, m: Int = 0) = LocalDateTime.of(2026, 11, d, h, m).atZone(zone).toInstant().toEpochMilli()
    private val day = 86_400_000L

    private fun entry(id: String, kind: String, start: Long, label: String = "", state: String = "pending", repeat: String? = null) =
        CalendarEvent(
            id = "alarms:$id", feedId = "alarms", title = "${AlarmWords.kind(kind)}: $label", start = start, end = start,
            source = "feed", calendarName = "Alarms & reminders",
            alarm = CalendarAlarmInfo(kind = kind, id = id, label = label, state = state, device = "Test phone", repeat = repeat),
        )

    // ── the queue ──

    @Test fun addAckAndExpire() {
        val now = at(24, 10)
        var s = AlarmLogState()
        s = AlarmLog.add(s, AlarmLog.setAlarm("k1", now, 7, 0, "Gym"), now)
        s = AlarmLog.add(s, AlarmLog.setTimer("k2", now + 1, 600, " "), now)
        s = AlarmLog.add(s, AlarmLog.setAlarm("k1", now, 7, 0, "Gym"), now) // the same key again: still one
        assertEquals(listOf("k1", "k2"), AlarmLog.toSend(s, now).map { it.key })
        assertNull("a blank label isn't sent", s.queue[1].label)

        // The PC took k1 only: k2 waits for the next connect.
        s = AlarmLog.reported(s, listOf("k1"))
        assertEquals(listOf("k2"), s.queue.map { it.key })
        assertEquals(s, AlarmLog.reported(s, emptyList()))

        // Fourteen days on, it's dropped unsent.
        assertEquals(listOf("k2"), AlarmLog.toSend(s, now + 13 * day).map { it.key })
        assertTrue(AlarmLog.toSend(s, now + 14 * day + 2).isEmpty())
        assertTrue(AlarmLog.prune(s, now + 15 * day).queue.isEmpty())
    }

    @Test fun anOlderPcDropsEverything() {
        val now = at(24, 10)
        var s = AlarmLogState()
        for (i in 1..3) s = AlarmLog.add(s, AlarmLog.cancelTimer("k$i", now + i), now)
        // RpcException (unknown method): every key sent is treated as used.
        s = AlarmLog.reported(s, AlarmLog.toSend(s, now).map { it.key })
        assertTrue(s.queue.isEmpty())
    }

    @Test fun theQueueIsBounded() {
        val now = at(24, 10)
        var s = AlarmLogState()
        for (i in 1..(AlarmLog.MAX + 20)) s = AlarmLog.add(s, AlarmLog.setTimer("k$i", now + i, 60, null), now)
        assertEquals(AlarmLog.MAX, s.queue.size)
        assertEquals("k21", s.queue.first().key)
    }

    @Test fun reportShapes() {
        val now = at(24, 10)
        val cancelAt = AlarmLog.cancelAlarm("c1", now, 6, null, "Ignored when a time is given")
        assertEquals(6, cancelAt.hour)
        assertEquals(0, cancelAt.minute)
        assertNull(cancelAt.label)
        val next = AlarmLog.cancelAlarm("c2", now, null, 30, null)
        assertNull("no time = the next alarm", next.hour)
        assertNull(next.minute)
        assertEquals("Gym", AlarmLog.cancelAlarm("c3", now, null, null, "Gym").label)
        val t = AlarmLog.cancelTimer("c4", now)
        assertEquals(AlarmLog.TIMER, t.kind)
        assertEquals(AlarmLog.CANCEL, t.action)

        // On the wire: absent fields left out, as core expects.
        val json = WireJson.encodeToJsonElement(PhoneAlarmReport.serializer(), next).jsonObject
        assertEquals(setOf("key", "action", "kind", "at"), json.keys)
        assertEquals("alarms.report", Methods.ALARMS_REPORT)
        assertEquals("alarms.cancel", Methods.ALARMS_CANCEL)
    }

    // ── when they ring ──

    @Test fun ringTimes() {
        assertEquals(at(25, 7), AlarmLog.ringsAt(AlarmLog.setAlarm("a", at(24, 22), 7, 0, null), zone))
        assertEquals(at(24, 23), AlarmLog.ringsAt(AlarmLog.setAlarm("a", at(24, 22), 23, 0, null), zone))
        assertEquals("the same minute is tomorrow", at(25, 22), AlarmLog.ringsAt(AlarmLog.setAlarm("a", at(24, 22), 22, 0, null), zone))
        assertEquals(at(24, 22, 10), AlarmLog.ringsAt(AlarmLog.setTimer("t", at(24, 22), 600, null), zone))
        assertNull(AlarmLog.ringsAt(AlarmLog.cancelTimer("c", at(24, 22)), zone))
        // 2026-11-24 is a Tuesday; days = Saturday only.
        val sat = AlarmLog.setAlarm("w", at(24, 22), 9, 0, null).copy(days = listOf(6))
        assertEquals(at(28, 9), AlarmLog.ringsAt(sat, zone))
    }

    @Test fun offlineCancelsTurnOffTheFirstMatchingRing() {
        val q = listOf(
            AlarmLog.setAlarm("a1", at(24, 21), 7, 0, "Gym"),
            AlarmLog.setAlarm("a2", at(24, 21, 1), 7, 30, null),
            AlarmLog.setTimer("t1", at(24, 21, 2), 3600, "Pasta"),
            AlarmLog.cancelAlarm("c1", at(24, 21, 5), 7, 0, null),
            AlarmLog.cancelTimer("c2", at(24, 21, 6)),
        )
        val cal = listOf(entry("p1", CalendarAlarmInfo.PHONE_ALARM, at(25, 6, 15), "Early"))
        val up = AlarmLog.upcoming(cal, q, at(24, 21, 10), zone)
        assertEquals(listOf(at(25, 6, 15), at(25, 7, 30)), up.map { it.at })
        assertTrue(up[0].fromCalendar)

        // "Cancel my alarm" (the next one) takes the calendar's 6:15.
        val next = q + AlarmLog.cancelAlarm("c3", at(24, 21, 20), null, null, null)
        assertEquals(listOf(at(25, 7, 30)), AlarmLog.upcoming(cal, next, at(24, 21, 30), zone).map { it.at })

        // A cancel made before an alarm was set doesn't touch it.
        val before = listOf(AlarmLog.cancelAlarm("c0", at(24, 20), 7, 0, null), AlarmLog.setAlarm("a3", at(24, 21), 7, 0, null))
        assertEquals(1, AlarmLog.upcoming(emptyList(), before, at(24, 21, 30), zone).size)

        // By label.
        val byLabel = listOf(AlarmLog.setAlarm("a4", at(24, 21), 8, 0, "Gym"), AlarmLog.cancelAlarm("c4", at(24, 21, 1), null, null, "gym"))
        assertTrue(AlarmLog.upcoming(emptyList(), byLabel, at(24, 21, 5), zone).isEmpty())
    }

    @Test fun onlyPendingPhoneEntriesCount() {
        val cal = listOf(
            entry("p1", CalendarAlarmInfo.PHONE_ALARM, at(25, 7), state = "cancelled"),
            entry("p2", CalendarAlarmInfo.PHONE_ALARM, at(24, 7), state = "fired"),
            entry("r1", "reminder", at(25, 9), "Call Mum"),
            entry("p3", CalendarAlarmInfo.PHONE_TIMER, at(24, 22), "Tea"),
        )
        val up = AlarmLog.upcoming(cal, emptyList(), at(24, 21), zone)
        assertEquals(listOf(AlarmLog.TIMER), up.map { it.kind })
    }

    @Test fun amOrPmFromTheAlarmsKnown() {
        val known = AlarmLog.upcoming(listOf(entry("p1", CalendarAlarmInfo.PHONE_ALARM, at(25, 18, 30))), emptyList(), at(24, 10), zone)
        assertEquals("only the evening one exists", 18, AlarmLog.resolveHour(6, 30, meridiemSaid = false, known, zone))
        assertEquals("am said", 6, AlarmLog.resolveHour(6, 30, meridiemSaid = true, known, zone))
        assertEquals("none known at either", 7, AlarmLog.resolveHour(7, 0, meridiemSaid = false, known, zone))
        assertEquals(18, AlarmLog.resolveHour(18, 30, meridiemSaid = false, known, zone))
    }

    @Test fun repeatingAlarmsAreSpotted() {
        val cal = listOf(
            entry("p1", CalendarAlarmInfo.PHONE_ALARM, at(25, 7), "Gym", repeat = "every weekday at 07:00"),
            entry("p2", CalendarAlarmInfo.PHONE_ALARM, at(25, 9), "Once"),
        )
        val known = AlarmLog.upcoming(cal, emptyList(), at(24, 10), zone)
        assertTrue(AlarmLog.repeats(known, 7, 0, null, zone))
        assertTrue(AlarmLog.repeats(known, null, null, "gym", zone))
        assertFalse(AlarmLog.repeats(known, 9, 0, null, zone))
        assertFalse("the next one is just dismissed", AlarmLog.repeats(known, null, null, null, zone))
    }

    // ── the offline agenda ──

    @Test fun agendaListsPhoneAlarmsOnceAndPcRemindersNotAtAll() {
        val cal = listOf(
            CalendarEvent(id = "e1", feedId = "jarvis", title = "Dentist", start = at(24, 14, 30), end = at(24, 15), source = "jarvis", eventId = "e1"),
            entry("r1", "reminder", at(24, 17), "Call Mum"),
            entry("t1", "timer", at(24, 12), "Oven"),
            entry("x1", "routine", at(24, 18), "Briefing"),
            entry("c1", "call", at(24, 19), "Wake-up call"),
            entry("p1", CalendarAlarmInfo.PHONE_ALARM, at(24, 20), "Gym"),
            entry("p2", CalendarAlarmInfo.PHONE_ALARM, at(24, 21), "Gone", state = "cancelled"),
        )
        val offline = listOf(AlarmLog.setAlarm("a1", at(24, 9), 22, 15, null))
        val items = AlarmLog.agendaItems(cal, offline, zone)
        assertEquals(listOf("Dentist", "Gym", ""), items.map { it.title })
        assertEquals(listOf(null, "alarm", "alarm"), items.map { it.alarm })

        val text = AgendaText.day(items, LocalDate.of(2026, 11, 24), at(24, 10), zone, h24 = false)
        assertEquals("Today: Dentist at 2:30 pm. Alarm at 8 pm — Gym and alarm at 10:15 pm.", text)
        val alone = AgendaText.day(items.filter { it.alarm != null }, LocalDate.of(2026, 11, 24), at(24, 10), zone, h24 = true)
        assertEquals("Today: alarm at 20:00 — Gym and alarm at 22:15.", alone)
        assertEquals("Next: Alarm: Gym, today at 8 pm.", AgendaText.next(items, at(24, 16), zone, false))
        assertEquals("gone by", "Today: alarm at 10:15 pm.", AgendaText.day(items, LocalDate.of(2026, 11, 24), at(24, 21), zone, false))
    }

    @Test fun timersReadAsTimers() {
        val items = listOf(AgendaText.Item("Pasta", at(24, 18, 10), alarm = "timer"))
        assertEquals("Today: timer ends at 6:10 pm — Pasta.", AgendaText.day(items, LocalDate.of(2026, 11, 24), at(24, 18), zone, false))
        assertEquals("Next: Timer: Pasta, today at 6:10 pm.", AgendaText.next(items, at(24, 18), zone, false))
    }

    // ── read-only on the calendar ──

    @Test fun alarmEntriesAreNeverEdited() {
        val e = entry("p1", CalendarAlarmInfo.PHONE_ALARM, at(24, 20), "Gym").copy(eventId = "p1")
        assertFalse(e.editable)
        assertFalse(CalendarSync.matches(e, CalOp("op1", CalKind.DELETE, "p1", at = 0)))
        val jarvis = e.copy(alarm = null, feedId = "jarvis", source = "jarvis")
        assertTrue(jarvis.editable)
    }

    @Test fun calendarEventsDecodeWithAndWithoutAlarm() {
        val withAlarm = """{"id":"alarms:p1","feedId":"alarms","title":"Phone alarm: Gym","start":1,"end":1,"source":"feed",
            "calendarName":"Alarms & reminders","alarm":{"kind":"phone-alarm","id":"p1","label":"Gym","state":"pending","device":"Test phone","future":1}}"""
        val e = WireJson.decodeFromString(CalendarEvent.serializer(), withAlarm)
        assertEquals("phone-alarm", e.alarm?.kind)
        assertTrue(e.alarm!!.onPhone)
        assertNull(WireJson.decodeFromString(CalendarEvent.serializer(), """{"id":"x","title":"Dentist","start":1}""").alarm)
    }

    @Test fun screenWords() {
        val a = CalendarAlarmInfo(kind = "phone-alarm", id = "p1", label = "Gym", device = "Test phone")
        assertEquals("Phone alarm · Gym", AlarmWords.title(a))
        assertEquals("Reminder · Call Mum", AlarmWords.title(a.copy(kind = "reminder", label = "Call Mum")))
        assertEquals("Phone timer", AlarmWords.title(a.copy(kind = "phone-timer", label = "")))
        assertNull(AlarmWords.state(a))
        assertEquals("Cancelled", AlarmWords.state(a.copy(state = "cancelled")))
        assertEquals("Went off", AlarmWords.state(a.copy(state = "fired")))
        assertEquals("Rings in Test phone's clock app only.", AlarmWords.where(a))
        assertEquals(Methods.ALARMS_CANCEL, AlarmWords.cancelMethod(a))
        assertEquals(Methods.TIMERS_CANCEL, AlarmWords.cancelMethod(a.copy(kind = "reminder")))
        with(AlarmWords) {
            assertTrue(a.cancellable)
            assertFalse(a.copy(state = "fired").cancellable)
            assertFalse(a.copy(id = "").cancellable)
        }
    }
}
