package dev.jarvis.app.offline

import dev.jarvis.app.alarms.AlarmLog
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId

/**
 * Alarms and timers the phone sets itself even while the PC is connected ("set an alarm for 6:45", "wake me up at 7",
 * "timer for 10 minutes", "cancel my 7am alarm"): instant, and they work with the PC off. Anything that isn't plainly
 * one of these goes to the PC as before, so the match is strict: every word of the request has to be accounted for
 * (the time, the alarm words, a short label), and a day other than today or tomorrow, a repeat, or a second request
 * ("…and turn off the lights") sends it to the PC. Pure, table-tested.
 */
object QuickAlarms {

    /** The intent the phone handles itself, or null to send the request to the PC. */
    fun match(text: String, now: LocalDateTime, name: String? = null): PhoneIntent? {
        val intent = IntentParser.parse(text, now, name)
        val u = IntentParser.prepare(text, name)
        val n = IntentParser.numerize(u.low)
        when (intent) {
            is PhoneIntent.SetAlarm -> {
                // "Turn the alarm off at 7", "alarm off at 7": never a new alarm, whatever the parser made of it.
                if (TURNS_OFF.containsMatchIn(n)) return null
                if (!labelOk(intent.label)) return null
                if (!wordsOk(n, intent.label)) return null
                if (!dayOk(n, intent.hour, intent.minute, now)) return null
                if (!partOfDayOk(n, intent.hour)) return null
                return intent
            }
            is PhoneIntent.SetTimer -> {
                if (TURNS_OFF.containsMatchIn(n)) return null
                if (!labelOk(intent.label)) return null
                if (!wordsOk(n, intent.label)) return null
                if (Regex("\\b(?:tomorrow|tonight|today|morning|afternoon|evening|at)\\b").containsMatchIn(n)) return null
                // A clock time isn't a length ("timer for 7:30", "timer for 7 am"): the parser would make it 7 minutes.
                if (CLOCK_TIME.containsMatchIn(n)) return null
                // A length the parser read whole, with its unit: "timer for 10" (minutes? seconds?) asks the PC, as there.
                if (IntentParser.durationSeconds(n) != intent.seconds) return null
                return intent
            }
            is PhoneIntent.CancelAlarm -> {
                // Which alarm has to be said: "cancel my alarm" may mean a reminder on the PC, so the PC asks.
                if (intent.hour == null && intent.label == null) return null
                if (!labelOk(intent.label)) return null
                if (!wordsOk(n, intent.label)) return null
                if (Regex("\\b(?:tomorrow|tonight|today)\\b").containsMatchIn(n)) return null
                return intent
            }
            else -> return null
        }
    }

    /** Words that turn something off: never part of setting one. */
    private val TURNS_OFF = Regex("\\b(?:cancel|delete|remove|clear|off|disable|dismiss|kill|stop)\\b")

    private val CLOCK_TIME = Regex("\\d:\\d{2}\\b|\\d\\s*[ap]\\.?m\\b|\\b[ap]\\.m\\b|\\b[ap]m\\b|o'?clock|\\b(?:noon|midday|midnight)\\b")

    private val ALLOWED = setOf(
        // verbs and fillers
        "set", "make", "create", "add", "put", "start", "new", "please", "thanks", "thank", "you", "argus", "jarvis", "now", "for",
        "me", "us", "my", "the", "a", "an", "up", "get", "wake", "of",
        // what
        "alarm", "alarms", "timer", "timers", "countdown", "count", "down",
        // cancelling
        "cancel", "delete", "remove", "clear", "turn", "switch", "off", "disable", "dismiss", "kill",
        // when
        "at", "to", "by", "in", "from", "o'clock", "oclock", "am", "pm", "a.m", "p.m", "a.m.", "p.m.", "noon", "midday", "midnight",
        "half", "quarter", "past", "after", "till", "til", "before", "oh", "and",
        "hour", "hours", "hr", "hrs", "h", "minute", "minutes", "min", "mins", "m", "second", "seconds", "sec", "secs", "s",
        "couple", "few", "tomorrow", "tonight", "today", "this", "morning", "afternoon", "evening", "night",
        // labels
        "called", "named", "labeled", "labelled",
    )

    private val NUMBER = Regex("^\\d+(?:[:.]\\d{2})?(?:\\.\\d+)?(?:a\\.?m\\.?|p\\.?m\\.?|h|m|s|hrs?|mins?|secs?)?$|^\\d+h\\d+m?$|^\\d+m\\d+s?$")

    private val UNITS = setOf("hour", "hours", "hr", "hrs", "h", "minute", "minutes", "min", "mins", "m", "second", "seconds", "sec", "secs", "s")

    /** Every word is an alarm/time word, once the label is taken out. */
    internal fun wordsOk(n: String, label: String?): Boolean {
        var rest = " " + n.replace(Regex("[,;!?]"), " ") + " "
        if (label != null) {
            val l = " " + label.lowercase() + " "
            val at = rest.lastIndexOf(l)
            if (at < 0) return false
            rest = rest.substring(0, at) + " " + rest.substring(at + l.length)
        }
        val words = rest.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return false
        // "and" only inside a time or a length ("an hour and a half", "1 hour and 30 minutes"), never between requests.
        words.forEachIndexed { i, w ->
            if (w == "and") {
                val next = words.getOrNull(i + 1) ?: return false
                // "and a half" / "and a quarter", not "and a timer for 10 minutes".
                // "and 30 minutes" / "and 30s" is a length; "for 6:30 and 7" is a second alarm.
                val ok = (NUMBER.matches(next) && (Regex("[a-z]$").containsMatchIn(next) || words.getOrNull(i + 2) in UNITS)) ||
                    (next == "a" && words.getOrNull(i + 2) in setOf("half", "quarter"))
                if (!ok) return false
            }
        }
        return words.all { it in ALLOWED || NUMBER.matches(it) }
    }

    private val LABEL_STOP = Regex("\\b(?:and|then|also|tell|remind|text|call|email|message|every|each|weekdays?|weekends?|daily|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays)\\b")

    /** A short name for the alarm, not a second request or a day. */
    internal fun labelOk(label: String?): Boolean {
        if (label == null) return true
        val l = label.lowercase()
        if (l.split(" ").size > 5) return false
        return !LABEL_STOP.containsMatchIn(l)
    }

    /** "Tomorrow" / "tonight" / "today" said: the clock app's next ring at that time has to fall on that day. */
    internal fun dayOk(n: String, hour: Int, minute: Int, now: LocalDateTime): Boolean {
        val next = now.toLocalDate().atTime(hour, minute).let { if (it.isAfter(now)) it else it.plusDays(1) }
        val day = next.toLocalDate()
        return when {
            Regex("\\btomorrow\\b").containsMatchIn(n) -> day == now.toLocalDate().plusDays(1)
            Regex("\\b(?:today|tonight|this (?:morning|afternoon|evening))\\b").containsMatchIn(n) -> day == now.toLocalDate()
            else -> true
        }
    }

    private val PART_OF_DAY = Regex("\\d\\s*[ap]\\.?m\\b|\\b[ap]\\.?m\\b|\\b(?:noon|midday|midnight|morning|afternoon|evening|tonight|night|tomorrow)\\b")
    // Not the minutes of "6:15" (or "6.15"): that hour is 6, and the next 6:15 may well be the evening one.
    private val TWENTY_FOUR = Regex("(?<![:.\\d])\\b(?:1[3-9]|2[0-3])(?::\\d{2})?\\b")
    private val RELATIVE = Regex("\\bin (?:\\d|an?\\b|half\\b|a few\\b|a couple\\b)")

    /**
     * An alarm that rings in the afternoon or evening must have said so (pm, "evening", "tonight", 18:30). A bare
     * "set an alarm for 6:30" said at 10 am reads as 6:30 pm (the next one), but most alarms are for the morning, so
     * it goes to the PC, whose model checks which: the PC's own quick path does the same (core quick.ts alarmPlan),
     * and the guide says so. At night the next 6:30 is the morning one, so it stays on the phone.
     */
    internal fun partOfDayOk(n: String, hour: Int): Boolean =
        hour < 12 || PART_OF_DAY.containsMatchIn(n) || TWENTY_FOUR.containsMatchIn(n) || RELATIVE.containsMatchIn(n)

    // ── what to say ──

    /** "6:45 AM", or "18:45" on a phone set to 24-hour time. */
    fun clock(hour: Int, minute: Int, h24: Boolean = false): String =
        if (h24) "%02d:%02d".format(hour, minute)
        else "%d:%02d %s".format(if (hour % 12 == 0) 12 else hour % 12, minute, if (hour < 12) "AM" else "PM")

    /** "Alarm set for 6:45 AM." / "Gym alarm set for 6:45 AM." */
    fun alarmSet(hour: Int, minute: Int, label: String?, h24: Boolean = false): String =
        (label?.let { "“$it” alarm" } ?: "Alarm") + " set for ${clock(hour, minute, h24)}."

    /** "Timer, 10 minutes." / "Pasta timer, 1 hour 30 minutes." */
    fun timerSet(seconds: Int, label: String?): String =
        (label?.let { "$it timer" } ?: "Timer") + ", " + span(seconds) + "."

    fun span(seconds: Int): String {
        val h = seconds / 3600
        val m = seconds % 3600 / 60
        val s = seconds % 60
        fun part(v: Int, unit: String) = if (v == 0) null else "$v $unit${if (v == 1) "" else "s"}"
        return listOfNotNull(part(h, "hour"), part(m, "minute"), part(s, "second")).joinToString(" ").ifEmpty { "0 seconds" }
    }

    // ── the same time twice ──

    /** How long a refused duplicate stays refused-once: asked again within this, it's set (as on the PC). */
    const val AGAIN_MS = 15 * 60_000L

    data class Refused(val hour: Int, val minute: Int, val at: Long)

    /**
     * Whether a new alarm at [hour]:[minute] would be a second one at the same time: an alarm the phone already knows
     * at that clock time, unless the user was told so about this same time in the last [AGAIN_MS] (then it's meant).
     */
    fun isDuplicate(hour: Int, minute: Int, known: List<AlarmLog.Upcoming>, zone: ZoneId, refused: Refused?, now: Long): Boolean {
        if (refused != null && refused.hour == hour && refused.minute == minute && now - refused.at in 0 until AGAIN_MS) return false
        return known.any { u ->
            u.kind == AlarmLog.ALARM && Instant.ofEpochMilli(u.at).atZone(zone).let { it.hour == hour && it.minute == minute }
        }
    }

    fun duplicateText(hour: Int, minute: Int, h24: Boolean = false): String =
        "You already have an alarm at ${clock(hour, minute, h24)}. Say it again to set a second one."
}
