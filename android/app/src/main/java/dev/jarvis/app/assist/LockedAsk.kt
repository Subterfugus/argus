package dev.jarvis.app.assist

/**
 * What may be asked while the phone is still locked (the Assist sheet over the lock screen).
 *
 * Whoever holds a locked phone can talk to it, and a paired phone counts as the PC (Settings → Autonomy → "Treat my
 * phone like this PC"). Only a few everyday shapes go straight through: the lights, alarms and timers, timed
 * reminders, saving where you parked, the time, the date and the weather. This is only the first filter: the request
 * goes with chat.send `locked`, and the PC itself runs nothing else for it (core/src/locked.ts). Anything else, and
 * anything that names a riskier thing (files, messages, money, the PC, sign-ins, calls…) even inside an allowed shape,
 * waits until the phone is unlocked and is then sent as it was said.
 */
object LockedAsk {
    /** A longer request is more than a quick action; it waits for the unlock. */
    const val MAX_WORDS = 18

    private val ALLOWED = listOf(
        // Lights: "turn the lights off", "lights on", "dim the bedroom light", "set the lights to 30%".
        Regex("\\b(?:lights?|lamps?|bulbs?)\\b"),
        // Alarms and timers.
        Regex("\\b(?:alarms?|timers?|snooze)\\b"),
        Regex("\\bwake me\\b"),
        // Reminders (a time only on the PC; "call me at…" waits for the unlock: the PC won't set up a call while locked).
        Regex("\\bremind me\\b"),
        // Saving where you parked (not "where did I park": that says where the car is).
        Regex("\\bi(?: just)? parked\\b"),
        Regex("\\b(?:save|remember) (?:where i parked|my parking|my parking spot)\\b"),
        // Time, date, weather.
        Regex("\\bwhat(?:'s| is) the time\\b|\\bwhat time is it\\b"),
        Regex("\\bwhat(?:'s| is) (?:the date|today'?s date)\\b|\\bwhat day is it\\b"),
        Regex("\\b(?:weather|temperature|forecast)\\b|\\bgoing to rain\\b|\\bis it (?:cold|hot|raining|snowing)\\b"),
        // Stopping or closing what's under way.
        Regex("^(?:stop|cancel|never ?mind|that'?s all|thanks|thank you|no|yes|ok|okay)$"),
    )

    /** Words that make any request wait for the unlock, whatever shape it has. */
    private val RISKY = Regex(
        "\\b(?:" + listOf(
            "delete", "erase", "wipe", "format", "remove all", "uninstall", "install", "update",
            "run", "execute", "powershell", "command", "script", "terminal", "shell", "code",
            "passwords?", "passcode", "pin", "log ?in", "sign ?in", "log me", "sign me", "accounts?", "vault",
            "bank", "pay", "payment", "buy", "order", "purchase", "transfer", "money", "cards?", "venmo", "paypal",
            "send", "email", "e-?mails?", "texts?", "messages?", "sms", "post", "tweet", "share", "forward", "reply",
            "dial", "call", "calls", "ring me", "phone me",
            "unlock", "lock", "files?", "folders?", "documents?", "photos?", "pictures?", "camera", "screenshot",
            "download", "upload", "browser", "chrome", "websites?", "open", "screen", "computer", "pc", "laptop",
            "desktop", "shut ?down", "restart", "reboot", "sleep", "settings?", "autonomy",
            "read", "contacts?", "calendar", "notes?", "memor(?:y|ies)", "where am i", "location", "address",
            "where did i park", "where(?:'s| is) my car", "agents?", "research",
        ).joinToString("|") + ")\\b",
    )

    // The app's name, old or new ("Jarvis" is still said out of habit), said first or last.
    private val LEAD = Regex("^(?:(?:hey|ok|okay|hi)\\s+)?(?:(?:argus|jarvis)\\s*[,.!]?\\s*)?")
    private val TAIL = Regex("\\s+(?:argus|jarvis)$")
    private val POLITE = Regex("^(?:please\\s+|can you\\s+|could you\\s+|would you\\s+)+")

    /**
     * True when [text] may go to the PC (or be answered on the phone) while the phone is locked. [name] is the
     * persona's name, said first like "Friday, lights off".
     */
    fun allowed(text: String, name: String? = null): Boolean {
        var t = text.lowercase().replace('’', '\'').replace(Regex("[^a-z0-9'%:\\- ]"), " ").replace(Regex("\\s+"), " ").trim()
        name?.lowercase()?.trim()?.takeIf { it.isNotEmpty() && it != "argus" }?.let { n ->
            t = t.replace(Regex("^(?:(?:hey|ok|okay|hi)\\s+)?" + Regex.escape(n) + "\\b\\s*"), "")
                .replace(Regex("\\s+" + Regex.escape(n) + "$"), "")
        }
        t = POLITE.replace(LEAD.replace(TAIL.replace(t, ""), ""), "").trim()
        if (t.isEmpty()) return false
        if (t.split(' ').size > MAX_WORDS) return false
        if (RISKY.containsMatchIn(t)) return false
        return ALLOWED.any { it.containsMatchIn(t) }
    }
}
