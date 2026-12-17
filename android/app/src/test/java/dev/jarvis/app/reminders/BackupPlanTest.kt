package dev.jarvis.app.reminders

import dev.jarvis.app.net.QuietHours
import dev.jarvis.app.net.Repeat
import dev.jarvis.app.net.TimerInfo
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BackupPlanTest {
    private val zone = ZoneId.of("Europe/London")
    private fun at(y: Int, mo: Int, d: Int, h: Int, mi: Int = 0) = LocalDateTime.of(y, mo, d, h, mi).atZone(zone).toInstant().toEpochMilli()
    private val t0 = at(2026, 11, 20, 9)
    private val daily8 = Repeat(freq = "daily", time = "08:00")

    private fun reminder(id: String, due: Long, repeat: Repeat? = null, kind: String = "reminder", paused: Boolean = false) =
        TimerInfo(id = id, kind = kind, label = id, dueAt = due, repeat = repeat, paused = paused)

    private fun mirrored(vararg t: TimerInfo) = BackupPlan.mirror(BackupState(), t.toList())

    @Test
    fun `mirrors timers and reminders, not routines or paused items, keyed per run`() {
        val s = mirrored(
            reminder("tm_a", t0 + 3_600_000),
            reminder("tm_t", t0 + 600_000, kind = "timer"),
            reminder("tm_r", t0 + 3_600_000, kind = "routine"),
            reminder("tm_p", t0 + 3_600_000, daily8, paused = true),
            reminder("tm_d", t0 + 3_600_000, daily8),
        )
        assertEquals(listOf("tm_a~${t0 + 3_600_000}", "tm_t~${t0 + 600_000}", "tm_d~${t0 + 3_600_000}"), s.items.map { it.key })
        assertEquals("a one-off's Snooze id is its plain id", "tm_a", s.items[0].timerId)
        assertEquals("a repeating run's Snooze id is the run", "tm_d~${t0 + 3_600_000}", s.items[2].timerId)
        assertEquals("the earliest backup, after the grace period", t0 + 600_000 + BackupPlan.GRACE_MS, BackupPlan.nextAlarm(s))
        assertEquals("tm_d" to t0 + 3_600_000, BackupPlan.parseRunKey("tm_d~${t0 + 3_600_000}"))
        assertNull(BackupPlan.parseRunKey("nope"))
    }

    @Test
    fun `core notice cancels the backup and a cancelled item disappears with the next list`() {
        val s = mirrored(reminder("tm_a", t0), reminder("tm_b", t0 + 60_000))
        val n = BackupPlan.coreNotice(s, BackupPlan.keysOf(s, listOf("tm_a~$t0"), "tm_a"))
        assertFalse("not shown here yet: post it", n.suppress)
        assertEquals(listOf("tm_b~${t0 + 60_000}"), n.state.items.map { it.key })
        assertTrue(BackupPlan.mirror(n.state, emptyList()).items.isEmpty())
        assertNull(BackupPlan.nextAlarm(BackupPlan.mirror(n.state, emptyList())))
    }

    @Test
    fun `older cores without runKeys - worked out from timerId`() {
        val s = mirrored(reminder("tm_a", t0), reminder("tm_d", t0, daily8))
        assertEquals(setOf("tm_a~$t0"), BackupPlan.keysOf(s, null, "tm_a"))
        assertEquals(setOf("tm_d~$t0"), BackupPlan.keysOf(s, null, "tm_d~$t0"))
        assertTrue(BackupPlan.keysOf(s, null, null).isEmpty())
    }

    @Test
    fun `PC unreachable at the alarm - shown from the phone, remembered, queued for core, core's late copy dropped`() {
        val s = mirrored(reminder("tm_a", t0), reminder("tm_b", t0 + 3_600_000))
        val early = BackupPlan.onAlarm(s, t0 + 30_000, core = null, zone = zone)
        assertTrue("not before the grace period", early.show.isEmpty())
        val out = BackupPlan.onAlarm(s, t0 + BackupPlan.GRACE_MS, core = null, zone = zone)
        assertEquals(listOf("tm_a~$t0"), out.show.map { it.item.key })
        assertNull("on time: no late note", out.show[0].lateFrom)
        assertFalse(out.show[0].silent)
        assertEquals(listOf("tm_a~$t0"), out.state.acks.map { it.key })
        assertEquals(listOf("tm_b~${t0 + 3_600_000}"), out.state.items.map { it.key })
        // The PC comes back: its list still has the run (not used up yet) - no second backup for it.
        val back = BackupPlan.mirror(out.state, listOf(reminder("tm_a", t0), reminder("tm_b", t0 + 3_600_000)))
        assertEquals(listOf("tm_b~${t0 + 3_600_000}"), back.items.map { it.key })
        // Its late notice (held for reconnecting phones) is dropped.
        assertTrue(BackupPlan.coreNotice(back, BackupPlan.keysOf(back, listOf("tm_a~$t0"), "tm_a")).suppress)
        // Acked: the queue empties, the de-dup memory stays.
        val acked = BackupPlan.acked(back, listOf("tm_a~$t0"))
        assertTrue(acked.acks.isEmpty())
        assertEquals(1, acked.shown.size)
    }

    @Test
    fun `PC reachable at the alarm - waits while core still holds the run, drops it once core is done, shows after the cap`() {
        val s = mirrored(reminder("tm_a", t0))
        val key = "tm_a~$t0"
        val wait = BackupPlan.onAlarm(s, t0 + BackupPlan.GRACE_MS, core = setOf(key), zone = zone)
        assertTrue(wait.show.isEmpty())
        assertEquals(t0 + BackupPlan.GRACE_MS + BackupPlan.RECHECK_MS, BackupPlan.nextAlarm(wait.state))
        assertEquals("a new list keeps the re-check time", BackupPlan.nextAlarm(wait.state), BackupPlan.nextAlarm(BackupPlan.mirror(wait.state, listOf(reminder("tm_a", t0)))))
        val done = BackupPlan.onAlarm(wait.state, t0 + 150_000, core = emptySet(), zone = zone)
        assertTrue("core fired or cancelled it", done.show.isEmpty())
        assertTrue(done.state.items.isEmpty())
        assertTrue(done.state.acks.isEmpty())
        val capped = BackupPlan.onAlarm(wait.state.copy(items = wait.state.items.map { it.copy(checkAt = t0 + BackupPlan.MAX_DEFER_MS) }), t0 + BackupPlan.MAX_DEFER_MS, core = setOf(key), zone = zone)
        assertEquals(listOf(key), capped.show.map { it.item.key })
        assertEquals("10 minutes late gets a note", t0, capped.show[0].lateFrom)
    }

    @Test
    fun `a repeating reminder shown here moves to its next run, so days with the PC off are covered`() {
        val first = at(2026, 11, 21, 8)
        var s = mirrored(reminder("tm_d", first, daily8))
        s = BackupPlan.onAlarm(s, first + BackupPlan.GRACE_MS, core = null, zone = zone).state
        val second = at(2026, 11, 22, 8)
        assertEquals(listOf("tm_d~$second"), s.items.map { it.key })
        assertEquals("tm_d~$second", s.items[0].timerId)
        s = BackupPlan.onAlarm(s, second + BackupPlan.GRACE_MS, core = null, zone = zone).state
        assertEquals(listOf("tm_d~$first", "tm_d~$second"), s.acks.map { it.key })
        assertEquals(listOf("tm_d~${at(2026, 11, 23, 8)}"), s.items.map { it.key })
    }

    @Test
    fun `found long after (phone was off) - shown silently with the due time`() {
        val s = mirrored(reminder("tm_a", t0))
        val out = BackupPlan.onAlarm(s, t0 + 7 * 3_600_000L, core = null, zone = zone)
        assertTrue(out.show[0].silent)
        assertEquals(t0, out.show[0].lateFrom)
    }

    @Test
    fun `quiet hours from the PC make the phone's own notice silent`() {
        val due = at(2026, 11, 20, 23)
        val s = BackupPlan.withQuiet(mirrored(reminder("tm_a", due)), QuietHours(enabled = true, start = "22:30", end = "07:00"))
        assertTrue(BackupPlan.onAlarm(s, due + BackupPlan.GRACE_MS, null, zone).show[0].silent)
        val q = QuietHours(enabled = true, start = "22:30", end = "07:00")
        fun z(h: Int, m: Int) = ZonedDateTime.of(2026, 11, 20, h, m, 0, 0, zone)
        assertTrue(BackupPlan.inQuietHours(q, z(6, 59)))
        assertFalse(BackupPlan.inQuietHours(q, z(7, 0)))
        assertFalse(BackupPlan.inQuietHours(q, z(22, 29)))
        assertFalse(BackupPlan.inQuietHours(q.copy(enabled = false), z(23, 0)))
        assertTrue(BackupPlan.inQuietHours(QuietHours(true, "13:00", "14:00"), z(13, 30)))
        assertFalse(BackupPlan.inQuietHours(QuietHours(true, "13:00", "13:00"), z(13, 0)))
        // "Quiet hours until 7": quiet until then whatever the window says.
        val until = QuietHours(enabled = false, until = z(7, 0).toInstant().toEpochMilli())
        assertTrue(BackupPlan.inQuietHours(until, z(6, 59)))
        assertFalse(BackupPlan.inQuietHours(until, z(7, 0)))
    }

    @Test
    fun `offline snooze - a phone-only alarm on time, synced to core only while far enough off, kept if core refuses`() {
        var s = BackupState()
        val at = t0 + 10 * 60_000
        s = BackupPlan.snoozeLocally(s, SnoozeRequest.create("tm_a", 10, at), "reminder", "Bins", null)
        val item = s.items.single()
        assertTrue(item.local)
        assertEquals("phone-only: no grace period", at, BackupPlan.nextAlarm(s))
        assertEquals("a new PC list doesn't drop it", 1, BackupPlan.mirror(s, emptyList()).items.size)
        assertEquals(listOf(item.key), BackupPlan.snoozesToSync(s, t0).map { it.key })
        assertTrue("too close: stays on the phone", BackupPlan.snoozesToSync(s, at - 30_000).isEmpty())
        assertTrue(BackupPlan.snoozeSynced(s, item.key).items.isEmpty())
        val refused = BackupPlan.snoozeRefused(s, item.key)
        assertTrue(BackupPlan.snoozesToSync(refused, t0).isEmpty())
        assertEquals(1, refused.items.size)
        // Goes off on the phone, never reported to core (core never knew it).
        val out = BackupPlan.onAlarm(s, at, core = setOf("anything"), zone = zone)
        assertEquals(listOf("tm_a"), out.show.map { it.item.timerId })
        assertTrue(out.state.acks.isEmpty())
        assertTrue(out.state.items.isEmpty())
    }

    @Test
    fun `nextOccurrence matches core, across a DST change`() {
        // UK clocks go back on 25 Oct 2026: a daily 08:00 stays 08:00.
        val r = BackupPlan.nextOccurrence(daily8, at(2026, 10, 24, 9), null, zone)
        assertEquals(at(2026, 10, 25, 8), r)
        assertEquals(25 * 3_600_000L, r - at(2026, 10, 24, 8))
        // Weekdays: Friday 09:00 → Monday 08:00.
        assertEquals(at(2026, 11, 23, 8), BackupPlan.nextOccurrence(Repeat("weekdays", time = "08:00"), at(2026, 11, 20, 9), null, zone))
        // Weekly Sunday (0).
        assertEquals(at(2026, 11, 22, 18), BackupPlan.nextOccurrence(Repeat("weekly", days = listOf(0), time = "18:00"), t0, null, zone))
        // Interval keeps its grid.
        assertEquals(t0 + 90 * 60_000L, BackupPlan.nextOccurrence(Repeat("interval", everyMinutes = 30), t0 + 61 * 60_000L, t0, zone))
        // Monthly/yearly and every N weeks are the PC's to work out: the phone never guesses (it used to fire the next day).
        assertTrue(runCatching { BackupPlan.nextOccurrence(Repeat("monthly", time = "09:00"), t0, t0, zone) }.isFailure)
        assertTrue(runCatching { BackupPlan.nextOccurrence(Repeat("yearly", time = "09:00"), t0, t0, zone) }.isFailure)
        assertTrue(runCatching { BackupPlan.nextOccurrence(Repeat("weekly", days = listOf(5), time = "09:00", interval = 2), t0, t0, zone) }.isFailure)
    }

    @Test
    fun `old de-dup memory is pruned`() {
        val s = BackupState(shown = listOf(Shown("a~1", t0), Shown("b~1", t0 - BackupPlan.KEEP_SHOWN_MS - 1)))
        assertEquals(listOf("a~1"), BackupPlan.prune(s, t0).shown.map { it.key })
    }

    @Test
    fun `offline remind me - goes off on the phone, handed to core once (by key) while far enough off`() {
        val due = t0 + 2 * 3_600_000
        var s = BackupPlan.remindLocally(BackupState(), "Call Sam", due, "r1")
        val item = s.items.single()
        assertTrue(item.local && item.create)
        assertEquals("phone-r1~$due", item.key)
        assertEquals("phone-r1", item.timerId)
        assertEquals("phone-only: on time, no grace period", due, BackupPlan.nextAlarm(s))
        assertEquals("a new PC list keeps it", 1, BackupPlan.mirror(s, emptyList()).items.size)
        assertEquals(listOf(item.key), BackupPlan.remindersToHandOver(s, t0).map { it.key })
        assertTrue("not a snooze", BackupPlan.snoozesToSync(s, t0).isEmpty())
        assertTrue("too close: stays on the phone", BackupPlan.remindersToHandOver(s, due - 30_000).isEmpty())
        // Core took it: the phone's copy goes; core's own (mirrored) copy takes over the backup.
        val handed = BackupPlan.mirror(BackupPlan.handedOver(s, item.key), listOf(reminder("tm_new", due)))
        assertEquals(listOf("tm_new~$due"), handed.items.map { it.key })
        // The key stays the same across retries (core de-duplicates by it).
        assertEquals(item.key, BackupPlan.remindersToHandOver(s, t0 + 1).single().key)
        // Core refused: kept as a phone-only alarm, not offered again.
        val refused = BackupPlan.handOverRefused(s, item.key)
        assertTrue(BackupPlan.remindersToHandOver(refused, t0).isEmpty())
        assertEquals(1, refused.items.size)
        // PC never back in time: shown by the phone, never reported to core.
        val out = BackupPlan.onAlarm(s, due, core = null, zone = zone)
        assertEquals(listOf("Call Sam"), out.show.map { it.item.label })
        assertTrue(out.state.acks.isEmpty())
        assertTrue(out.state.items.isEmpty())
        s = out.state
        assertTrue(BackupPlan.remindersToHandOver(s, t0).isEmpty())
    }

    @Test
    fun `snoozing a phone-made reminder hands the snoozed copy over as a new reminder`() {
        val at = t0 + 30 * 60_000
        val s = BackupPlan.snoozeLocally(BackupState(), SnoozeRequest.create("phone-r1", 10, at), "reminder", "Call Sam", null)
        val item = s.items.single()
        assertNull("core never knew phone-r1: nothing to snooze there", item.syncFrom)
        assertTrue(item.create)
        assertEquals(listOf(item.key), BackupPlan.remindersToHandOver(s, t0).map { it.key })
        assertTrue(BackupPlan.snoozesToSync(s, t0).isEmpty())
    }

    @Test
    fun `lost snooze acknowledgement reuses the original key and deadline after a restart`() {
        val run = "repeating~$t0"
        for (absolute in listOf(null, t0 + 12_345_678L)) {
            val tap = SnoozeRequest.create(run, 10, absolute, now = t0)
            val first = tap.params(t0)
            assertEquals(absolute ?: t0 + 600_000L, tap.at)
            assertTrue(tap.key.isNotBlank())
            val fallback = BackupPlan.snoozeLocally(BackupState(), tap, "reminder", "Bins", null)
            val json = dev.jarvis.app.net.WireJson
            val restored = json.decodeFromString(BackupState.serializer(), json.encodeToString(BackupState.serializer(), fallback))
            val later = t0 + 90_000L
            val item = BackupPlan.snoozesToSync(restored, later).single()
            val retry = SnoozeRequest(requireNotNull(item.syncFrom), item.dueAt, item.key).params(later)
            for (field in listOf("id", "at", "key")) {
                assertTrue(first.containsKey(field))
                assertEquals(first[field], retry[field])
            }
            assertTrue(SnoozeRequest.create(run, 10, absolute, t0).key != tap.key)
        }
    }
}
