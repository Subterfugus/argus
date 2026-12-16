package dev.jarvis.app.calendar

import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.CalendarRepeat
import dev.jarvis.app.net.Methods
import dev.jarvis.app.net.WireJson
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.TemporalAdjusters
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The phone's calendar, usable with the PC out of reach. Pure logic (no Android), unit-tested on the JVM;
 * [CalendarStore] keeps the state, talks to core and feeds the screen. Same shape as the lists' ListSync.
 *
 * State = the PC's events for a window around today as last seen ([CalState.server]) + changes made on the phone
 * and not yet on the PC ([CalState.ops], in order). The screen shows [view]: the server copy with the changes on
 * top. Every change goes through the queue, online or not; online it is sent at once.
 *
 * Rules when the queue reaches the PC:
 *  - A new event carries its local id ("local-…") as calendar.create's `key`, so a retry (an answer lost on the way
 *    back) returns the same event instead of making two. Later changes to it are re-pointed at the PC's id.
 *  - Changes to an event made on the phone and not yet sent are folded into its create; deleting it drops it.
 *  - Last write wins: creates, updates and deletes carry when the change was made (`at`) and the phone's clock as
 *    they're sent (`sentAt`); core keeps an event the PC changed after that (answers `kept`, and the copy is fetched
 *    again after the queue), never lets this phone's own earlier change beat its later one, and finds an occurrence
 *    named before this phone's own earlier edit moved or split the series (core/src/sync-order.ts, store.ts resolve).
 *  - Deleted on the PC stays deleted: core refuses a change to an event it no longer has, and the change is dropped.
 *  - Linked calendars are read-only: the screen never queues a change to one.
 */
object CalendarSync {
    const val LOCAL = "local-"

    fun isLocal(id: String?) = id != null && id.startsWith(LOCAL)

    // ───────────────────────────── what the screen shows ─────────────────────────────

    /** The server copy with the queued changes applied, in order, sorted by start. */
    fun view(s: CalState, zone: ZoneId = ZoneId.systemDefault()): List<CalendarEvent> =
        s.ops.fold(s.server) { acc, op -> apply(acc, op, s.from, s.to, zone) }.sortedWith(compareBy({ it.start }, { it.title }))

    /** Event ids with changes not on the PC yet. */
    fun pending(s: CalState): Set<String> = s.ops.mapTo(HashSet()) { it.eventId }

    /** [op] applied to [events] (also how the server copy is updated once the PC has taken it). */
    fun apply(events: List<CalendarEvent>, op: CalOp, from: Long, to: Long, zone: ZoneId): List<CalendarEvent> = when (op.kind) {
        CalKind.CREATE -> events + expand(op.eventId, op.fields, from, to, zone)
        CalKind.DELETE -> events.filterNot { matches(it, op) }
        else -> events.map { if (matches(it, op)) changed(it, op) else it }
    }

    /** Whether [e] is one of the occurrences [op] is about. */
    fun matches(e: CalendarEvent, op: CalOp): Boolean {
        // Alarms and reminders on the calendar are read-only: no queued edit ever touches one.
        if (e.alarm != null || e.eventId != op.eventId) return false
        val occ = e.occurrence ?: return true
        val target = op.occurrence ?: return true
        return when (op.scope) {
            CalScope.ONE -> occ == target
            CalScope.FOLLOWING -> occ >= target
            else -> true
        }
    }

    private fun changed(e: CalendarEvent, op: CalOp): CalendarEvent {
        val f = op.fields
        val series = e.repeat != null && op.scope != CalScope.ONE && op.scope != null
        var start = e.start
        var end = e.end
        if (series) {
            val by = op.moveBy ?: 0L
            start = e.start + by
            end = if (f.start != null && f.end != null) start + (f.end - f.start) else e.end?.plus(by)
        } else {
            if (f.start != null) {
                val len = (e.end ?: e.start) - e.start
                start = f.start
                end = f.end ?: (start + len)
            } else if (f.end != null) end = f.end
        }
        return e.copy(
            title = f.title ?: e.title,
            start = start,
            end = end,
            allDay = f.allDay ?: e.allDay,
            location = f.location ?: e.location,
            notes = f.notes ?: e.notes,
            alerts = f.alerts ?: e.alerts,
            repeat = when {
                op.scope == CalScope.ONE -> e.repeat
                f.stopRepeat -> null
                else -> f.repeat ?: e.repeat
            },
        )
    }

    /** A phone-made event's occurrences inside [from, to] (all of them when the window is unknown). */
    fun expand(eventId: String, f: CalFields, from: Long, to: Long, zone: ZoneId): List<CalendarEvent> {
        val start = f.start ?: return emptyList()
        val len = (f.end ?: start) - start
        val r = if (f.stopRepeat) null else f.repeat
        val lo = if (from > 0) from - len else Long.MIN_VALUE
        val hi = if (to > 0) to else Long.MAX_VALUE
        val times = if (r == null) listOf(start) else occurrences(start, r, lo, hi, zone)
        return times.map { t ->
            CalendarEvent(
                id = if (r == null) eventId else "$eventId:$t",
                feedId = "jarvis",
                title = f.title.orEmpty(),
                start = t,
                end = if (f.end != null) t + len else null,
                allDay = f.allDay == true,
                location = f.location?.takeIf { it.isNotBlank() },
                source = "jarvis",
                calendarName = "Argus",
                eventId = eventId,
                occurrence = if (r == null) null else t,
                repeat = r,
                notes = f.notes?.takeIf { it.isNotBlank() },
                alerts = f.alerts,
            )
        }
    }

    /**
     * Starts of a repeating event from [start] within [from, to], the way core expands its RRULE (weeks start on
     * Monday; a monthly date that doesn't exist that month is skipped; at most [max]).
     */
    fun occurrences(start: Long, r: CalendarRepeat, from: Long, to: Long, zone: ZoneId, max: Int = 500): List<Long> {
        val s = Instant.ofEpochMilli(start).atZone(zone)
        val time = s.toLocalTime()
        val d0 = s.toLocalDate()
        val until = r.until?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
        val iv = (r.interval ?: 1).coerceAtLeast(1).toLong()
        val out = ArrayList<Long>()
        var n = 0
        // false = stop
        fun emit(d: LocalDate): Boolean {
            if (until != null && d.isAfter(until)) return false
            val t = d.atTime(time).atZone(zone).toInstant().toEpochMilli()
            if (t < start) return true
            n++
            if (r.count != null && n > r.count) return false
            if (t > to) return false
            if (t >= from) out += t
            return out.size < max
        }
        var guard = 0
        when (r.freq) {
            "daily" -> {
                var d = d0
                while (guard++ < 20_000 && emit(d)) d = d.plusDays(iv)
            }
            "weekly" -> {
                val days = (r.days?.filter { it in 0..6 }?.takeIf { it.isNotEmpty() } ?: listOf(d0.dayOfWeek.value % 7)).toSet()
                var week = d0.with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))
                outer@ while (guard++ < 5_000) {
                    for (k in 0L..6L) {
                        val d = week.plusDays(k)
                        if (d.isBefore(d0) || (d.dayOfWeek.value % 7) !in days) continue
                        if (!emit(d)) break@outer
                    }
                    week = week.plusWeeks(iv)
                }
            }
            "monthly" -> {
                var m = 0L
                val first = d0.withDayOfMonth(1)
                while (guard++ < 2_400) {
                    val base = first.plusMonths(m * iv)
                    val d = if (r.nth != null) nthWeekday(base, d0.dayOfWeek, r.nth) else if (d0.dayOfMonth <= base.lengthOfMonth()) base.withDayOfMonth(d0.dayOfMonth) else null
                    if (d != null && !emit(d)) break
                    m++
                }
            }
            "yearly" -> {
                var y = 0L
                while (guard++ < 400) {
                    val year = d0.year + y * iv
                    val d = runCatching { LocalDate.of(year.toInt(), d0.month, d0.dayOfMonth) }.getOrNull()
                    if (d != null && !emit(d)) break
                    y++
                }
            }
        }
        return out
    }

    /** The [nth] (1..4, -1 = last) [wd] of [month]'s month. */
    fun nthWeekday(month: LocalDate, wd: DayOfWeek, nth: Int): LocalDate? = when {
        nth == -1 -> month.with(TemporalAdjusters.lastInMonth(wd))
        nth in 1..5 -> month.with(TemporalAdjusters.dayOfWeekInMonth(nth, wd)).takeIf { it.month == month.month }
        else -> null
    }

    // ───────────────────────────── queueing a change ─────────────────────────────

    /**
     * Queue [op], folded into what's already queued where that's safe. [inFlight] = the op being sent right now: it,
     * and any op sent before whose answer never came ([CalOp.sent]: it may be on the PC already), is never rewritten or
     * dropped. (A change folded into a create that had reached the PC was lost: the create sent again with the same
     * key returns the event as first made. A delete that dropped it left the event on the PC.)
     */
    fun enqueue(s: CalState, op: CalOp, inFlight: String? = null): CalState {
        val ops = s.ops
        fun keep(o: CalOp) = o.id == inFlight || o.sent
        if (op.kind == CalKind.CREATE) {
            if (op.fields.start == null) return s
            return s.copy(ops = ops + op)
        }
        val create = ops.indexOfFirst { it.kind == CalKind.CREATE && it.eventId == op.eventId && !keep(it) }
        val wholeSeries = op.scope == null || op.scope == CalScope.ALL
        if (create >= 0 && (wholeSeries || ops[create].fields.repeat == null)) {
            // Made on this phone and not sent yet: change (or drop) the create itself.
            if (op.kind == CalKind.DELETE) return s.copy(ops = ops.filterNot { it.eventId == op.eventId && !keep(it) })
            val c = ops[create]
            val f = op.fields
            val moved = if (c.fields.repeat != null && op.moveBy != null && c.fields.start != null) {
                val st = c.fields.start + op.moveBy
                CalFields(start = st, end = if (f.start != null && f.end != null) st + (f.end - f.start) else c.fields.end?.plus(op.moveBy))
            } else CalFields(start = f.start, end = f.end)
            val merged = c.fields.merge(f.copy(start = moved.start, end = moved.end))
            return s.copy(ops = ops.toMutableList().also { it[create] = c.copy(fields = merged) })
        }
        if (op.kind == CalKind.DELETE) {
            // Edits the delete makes moot.
            val rest = ops.filterNot { !keep(it) && it.kind == CalKind.UPDATE && it.eventId == op.eventId && (wholeSeries || (it.occurrence == op.occurrence && it.scope == op.scope)) }
            return s.copy(ops = rest + op)
        }
        val last = ops.lastOrNull()
        if (last != null && !keep(last) && last.kind == CalKind.UPDATE && last.eventId == op.eventId && last.occurrence == op.occurrence && last.scope == op.scope) {
            val moveBy = if (last.moveBy == null && op.moveBy == null) null else (last.moveBy ?: 0L) + (op.moveBy ?: 0L)
            return s.copy(ops = ops.dropLast(1) + last.copy(fields = last.fields.merge(op.fields), moveBy = moveBy, at = op.at))
        }
        if (op.fields == CalFields()) return s
        return s.copy(ops = ops + op)
    }

    // ───────────────────────────── sending ─────────────────────────────

    sealed interface Step {
        val op: CalOp

        data class Send(override val op: CalOp, val method: String, val params: JsonObject) : Step

        /** Nothing to send: it's about an event that never reached the PC. */
        data class Drop(override val op: CalOp, val why: String) : Step
    }

    /**
     * What to send for the first queued change; null = nothing queued. [sentAt] = the phone's clock now: sent beside
     * `at` so the PC can put `at` on its own clock (core 1.19.1; an older one ignores it, and `at` on a create). A
     * create carries `at` too, so this phone's next queued edit of the new event isn't taken for an older one.
     */
    fun next(s: CalState, sentAt: Long? = null): Step? {
        val op = s.ops.firstOrNull() ?: return null
        return when (op.kind) {
            CalKind.CREATE -> Step.Send(op, Methods.CALENDAR_CREATE, buildJsonObject {
                put("event", fieldsJson(op.fields))
                put("key", op.eventId)
                put("at", op.at)
                sentAt?.let { put("sentAt", it) }
            })
            else -> {
                if (isLocal(op.eventId)) return Step.Drop(op, "its event never reached the PC")
                val update = op.kind == CalKind.UPDATE
                Step.Send(op, if (update) Methods.CALENDAR_UPDATE else Methods.CALENDAR_DELETE, buildJsonObject {
                    put("eventId", op.eventId)
                    op.occurrence?.let { put("occurrence", it) }
                    op.scope?.let { put("scope", it) }
                    if (update) put("changes", fieldsJson(op.fields))
                    put("at", op.at)
                    sentAt?.let { put("sentAt", it) }
                })
            }
        }
    }

    /** Wire form of [f] (CalendarEventInput); `repeat: null` stops a repeat. */
    fun fieldsJson(f: CalFields): JsonObject = buildJsonObject {
        f.title?.let { put("title", it) }
        f.start?.let { put("start", it) }
        f.end?.let { put("end", it) }
        f.allDay?.let { put("allDay", it) }
        f.location?.let { put("location", it) }
        f.notes?.let { put("notes", it) }
        f.alerts?.let { a -> put("alerts", JsonArray(a.map { JsonPrimitive(it) })) }
        when {
            f.stopRepeat -> put("repeat", JsonNull)
            f.repeat != null -> put("repeat", WireJson.encodeToJsonElement(CalendarRepeat.serializer(), f.repeat))
        }
    }

    /**
     * The PC took [op]. [created] = calendar.create's event (its eventId replaces the local one); [kept] = the PC
     * changed the event after this change was made and kept its own version.
     */
    fun applied(s: CalState, op: CalOp, created: CalendarEvent? = null, kept: Boolean = false, zone: ZoneId = ZoneId.systemDefault()): CalState {
        var ops = s.ops.filterNot { it.id == op.id }
        var server = s.server
        if (op.kind == CalKind.CREATE) {
            val real = created?.eventId
            if (real != null) {
                ops = ops.map { if (it.eventId == op.eventId) it.copy(eventId = real) else it }
                server = server + expand(real, op.fields, s.from, s.to, zone)
            } else ops = ops.filterNot { it.eventId == op.eventId }
        } else if (!kept) {
            server = apply(server, op, s.from, s.to, zone)
        }
        return s.copy(server = server, ops = ops)
    }

    /** [opId] is about to be sent: from now on it may be on the PC even if no answer comes (see [enqueue]). */
    fun sending(s: CalState, opId: String): CalState =
        if (s.ops.none { it.id == opId && !it.sent }) s else s.copy(ops = s.ops.map { if (it.id == opId) it.copy(sent = true) else it })

    fun dropped(s: CalState, op: CalOp): CalState {
        var ops = s.ops.filterNot { it.id == op.id }
        if (op.kind == CalKind.CREATE) ops = ops.filterNot { it.eventId == op.eventId }
        return s.copy(ops = ops)
    }

    /** The PC's events for [from, to] (calendar.events). */
    fun onServer(s: CalState, events: List<CalendarEvent>, from: Long, to: Long, now: Long): CalState =
        s.copy(server = events, from = from, to = to, loaded = true, syncedAt = now)
}

object CalKind {
    const val CREATE = "create"
    const val UPDATE = "update"
    const val DELETE = "delete"
}

object CalScope {
    const val ONE = "one"
    const val FOLLOWING = "following"
    const val ALL = "all"
}

/** Event fields set by a change (null = unchanged). */
@Serializable
data class CalFields(
    val title: String? = null,
    val start: Long? = null,
    val end: Long? = null,
    val allDay: Boolean? = null,
    val location: String? = null,
    val notes: String? = null,
    val alerts: List<Int>? = null,
    val repeat: CalendarRepeat? = null,
    /** Stop repeating (sent as `repeat: null`). */
    val stopRepeat: Boolean = false,
) {
    /** These fields with [newer]'s on top. */
    fun merge(newer: CalFields) = CalFields(
        title = newer.title ?: title,
        start = newer.start ?: start,
        end = newer.end ?: end,
        allDay = newer.allDay ?: allDay,
        location = newer.location ?: location,
        notes = newer.notes ?: notes,
        alerts = newer.alerts ?: alerts,
        repeat = if (newer.stopRepeat) null else newer.repeat ?: repeat,
        stopRepeat = newer.stopRepeat || (stopRepeat && newer.repeat == null),
    )
}

/** One change made on the phone, waiting for the PC. */
@Serializable
data class CalOp(
    val id: String,
    val kind: String,
    /** The PC's event id, or a local one ("local-…") for an event made on the phone. */
    val eventId: String,
    /** Repeating events: the occurrence it was made on. */
    val occurrence: Long? = null,
    /** Repeating events: "one" | "following" | "all". */
    val scope: String? = null,
    val fields: CalFields = CalFields(),
    /** update of several occurrences: how far the edited one moved, so the others follow on screen. */
    val moveBy: Long? = null,
    /** When it was made (epoch ms, phone clock): last write wins against the PC's changes. */
    val at: Long,
    /** Sent at least once (its answer may have been lost): never rewritten or dropped by a later change. */
    val sent: Boolean = false,
)

@Serializable
data class CalState(
    val server: List<CalendarEvent> = emptyList(),
    /** The window the server copy covers (epoch ms). */
    val from: Long = 0,
    val to: Long = 0,
    val ops: List<CalOp> = emptyList(),
    /** The PC's calendar has been seen at least once. */
    val loaded: Boolean = false,
    val syncedAt: Long = 0,
)
