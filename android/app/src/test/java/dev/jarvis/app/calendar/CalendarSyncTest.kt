package dev.jarvis.app.calendar

import dev.jarvis.app.net.CalendarAlert
import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.CalendarRepeat
import dev.jarvis.app.net.Methods
import dev.jarvis.app.reminders.BackupPlan
import dev.jarvis.app.reminders.BackupState
import dev.jarvis.app.net.TimerInfo
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CalendarSyncTest {
    private val zone = ZoneId.of("Europe/London")
    private fun at(y: Int, mo: Int, d: Int, h: Int = 0, mi: Int = 0) = LocalDateTime.of(y, mo, d, h, mi).atZone(zone).toInstant().toEpochMilli()
    private var n = 0
    private fun id() = "op${++n}"
    private val hour = 3_600_000L

    // A one-off and a weekly series (Mondays 10:00) as core sends them.
    private val dentist = CalendarEvent(id = "j:ev_d", feedId = "jarvis", title = "Dentist", start = at(2026, 11, 24, 15), end = at(2026, 11, 24, 16), source = "jarvis", eventId = "ev_d")
    private fun standup(d: Int) = CalendarEvent(
        id = "j:ev_s:${at(2026, 11, d, 10)}", feedId = "jarvis", title = "Standup", start = at(2026, 11, d, 10), end = at(2026, 11, d, 10, 15),
        source = "jarvis", eventId = "ev_s", occurrence = at(2026, 11, d, 10), repeat = CalendarRepeat("weekly", days = listOf(1)),
    )
    private val lecture = CalendarEvent(id = "f1", feedId = "feed_school", title = "Lecture", start = at(2026, 11, 25, 9), source = "feed", calendarName = "School")
    private val base = CalState(server = listOf(dentist, standup(16), standup(23), standup(30), lecture), from = at(2026, 11, 1), to = at(2027, 1, 1), loaded = true)

    private fun view(s: CalState) = CalendarSync.view(s, zone)
    private fun op(kind: String, ev: String, occ: Long? = null, scope: String? = null, f: CalFields = CalFields(), moveBy: Long? = null, atMs: Long = 1000) =
        CalOp(id(), kind, ev, occ, scope, f, moveBy, atMs)

    @Test
    fun `a new event shows at once, is sent with its local id as the key, then takes the PC's id`() {
        val local = CalendarSync.LOCAL + "abc"
        var s = CalendarSync.enqueue(base, op(CalKind.CREATE, local, f = CalFields("Gym", at(2026, 11, 26, 18), at(2026, 11, 26, 19), alerts = listOf(15))))
        assertTrue(view(s).any { it.title == "Gym" && it.eventId == local })
        val step = CalendarSync.next(s) as CalendarSync.Step.Send
        assertEquals(Methods.CALENDAR_CREATE, step.method)
        assertEquals(step.op.at.toString(), step.params["at"]!!.jsonPrimitive.content)
        assertEquals(local, step.params["key"]!!.jsonPrimitive.content)
        assertEquals("Gym", (step.params["event"] as JsonObject)["title"]!!.jsonPrimitive.content)
        // A change made while the create is in flight is queued, then re-pointed at the PC's id.
        s = CalendarSync.enqueue(s, op(CalKind.UPDATE, local, f = CalFields(title = "Gym session")), inFlight = step.op.id)
        assertEquals(2, s.ops.size)
        s = CalendarSync.applied(s, step.op, created = CalendarEvent(id = "j:ev_g", eventId = "ev_g", start = at(2026, 11, 26, 18)), zone = zone)
        assertEquals("ev_g", s.ops.single().eventId)
        val upd = CalendarSync.next(s) as CalendarSync.Step.Send
        assertEquals(Methods.CALENDAR_UPDATE, upd.method)
        assertEquals("Gym session", view(s).first { it.eventId == "ev_g" }.title)
    }

    @Test
    fun `changes to an unsent event fold into its create, deleting it drops it`() {
        val local = CalendarSync.LOCAL + "x"
        var s = CalendarSync.enqueue(base, op(CalKind.CREATE, local, f = CalFields("Call", at(2026, 11, 27, 9), at(2026, 11, 27, 9, 30))))
        s = CalendarSync.enqueue(s, op(CalKind.UPDATE, local, f = CalFields(title = "Call Sam", start = at(2026, 11, 27, 11), end = at(2026, 11, 27, 11, 30))))
        assertEquals(1, s.ops.size)
        assertEquals("Call Sam", s.ops[0].fields.title)
        assertEquals(at(2026, 11, 27, 11), s.ops[0].fields.start)
        s = CalendarSync.enqueue(s, op(CalKind.DELETE, local))
        assertTrue(s.ops.isEmpty())
        assertNull(CalendarSync.next(s))
    }

    @Test
    fun `a create whose answer was lost is never rewritten or dropped, later changes follow it`() {
        val local = CalendarSync.LOCAL + "lost"
        var s = CalendarSync.enqueue(base, op(CalKind.CREATE, local, f = CalFields("Call", at(2026, 11, 27, 9), at(2026, 11, 27, 9, 30))))
        // Sent; the answer never came. The PC may have the event already, as first made.
        s = CalendarSync.sending(s, (CalendarSync.next(s) as CalendarSync.Step.Send).op.id)
        // A rename folded into it was lost: sent again with the same key, the PC returns the event as first made.
        s = CalendarSync.enqueue(s, op(CalKind.UPDATE, local, f = CalFields(title = "Call Sam")))
        assertEquals(listOf(CalKind.CREATE, CalKind.UPDATE), s.ops.map { it.kind })
        assertEquals("Call", s.ops[0].fields.title)
        assertEquals("Call Sam", view(s).first { it.eventId == local }.title)
        // A delete keeps the create (dropping it left the event on the PC) and drops only the unsent rename.
        s = CalendarSync.enqueue(s, op(CalKind.DELETE, local))
        assertEquals(listOf(CalKind.CREATE, CalKind.DELETE), s.ops.map { it.kind })
        assertTrue(view(s).none { it.eventId == local })
        // The retry returns the event the first try made; the delete is re-pointed at it and sent.
        s = CalendarSync.applied(s, s.ops[0], created = CalendarEvent(id = "j:ev_c", eventId = "ev_c", start = at(2026, 11, 27, 9)), zone = zone)
        val del = CalendarSync.next(s) as CalendarSync.Step.Send
        assertEquals(Methods.CALENDAR_DELETE, del.method)
        assertEquals("ev_c", del.params["eventId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `a queue saved by 1_19_0 loads with sent false, and one saved now loads in an app that doesn't know sent`() {
        // An update installed while changes wait: the 1.19.0 file has no `sent`.
        val old = """{"server":[],"from":1,"to":2,"ops":[{"id":"o1","kind":"update","eventId":"ev_s","occurrence":5,"scope":"one","fields":{"title":"X"},"at":5}],"loaded":true,"syncedAt":3}"""
        val s = dev.jarvis.app.net.WireJson.decodeFromString(CalState.serializer(), old)
        assertEquals(false, s.ops.single().sent)
        assertEquals("X", s.ops.single().fields.title)
        // A downgrade: the 1.19.0 app reads the same JSON with keys it doesn't know (as `sent` is to it) and keeps the queue.
        val sent = CalendarSync.sending(s, "o1")
        val json = dev.jarvis.app.net.WireJson.encodeToString(CalState.serializer(), sent)
        assertTrue(json.contains("\"sent\":true"))
        val future = json.replace("\"sent\":true", "\"sent\":true,\"later\":{\"a\":1}")
        assertEquals(sent, dev.jarvis.app.net.WireJson.decodeFromString(CalState.serializer(), future))
    }

    @Test
    fun `this-one, following and all on a repeating event, with last-write-wins at`() {
        val occ = at(2026, 11, 23, 10)
        // Move only the 23rd to 11:00.
        val one = CalendarSync.enqueue(base, op(CalKind.UPDATE, "ev_s", occ, CalScope.ONE, CalFields(start = at(2026, 11, 23, 11), end = at(2026, 11, 23, 11, 15)), moveBy = hour, atMs = 5000))
        val v = view(one).filter { it.eventId == "ev_s" }.map { it.start }
        assertEquals(listOf(at(2026, 11, 16, 10), at(2026, 11, 23, 11), at(2026, 11, 30, 10)), v)
        val send = CalendarSync.next(one) as CalendarSync.Step.Send
        assertEquals("one", send.params["scope"]!!.jsonPrimitive.content)
        assertEquals(occ.toString(), send.params["occurrence"]!!.jsonPrimitive.content)
        assertEquals("5000", send.params["at"]!!.jsonPrimitive.content)
        // Rename this and following.
        val fol = CalendarSync.enqueue(base, op(CalKind.UPDATE, "ev_s", occ, CalScope.FOLLOWING, CalFields(title = "Sync")))
        assertEquals(listOf("Standup", "Sync", "Sync"), view(fol).filter { it.eventId == "ev_s" }.map { it.title })
        // Delete all.
        val all = CalendarSync.enqueue(base, op(CalKind.DELETE, "ev_s", occ, CalScope.ALL))
        assertTrue(view(all).none { it.eventId == "ev_s" })
        // A delete makes earlier edits of the same occurrences moot.
        val s2 = CalendarSync.enqueue(fol, op(CalKind.DELETE, "ev_s", occ, CalScope.ALL))
        assertEquals(listOf(CalKind.DELETE), s2.ops.map { it.kind })
    }

    @Test
    fun `moving a whole series shifts every occurrence, the PC keeping a newer change leaves its copy`() {
        val s = CalendarSync.enqueue(base, op(CalKind.UPDATE, "ev_s", at(2026, 11, 16, 10), CalScope.ALL, CalFields(start = at(2026, 11, 16, 9), end = at(2026, 11, 16, 9, 30)), moveBy = -hour))
        val ev = view(s).filter { it.eventId == "ev_s" }
        assertEquals(listOf(at(2026, 11, 16, 9), at(2026, 11, 23, 9), at(2026, 11, 30, 9)), ev.map { it.start })
        assertEquals(30 * 60_000L, ev[1].end!! - ev[1].start)
        val kept = CalendarSync.applied(s, s.ops[0], kept = true, zone = zone)
        assertTrue(kept.ops.isEmpty())
        assertEquals(at(2026, 11, 23, 10), view(kept).first { it.occurrence == at(2026, 11, 23, 10) }.start)
    }

    @Test
    fun `an offline session on a repeating event is sent in order, on the occurrence ids it was made on, with sentAt`() {
        // Mirrors core/test/jarvis-calendar.test.ts "phone replay": the PC finds the 30th where the first change put it.
        val sent = 99_000L
        var s = CalendarSync.enqueue(base, op(CalKind.UPDATE, "ev_s", at(2026, 11, 23, 10), CalScope.FOLLOWING, CalFields(title = "Sync", start = at(2026, 11, 23, 11), end = at(2026, 11, 23, 11, 15)), moveBy = hour, atMs = 1000))
        // The screen still names the 30th by its old start (the copy isn't fetched again until the queue is sent).
        val e30 = view(s).first { it.eventId == "ev_s" && it.occurrence == at(2026, 11, 30, 10) }
        assertEquals(at(2026, 11, 30, 11), e30.start)
        s = CalendarSync.enqueue(s, op(CalKind.UPDATE, "ev_s", e30.occurrence, CalScope.ONE, CalFields(title = "Special"), atMs = 2000))
        s = CalendarSync.enqueue(s, op(CalKind.DELETE, "ev_s", at(2026, 11, 16, 10), CalScope.ONE, atMs = 3000))
        assertEquals("Special", view(s).first { it.occurrence == at(2026, 11, 30, 10) }.title)
        val out = ArrayList<String>()
        while (true) {
            val step = CalendarSync.next(s, sent) as? CalendarSync.Step.Send ?: break
            val p = step.params
            assertEquals(sent.toString(), p["sentAt"]!!.jsonPrimitive.content)
            out += listOf(step.method, p["scope"]!!.jsonPrimitive.content, p["occurrence"]!!.jsonPrimitive.content, p["at"]!!.jsonPrimitive.content).joinToString(" ")
            s = CalendarSync.applied(s, step.op, zone = zone)
        }
        assertEquals(
            listOf(
                "${Methods.CALENDAR_UPDATE} following ${at(2026, 11, 23, 10)} 1000",
                "${Methods.CALENDAR_UPDATE} one ${at(2026, 11, 30, 10)} 2000",
                "${Methods.CALENDAR_DELETE} one ${at(2026, 11, 16, 10)} 3000",
            ),
            out,
        )
        assertEquals(listOf("Sync", "Special"), view(s).filter { it.eventId == "ev_s" }.map { it.title })
    }

    @Test
    fun `a create is sent with when it was made and sentAt, a kept answer drops the change and leaves the PC's copy`() {
        val local = CalendarSync.LOCAL + "k"
        var s = CalendarSync.enqueue(base, op(CalKind.CREATE, local, f = CalFields("Vet", at(2026, 11, 27, 16), at(2026, 11, 27, 16, 30)), atMs = 1000))
        val c = CalendarSync.next(s, 5000) as CalendarSync.Step.Send
        assertEquals("1000", c.params["at"]!!.jsonPrimitive.content)
        assertEquals("5000", c.params["sentAt"]!!.jsonPrimitive.content)
        // An older PC that ignores both still gets a working create (only event and key matter to it).
        assertEquals(local, c.params["key"]!!.jsonPrimitive.content)
        s = CalendarSync.applied(s, c.op, created = CalendarEvent(id = "j:ev_v", eventId = "ev_v", title = "Vet", start = at(2026, 11, 27, 16)), zone = zone)
        s = CalendarSync.enqueue(s, op(CalKind.UPDATE, "ev_d", f = CalFields(title = "Dentist (moved?)"), atMs = 2000))
        val u = CalendarSync.next(s) as CalendarSync.Step.Send
        assertNull("no sentAt without a clock", u.params["sentAt"])
        s = CalendarSync.applied(s, u.op, kept = true, zone = zone)
        assertTrue(s.ops.isEmpty())
        assertEquals("Dentist", view(s).first { it.eventId == "ev_d" }.title)
    }

    @Test
    fun `consecutive edits coalesce, a change about an event that never reached the PC is dropped`() {
        var s = CalendarSync.enqueue(base, op(CalKind.UPDATE, "ev_d", f = CalFields(title = "Dentist!"), atMs = 1))
        s = CalendarSync.enqueue(s, op(CalKind.UPDATE, "ev_d", f = CalFields(location = "High St"), atMs = 2))
        assertEquals(1, s.ops.size)
        assertEquals("Dentist!", s.ops[0].fields.title)
        assertEquals("High St", s.ops[0].fields.location)
        assertEquals(2L, s.ops[0].at)
        val orphan = CalState(ops = listOf(op(CalKind.DELETE, CalendarSync.LOCAL + "gone")))
        assertTrue(CalendarSync.next(orphan) is CalendarSync.Step.Drop)
    }

    @Test
    fun `stopping a repeat is sent as repeat null`() {
        val j = CalendarSync.fieldsJson(CalFields(stopRepeat = true))
        assertEquals(JsonNull, j["repeat"])
        val k = CalendarSync.fieldsJson(CalFields(repeat = CalendarRepeat("weekly", interval = 2, days = listOf(5))))
        assertEquals("weekly", (k["repeat"] as JsonObject)["freq"]!!.jsonPrimitive.content)
    }

    @Test
    fun `phone-made repeats expand like core across DST`() {
        // Every other Friday 18:00 from 23 Oct 2026 (BST) across the 25 Oct change: stays 18:00 local.
        val start = at(2026, 10, 23, 18)
        val t = CalendarSync.occurrences(start, CalendarRepeat("weekly", interval = 2, days = listOf(5)), at(2026, 10, 1), at(2026, 11, 30), zone)
        assertEquals(listOf(at(2026, 10, 23, 18), at(2026, 11, 6, 18), at(2026, 11, 20, 18)), t)
        // Last Friday of the month, 3 times.
        val last = CalendarSync.occurrences(at(2026, 11, 27, 9), CalendarRepeat("monthly", nth = -1, count = 3), 0, Long.MAX_VALUE, zone)
        assertEquals(listOf(at(2026, 11, 27, 9), at(2026, 12, 25, 9), at(2027, 1, 29, 9)), last)
        // The 31st skips short months; until is inclusive.
        val d31 = CalendarSync.occurrences(at(2027, 1, 31, 8), CalendarRepeat("monthly", until = "2027-05-31"), 0, Long.MAX_VALUE, zone)
        assertEquals(listOf(LocalDate.of(2027, 1, 31), LocalDate.of(2027, 3, 31), LocalDate.of(2027, 5, 31)), d31.map { java.time.Instant.ofEpochMilli(it).atZone(zone).toLocalDate() })
        // Weekdays, from a Saturday.
        val wk = CalendarSync.occurrences(at(2026, 11, 21, 7), CalendarRepeat("weekly", days = listOf(1, 2, 3, 4, 5)), 0, at(2026, 11, 26), zone)
        assertEquals(listOf(23, 24, 25), wk.map { java.time.Instant.ofEpochMilli(it).atZone(zone).dayOfMonth })
    }

    @Test
    fun `calendar alerts get backup alarms alongside timers, each source replacing only its own`() {
        val due = at(2026, 11, 24, 14, 45)
        val alert = CalendarAlert(key = "cal:ev_d:0:15~$due", id = "ev_d", dueAt = due, title = "Dentist", body = "3:00 pm · High St", eventId = "ev_d")
        var s = BackupPlan.mirror(BackupState(), listOf(TimerInfo(id = "tm_a", kind = "reminder", label = "Call", dueAt = due + hour)))
        s = BackupPlan.mirrorCalendar(s, listOf(alert))
        assertEquals(setOf("tm_a~${due + hour}", alert.key), s.items.map { it.key }.toSet())
        // timers.updated doesn't drop the calendar's, and vice versa.
        s = BackupPlan.mirror(s, emptyList())
        assertEquals(listOf(alert.key), s.items.map { it.key })
        s = BackupPlan.mirrorCalendar(BackupPlan.mirror(s, listOf(TimerInfo(id = "tm_b", dueAt = due))), emptyList())
        assertEquals(listOf("tm_b~$due"), s.items.map { it.key })
        // Core's alert notice (its runKeys) cancels the backup; offline, the phone shows it and acks the key.
        s = BackupPlan.mirrorCalendar(BackupState(), listOf(alert))
        assertTrue(BackupPlan.coreNotice(s, setOf(alert.key)).state.items.isEmpty())
        val out = BackupPlan.onAlarm(s, due + BackupPlan.GRACE_MS, core = null, zone = zone)
        assertEquals("Dentist", out.show.single().item.label)
        assertEquals("3:00 pm · High St", out.show.single().item.body)
        assertEquals(listOf(alert.key), out.state.acks.map { it.key })
        // A run the phone already showed isn't mirrored again.
        assertTrue(BackupPlan.mirrorCalendar(out.state, listOf(alert)).items.isEmpty())
    }
}
