package dev.jarvis.app.service

import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId

/**
 * The Snooze buttons on a reminder or timer notification (Android shows at most three actions): 10 minutes,
 * 1 hour, and 9:00 the next morning ("Tomorrow": Samsung cuts "Tomorrow 9 am" to "Tomorrow…"). The PC takes
 * snoozes of 1 to 1440 minutes, so "the morning" is the next 9:00 that is between 2 and 24 hours away; between
 * 7:00 and 9:00 there is none, and the third button is 3 hours.
 */
object SnoozeChoices {
    data class Choice(val code: String, val label: String, /** When it goes off again, for "morning"; 0 = relative. */ val at: Long = 0L, val minutes: Int = 0)

    const val MAX_MINUTES = 1440
    private val MORNING: LocalTime = LocalTime.of(9, 0)

    fun choices(now: Long, zone: ZoneId = ZoneId.systemDefault()): List<Choice> = listOf(
        Choice("10m", "10 min", minutes = 10),
        Choice("1h", "1 hour", minutes = 60),
        morning(now, zone),
    )

    private fun morning(now: Long, zone: ZoneId): Choice {
        val t = Instant.ofEpochMilli(now).atZone(zone)
        val today = t.toLocalDate().atTime(MORNING).atZone(zone)
        val tomorrow = t.toLocalDate().plusDays(1).atTime(MORNING).atZone(zone)
        val todayMs = today.toInstant().toEpochMilli()
        val tomorrowMs = tomorrow.toInstant().toEpochMilli()
        return when {
            todayMs - now >= 2 * 3_600_000L -> Choice("morning", "9 am", at = todayMs)
            tomorrowMs - now <= MAX_MINUTES * 60_000L -> Choice("morning", "Tomorrow", at = tomorrowMs)
            else -> Choice("3h", "3 hours", minutes = 180)
        }
    }

    /** What to ask for: [minutes] from now, and for a "morning" choice the exact time ([at]). */
    data class Resolved(val minutes: Int, val at: Long?)

    /**
     * The snooze when the button is pressed at [now]. A "morning" choice whose time has passed (the notification
     * sat there) moves to the next morning; minutes are always 1..1440.
     */
    fun resolve(minutes: Int, at: Long, now: Long, zone: ZoneId = ZoneId.systemDefault()): Resolved {
        if (at <= 0L) return Resolved(minutes.coerceIn(1, MAX_MINUTES), null)
        val target = if (at - now in 60_000L..MAX_MINUTES * 60_000L) at else choices(now, zone)[2].let { if (it.at > 0) it.at else null }
            ?: return Resolved(180, null)
        return Resolved(((target - now + 59_999L) / 60_000L).toInt().coerceIn(1, MAX_MINUTES), target)
    }
}
