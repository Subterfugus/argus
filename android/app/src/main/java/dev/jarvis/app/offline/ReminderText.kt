package dev.jarvis.app.offline

import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/** The one line that confirms a reminder set on the phone. */
object ReminderText {
    fun confirm(text: String, at: LocalDateTime, now: LocalDateTime, locale: Locale = Locale.getDefault()): String =
        "Reminder set for ${whenText(at, now, locale)}: $text."

    /** "5:00 PM", "5:00 PM tomorrow", "9:00 AM Friday", "9:00 AM on Dec 3". */
    fun whenText(at: LocalDateTime, now: LocalDateTime, locale: Locale = Locale.getDefault()): String {
        val time = at.format(DateTimeFormatter.ofPattern("h:mm a", locale))
        val days = ChronoUnit.DAYS.between(now.toLocalDate(), at.toLocalDate())
        return when {
            days <= 0L -> time
            days == 1L -> "$time tomorrow"
            days < 7L -> "$time ${at.format(DateTimeFormatter.ofPattern("EEEE", locale))}"
            else -> "$time on ${at.format(DateTimeFormatter.ofPattern("MMM d", locale))}"
        }
    }
}
