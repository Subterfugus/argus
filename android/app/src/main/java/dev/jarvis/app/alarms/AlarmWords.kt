package dev.jarvis.app.alarms

import dev.jarvis.app.net.CalendarAlarmInfo
import dev.jarvis.app.net.Methods

/** How the calendar screen names an alarm entry, and how it's cancelled. Pure. */
object AlarmWords {
    fun kind(kind: String): String = when (kind) {
        "reminder" -> "Reminder"
        "timer" -> "Timer"
        "routine" -> "Routine"
        "call" -> "Call"
        CalendarAlarmInfo.PHONE_ALARM -> "Phone alarm"
        CalendarAlarmInfo.PHONE_TIMER -> "Phone timer"
        else -> "Alarm"
    }

    /** "Phone alarm · Gym", "Reminder · Call Mum", "Phone timer". */
    fun title(a: CalendarAlarmInfo): String = kind(a.kind) + (a.label.trim().takeIf { it.isNotEmpty() }?.let { " · $it" } ?: "")

    /** null while it's still to go off. */
    fun state(a: CalendarAlarmInfo): String? = when (a.state) {
        "fired" -> if (a.onPhone) "Went off" else "Done"
        "missed" -> "Missed while the PC was off"
        "cancelled" -> "Cancelled"
        "paused" -> "Paused"
        else -> null
    }

    /** Where it rings, in a line. */
    fun where(a: CalendarAlarmInfo): String =
        if (a.onPhone) "Rings in ${a.device?.takeIf { it.isNotBlank() } ?: "the phone"}'s clock app only."
        else "Argus on your PC sets this off."

    val CalendarAlarmInfo.cancellable: Boolean get() = state == CalendarAlarmInfo.PENDING && id.isNotBlank()

    /** The RPC that cancels it: alarms.cancel for a phone's, timers.cancel for the PC's own. Both take `{ id }`. */
    fun cancelMethod(a: CalendarAlarmInfo): String = if (a.onPhone) Methods.ALARMS_CANCEL else Methods.TIMERS_CANCEL
}
