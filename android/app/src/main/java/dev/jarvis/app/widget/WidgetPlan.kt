package dev.jarvis.app.widget

import dev.jarvis.app.net.CalendarEvent
import dev.jarvis.app.net.TimerKinds
import dev.jarvis.app.net.UserList
import dev.jarvis.app.reminders.BackupItem
import dev.jarvis.app.reminders.BackupPlan
import dev.jarvis.app.reminders.Backups
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.temporal.ChronoUnit
import java.util.Locale

/** What the home-screen widget shows: the next reminder, event or alarm. Pure, unit-tested. */
object WidgetPlan {
    enum class Kind { REMINDER, TIMER, EVENT, ALARM }

    data class Next(val kind: Kind, val title: String, val at: Long, val allDay: Boolean = false)

    /** How far ahead the widget looks. */
    const val HORIZON_MS = 7 * 24 * 60 * 60_000L

    /**
     * The soonest of: the phone's copies of reminders and timers ([backups]; calendar alerts are left to [events]),
     * timed events, and the phone's next alarm clock ([alarmAt]). An all-day event only shows when nothing timed is
     * due before the end of its day. The calendar's alarm entries (feed "alarms") aren't events here: pending ones are
     * already in [backups] or [alarmAt], and the rest (cancelled, past, another phone's) aren't this phone's next thing.
     */
    fun next(backups: List<BackupItem>, events: List<CalendarEvent>, alarmAt: Long?, now: Long, zone: ZoneId = ZoneId.systemDefault()): Next? {
        val until = now + HORIZON_MS
        val timed = buildList {
            for (b in backups) {
                if (b.kind == BackupPlan.CALENDAR || b.dueAt <= now || b.dueAt > until) continue
                if (b.key.startsWith(Backups.TEST_PREFIX) || b.timerId.startsWith(Backups.TEST_PREFIX)) continue
                val kind = when (b.kind) {
                    TimerKinds.TIMER -> Kind.TIMER
                    TimerKinds.REMINDER -> Kind.REMINDER
                    else -> continue
                }
                add(Next(kind, b.label.trim().ifBlank { if (kind == Kind.TIMER) "Timer" else "Reminder" }, b.dueAt))
            }
            for (e in events) {
                if (e.alarm != null || e.allDay || e.start <= now || e.start > until) continue
                add(Next(Kind.EVENT, e.title.trim().ifBlank { "Event" }, e.start))
            }
            if (alarmAt != null && alarmAt > now && alarmAt <= until) add(Next(Kind.ALARM, "Alarm", alarmAt))
        }.distinctBy { it.kind to it.at to it.title }
        val first = timed.minByOrNull { it.at }
        // All-day events still running today or starting later: shown only before anything timed that day.
        val allDay = events.asSequence()
            .filter { it.alarm == null && it.allDay && (it.end ?: (it.start + DAY)) > now && it.start <= until }
            .minByOrNull { it.start }
            ?.let { Next(Kind.EVENT, it.title.trim().ifBlank { "Event" }, maxOf(it.start, startOfDay(now, zone)), allDay = true) }
        if (allDay != null && (first == null || endOfDay(allDay.at, zone) <= first.at)) return allDay
        return first
    }

    /**
     * The system's next alarm clock, only when a clock app set it ([creator], from its show intent, is one of
     * [clockApps]). Any app may set one: on the test phone (2026-12-15) an ad-skipping app's 8:15 PM notification
     * showed as "Alarm" while the clock app had every alarm off. With no clock app found at all it's kept, as before.
     */
    fun clockAlarm(triggerAt: Long?, creator: String?, clockApps: Set<String>): Long? =
        triggerAt?.takeIf { clockApps.isEmpty() || creator in clockApps }

    /** "3:00 PM", "Tomorrow 8:00 AM", "Fri 8:00 AM", "Dec 3"; all-day: "Today", "Tomorrow", "Fri", "Dec 3". */
    fun whenText(n: Next, now: Long, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String {
        val at = Instant.ofEpochMilli(n.at).atZone(zone)
        val days = ChronoUnit.DAYS.between(Instant.ofEpochMilli(now).atZone(zone).toLocalDate(), at.toLocalDate())
        val time = at.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale))
        val day = when {
            days <= 0L -> if (n.allDay) "Today" else ""
            days == 1L -> "Tomorrow"
            days < 7 -> at.format(DateTimeFormatter.ofPattern("EEE", locale))
            else -> at.format(DateTimeFormatter.ofPattern("MMM d", locale))
        }
        return when {
            n.allDay -> day
            day.isEmpty() -> time
            days >= 7 -> day
            else -> "$day $time"
        }
    }

    /** The small line above the title: "Reminder · 3:00 PM". */
    fun caption(n: Next, now: Long, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String {
        val what = when (n.kind) {
            Kind.REMINDER -> "Reminder"
            Kind.TIMER -> "Timer"
            Kind.EVENT -> "Calendar"
            Kind.ALARM -> "Alarm"
        }
        return "$what · ${whenText(n, now, zone, locale)}"
    }

    /** When the widget should be redrawn next: just after the item passes, or at the next midnight (day names). */
    fun refreshAt(n: Next?, now: Long, zone: ZoneId = ZoneId.systemDefault()): Long {
        val midnight = endOfDay(now, zone) + 1_000
        val after = n?.let { if (it.allDay) endOfDay(it.at, zone) + 1_000 else it.at + 1_000 }
        return minOf(midnight, after ?: midnight).coerceAtLeast(now + 60_000)
    }

    /** The list the widget's + adds to: the one used last if it still exists, else the shopping list, else the first. */
    fun pickList(lists: List<UserList>, last: String?): UserList? =
        lists.firstOrNull { it.id == last }
            ?: lists.firstOrNull { it.name.contains("shop", ignoreCase = true) || it.name.contains("grocer", ignoreCase = true) }
            ?: lists.firstOrNull()

    private const val DAY = 24 * 60 * 60_000L
    private fun startOfDay(t: Long, zone: ZoneId) = Instant.ofEpochMilli(t).atZone(zone).toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli()
    private fun endOfDay(t: Long, zone: ZoneId) = Instant.ofEpochMilli(t).atZone(zone).toLocalDate().plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
}
