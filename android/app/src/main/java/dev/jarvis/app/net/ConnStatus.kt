package dev.jarvis.app.net

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/** The words for the connection state, shared by the status pill, Settings and the persistent notification. */
object ConnStatus {
    /** "9:12" today, "Tue 9:12" this week, "18 Nov" before that. */
    fun clock(ts: Long, now: Long, is24h: Boolean, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String {
        val t = Instant.ofEpochMilli(ts).atZone(zone)
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val days = ChronoUnit.DAYS.between(t.toLocalDate(), today)
        val time = DateTimeFormatter.ofPattern(if (is24h) "H:mm" else "h:mm a", locale).format(t)
        return when {
            days <= 0L -> time
            days < 7L -> DateTimeFormatter.ofPattern("EEE", locale).format(t) + " " + time
            else -> DateTimeFormatter.ofPattern("d MMM", locale).format(t)
        }
    }

    /** Short label for the status pill. */
    fun pill(s: ConnState, now: Long, is24h: Boolean): String = when (s) {
        is ConnState.Connected -> s.desktopName
        is ConnState.Connecting -> "Connecting"
        is ConnState.Offline -> when {
            s.needsRepair -> "Re-pair needed"
            s.since > 0 -> "Offline since " + clock(s.since, now, is24h)
            else -> "Offline"
        }
        is ConnState.Idle -> s.desktopName
        is ConnState.Rejected -> "Re-pair needed"
        ConnState.Unpaired -> "Not paired"
    }

    /** One line for the persistent notification. Changes only when something the user would care about changes. */
    fun notification(s: ConnState, now: Long, is24h: Boolean): String = when (s) {
        is ConnState.Connected -> "Connected to ${s.desktopName}"
        is ConnState.Connecting -> "Connecting to ${s.desktopName}…"
        is ConnState.Offline -> when {
            s.needsRepair -> "${s.desktopName}'s certificate changed. Open Argus to re-pair."
            s.since > 0 -> "${s.desktopName} offline since ${clock(s.since, now, is24h)} · phone actions only"
            else -> "${s.desktopName} is offline · phone actions only"
        }
        is ConnState.Rejected -> "Pairing expired. Open Argus to re-pair."
        is ConnState.Idle -> "Standing by"
        ConnState.Unpaired -> "Not paired with a PC"
    }

    /** The longer line in Settings. */
    fun detail(s: ConnState, now: Long, is24h: Boolean): String = when (s) {
        is ConnState.Connected -> "Connected via ${s.host}"
        is ConnState.Connecting -> "Connecting…"
        is ConnState.Offline -> buildString {
            append(if (s.since > 0) "Offline since ${clock(s.since, now, is24h)}" else "Offline")
            append(". ")
            append(s.reason.trimEnd('.'))
            append(".")
            if (!s.needsRepair) append(" Retrying.")
        }
        is ConnState.Idle -> "Standing by"
        is ConnState.Rejected -> "This phone's pairing was revoked."
        ConnState.Unpaired -> "Pair to use the full assistant."
    }
}
