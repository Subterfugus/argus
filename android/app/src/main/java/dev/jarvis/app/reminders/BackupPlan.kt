package dev.jarvis.app.reminders

import dev.jarvis.app.net.CalendarAlert
import dev.jarvis.app.net.QuietHours
import dev.jarvis.app.net.Repeat
import dev.jarvis.app.net.TimerInfo
import dev.jarvis.app.net.TimerKinds
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlinx.serialization.Serializable

/**
 * The phone's backup for reminders and timers, so they still go off when the PC is asleep, off or out of
 * reach. Pure logic (no Android), unit-tested on the JVM; [Backups] does the storage, alarms and posting.
 *
 * Every pending timer/reminder the PC knows about is mirrored as one run, keyed "<id>~<dueAt>" like core's
 * notify.runKeys. Its backup goes off [GRACE_MS] after the due time. If core's notice for that run arrives
 * first, the backup is cancelled. If the backup goes off first, the phone asks core (when it can reach it)
 * whether the run is still waiting: still pending there = core is late (clock skew, PC just woke), so wait a
 * little; gone = core dealt with it. Only when core can't be reached does the phone show it itself, remember
 * the key (so core's late copy is dropped) and queue it for timers.delivered.
 *
 * Routines aren't mirrored: they run a prompt on the PC, which the phone can't do.
 *
 * Calendar alerts (calendar.alerts / calendar.updated) are mirrored the same way, as kind [CALENDAR] items keyed
 * by the alert's run key; the two sources replace only their own items.
 */
object BackupPlan {
    /** A backup goes off this long after the due time: core's own notice normally lands well before. */
    const val GRACE_MS = 90_000L

    /** Core reachable but still holding the run: check again this often… */
    const val RECHECK_MS = 60_000L

    /** …until this long after the due time, then show it anyway. */
    const val MAX_DEFER_MS = 10 * 60_000L

    /** Shown later than this after the due time: shown silently (it isn't news any more). */
    const val SILENT_AFTER_MS = 6 * 3_600_000L

    /** Keys of runs this phone showed are kept this long (de-duplication across a long PC outage). */
    const val KEEP_SHOWN_MS = 7 * 86_400_000L

    /** An offline snooze is handed to core only if it's at least this far off; nearer ones stay on the phone. */
    const val SYNC_LEAD_MS = 60_000L

    /** Kind of a mirrored calendar alert (not a core timer kind). */
    const val CALENDAR = "calendar"

    /** Item kinds with a backup. */
    private val BACKED = setOf(TimerKinds.TIMER, TimerKinds.REMINDER)

    fun runKey(id: String, dueAt: Long) = "$id~$dueAt"

    /** "<id>~<dueAt>" → (id, dueAt), or null. */
    fun parseRunKey(key: String): Pair<String, Long>? {
        val i = key.lastIndexOf('~')
        if (i <= 0) return null
        val due = key.substring(i + 1).toLongOrNull() ?: return null
        return key.substring(0, i) to due
    }

    /** When [item]'s alarm should go off. */
    fun alarmAt(item: BackupItem): Long = item.checkAt ?: if (item.local) item.dueAt else item.dueAt + GRACE_MS

    /** The earliest alarm, or null when there's nothing to back up. */
    fun nextAlarm(s: BackupState): Long? = s.items.minOfOrNull(::alarmAt)

    /**
     * Core's pending list (timers.list or timers.updated) replaces the mirrored runs. Phone-only items (offline
     * snoozes, tests) are kept; runs this phone already showed aren't backed up again.
     */
    fun mirror(s: BackupState, pending: List<TimerInfo>): BackupState {
        val shown = s.shown.mapTo(HashSet()) { it.key }
        val prev = s.items.associateBy { it.key }
        val mirrored = pending
            .filter { it.kind in BACKED && !it.paused && it.dueAt > 0 }
            .map { t ->
                val key = runKey(t.id, t.dueAt)
                BackupItem(
                    key = key,
                    timerId = if (t.repeat != null) key else t.id,
                    seriesId = t.id,
                    kind = t.kind,
                    label = t.label,
                    dueAt = t.dueAt,
                    repeat = t.repeat,
                    conversationId = t.conversationId,
                    checkAt = prev[key]?.checkAt,
                )
            }
            .filter { it.key !in shown }
        return s.copy(items = s.items.filter { it.local || it.kind == CALENDAR } + mirrored)
    }

    /** Core's pending calendar alerts replace the mirrored ones (timers and phone-only items are kept). */
    fun mirrorCalendar(s: BackupState, alerts: List<CalendarAlert>): BackupState {
        val shown = s.shown.mapTo(HashSet()) { it.key }
        val prev = s.items.associateBy { it.key }
        val mirrored = alerts
            .filter { it.dueAt > 0 && it.key.isNotBlank() && it.key !in shown }
            .map { a ->
                BackupItem(
                    key = a.key,
                    timerId = a.key,
                    seriesId = a.eventId,
                    kind = CALENDAR,
                    label = a.title,
                    dueAt = a.dueAt,
                    body = a.body,
                    checkAt = prev[a.key]?.checkAt,
                )
            }
        return s.copy(items = s.items.filter { it.local || it.kind != CALENDAR } + mirrored)
    }

    /** The run keys a core notice is about: notify.runKeys, or (older cores) worked out from its timerId. */
    fun keysOf(s: BackupState, runKeys: List<String>?, timerId: String?): Set<String> {
        if (!runKeys.isNullOrEmpty()) return runKeys.toSet()
        if (timerId.isNullOrBlank()) return emptySet()
        if (parseRunKey(timerId) != null && timerId.contains('~')) return setOf(timerId)
        // A one-off's notice carries its plain id.
        return (s.items.map { it.key } + s.shown.map { it.key }).filterTo(HashSet()) { parseRunKey(it)?.first == timerId }
    }

    /**
     * Core delivered a notice about these runs: cancel their backups. [suppress] = this phone already showed
     * every one of them itself, so the notice would be a duplicate.
     */
    fun coreNotice(s: BackupState, keys: Set<String>): NoticeOutcome {
        if (keys.isEmpty()) return NoticeOutcome(s, suppress = false)
        val shown = s.shown.mapTo(HashSet()) { it.key }
        return NoticeOutcome(s.copy(items = s.items.filterNot { !it.local && it.key in keys }), suppress = keys.all { it in shown })
    }

    /**
     * The alarm went off at [now]. [core] = what the PC said (null = couldn't reach it). Due items are shown,
     * deferred (core reachable and still holding the run) or dropped (core reachable and done with it).
     * A repeating item shown here moves on to its next run, so a PC that stays off for days is still covered.
     */
    fun onAlarm(s: BackupState, now: Long, core: Set<String>?, zone: ZoneId = ZoneId.systemDefault()): AlarmOutcome {
        val keep = ArrayList<BackupItem>()
        val show = ArrayList<ToShow>()
        val shown = ArrayList(s.shown)
        val acks = ArrayList(s.acks)
        val quiet = s.quiet?.let { inQuietHours(it, ZonedDateTime.ofInstant(Instant.ofEpochMilli(now), zone)) } ?: false
        for (item in s.items) {
            if (alarmAt(item) > now) {
                keep += item
                continue
            }
            if (!item.local && core != null) {
                if (item.key !in core) continue // core dealt with it (fired or cancelled)
                if (now < item.dueAt + MAX_DEFER_MS) {
                    keep += item.copy(checkAt = minOf(now + RECHECK_MS, item.dueAt + MAX_DEFER_MS))
                    continue
                }
            }
            val late = now - item.dueAt
            show += ToShow(item, lateFrom = if (late > GRACE_MS + 5 * 60_000L) item.dueAt else null, silent = quiet || late > SILENT_AFTER_MS)
            shown += Shown(item.key, now)
            if (!item.local) acks += Shown(item.key, now)
            if (!item.local && item.repeat != null) {
                val next = runCatching { nextOccurrence(item.repeat, maxOf(now, item.dueAt), item.dueAt, zone) }.getOrNull()
                if (next != null) {
                    val key = runKey(item.seriesId, next)
                    keep += item.copy(key = key, timerId = key, dueAt = next, checkAt = null)
                }
            }
        }
        return AlarmOutcome(prune(s.copy(items = keep, shown = shown, acks = acks), now), show)
    }

    /** Snooze on a notification while the PC is out of reach: a phone-only one-off, synced to core later. */
    fun snoozeLocally(s: BackupState, timerId: String, kind: String, label: String, conversationId: String?, at: Long, localId: String): BackupState {
        val key = "phone-$localId~$at"
        // A reminder made on this phone isn't on core to snooze: the snoozed copy is handed over as a new one.
        val phoneMade = timerId.startsWith("phone-")
        val item = BackupItem(
            key = key, timerId = timerId, seriesId = "", kind = kind, label = label, dueAt = at, conversationId = conversationId, local = true,
            syncFrom = if (phoneMade) null else timerId, create = phoneMade && kind == TimerKinds.REMINDER,
        )
        return s.copy(items = s.items + item)
    }

    /**
     * "Remind me…" said while the PC is out of reach: a phone-only reminder, handed to core later as a new one
     * (timers.create with [BackupItem.key] as the de-duplication key, so a retry never makes two).
     */
    fun remindLocally(s: BackupState, label: String, at: Long, localId: String, conversationId: String? = null): BackupState {
        val id = "phone-$localId"
        val item = BackupItem(key = "$id~$at", timerId = id, seriesId = "", kind = TimerKinds.REMINDER, label = label, dueAt = at, conversationId = conversationId, local = true, create = true)
        return s.copy(items = s.items + item)
    }

    /** Phone-made reminders to hand to core now (far enough off that core can take over its alarm). */
    fun remindersToHandOver(s: BackupState, now: Long): List<BackupItem> =
        s.items.filter { it.local && it.create && it.dueAt > now + SYNC_LEAD_MS }

    /** Core has it now (its copy is mirrored like any other): drop the phone's. */
    fun handedOver(s: BackupState, key: String): BackupState = s.copy(items = s.items.filterNot { it.key == key })

    /** Core refused it: keep it as a phone-only alarm and stop offering it. */
    fun handOverRefused(s: BackupState, key: String): BackupState =
        s.copy(items = s.items.map { if (it.key == key) it.copy(create = false) else it })

    /** Offline snoozes to hand to core now (far enough off that core can take over its alarm). */
    fun snoozesToSync(s: BackupState, now: Long): List<BackupItem> =
        s.items.filter { it.local && it.syncFrom != null && it.dueAt > now + SYNC_LEAD_MS }

    /** Core took over this offline snooze (its own item is now mirrored like any other). */
    fun snoozeSynced(s: BackupState, key: String): BackupState = s.copy(items = s.items.filterNot { it.key == key })

    /** Core refused it (e.g. the original was deleted): keep it as a phone-only alarm. */
    fun snoozeRefused(s: BackupState, key: String): BackupState =
        s.copy(items = s.items.map { if (it.key == key) it.copy(syncFrom = null) else it })

    /** Core answered timers.delivered (or doesn't know it): forget those keys. */
    fun acked(s: BackupState, keys: Collection<String>): BackupState {
        val k = keys.toSet()
        return s.copy(acks = s.acks.filterNot { it.key in k })
    }

    fun withQuiet(s: BackupState, q: QuietHours?): BackupState = if (s.quiet == q) s else s.copy(quiet = q)

    fun prune(s: BackupState, now: Long): BackupState = s.copy(
        shown = s.shown.filter { now - it.at < KEEP_SHOWN_MS }.takeLast(300),
        acks = s.acks.filter { now - it.at < KEEP_SHOWN_MS }.takeLast(200),
    )

    /** Same rule as core's inQuietHours: before [QuietHours.until], or [start, end) local time, wrapping past midnight; start == end = never. */
    fun inQuietHours(q: QuietHours, at: ZonedDateTime): Boolean {
        if (q.until != null && at.toInstant().toEpochMilli() < q.until) return true
        if (!q.enabled) return false
        fun mins(t: String) = (t.take(2).toIntOrNull() ?: 0) * 60 + (t.drop(3).take(2).toIntOrNull() ?: 0)
        val cur = at.hour * 60 + at.minute
        val a = mins(q.start)
        val b = mins(q.end)
        return if (a == b) false else if (a < b) cur in a until b else cur >= a || cur < b
    }

    /** Port of core's recurrence.nextOccurrence: the first run strictly after [after]. */
    fun nextOccurrence(r: Repeat, after: Long, anchor: Long?, zone: ZoneId = ZoneId.systemDefault()): Long {
        if (r.freq == "interval") {
            val step = (r.everyMinutes ?: 60).coerceIn(15, 1440) * 60_000L
            if (anchor == null || anchor > after) return after + step
            return anchor + ((after - anchor) / step + 1) * step
        }
        // Monthly/yearly repeats and every N days/weeks: only the PC works those out; never guess a wrong day.
        require(r.freq in setOf("daily", "weekdays", "weekly") && (r.interval ?: 1) <= 1) { "Repeat worked out on the PC." }
        val time = (r.time ?: "09:00").split(":")
        val hm = LocalTime.of(time[0].toInt(), time.getOrNull(1)?.toInt() ?: 0)
        val days = when (r.freq) {
            "weekdays" -> setOf(1, 2, 3, 4, 5)
            "weekly" -> r.days.orEmpty().toSet()
            else -> (0..6).toSet()
        }
        require(days.isNotEmpty()) { "This repeat has no days." }
        val base = Instant.ofEpochMilli(after).atZone(zone).toLocalDate()
        for (i in 0..8) {
            val d = base.plusDays(i.toLong())
            val at = d.atTime(hm).atZone(zone).toInstant().toEpochMilli()
            if (at > after && (d.dayOfWeek.value % 7) in days) return at
        }
        error("No next occurrence.")
    }
}

@Serializable
data class BackupItem(
    /** "<id>~<dueAt>" for a mirrored run; "phone-<uuid>~<at>" for a phone-only item. */
    val key: String,
    /** What the notification's Snooze sends core (core's notify.timerId for this run). */
    val timerId: String,
    /** Core's item id ("" for phone-only items). */
    val seriesId: String,
    val kind: String,
    val label: String,
    val dueAt: Long,
    val repeat: Repeat? = null,
    val conversationId: String? = null,
    /** Phone-only: goes off at [dueAt] itself; never mirrored from or reported to core. */
    val local: Boolean = false,
    /** Phone-only and unsynced: the timerId to snooze on core once it's reachable. */
    val syncFrom: String? = null,
    /** Core was reachable and still held the run: look again then. */
    val checkAt: Long? = null,
    /** Phone-only and made on the phone ("remind me…" offline): hand it to core as a new reminder. */
    val create: Boolean = false,
    /** Calendar alerts: the notification text core would send ("3:00 pm · Room 4"). */
    val body: String? = null,
)

@Serializable
data class Shown(val key: String, val at: Long)

@Serializable
data class BackupState(
    val items: List<BackupItem> = emptyList(),
    /** Runs this phone showed itself (de-duplication). */
    val shown: List<Shown> = emptyList(),
    /** Shown runs core hasn't been told about yet (timers.delivered). */
    val acks: List<Shown> = emptyList(),
    /** Core's quiet hours (from settings), so the phone's own notices respect them too. */
    val quiet: QuietHours? = null,
)

data class ToShow(val item: BackupItem, val lateFrom: Long?, val silent: Boolean)

data class AlarmOutcome(val state: BackupState, val show: List<ToShow>)

data class NoticeOutcome(val state: BackupState, val suppress: Boolean)
