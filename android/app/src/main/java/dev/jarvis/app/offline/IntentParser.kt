package dev.jarvis.app.offline

import java.time.DayOfWeek
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.util.Locale
import kotlin.math.roundToInt

enum class MediaAction(val wire: String) {
    PLAY("play"), PAUSE("pause"), TOGGLE("toggle"), NEXT("next"), PREVIOUS("previous"),
    VOLUME_UP("volume_up"), VOLUME_DOWN("volume_down"), MUTE("mute"),
    ;

    companion object {
        fun fromWire(s: String?): MediaAction? = entries.firstOrNull { it.wire == s?.lowercase()?.trim() }
    }
}

enum class AgendaSpan { TODAY, TOMORROW, NEXT }

/** What an utterance asks the phone to do while the PC brain is unreachable. */
sealed interface PhoneIntent {
    data class SetTimer(val seconds: Int, val label: String? = null) : PhoneIntent
    data object CancelTimer : PhoneIntent
    /** [hour] is 0..23. */
    data class SetAlarm(val hour: Int, val minute: Int, val label: String? = null) : PhoneIntent
    /**
     * "Cancel my 7am alarm" ([hour] 0..23, [minute]), "cancel the alarm called gym" ([label]), or just "cancel my
     * alarm" (the next one). [meridiemSaid] = am/pm was clear, so [hour] needn't be checked against the alarms known.
     */
    data class CancelAlarm(val hour: Int? = null, val minute: Int? = null, val label: String? = null, val meridiemSaid: Boolean = true) : PhoneIntent
    data class Call(val who: String) : PhoneIntent
    /**
     * [alternatives] are other plausible (recipient, body) splits for "text alex jones hi":
     * the executor picks the first whose recipient resolves to a contact.
     */
    data class Text(val who: String, val body: String, val alternatives: List<Pair<String, String>> = emptyList()) : PhoneIntent
    data class OpenApp(val name: String) : PhoneIntent
    /** "Remind me at 5 to call Sam": [at] is local wall-clock time, [text] keeps the user's casing. */
    data class Remind(val at: LocalDateTime, val text: String) : PhoneIntent
    /** null = toggle */
    data class Flashlight(val on: Boolean?) : PhoneIntent
    data object Battery : PhoneIntent
    data class Dnd(val on: Boolean) : PhoneIntent
    data class Media(val action: MediaAction) : PhoneIntent
    data object FindPhone : PhoneIntent
    data object StopFinding : PhoneIntent
    data object Notifications : PhoneIntent
    data object Location : PhoneIntent
    data object TimeNow : PhoneIntent
    data object DateToday : PhoneIntent
    /**
     * "Add eggs and bread to my shopping list". [list] is the list as said (null = "the list"); [saidList] = the
     * word "list" was used (so it's surely a list, even one that doesn't exist yet). [whole] is everything that
     * was to be added, unsplit ("mac and cheese" may be one item).
     */
    data class ListAdd(val items: List<String>, val list: String?, val saidList: Boolean, val whole: String) : PhoneIntent
    /** "Take milk off the list" ([done] = false: removed) / "cross milk off" ([done] = true: ticked off). */
    data class ListRemove(val items: List<String>, val list: String?, val saidList: Boolean, val whole: String, val done: Boolean) : PhoneIntent
    /** "What's on my shopping list". */
    data class ListRead(val list: String?) : PhoneIntent
    /** "What's on today", "what's tomorrow", "what's next": from the calendar and reminders saved on the phone. */
    data class Agenda(val span: AgendaSpan) : PhoneIntent
    /** "Where did I park?": the spot saved on the phone. */
    data object ParkingWhere : PhoneIntent
    /** "I parked here": save the phone's position as the parking spot ([note]: "on level 3"). */
    data class ParkHere(val note: String? = null) : PhoneIntent
    /** "Navigate home", "directions to the station" ([mode]: walk, bike, transit; null = drive). */
    data class Navigate(val destination: String, val mode: String? = null) : PhoneIntent
    /** Understood the intent but a detail is missing; [prompt] says what. */
    data class Clarify(val prompt: String) : PhoneIntent
    data class Unknown(val text: String) : PhoneIntent
}

/**
 * Rule-based, on-device intent parser for phone actions. Deterministic, allocation-light,
 * no ML. Handles natural phrasings with number words ("ten minutes", "half past six"),
 * politeness/wake-word prefixes and original casing for message bodies.
 */
object IntentParser {

    /** [name]: the assistant's name (Settings.persona.name), taken off the start or end like "Argus" is. */
    fun parse(input: String, now: LocalDateTime = LocalDateTime.now(), name: String? = null): PhoneIntent {
        val u = prepare(input, name)
        if (u.low.isBlank()) return PhoneIntent.Unknown(input)
        val n = numerize(u.low)

        // "Remind me…" first ("remind me to text mom at 5", "remind me to check the timer at 6").
        // Explicit messaging verbs win over keyword rules ("text mom my battery is dying").
        return reminder(u, n, now)
            ?: text(u)
            ?: cancel(u.low, n, now)
            ?: timer(u.low, n)
            ?: alarm(u.low, n, now)
            ?: stopFinding(u.low)
            ?: findPhone(u.low)
            ?: battery(u.low)
            ?: flashlight(u.low)
            ?: dnd(u.low)
            ?: notifications(u.low)
            ?: parking(u)
            ?: location(u.low)
            ?: navigate(u)
            ?: agenda(u.low)
            ?: timeOrDate(u.low)
            ?: listRead(u.low)
            ?: listRemove(u)
            ?: listAdd(u)
            ?: call(u)
            ?: media(u.low)
            ?: openApp(u)
            ?: PhoneIntent.Unknown(input.trim())
    }

    // ───────────────────────────── Preparation ─────────────────────────────

    /** Original-casing text and its lowercase twin, index-aligned. */
    internal class Utterance(val orig: String, val low: String) {
        fun sliceOrig(range: IntRange): String = orig.substring(range.first, range.last + 1)
    }

    private val PREFIXES = listOf(
        Regex("^(?:hey|hi|hello|ok|okay|yo)[,!.\\s]+"),
        Regex("^(?:argus|jarvis)[,!.:\\s]+"),
        Regex("^(?:please|kindly|just|quickly)[,\\s]+"),
        Regex("^(?:can|could|would|will) you(?: please)?[,\\s]+"),
        Regex("^(?:i want|i need|i'd like|i would like)(?: you)? to\\s+"),
        Regex("^go ahead and\\s+"),
        Regex("^(?:and|so|um|uh|er|well|now)[,\\s]+"),
    )

    internal fun prepare(input: String, name: String? = null): Utterance {
        // The assistant's own name, said first ("Friday, set a timer") or last ("…, Friday"). "Argus" always counts.
        val wake = name?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() && it != "argus" && it.length <= 40 }
        val wakeLead = wake?.let { Regex("^" + Regex.escape(it) + "[,!.:\\s]+") }
        val wakeTail = wake?.let { Regex("[,\\s]+" + Regex.escape(it) + "$") }
        var o = input
            .replace('’', '\'').replace('‘', '\'')
            .replace('“', '"').replace('”', '"')
            .replace(Regex("\\s+"), " ")
            .trim()
            .trimEnd('.', '!', '?', ',', ';')
            .trim()
        var l = o.lowercase(Locale.ROOT)
        if (l.length != o.length) o = l
        if (wake != null && l == wake) return Utterance("", "")
        wakeTail?.find(l)?.let { m ->
            o = o.substring(0, m.range.first)
            l = l.substring(0, m.range.first)
        }
        val prefixes = if (wakeLead == null) PREFIXES else PREFIXES + wakeLead
        var changed = true
        while (changed) {
            changed = false
            for (re in prefixes) {
                val m = re.find(l) ?: continue
                val cut = m.range.last + 1
                o = o.substring(cut)
                l = l.substring(cut)
                changed = true
            }
        }
        if (l == "argus" || l == "jarvis") return Utterance("", "")
        return Utterance(o.trim(), l.trim())
    }

    private val TAIL = Regex("(?:[,\\s]+(?:please|for me|right now|now|thanks|thank you|argus|jarvis))+$")

    private fun cleanTail(s: String): String = s.replace(TAIL, "").trim().trimEnd(',', '.').trim()

    // ───────────────────────────── Numbers ─────────────────────────────

    private val UNITS = mapOf(
        "zero" to 0, "one" to 1, "two" to 2, "three" to 3, "four" to 4, "five" to 5, "six" to 6,
        "seven" to 7, "eight" to 8, "nine" to 9, "ten" to 10, "eleven" to 11, "twelve" to 12,
        "thirteen" to 13, "fourteen" to 14, "fifteen" to 15, "sixteen" to 16, "seventeen" to 17,
        "eighteen" to 18, "nineteen" to 19,
    )
    private val TENS = mapOf(
        "twenty" to 20, "thirty" to 30, "forty" to 40, "fourty" to 40, "fifty" to 50,
        "sixty" to 60, "seventy" to 70, "eighty" to 80, "ninety" to 90,
    )

    /** "twenty five" → "25", "six thirty" → "6 30", "one hundred and twenty" → "120". */
    internal fun numerize(s: String): String {
        val tokens = s.replace(Regex("(?<=[a-z])-(?=[a-z])"), " ").split(" ")
        val out = ArrayList<String>(tokens.size)
        var acc: Int? = null
        fun flush() {
            acc?.let { out += it.toString() }
            acc = null
        }
        var i = 0
        while (i < tokens.size) {
            val t = tokens[i]
            val unit = UNITS[t]
            val ten = TENS[t]
            val a = acc
            when {
                ten != null -> {
                    if (a != null && !(a >= 100 && a % 100 == 0)) flush()
                    acc = (acc ?: 0) + ten
                }
                unit != null -> {
                    val combinable = a != null && ((a >= 20 && a % 10 == 0 && a % 100 != 0) || (a >= 100 && a % 100 == 0))
                    if (a != null && !combinable) flush()
                    acc = (acc ?: 0) + unit
                }
                t == "hundred" && a != null -> acc = a * 100
                t == "and" && a != null && a >= 100 && a % 100 == 0 && i + 1 < tokens.size &&
                    (UNITS.containsKey(tokens[i + 1]) || TENS.containsKey(tokens[i + 1])) -> Unit
                else -> {
                    flush()
                    out += t
                }
            }
            i++
        }
        flush()
        return out.joinToString(" ")
    }

    /** A number or a length word the duration rules can't read, next to one they can. */
    private val STRAY_BEFORE = Regex("(?:\\d|\\b(?:weeks?|months?|years?|fortnights?|days?|$DUR))\\s*,?\\s*(?:and\\s+)?$")
    private val STRAY_AFTER = Regex("^\\s*,?\\s*(?:and\\s+)?(?:\\d|(?:weeks?|months?|years?|fortnights?)\\b|an?\\s+(?:half|quarter)\\b)")
    private val JOIN = Regex("^\\s*,?\\s*(?:and\\s+)?$")

    /**
     * The length said in [n] (already numerized) in seconds, or null if none. Read whole or not at all (review 1.19 #2,
     * as on the PC): the parts have to sit together ("1 hour 30 minutes", "1h30m", "a day and 2 hours"), and a number
     * or a length word left beside them ("an hour fifteen", "10 minutes 3", "1 week and 2 hours") or a second length
     * elsewhere ("10 minutes for pasta and 5 minutes for eggs") makes it null: summing what could be read set a timer
     * the user never asked for.
     */
    internal fun durationSeconds(n: String): Int? {
        var s = " $n "
        s = s.replace(Regex("\\b(?:an?|1) hour and a half\\b"), "90 minutes")
        s = s.replace(Regex("\\b(?:an?|1) minute and a half\\b"), "90 seconds")
        s = s.replace(Regex("\\bhalf (?:an?|1) hour\\b"), "30 minutes")
        s = s.replace(Regex("\\bhalf (?:an?|1) minute\\b"), "30 seconds")
        // "An hour and a quarter" was an hour (the quarter left over), "1 1/2 hours" 2 hours: read whole, as on the PC.
        s = s.replace(Regex("\\b(?:an?|1) hour and a quarter\\b"), "75 minutes")
        s = s.replace(Regex("\\b(\\d+) hours? and a quarter\\b"), "$1.25 hours")
        s = s.replace(Regex("\\b3 quarters (?:of )?(?:an? )?hour\\b"), "45 minutes")
        s = s.replace(Regex("\\b(\\d+)(?: 1/2| ?½)"), "$1.5")
        s = s.replace(Regex("\\b(?:an? )?quarter (?:of )?(?:an? )?hour\\b"), "15 minutes")
        s = s.replace(Regex("\\b(?:a )?couple (?:of )?(?=(?:hours?|minutes?|seconds?|mins?|secs?)\\b)"), "2 ")
        s = s.replace(Regex("\\b(?:a )?few (?=(?:hours?|minutes?|seconds?|mins?|secs?)\\b)"), "3 ")
        s = s.replace(Regex("\\b(?:a|an)\\s+(?=(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\\b)"), "1 ")
        s = s.replace(Regex("\\b(\\d+) and a half (hours?|minutes?|seconds?|mins?|hrs?)\\b"), "$1.5 $2")
        s = s.replace(Regex("\\b(\\d+) (hours?|minutes?|seconds?|mins?|hrs?) and a half\\b"), "$1.5 $2")
        s = s.replace(Regex("\\b(\\d+)h(\\d+)m?\\b"), "$1 hours $2 minutes")
        s = s.replace(Regex("\\b(\\d+)m(\\d+)s?\\b"), "$1 minutes $2 seconds")
        val re = Regex("(\\d+(?:\\.\\d+)?)\\s*(days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b")
        val parts = re.findAll(s).toList()
        if (parts.isEmpty()) return null
        for (i in 1 until parts.size) {
            if (!JOIN.matches(s.substring(parts[i - 1].range.last + 1, parts[i].range.first))) return null
        }
        if (STRAY_BEFORE.containsMatchIn(s.substring(0, parts.first().range.first))) return null
        if (STRAY_AFTER.containsMatchIn(s.substring(parts.last().range.last + 1))) return null
        var total = 0.0
        for (m in parts) {
            val v = m.groupValues[1].toDoubleOrNull() ?: return null
            val unit = m.groupValues[2]
            total += v * when {
                unit.startsWith("d") -> 86_400
                unit.startsWith("h") -> 3600
                unit.startsWith("m") -> 60
                else -> 1
            }
        }
        return if (total > 0) total.roundToInt() else null
    }

    // ───────────────────────────── Clock times ─────────────────────────────

    internal data class Clock(val hour: Int, val minute: Int, val meridiem: Char?)

    private const val MER = "\\s*(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)?"

    private fun mer(g: String?): Char? = when {
        g.isNullOrBlank() -> null
        g.trim().startsWith("a") -> 'a'
        g.trim().startsWith("p") -> 'p'
        else -> null
    }

    internal fun parseClock(raw: String): Clock? {
        // "5:30pm" → "5:30 pm": the minute rules below need a word boundary after the minutes.
        val n = raw.replace(Regex("(\\d)([ap])(\\.?m\\b)"), "$1 $2$3")
        Regex("\\b(?:noon|midday|12 noon)\\b").find(n)?.let { return Clock(12, 0, 'p') }
        Regex("\\bmidnight\\b").find(n)?.let { return Clock(12, 0, 'a') }
        Regex("\\b(half|quarter|\\d{1,2}) (?:minutes? )?(?:past|after) (\\d{1,2})\\b$MER").find(n)?.let { m ->
            val min = when (m.groupValues[1]) { "half" -> 30; "quarter" -> 15; else -> m.groupValues[1].toInt() }
            val h = m.groupValues[2].toInt()
            if (h in 0..23 && min in 0..59) return Clock(h, min, mer(m.groupValues[3]))
        }
        Regex("\\b(quarter|\\d{1,2}) (?:minutes? )?(?:to|till|til|before) (\\d{1,2})\\b$MER").find(n)?.let { m ->
            val before = if (m.groupValues[1] == "quarter") 15 else m.groupValues[1].toInt()
            var h = m.groupValues[2].toInt()
            if (h in 1..24 && before in 1..59) {
                h = if (h == 1) 12 else h - 1
                return Clock(h, 60 - before, mer(m.groupValues[3]))
            }
        }
        Regex("\\b(\\d{1,2})[:.](\\d{2})\\b$MER").find(n)?.let { m ->
            val h = m.groupValues[1].toInt()
            val min = m.groupValues[2].toInt()
            if (h in 0..23 && min in 0..59) return Clock(h, min, mer(m.groupValues[3]))
        }
        Regex("\\b(\\d{1,2}) oh (\\d)\\b$MER").find(n)?.let { m ->
            val h = m.groupValues[1].toInt()
            if (h in 0..23) return Clock(h, m.groupValues[2].toInt(), mer(m.groupValues[3]))
        }
        Regex("\\b(\\d{1,2}) (\\d{2})\\b(?! (?:hours?|minutes?|seconds?|mins?|secs?)\\b)$MER").find(n)?.let { m ->
            val h = m.groupValues[1].toInt()
            val min = m.groupValues[2].toInt()
            if (h in 0..23 && min in 10..59) return Clock(h, min, mer(m.groupValues[3]))
        }
        Regex("\\b(\\d{1,2})$MER\\s*o'?clock\\b").find(n)?.let { m ->
            val h = m.groupValues[1].toInt()
            if (h in 0..23) return Clock(h, 0, mer(m.groupValues[2]))
        }
        Regex("\\b(\\d{1,2})\\s*(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)(?=\\s|$)").find(n)?.let { m ->
            val h = m.groupValues[1].toInt()
            if (h in 1..12) return Clock(h, 0, mer(m.groupValues[2]))
        }
        Regex("\\b(\\d{3,4})\\b$MER").find(n)?.let { m ->
            val raw = m.groupValues[1]
            val h = raw.dropLast(2).toInt()
            val min = raw.takeLast(2).toInt()
            if (h in 0..23 && min in 0..59) return Clock(h, min, mer(m.groupValues[2]))
        }
        Regex("\\b(?:at|for|to|by) (\\d{1,2})\\b(?! (?:hours?|minutes?|seconds?|mins?|secs?)\\b)").find(n)?.let { m ->
            val h = m.groupValues[1].toInt()
            if (h in 0..23) return Clock(h, 0, null)
        }
        return null
    }

    private fun contextMeridiem(n: String, hour: Int): Char? = when {
        Regex("\\b(?:morning|tomorrow morning|this morning)\\b").containsMatchIn(n) -> 'a'
        Regex("\\b(?:afternoon|evening|tonight)\\b").containsMatchIn(n) -> if (hour == 12) 'a' else 'p'
        Regex("\\bnight\\b").containsMatchIn(n) -> if (hour in 1..4 || hour == 12) 'a' else 'p'
        else -> null
    }

    /** Resolve a spoken clock time to 24h, choosing the next occurrence when am/pm is unstated. */
    internal fun to24h(c: Clock, n: String, now: LocalDateTime, wake: Boolean): Pair<Int, Int> {
        val h = c.hour
        val m = c.minute
        if (h > 12 || h == 0) return (h % 24) to m
        val meridiem = c.meridiem ?: contextMeridiem(n, h)
        if (meridiem == 'a') return (if (h == 12) 0 else h) to m
        if (meridiem == 'p') return (if (h == 12) 12 else h + 12) to m
        if (wake && h in 3..11) return h to m
        val am = h % 12
        val pm = am + 12
        val nowMin = now.hour * 60 + now.minute
        fun until(hh: Int): Int {
            val d = (hh * 60 + m - nowMin + 1440) % 1440
            return if (d == 0) 1440 else d
        }
        return (if (until(am) <= until(pm)) am else pm) to m
    }

    // ───────────────────────────── Rules ─────────────────────────────

    private val CANCEL_VERB = "(?:cancel|stop|dismiss|delete|remove|clear|end|kill|turn off|switch off|silence|shut off|disable)"

    /** "Turn my 7am alarm off", "switch the timer off": the verb split round what it turns off. */
    private val OFF_AT_END = Regex("^(?:turn|switch|shut)\\b.*\\boff$")

    private fun cancel(l: String, n: String, now: LocalDateTime): PhoneIntent? {
        val offAtEnd = OFF_AT_END.containsMatchIn(l)
        if (Regex("^$CANCEL_VERB\\b.*\\btimers?\\b").containsMatchIn(l) || (offAtEnd && Regex("\\btimers?\\b").containsMatchIn(l))) return PhoneIntent.CancelTimer
        if (!Regex("^$CANCEL_VERB\\b.*\\balarms?\\b").containsMatchIn(l) && !(offAtEnd && Regex("\\balarms?\\b").containsMatchIn(l))) return null
        // "All my alarms" isn't something the clock app can be asked: the next one, as before.
        if (Regex("\\b(?:all|every)\\b").containsMatchIn(l)) return PhoneIntent.CancelAlarm()
        Regex("\\b(?:called|named|labell?ed)\\s+(?:the\\s+|my\\s+)?(.+)$").find(n)?.let { m ->
            val label = cleanTail(m.groupValues[1]).removeSuffix(" alarm").trim()
            if (label.isNotBlank()) return PhoneIntent.CancelAlarm(label = capitalizeFirst(label))
        }
        val clock = parseClock(n) ?: return PhoneIntent.CancelAlarm()
        val said = clock.meridiem != null || clock.hour > 12 || clock.hour == 0 || contextMeridiem(n, clock.hour) != null
        // Unclear am/pm: the next time the clock shows it (as when it was set); the phone then checks the alarms it knows.
        val (hour, minute) = to24h(clock, n, now, wake = false)
        return PhoneIntent.CancelAlarm(hour, minute, meridiemSaid = said)
    }

    private val TIMER_FILLER = setOf(
        "set", "start", "create", "make", "begin", "a", "an", "the", "new", "me", "up", "please",
        "hour", "hours", "minute", "minutes", "min", "mins", "second", "seconds", "sec", "secs", "and", "half", "quarter",
    )

    private fun timer(l: String, n: String): PhoneIntent? {
        val isTimer = Regex("\\b(?:timer|count ?down)\\b").containsMatchIn(l) ||
            Regex("^(?:time|countdown) (?:me )?(?:for )?\\d").containsMatchIn(n)
        if (!isTimer) return null
        if (Regex("^(?:how|what|when|which|is|are|do|does|have)\\b").containsMatchIn(l)) return null
        var secs = durationSeconds(n)
        // "Timer for 10": minutes, but only a bare number at the very end. Anywhere, it made "timer for 2 weeks" and
        // "timer for 1:30" a 2- and a 1-minute timer.
        if (secs == null) {
            Regex("\\b(?:for|of) (\\d+)[.!]*\\s*$").find(n)?.let { secs = it.groupValues[1].toInt() * 60 }
        }
        val s = secs ?: return PhoneIntent.Clarify("How long should the timer be?")
        if (s > 24 * 3600) return PhoneIntent.Clarify("Timers can run for up to 24 hours. How long should it be?")

        var label: String? = null
        Regex("\\b(?:called|named|labell?ed)\\s+(?:the\\s+|my\\s+)?(.+)$").find(n)?.let { label = it.groupValues[1] }
        if (label == null) {
            Regex("\\b(?:hours?|minutes?|seconds?|mins?|secs?|hrs?)\\s+(?:for|to)\\s+(?:the\\s+|my\\s+)?(.+)$").find(n)
                ?.let { label = it.groupValues[1] }
        }
        if (label == null) {
            val idx = n.indexOf("timer")
            if (idx > 0) {
                val words = n.substring(0, idx).trim().split(" ")
                    .filter { it.isNotBlank() && it !in TIMER_FILLER && it.toDoubleOrNull() == null }
                if (words.isNotEmpty() && words.size <= 3) label = words.joinToString(" ")
            }
        }
        return PhoneIntent.SetTimer(s, label?.let(::cleanTail)?.takeIf { it.isNotBlank() && durationSeconds(it) == null }?.let(::capitalizeFirst))
    }

    private fun alarm(l: String, n: String, now: LocalDateTime): PhoneIntent? {
        val wake = Regex("\\bwake (?:me|us)\\b|\\bwake up\\b|\\bget me up\\b").containsMatchIn(l)
        if (!wake && !Regex("\\balarm\\b").containsMatchIn(l)) return null
        if (Regex("^(?:what|when|which|do i|have i|is there|are there|show|list)\\b").containsMatchIn(l)) return null

        val relative = Regex("\\bin \\d|\\bin (?:an?|half|a couple|a few)\\b|\\bfrom now\\b").containsMatchIn(n)
        val (hour, minute) = if (relative) {
            val secs = durationSeconds(n) ?: return PhoneIntent.Clarify("What time should I set the alarm for?")
            // An alarm is set to the minute and rings within a day: under a minute it can land on the minute just gone
            // (the clock app then rings tomorrow), and a day or more rings on the wrong day.
            if (secs < 60 || secs > 86_340) return PhoneIntent.Clarify("What time should I set the alarm for?")
            val t = now.plusSeconds(secs.toLong())
            t.hour to t.minute
        } else {
            val clock = parseClock(n) ?: return PhoneIntent.Clarify("What time should I set the alarm for?")
            to24h(clock, n, now, wake)
        }
        var label: String? = null
        Regex("\\b(?:called|named|labell?ed)\\s+(?:the\\s+|my\\s+)?(.+)$").find(n)?.let { label = it.groupValues[1] }
        if (label == null) {
            Regex("(?:\\d|am|pm|a\\.m|p\\.m|noon|midnight|o'clock|morning|tomorrow|tonight)\\.?\\s+(?:to|so i can|for)\\s+(?:the\\s+|my\\s+)?([a-z][a-z' ]+)$")
                .find(n)?.let { label = it.groupValues[1] }
        }
        return PhoneIntent.SetAlarm(hour, minute, label?.let(::cleanTail)?.takeIf { it.isNotBlank() && !onlyWhen(it) }?.let(::capitalizeFirst))
    }

    private val WHEN_WORDS = setOf("tomorrow", "tonight", "today", "this", "the", "morning", "afternoon", "evening", "night", "in")

    /** "For tomorrow", "for the morning": when it rings, not a name for the alarm. */
    private fun onlyWhen(label: String): Boolean = label.split(" ").filter { it.isNotBlank() }.all { it in WHEN_WORDS }

    // ───────────────────────────── Reminders ─────────────────────────────

    private val REMIND_LEAD = Regex(
        "^(?:remind (?:me|us)|(?:set|create|add|make|schedule) (?:me )?(?:up )?(?:a |an )?reminder|new reminder|reminder)\\b(?: for me\\b)?",
    )
    private const val DUR = "(?:hours?|hrs?|minutes?|mins?|seconds?|secs?)"
    private const val AMOUNT = "(?:(?:an? )?quarter (?:of )?(?:an? )?hour|(?:an?|half an?|a couple of|a few|\\d+(?:\\.\\d+)?(?: 1/2)?)(?: and a half)? $DUR(?: and (?:a half|a quarter|\\d+ $DUR))?)"
    private val REL_IN = Regex("\\b(?:in|after) (?:about |around |roughly |another )?($AMOUNT)\\b")
    private val REL_FROM_NOW = Regex("\\b($AMOUNT) from now\\b")
    private val REL_FOR = Regex("\\bfor ($AMOUNT)\\b")
    private const val WEEKDAY = "(monday|tuesday|wednesday|thursday|friday|saturday|sunday)"
    private const val PART = "(morning|afternoon|evening|night)"
    private const val MER_RE = "(?: ?(?:a\\.?m\\.?|p\\.?m\\.?))"
    private const val CLOCK_RE = "(noon|midday|midnight|(?:half|quarter|\\d{1,2}) (?:past|after|to|till) \\d{1,2}$MER_RE?|\\d{1,2}(?:[:.]\\d{2}| [1-5]\\d)?$MER_RE?(?: o'?clock)?)(?=\\s|$)(?! $DUR\\b)"
    /** "at 5" wins over "for 2" ("buy food for 2 dogs at 6"). */
    private val CLOCK_AT = Regex("\\b(?:at|@) (?:about |around )?$CLOCK_RE")
    private val CLOCK_BARE = Regex("\\b(\\d{1,2}(?:[:.]\\d{2})?$MER_RE|noon|midnight)(?=\\s|$)")
    private val CLOCK_LOOSE = Regex("\\b(?:by|around|for) (?:about )?$CLOCK_RE")

    /** A day the reminder names: [offset] days from today, or the next [weekday]. */
    internal data class Day(val offset: Int? = null, val weekday: DayOfWeek? = null, val next: Boolean = false, val word: String)

    private fun reminder(u: Utterance, n: String, now: LocalDateTime): PhoneIntent? {
        val lead = REMIND_LEAD.find(n) ?: return null
        var rest = " " + n.substring(lead.range.last + 1).trim() + " "
        val said = StringBuilder() // the time words, for am/pm context ("tomorrow morning at 7")
        fun cut(re: Regex): MatchResult? {
            val m = re.find(rest) ?: return null
            said.append(' ').append(m.value)
            rest = rest.substring(0, m.range.first) + " " + rest.substring(m.range.last + 1)
            return m
        }

        // "In an hour fifteen", "in 10 minutes 30 seconds", "10 minutes 30 seconds from now": the length runs on past what
        // the pattern read, and a reminder at part of it (with "15 to call Sam" as its words) would be wrong: ask instead.
        REL_IN.find(rest)?.let { m ->
            if (STRAY_AFTER.containsMatchIn(rest.substring(m.range.last + 1))) return PhoneIntent.Clarify("When should I remind you?")
        }
        REL_FROM_NOW.find(rest)?.let { m ->
            if (STRAY_BEFORE.containsMatchIn(rest.substring(0, m.range.first))) return PhoneIntent.Clarify("When should I remind you?")
        }
        var secs = cut(REL_IN)?.let { durationSeconds(it.groupValues[1]) } ?: cut(REL_FROM_NOW)?.let { durationSeconds(it.groupValues[1]) }
        var day: Day? = null
        var part: String? = null
        val tomorrow = cut(Regex("\\b(?:tomorrow|tmrw|tmr)(?: $PART)?\\b"))
        val tonight = if (tomorrow == null) cut(Regex("\\btonight\\b")) else null
        val thisPart = if (tomorrow == null && tonight == null) cut(Regex("\\bthis $PART\\b")) else null
        val today = if (tomorrow == null && tonight == null && thisPart == null) cut(Regex("\\btoday\\b")) else null
        val weekday = if (tomorrow == null && tonight == null && thisPart == null && today == null) {
            cut(Regex("\\b(?:on|this|next) $WEEKDAY(?: $PART)?\\b|^ $WEEKDAY(?: $PART)?\\b|\\b$WEEKDAY(?: $PART)?(?= at )"))
        } else {
            null
        }
        when {
            tomorrow != null -> {
                day = Day(offset = 1, word = "tomorrow")
                part = tomorrow.groupValues[1].ifEmpty { null }
            }
            tonight != null -> {
                day = Day(offset = 0, word = "tonight")
                part = "night"
            }
            thisPart != null -> {
                day = Day(offset = 0, word = "today")
                part = thisPart.groupValues[1]
            }
            today != null -> day = Day(offset = 0, word = "today")
            weekday != null -> {
                val g = weekday.groupValues
                val name = g[1].ifEmpty { g[3] }.ifEmpty { g[5] }
                part = g[2].ifEmpty { g[4] }.ifEmpty { g[6] }.ifEmpty { null }
                day = Day(weekday = DayOfWeek.valueOf(name.uppercase(Locale.ROOT)), next = weekday.value.trim().startsWith("next"), word = name)
            }
        }
        if (part == null) cut(Regex("\\bin the $PART\\b|\\bat (night)\\b"))?.let { part = it.groupValues[1].ifEmpty { it.groupValues[2] } }
        val clock = if (secs == null) (cut(CLOCK_AT) ?: cut(CLOCK_BARE) ?: cut(CLOCK_LOOSE))?.let { parseClock("at " + it.groupValues[1]) } else null
        if (secs == null && clock == null && day == null) secs = cut(REL_FOR)?.let { durationSeconds(it.groupValues[1]) }

        val text = taskText(u, rest)
        val s = secs
        val d = day
        val at: LocalDateTime = when {
            s != null -> now.plusSeconds(s.toLong()).withNano(0)
            clock != null -> resolveReminderTime(clock, d, part, now)
                ?: return PhoneIntent.Clarify("That time has already passed today. When should I remind you?")
            d != null -> return PhoneIntent.Clarify(if (d.offset == null) "What time on ${d.word.replaceFirstChar { it.uppercase() }}?" else "What time ${d.word}?")
            else -> return PhoneIntent.Clarify(if (text.isEmpty()) "What should I remind you about, and when?" else "When should I remind you?")
        }
        if (text.isEmpty()) return PhoneIntent.Clarify("What should I remind you about?")
        return PhoneIntent.Remind(at, text)
    }

    /** What's left after the time words, as the user said it: "to call Sam" → "Call Sam". */
    private fun taskText(u: Utterance, rest: String): String {
        var t = rest.replace(Regex("\\s+"), " ").trim()
        repeat(2) {
            t = t.replace(Regex("^(?:,\\s*)?(?:to|that|about|of|for|so (?:that )?i|i need to|i have to|i've got to|i must|i should|me to)\\s+"), "").trim()
        }
        t = t.replace(Regex("(?:\\s+(?:at|on|by|in|for|to|and))+$"), "").trim()
        t = cleanTail(t)
        if (t.isEmpty()) return ""
        // Back to the user's casing when the words are still there as said (numbers may have been rewritten).
        val i = u.low.indexOf(t)
        val orig = if (i >= 0) u.orig.substring(i, i + t.length) else t
        return capitalizeFirst(orig)
    }

    /**
     * When a reminder for clock time [c] goes off. No day: the next time the clock shows it, and a bare hour
     * 1–12 (no am/pm, no "morning"/"evening") is whichever of am/pm comes first ("at 5" at 6 pm is 5 am). A later
     * day ("tomorrow at 5", "on Friday at 9"): bare 7–11 is morning, 12 noon, 1–6 afternoon. "Today"/"tonight"
     * said outright and already past: null.
     */
    internal fun resolveReminderTime(c: Clock, day: Day?, part: String?, now: LocalDateTime): LocalDateTime? {
        val mer = c.meridiem ?: when (part) {
            "morning" -> 'a'
            "afternoon", "evening" -> 'p'
            "night" -> if (c.hour in 1..4 || c.hour == 12) 'a' else 'p'
            else -> null
        }
        fun h24(h: Int, m: Char): Int = if (m == 'a') (if (h == 12) 0 else h) else (if (h == 12) 12 else h + 12)
        val today = now.toLocalDate()
        fun at(date: LocalDate, h: Int): LocalDateTime = date.atTime(LocalTime.of(h % 24, c.minute))
        val laterDay = day != null && (day.offset == null || day.offset > 0)
        val hour: Int = when {
            c.hour > 12 || c.hour == 0 -> c.hour % 24
            mer != null -> h24(c.hour, mer)
            laterDay -> if (c.hour in 7..11) c.hour else h24(c.hour, 'p')
            else -> {
                // The next of am/pm: today, or tomorrow when both have passed.
                val next = listOf(h24(c.hour, 'a'), h24(c.hour, 'p'))
                    .flatMap { h -> listOf(at(today, h), at(today.plusDays(1), h)) }
                    .filter { it.isAfter(now) }
                    .min()
                if (day?.offset == 0 && next.toLocalDate() != today) return null
                return next
            }
        }
        return when {
            day == null -> at(today, hour).let { if (it.isAfter(now)) it else it.plusDays(1) }
            // "Tonight at 1" is after midnight.
            day.word == "tonight" && hour < 5 -> at(today.plusDays(1), hour)
            day.offset == 0 -> at(today, hour).takeIf { it.isAfter(now) }
            day.offset != null -> at(today.plusDays(day.offset.toLong()), hour)
            else -> {
                var ahead = (day.weekday!!.value - now.dayOfWeek.value + 7) % 7
                if (ahead == 0 && (day.next || !at(today, hour).isAfter(now))) ahead = 7
                at(today.plusDays(ahead.toLong()), hour)
            }
        }
    }

    private fun stopFinding(l: String): PhoneIntent? {
        val re = Regex(
            "^(?:please )?(?:stop|quit|end|silence) (?:the |that |my |your )?(?:phone )?(?:ringing|beeping|noise|sound)\\b|" +
                "^(?:please )?(?:stop|silence) (?:my |the )?phone(?: from)? ringing\\b|" +
                "^(?:ok |okay )?(?:i )?found (?:it|my phone|the phone)\\b|" +
                "^(?:you can )?stop now\\b",
        )
        return if (re.containsMatchIn(l)) PhoneIntent.StopFinding else null
    }

    private fun findPhone(l: String): PhoneIntent? {
        val re = Regex(
            "^(?:find|locate|ring|lost)\\b.*\\b(?:my |the )?(?:phone|mobile|cell)\\b|" +
                "\\bwhere(?:'s| is| did i put) my (?:phone|mobile|cell)\\b|" +
                "\\bmake (?:my |the )?(?:phone|mobile) (?:ring|beep|loud|make (?:a )?noise)\\b|" +
                "^i (?:can't|cannot|can not) find my (?:phone|mobile)",
        )
        return if (re.containsMatchIn(l)) PhoneIntent.FindPhone else null
    }

    private fun battery(l: String): PhoneIntent? {
        val re = Regex("\\bbattery\\b|\\bcharge level\\b|\\bhow much charge\\b|\\bpower level\\b|\\bam i charging\\b|\\bis (?:it|my phone) charging\\b")
        return if (re.containsMatchIn(l)) PhoneIntent.Battery else null
    }

    private val OFF_WORDS = Regex("\\b(?:off|disable|deactivate|kill|shut|stop|end|cancel|exit|leave)\\b")
    private val ON_WORDS = Regex("\\b(?:on|enable|activate|start|need (?:some )?light)\\b")

    private fun flashlight(l: String): PhoneIntent? {
        if (Regex("^lumos\\b").containsMatchIn(l)) return PhoneIntent.Flashlight(true)
        if (Regex("^nox\\b").containsMatchIn(l)) return PhoneIntent.Flashlight(false)
        if (!Regex("\\b(?:flash ?light|torch|flash)\\b").containsMatchIn(l)) return null
        if (Regex("\\btoggle\\b").containsMatchIn(l)) return PhoneIntent.Flashlight(null)
        return when {
            OFF_WORDS.containsMatchIn(l) -> PhoneIntent.Flashlight(false)
            ON_WORDS.containsMatchIn(l) -> PhoneIntent.Flashlight(true)
            else -> PhoneIntent.Flashlight(null)
        }
    }

    private fun dnd(l: String): PhoneIntent? {
        val mentions = Regex("\\b(?:do not disturb|don't disturb|dnd|d n d|focus mode|silent mode|quiet mode|quiet hours)\\b").containsMatchIn(l) ||
            Regex("^(?:silence|mute) (?:my |the )?phone\\b").containsMatchIn(l)
        if (!mentions) return null
        if (Regex("^don't disturb me\\b").containsMatchIn(l)) return PhoneIntent.Dnd(true)
        return PhoneIntent.Dnd(!OFF_WORDS.containsMatchIn(l))
    }

    private fun notifications(l: String): PhoneIntent? {
        val re = Regex(
            "\\bnotifications?\\b|\\bwhat did i miss\\b|\\bany (?:new )?(?:alerts|messages)\\b|" +
                "^(?:read|check|show)(?: me)? my (?:messages|texts|alerts)\\b|\\bdo i have any (?:new )?(?:messages|texts)\\b",
        )
        return if (re.containsMatchIn(l)) PhoneIntent.Notifications else null
    }

    private val PARKING_WHERE = Regex(
        "^where(?:'s| is)? ?(?:did i|have i|i)? ?(?:park(?:ed)?|leave|left)(?: (?:my|the) car)?\\b|" +
            "^where(?:'s| is) (?:my|the) car\\b|^(?:find|show me|show) (?:my|the) (?:car|parking spot|parking)\\b|" +
            "^where(?:'s| is) my parking(?: spot| space)?\\b",
    )
    private val PARK_HERE = Regex(
        "^(?:i (?:just |have |'ve )?parked|i've parked)(?: (?:here|the car|my car))?(?:\\s+(.+))?$|" +
            "^(?:remember|save|mark|note) (?:where i(?:'ve)? parked|my parking(?: spot| space)?|the parking spot|my (?:car|spot))(?: here)?(?:\\s+(.+))?$|" +
            "^(?:save|remember) parking(?:\\s+(.+))?$",
    )

    private fun parking(u: Utterance): PhoneIntent? {
        val l = u.low
        if (PARKING_WHERE.containsMatchIn(l)) return PhoneIntent.ParkingWhere
        val m = PARK_HERE.matchEntire(l) ?: return null
        val g = m.groups.drop(1).firstOrNull { it != null }
        val note = g?.let { cleanTail(u.sliceOrig(it.range)) }?.removePrefix("here")?.trim()?.takeIf { it.isNotBlank() }
        return PhoneIntent.ParkHere(note)
    }

    private const val NAV_MODE = "(?:(walking|cycling|bike|biking|transit|bus|train|driving) )?"
    private val NAVIGATE = listOf(
        Regex("^(?:start )?navigat(?:e|ion)(?: me)?(?: to)? (.+)$"),
        Regex("^(?:get |give me |show me )?$NAV_MODE(?:directions|route) (?:to|for) (.+)$"),
        Regex("^how (?:do|can) i get (?:to )?(.+)$"),
        Regex("^(?:take|get|drive|guide) me (home|to work)$"),
    )

    private fun navigate(u: Utterance): PhoneIntent? {
        for (re in NAVIGATE) {
            val m = re.matchEntire(u.low) ?: continue
            val destGroup = m.groups[m.groups.size - 1] ?: continue
            val mode = if (m.groups.size > 2) m.groups[1]?.value else null
            var dest = cleanTail(u.sliceOrig(destGroup.range)).replace(Regex("(?i)^to\\s+"), "").trim()
            val said = mode ?: Regex("\\b(?:on foot|walking|by bike|cycling|by bus|by train|by transit)$").find(dest.lowercase(Locale.ROOT))?.value
            dest = dest.replace(Regex("(?i)\\s+(?:on foot|walking|by bike|cycling|by bus|by train|by transit|by car|driving)$"), "").trim()
            if (dest.isBlank()) return PhoneIntent.Clarify("Where to?")
            return PhoneIntent.Navigate(dest, navMode(said))
        }
        return null
    }

    private fun navMode(s: String?): String? = when {
        s == null -> null
        s.contains("walk") || s.contains("foot") -> "walk"
        s.contains("cycl") || s.contains("bike") -> "bike"
        s.contains("transit") || s.contains("bus") || s.contains("train") -> "transit"
        else -> null
    }

    private fun location(l: String): PhoneIntent? {
        val re = Regex("^where am i\\b|^where are we\\b|\\bmy (?:current )?location\\b|\\bwhat (?:city|town) am i in\\b")
        return if (re.containsMatchIn(l)) PhoneIntent.Location else null
    }

    private fun timeOrDate(l: String): PhoneIntent? {
        if (Regex("^(?:what(?:'s| is) the time|what time is it|time\$|tell me the time|do you know the time|what's the time now)").containsMatchIn(l)) {
            return PhoneIntent.TimeNow
        }
        if (Regex("^(?:what(?:'s| is) (?:the |today's )?date|what day is (?:it|today)|what's today|today's date)").containsMatchIn(l)) {
            return PhoneIntent.DateToday
        }
        return null
    }

    // ───────────────────────────── Calendar and lists ─────────────────────────────

    private const val WHATS = "(?:what(?:'s| is)|whats)"
    private const val PLANNER = "(?:calendar|schedule|agenda|diary)"
    private val AGENDA_NEXT = Regex(
        "^$WHATS (?:up )?next(?: (?:on|in) (?:my |the )?$PLANNER)?$|^$WHATS coming up(?: next)?(?: (?:today|on my $PLANNER))?$|" +
            "^(?:$WHATS|when(?:'s| is)) my next (?:event|meeting|appointment|reminder|thing|call)$",
    )
    private val AGENDA_DAY = listOf(
        Regex("^$WHATS (?:on|planned|happening|going on|up|on (?:my |the )?$PLANNER)(?: for)? (today|tonight|tomorrow)$"),
        Regex("^$WHATS (?:(today|tomorrow)(?: look(?:ing)?)? like|(tomorrow))$"),
        Regex("^(?:$WHATS|how(?:'s| is)) my (?:day|$PLANNER)(?:(?: look(?:ing)?)? like)?(?: for)?(?: (today|tomorrow))?$"),
        Regex("^(?:what do i have|what have i got|what've i got|do i have anything|anything)(?: on| planned| going on)?(?: for)? (today|tonight|tomorrow)$"),
        Regex("^$WHATS on my $PLANNER$()"),
        Regex("^(?:what|how) does (today|tomorrow|my day) look(?:ing)? like$"),
    )

    private fun agenda(l: String): PhoneIntent? {
        if (AGENDA_NEXT.matches(l)) return PhoneIntent.Agenda(AgendaSpan.NEXT)
        for (re in AGENDA_DAY) {
            val m = re.matchEntire(l) ?: continue
            val day = m.groupValues.drop(1).firstOrNull { it.isNotEmpty() }
            return PhoneIntent.Agenda(if (day == "tomorrow") AgendaSpan.TOMORROW else AgendaSpan.TODAY)
        }
        return null
    }

    /** Things people add to that aren't lists: "add milk to my calendar" isn't for the phone to guess at. */
    private val NOT_LISTS = setOf(
        "calendar", "schedule", "agenda", "diary", "playlist", "queue", "cart", "basket", "favorites", "favourites",
        "contacts", "reminders", "reminder", "alarm", "alarms", "timer", "home screen", "notes", "note", "photos",
        "album", "library", "watch later", "spotify", "it", "that", "this", "silent", "speaker", "hold", "mute",
    )
    private const val OWNER = "(?:the |my |our |a |an )?"

    private fun listName(raw: String?): Pair<String?, Boolean>? {
        val n = cleanTail(raw?.trim().orEmpty())
        val said = n.endsWith(" list") || n == "list" || n.endsWith(" lists")
        val name = n.removeSuffix(" lists").removeSuffix(" list").trim().takeIf { it.isNotEmpty() && it != "list" && it != "lists" }
        if (name != null && !said && name in NOT_LISTS) return null
        if (name != null && name.split(' ').size > 4) return null
        return name to (said || raw == null)
    }

    private val ITEM_SPLIT = Regex("\\s*,\\s*(?:and\\s+|&\\s+)?|\\s+(?:and|&|plus)\\s+")
    private val ITEM_LEAD = Regex("(?i)^(?:some|a few|a couple of|a|an|the|more|another)\\s+")

    private fun items(whole: String): List<String> =
        whole.split(ITEM_SPLIT).map { it.replace(ITEM_LEAD, "").trim().trimEnd('.', ',') }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }

    private val LIST_ADD = Regex("^(?:add|put|stick|throw|pop|write|jot down|note down) (.+?) (?:to|on|onto|in|into) $OWNER(.+?)$")

    private fun listAdd(u: Utterance): PhoneIntent? {
        val m = LIST_ADD.find(u.low) ?: return null
        val (list, said) = listName(m.groupValues[2]) ?: return null
        // "add milk to shopping" or "… to the shopping list"; not "put the phone on charge".
        if (!said && list == null) return null
        val whole = cleanTail(u.sliceOrig(m.groups[1]!!.range)).replace(ITEM_LEAD, "")
        val items = items(whole)
        if (items.isEmpty()) return PhoneIntent.Clarify("What should I add?")
        return PhoneIntent.ListAdd(items.map(::capitalizeFirst), list, said, capitalizeFirst(whole))
    }

    private val LIST_REMOVE = listOf(
        Regex("^(take|cross|tick|check|strike|scratch|mark) (.+?) off(?: of)? $OWNER(.+)$"),
        Regex("^(take|cross|tick|check|strike|scratch) off (.+?) (?:from|on|of) $OWNER(.+)$"),
        Regex("^(remove|delete|drop) (.+?) from $OWNER(.+)$"),
        Regex("^(cross|tick|check|strike|scratch) off (.+)$()"),
        Regex("^(cross|tick|check|strike|scratch) (.+?) off$()"),
    )

    private fun listRemove(u: Utterance): PhoneIntent? {
        for (re in LIST_REMOVE) {
            val m = re.find(u.low) ?: continue
            val verb = m.groupValues[1]
            val rawList = m.groupValues[3].ifEmpty { null }
            val (list, said) = if (rawList == null) null to false else (listName(rawList) ?: return null)
            // "take the day off" isn't about a list; with no list named, only the ticking-off verbs count.
            if (rawList != null && !said && list == null) return null
            val whole = cleanTail(u.sliceOrig(m.groups[2]!!.range)).replace(ITEM_LEAD, "")
            val items = items(whole)
            if (items.isEmpty()) return null
            return PhoneIntent.ListRemove(items, list, said, whole, done = verb !in setOf("take", "remove", "delete", "drop"))
        }
        return null
    }

    private val LIST_READ = Regex(
        "^(?:$WHATS|read(?: me)?|show(?: me)?|tell me|check|go through|what's left)(?: (?:on|in))? (?:the |my |our )?(?:(.+?) )?list$",
    )

    private fun listRead(l: String): PhoneIntent? {
        val m = LIST_READ.matchEntire(l) ?: return null
        val name = m.groupValues[1].trim().ifEmpty { null }
        if (name != null && name in NOT_LISTS) return null
        return PhoneIntent.ListRead(name)
    }

    private val PRONOUNS = setOf("me", "us", "you", "him", "her", "them", "it", "everyone", "somebody", "someone")

    private fun text(u: Utterance): PhoneIntent? {
        val l = u.low
        val delimited = listOf(
            Regex("^(?:send |write )?(?:an? )?(?:text|sms|message|text message|whatsapp)(?: message)? (?:to )?(.+?) (?:saying|that says|that reads|which says|with the message|telling (?:him|her|them)|to say|and say|and tell (?:him|her|them))(?: that)? (.+)$"),
            Regex("^(?:text|message|sms) (.+?)\\s*[:,]\\s*(.+)$"),
            Regex("^send (.+?) (?:an? )?(?:text|message|sms|text message)(?: saying| that says| that reads| to say)?(?: that)? (.+)$"),
            Regex("^let (.+?) know(?: that)? (.+)$"),
            Regex("^tell (.+?)(?: that)? ((?:i|i'm|i'll|i've|i'd|we|we're|we'll|the|my|it|it's|i am|running|on|be|see).+)$"),
        )
        for (re in delimited) {
            val m = re.find(l) ?: continue
            val whoRange = m.groups[1]!!.range
            val bodyRange = m.groups[2]!!.range
            val who = stripMy(cleanTail(u.sliceOrig(whoRange)))
            if (who.lowercase() in PRONOUNS || who.isBlank()) return null
            val body = u.sliceOrig(bodyRange).trim()
            if (body.isBlank()) return PhoneIntent.Clarify("What should the message to $who say?")
            return PhoneIntent.Text(who, capitalizeFirst(body))
        }
        val bare = Regex("^(?:text|sms|message|send (?:an? )?(?:text|message) to) (.+)$").find(l) ?: return null
        val restRange = bare.groups[1]!!.range
        val restOrig = u.sliceOrig(restRange)
        val words = restOrig.split(" ").filter { it.isNotBlank() }
        val first = if (words.firstOrNull()?.lowercase() == "my") 2 else 1
        if (words.size <= first) {
            val who = stripMy(cleanTail(restOrig))
            if (who.lowercase() in PRONOUNS) return null
            return PhoneIntent.Clarify("What should the message to $who say?")
        }
        val splits = (first..minOf(first + 2, words.size - 1)).map { k ->
            stripMy(words.take(k).joinToString(" ")) to capitalizeFirst(words.drop(k).joinToString(" "))
        }
        val (who, body) = splits.first()
        if (who.lowercase() in PRONOUNS) return null
        return PhoneIntent.Text(who, body, splits.drop(1))
    }

    private fun call(u: Utterance): PhoneIntent? {
        val l = u.low
        if (Regex("^call me\\b").containsMatchIn(l)) return null
        val patterns = listOf(
            Regex("^(?:call|phone|ring|dial|facetime|video call|ring up|call up)\\s+(.+)$"),
            Regex("^give (.+?) (?:a )?(?:call|ring|bell)\\b"),
            Regex("^(?:make|place|start) (?:a )?(?:phone |video )?call (?:to|with) (.+)$"),
        )
        for (re in patterns) {
            val m = re.find(l) ?: continue
            var who = cleanTail(u.sliceOrig(m.groups[1]!!.range))
            who = who.replace(Regex("(?i)\\s+(?:on|using|via|with) (?:the )?(?:speaker ?(?:phone)?|video|whatsapp)$"), "")
            who = who.replace(Regex("(?i)\\s+(?:on|at) (?:his|her|their|the) (?:mobile|cell|work|home|office)(?: phone| number)?$"), "")
            who = who.replace(Regex("(?i)\\s+back$"), "")
            who = stripMy(who.trim())
            if (who.isBlank()) return PhoneIntent.Clarify("Who should I call?")
            if (who.lowercase() in PRONOUNS) return null
            return PhoneIntent.Call(who)
        }
        return null
    }

    private fun media(l: String): PhoneIntent? {
        val volUp = Regex("\\b(?:volume up|turn (?:it|the volume|the music|this) up|louder|raise the volume|increase the volume|crank it up)\\b")
        val volDown = Regex("\\b(?:volume down|turn (?:it|the volume|the music|this) down|quieter|lower the volume|decrease the volume|softer)\\b")
        if (volUp.containsMatchIn(l)) return PhoneIntent.Media(MediaAction.VOLUME_UP)
        if (volDown.containsMatchIn(l)) return PhoneIntent.Media(MediaAction.VOLUME_DOWN)
        if (Regex("^(?:mute|unmute)(?: (?:the )?(?:sound|volume|audio|media|music))?$").containsMatchIn(l)) return PhoneIntent.Media(MediaAction.MUTE)
        if (Regex("^(?:next|skip)(?: (?:this|the|a))?(?: (?:song|track|one))?$|\\b(?:next|skip (?:this|the)) (?:song|track)\\b|^play (?:the )?next (?:song|track)").containsMatchIn(l)) {
            return PhoneIntent.Media(MediaAction.NEXT)
        }
        if (Regex("^(?:previous|prev|go back|back)(?: (?:a|one|the))?(?: (?:song|track))?$|\\b(?:previous|last) (?:song|track)\\b|^play (?:the )?(?:previous|last) (?:song|track)").containsMatchIn(l)) {
            return PhoneIntent.Media(MediaAction.PREVIOUS)
        }
        if (Regex("^(?:pause|stop)(?: (?:the|my|this))?(?: (?:music|song|track|playback|audio|podcast|video|it|this))?$").containsMatchIn(l)) {
            return PhoneIntent.Media(MediaAction.PAUSE)
        }
        if (Regex("^(?:play|resume|unpause|continue|keep playing)(?: (?:the|my|some))?(?: (?:music|song|track|playback|audio|podcast|it))?(?: again)?$").containsMatchIn(l)) {
            return PhoneIntent.Media(MediaAction.PLAY)
        }
        return null
    }

    private fun openApp(u: Utterance): PhoneIntent? {
        val m = Regex("^(?:open|launch|start|run|load|bring up|pull up|open up|fire up|switch to|go to|take me to|show me)\\s+(.+)$").find(u.low)
            ?: return if (Regex("^(?:open|launch|start)$").matches(u.low)) PhoneIntent.Clarify("Which app should I open?") else null
        var name = cleanTail(u.sliceOrig(m.groups[1]!!.range))
        name = name.replace(Regex("(?i)^(?:the|my|up)\\s+"), "")
        name = name.replace(Regex("(?i)\\s+(?:app|application)$"), "").trim()
        if (name.isBlank()) return PhoneIntent.Clarify("Which app should I open?")
        return PhoneIntent.OpenApp(name)
    }

    private fun stripMy(s: String): String = s.replace(Regex("(?i)^(?:my|our)\\s+"), "").trim()

    private fun capitalizeFirst(s: String): String =
        s.trim().replaceFirstChar { if (it.isLowerCase()) it.titlecase(Locale.getDefault()) else it.toString() }
}
