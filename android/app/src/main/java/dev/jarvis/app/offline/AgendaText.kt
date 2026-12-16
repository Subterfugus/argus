package dev.jarvis.app.offline

import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.TextStyle
import java.util.Locale

/**
 * "What's on today", "what's tomorrow", "what's next", answered on the phone from the calendar events and
 * reminders it has saved. Pure.
 */
object AgendaText {
    data class Item(
        val title: String,
        val start: Long,
        val end: Long? = null,
        val allDay: Boolean = false,
        val reminder: Boolean = false,
        /** "alarm" or "timer": one in the phone's clock app (title = its label, or ""). */
        val alarm: String? = null,
    ) {
        val timed: Boolean get() = reminder || alarm != null
    }

    private const val MAX = 6

    /** What's on [date]. For today, only what hasn't finished yet (all-day events count all day). */
    fun day(items: List<Item>, date: LocalDate, now: Long, zone: ZoneId, h24: Boolean): String {
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val word = when (date) {
            today -> "today"
            today.plusDays(1) -> "tomorrow"
            else -> "on ${date.dayOfWeek.getDisplayName(TextStyle.FULL, Locale.ENGLISH)}"
        }
        val all = on(items, date, zone)
        val left = if (date == today) all.filter { it.allDay || endOf(it) > now || (it.timed && it.start >= now) } else all
        if (left.isEmpty()) {
            return if (all.isNotEmpty()) "Nothing else $word." else "Nothing on $word."
        }
        val events = left.filter { !it.timed }
        val reminders = left.filter { it.reminder }
        val alarms = left.filter { it.alarm != null }
        val parts = ArrayList<String>()
        if (events.isNotEmpty()) parts += "${word.replaceFirstChar { it.uppercase() }}: " + joined(events.map { describe(it, now, zone, h24) })
        if (reminders.isNotEmpty()) {
            val r = joined(reminders.map { "${it.title.ifBlank { "a reminder" }} at ${clock(it.start, zone, h24)}" })
            parts += if (events.isEmpty()) "${word.replaceFirstChar { it.uppercase() }}, reminders: $r" else "Reminders: $r"
        }
        if (alarms.isNotEmpty()) {
            val a = joined(alarms.map { alarmText(it, zone, h24) })
            parts += if (events.isEmpty() && reminders.isEmpty()) "${word.replaceFirstChar { it.uppercase() }}: $a" else a.replaceFirstChar { it.uppercase() }
        }
        return parts.joinToString(". ") + "."
    }

    /** The next thing to start (an event or a reminder), with when. */
    fun next(items: List<Item>, now: Long, zone: ZoneId, h24: Boolean): String {
        val n = items.filter { !it.allDay && it.start > now }.minByOrNull { it.start }
            ?: return "Nothing coming up."
        val label = when {
            n.reminder -> "Reminder: ${n.title.ifBlank { "untitled" }}"
            n.alarm == AgendaKinds.TIMER -> if (n.title.isBlank()) "A timer ends" else "Timer: ${n.title}"
            n.alarm != null -> if (n.title.isBlank()) "An alarm" else "Alarm: ${n.title}"
            else -> n.title.ifBlank { "An event" }
        }
        return "Next: $label, ${whenText(n.start, now, zone, h24)}."
    }

    /** The items touching [date], all-day first, then by start. */
    fun on(items: List<Item>, date: LocalDate, zone: ZoneId): List<Item> {
        val a = date.atStartOfDay(zone).toInstant().toEpochMilli()
        val b = date.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
        return items.filter { e ->
            val end = endOf(e)
            if (end > e.start) e.start < b && end > a else e.start in a until b
        }.sortedWith(compareBy<Item>({ !it.allDay }, { it.start }, { it.title }))
    }

    private fun endOf(e: Item): Long = e.end?.takeIf { it > e.start } ?: if (e.allDay) e.start + 86_400_000L else e.start

    private fun describe(e: Item, now: Long, zone: ZoneId, h24: Boolean): String {
        val title = e.title.ifBlank { "An event" }
        return when {
            e.allDay -> "$title (all day)"
            e.start <= now && endOf(e) > now -> "$title until ${clock(endOf(e), zone, h24)}"
            else -> "$title at ${clock(e.start, zone, h24)}"
        }
    }

    /** "alarm at 7 am — Gym", "timer ends at 6:10 pm — Pasta". */
    private fun alarmText(e: Item, zone: ZoneId, h24: Boolean): String {
        val head = if (e.alarm == AgendaKinds.TIMER) "timer ends at" else "alarm at"
        return "$head ${clock(e.start, zone, h24)}" + (e.title.takeIf { it.isNotBlank() }?.let { " — $it" } ?: "")
    }

    object AgendaKinds {
        const val ALARM = "alarm"
        const val TIMER = "timer"
    }

    private fun joined(parts: List<String>): String {
        val shown = parts.take(MAX)
        val more = parts.size - shown.size
        val list = if (more > 0) shown + "$more more" else shown
        return when (list.size) {
            1 -> list[0]
            else -> list.dropLast(1).joinToString(", ") + " and " + list.last()
        }
    }

    /** "today at 3 pm", "tomorrow at 9:30 am", "on Friday at 6 pm", "on 3 December at 10 am". */
    fun whenText(at: Long, now: Long, zone: ZoneId, h24: Boolean): String {
        val d = Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val day = when {
            d == today -> "today"
            d == today.plusDays(1) -> "tomorrow"
            d.isBefore(today.plusDays(7)) -> "on " + d.dayOfWeek.getDisplayName(TextStyle.FULL, Locale.ENGLISH)
            else -> "on ${d.dayOfMonth} " + d.month.getDisplayName(TextStyle.FULL, Locale.ENGLISH)
        }
        return "$day at ${clock(at, zone, h24)}"
    }

    /** "9 am", "2:30 pm", or "14:30" on a 24-hour phone. */
    fun clock(at: Long, zone: ZoneId, h24: Boolean): String {
        val t = LocalDateTime.ofInstant(Instant.ofEpochMilli(at), zone)
        if (h24) return "%d:%02d".format(t.hour, t.minute)
        val h = if (t.hour % 12 == 0) 12 else t.hour % 12
        val ap = if (t.hour < 12) "am" else "pm"
        return if (t.minute == 0) "$h $ap" else "$h:%02d $ap".format(t.minute)
    }
}
