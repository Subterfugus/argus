package dev.jarvis.app.alarms

/**
 * How to turn off an alarm in the phone's clock app. Pure, unit-tested.
 *
 * AlarmClock.ACTION_DISMISS_ALARM finds the alarm by time, by label, or takes the next one. Clock apps (Google Clock)
 * only dismiss an alarm due within 24 hours, and for a repeating alarm they only skip its next ring, so a repeating
 * one opens the alarm list instead and says plainly that the user switches it off there.
 */
object AlarmCancel {
    enum class Mode { TIME, LABEL, NEXT, SHOW_LIST }

    data class Plan(val mode: Mode, val hour: Int? = null, val minute: Int? = null, val label: String? = null) {
        /** The clock app was asked to turn it off (not just shown the list). */
        val dismisses: Boolean get() = mode != Mode.SHOW_LIST
    }

    /** null: [hour] or [minute] out of range. [hour] is 24-hour. */
    fun plan(hour: Int?, minute: Int?, label: String?, repeating: Boolean): Plan? {
        if (hour != null && hour !in 0..23) return null
        if (minute != null && minute !in 0..59) return null
        val m = if (hour != null) minute ?: 0 else null
        val l = label?.trim()?.takeIf { it.isNotEmpty() }
        if (repeating) return Plan(Mode.SHOW_LIST, hour, m, l)
        return when {
            hour != null -> Plan(Mode.TIME, hour, m)
            l != null -> Plan(Mode.LABEL, label = l)
            else -> Plan(Mode.NEXT)
        }
    }

    /** "the 7:00 AM alarm", "the “Gym” alarm", "your next alarm". [clock] formats a 24-hour time. */
    fun what(p: Plan, clock: (Int, Int) -> String): String = when {
        p.hour != null -> "the ${clock(p.hour, p.minute ?: 0)} alarm"
        p.label != null -> "the “${p.label}” alarm"
        else -> "your next alarm"
    }

    /**
     * Clock apps that take ACTION_DISMISS_ALARM but only open their alarm list (seen on One UI 2026-12-04: Samsung's
     * clock shows the list and leaves the alarm on), so Argus says to switch it off there instead of claiming it.
     */
    private val LIST_ONLY = setOf("com.sec.android.app.clockpackage")

    fun listOnly(clockPackage: String?): Boolean = clockPackage in LIST_ONLY

    /** What to say once the clock app took the request; [listOnly]: that clock app only opens its list. */
    fun doneText(p: Plan, clock: (Int, Int) -> String, listOnly: Boolean = false): String = when {
        listOnly && p.mode != Mode.SHOW_LIST ->
            "Opened your alarms. Switch off ${what(p, clock)} there: this phone's clock app doesn't let Argus turn alarms off."
        else -> plainText(p, clock)
    }

    private fun plainText(p: Plan, clock: (Int, Int) -> String): String = when (p.mode) {
        Mode.SHOW_LIST -> {
            val which = when {
                p.hour != null -> "the ${clock(p.hour, p.minute ?: 0)} one"
                p.label != null -> "the “${p.label}” one"
                else -> "it"
            }
            "Opened your alarms — switch off $which there (the clock app only skips one ring of a repeating alarm)."
        }
        else -> "Asked the clock app to turn off ${what(p, clock)}."
    }

    fun notFoundText(p: Plan): String =
        if (p.mode == Mode.SHOW_LIST) "The clock app couldn't open your alarms." else "The clock app couldn't turn off alarms."
}
