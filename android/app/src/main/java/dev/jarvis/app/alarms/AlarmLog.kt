package dev.jarvis.app.alarms

import dev.jarvis.app.net.CalendarAlarmInfo
import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.PhoneAlarmReport
import dev.jarvis.app.offline.AgendaText
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import kotlinx.serialization.Serializable

/** Alarms and timers the phone set or cancelled in its clock app while the PC was out of reach, not yet reported. */
@Serializable
data class AlarmLogState(val queue: List<PhoneAlarmReport> = emptyList())

/**
 * The phone's record of what it did in the clock app by itself (the offline assistant), so the PC can put it on the
 * calendar when it's back (alarms.report). When the PC itself asks for an alarm (phone_set_alarm), core records it
 * and nothing is queued here. Pure rules, unit-tested; [PhoneAlarms] is the Android side.
 */
object AlarmLog {
    const val SET = "set"
    const val CANCEL = "cancel"
    const val ALARM = "alarm"
    const val TIMER = "timer"

    /** Reports older than this are dropped unsent: by then they're history the PC doesn't need. */
    const val KEEP_MS = 14L * 86_400_000L
    const val MAX = 200

    fun setAlarm(key: String, at: Long, hour: Int, minute: Int, label: String?) =
        PhoneAlarmReport(key = key, action = SET, kind = ALARM, hour = hour, minute = minute, label = label.clean(), at = at)

    fun setTimer(key: String, at: Long, seconds: Int, label: String?) =
        PhoneAlarmReport(key = key, action = SET, kind = TIMER, seconds = seconds, label = label.clean(), at = at)

    /** No time = "the next alarm" (or the one with [label]). */
    fun cancelAlarm(key: String, at: Long, hour: Int?, minute: Int?, label: String?) = PhoneAlarmReport(
        key = key, action = CANCEL, kind = ALARM, hour = hour, minute = if (hour != null) minute ?: 0 else null,
        label = if (hour == null) label.clean() else null, at = at,
    )

    fun cancelTimer(key: String, at: Long) = PhoneAlarmReport(key = key, action = CANCEL, kind = TIMER, at = at)

    private fun String?.clean() = this?.trim()?.takeIf { it.isNotEmpty() }

    /** A key already queued is the same action: kept once, where it was. */
    fun add(s: AlarmLogState, r: PhoneAlarmReport, now: Long): AlarmLogState =
        if (s.queue.any { it.key == r.key }) prune(s, now) else prune(s.copy(queue = (s.queue + r).takeLast(MAX)), now)

    fun prune(s: AlarmLogState, now: Long): AlarmLogState {
        val kept = s.queue.filter { now - it.at < KEEP_MS }
        return if (kept.size == s.queue.size) s else s.copy(queue = kept)
    }

    /** What to send on connect: everything still fresh, oldest first. */
    fun toSend(s: AlarmLogState, now: Long): List<PhoneAlarmReport> = prune(s, now).queue.sortedBy { it.at }

    /** The PC took (or already had) [used]; an older PC that doesn't know alarms.report gets every [used] key too. */
    fun reported(s: AlarmLogState, used: Collection<String>): AlarmLogState {
        if (used.isEmpty()) return s
        val set = used.toHashSet()
        return s.copy(queue = s.queue.filter { it.key !in set })
    }

    // ── when they ring ──

    /** When a set alarm or timer goes off; null for a cancel. A one-off alarm rings at the next [hour]:[minute]. */
    fun ringsAt(r: PhoneAlarmReport, zone: ZoneId): Long? {
        if (r.action != SET) return null
        if (r.kind == TIMER) return r.seconds?.takeIf { it > 0 }?.let { r.at + it * 1000L }
        val h = r.hour ?: return null
        val m = r.minute ?: 0
        if (h !in 0..23 || m !in 0..59) return null
        val from = Instant.ofEpochMilli(r.at).atZone(zone)
        var t = from.toLocalDate().atTime(LocalTime.of(h, m)).atZone(zone)
        if (!t.isAfter(from)) t = t.plusDays(1)
        val days = r.days?.takeIf { it.isNotEmpty() }
        if (days != null) {
            var guard = 0
            while (t.dayOfWeek.value % 7 !in days && guard++ < 7) t = t.plusDays(1)
        }
        return t.toInstant().toEpochMilli()
    }

    /** An alarm or timer still to go off on this phone, from the calendar or this phone's own record. */
    data class Upcoming(val kind: String, val at: Long, val label: String?, val repeating: Boolean = false, val fromCalendar: Boolean = false)

    private fun clockOf(at: Long, zone: ZoneId): Pair<Int, Int> = Instant.ofEpochMilli(at).atZone(zone).let { it.hour to it.minute }

    /**
     * The phone's alarms and timers after [now]: the PC's calendar entries for phone alarms (pending only) plus what
     * this phone set offline and hasn't reported, less what it cancelled offline (a cancel turns off the first
     * matching ring after it, as the clock app does).
     */
    fun upcoming(calendar: List<CalendarEvent>, queue: List<PhoneAlarmReport>, now: Long, zone: ZoneId): List<Upcoming> {
        data class Ring(val u: Upcoming, val setAt: Long)
        val rings = ArrayList<Ring>()
        for (e in calendar) {
            val a = e.alarm ?: continue
            if (!a.onPhone || a.state != CalendarAlarmInfo.PENDING) continue
            val kind = if (a.kind == CalendarAlarmInfo.PHONE_TIMER) TIMER else ALARM
            rings += Ring(Upcoming(kind, e.start, a.label.ifBlank { null }, repeating = a.repeat != null, fromCalendar = true), Long.MIN_VALUE)
        }
        val sorted = queue.sortedBy { it.at }
        for (r in sorted) {
            if (r.action != SET) continue
            val at = ringsAt(r, zone) ?: continue
            rings += Ring(Upcoming(r.kind, at, r.label, repeating = !r.days.isNullOrEmpty()), r.at)
        }
        for (c in sorted) {
            if (c.action != CANCEL) continue
            val candidates = rings.filter { it.u.kind == c.kind && it.setAt < c.at && it.u.at > c.at }
            if (c.kind == TIMER) {
                rings.removeAll(candidates.toSet())
                continue
            }
            val hit = when {
                c.hour != null -> candidates.filter { clockOf(it.u.at, zone) == (c.hour to (c.minute ?: 0)) }
                c.label != null -> candidates.filter { it.u.label.equals(c.label, ignoreCase = true) }
                else -> candidates
            }.minByOrNull { it.u.at }
            if (hit != null) rings.remove(hit)
        }
        return rings.map { it.u }.filter { it.at > now }.sortedBy { it.at }
    }

    /**
     * A cancel said without am/pm ("cancel the 6:30 alarm"): the hour of an alarm the phone knows at that time, the
     * 12 hours later one when only that exists, else [hour] as parsed.
     */
    fun resolveHour(hour: Int, minute: Int, meridiemSaid: Boolean, known: List<Upcoming>, zone: ZoneId): Int {
        if (meridiemSaid || hour > 12 || hour == 0) return hour
        val times = known.filter { it.kind == ALARM }.map { clockOf(it.at, zone) }.toSet()
        if ((hour to minute) in times) return hour
        val other = (hour + 12) % 24
        return if ((other to minute) in times) other else hour
    }

    /** Whether the phone alarm a cancel names repeats (then the clock app only skips one ring of it). */
    fun repeats(known: List<Upcoming>, hour: Int?, minute: Int?, label: String?, zone: ZoneId): Boolean {
        val alarms = known.filter { it.kind == ALARM }
        val hit = when {
            hour != null -> alarms.firstOrNull { clockOf(it.at, zone) == (hour to (minute ?: 0)) }
            label != null -> alarms.firstOrNull { it.label.equals(label, ignoreCase = true) }
            else -> null
        }
        return hit?.repeating == true
    }

    // ── the offline agenda ──

    /**
     * Calendar entries and alarms for "what's on today" on the phone. PC reminders, timers, routines and calls on the
     * calendar are left out (the phone lists reminders from its own backup copy); phone alarms and timers are kept, as
     * alarms, with the ones set offline that the PC hasn't got yet.
     */
    fun agendaItems(calendar: List<CalendarEvent>, queue: List<PhoneAlarmReport>, zone: ZoneId): List<AgendaText.Item> {
        val events = calendar.filter { it.alarm == null }.map { AgendaText.Item(it.title, it.start, it.end, it.allDay) }
        // Past ones too: AgendaText leaves out what has gone by today.
        val alarms = upcoming(calendar, queue, Long.MIN_VALUE, zone).map { AgendaText.Item(it.label.orEmpty(), it.at, alarm = it.kind) }
        return events + alarms
    }
}
