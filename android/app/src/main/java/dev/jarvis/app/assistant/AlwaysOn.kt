package dev.jarvis.app.assistant

/**
 * Always-on listening on the phone (1.15): while it's on and the app is open on screen, every utterance the phone's
 * recognizer hears is judged here and, if it looks meant for Argus, sent as a voice turn, as if the mic had been
 * tapped. A port of the desktop's pure checks (core/src/voice/alwayson.ts and the two helpers it uses from
 * core/src/voice/text.ts); keep them in step. The test table (AlwaysOnTest) is the desktop's.
 */
object AlwaysOn {
    /** Within this long of Argus speaking or being spoken to, a conversation is going on (more is taken). */
    const val RECENT_MS = 10_000L
    /** …and only within this long of the last utterance clearly meant for Argus. */
    const val CHAIN_MS = 60_000L
    /** What was said to and by Argus this recently is the topic an utterance may continue. */
    const val TOPIC_MS = 3 * 60_000L
    /** Speech this soon after Argus stopped speaking is the room's echo of it: the mic opens only after. */
    const val ECHO_TAIL_MS = 600L

    data class Context(
        /** The assistant's name was heard in the utterance. */
        val named: Boolean = false,
        /** Something waits on a short answer or a control word (a spoken question just asked). */
        val allowLone: Boolean = false,
        /** A reply is under way: "stop", "cancel", "never mind" are taken. */
        val replying: Boolean = false,
        /** Argus answered, or was spoken to, a few seconds ago: a conversation is going on. */
        val recent: Boolean = false,
        /** What was said to and by Argus in the last few minutes. */
        val topic: List<String> = emptyList(),
    )

    data class Verdict(val take: Boolean, val why: String) {
        /** Taken because of what was said, not only because a conversation was going on. */
        val strong: Boolean get() = take && why != "conversation" && why != "same topic"
    }

    /** Lower-case words with letters, punctuation stripped (apostrophes kept). */
    fun plainWords(text: String): List<String> =
        text.lowercase()
            .replace(Regex("[’‘]"), "'")
            .replace(Regex("[^\\p{L}\\p{N}'\\s-]+"), " ")
            .split(Regex("[\\s-]+"))
            .map { it.replace(Regex("^'+|'+$"), "") }
            // By code point, as the desktop's \p{L} does: a letter outside the BMP is two chars, neither a letter alone.
            .filter { w -> w.codePoints().anyMatch(Character::isLetter) }

    private val MODE_FILLER = setOf("hey", "ok", "okay", "please", "now", "just", "sir", "thanks", "thank", "you", "can", "could", "would", "will", "so", "alright", "right")

    private val MODE_ON = listOf(
        "^(?:keep|stay|start|carry on|go on) listening(?: to me)?(?: all the time| for a while| from now on)?$",
        "^stay (?:on|awake|listening)$",
        "^(?:always|continuous|constant) (?:listening|listen)(?: mode)?(?: on)?$",
        "^listen (?:all the time|continuously|constantly|from now on)$",
        "^(?:turn|switch|put) (?:on )?always on(?: listening| mode)?(?: on)?$",
        "^(?:turn|switch) on (?:always|continuous) listening$",
        "^(?:turn|switch) (?:always|continuous) listening on$",
        "^(?:start|enter) (?:always on|continuous listening|always listening)(?: mode)?$",
        "^always on(?: mode| listening)?(?: on)?$",
        "^don't stop listening$",
    ).map(::Regex)

    private val MODE_OFF = listOf(
        "^stop listening(?: to me)?(?: all the time| now| for now| for a while)?$",
        "^(?:go|go back|you can go) to sleep$",
        "^(?:sleep|sleep mode)$",
        "^(?:turn|switch) off always on(?: listening| mode)?$",
        "^(?:turn|switch) (?:always on|always listening|continuous listening)(?: mode)? off$",
        "^(?:turn|switch) off (?:always|continuous) listening$",
        "^(?:stop|end|exit|leave) (?:always on|always listening|continuous listening)(?: mode)?$",
        "^you can stop listening$",
        "^that's enough listening$",
    ).map(::Regex)

    enum class Mode { ON, OFF }

    /**
     * "Keep listening" / "stay on" turns always-on listening on; "stop listening" / "go to sleep" turns it off. The
     * whole utterance has to be the command (give or take "please" and the name).
     */
    fun command(text: String, name: String? = null): Mode? {
        val nm = HashSet<String>().apply {
            add("argus")
            add("jarvis") // its name before 1.20, still said out of habit
            name?.let { addAll(plainWords(it)) }
        }
        val ws = plainWords(text.replace(Regex("always-on", RegexOption.IGNORE_CASE), "always on")).filter { it !in nm }
        var a = 0
        var b = ws.size
        while (a < b && ws[a] in MODE_FILLER) a++
        while (b > a && ws[b - 1] in MODE_FILLER) b--
        val t = ws.subList(a, b).joinToString(" ").replace(Regex("\\bthats\\b"), "that's").replace(Regex("\\bdont\\b"), "don't")
        if (t.isEmpty()) return null
        if (MODE_ON.any { it.containsMatchIn(t) }) return Mode.ON
        if (MODE_OFF.any { it.containsMatchIn(t) }) return Mode.OFF
        return null
    }

    private val FILLER_WORDS = setOf("um", "uh", "er", "erm", "uhm", "hmm", "hm", "mm", "mmm", "mhm", "huh", "ah", "oh", "ooh", "eh", "yeah", "yep", "yes", "no", "ok", "okay", "so", "well", "like", "the", "a", "and", "i", "you")

    private val CONTROL_ONLY = Regex("^(?:stop|cancel|never ?mind|pause|resume|continue|next|skip|back|go back|faster|slower|louder|quieter|yes|yeah|yep|yes please|no|nope|no thanks|sure|okay|ok|wait|hold on|enough|quiet|shush|stop it|stop that)$")

    private val STOP_WORDS = Regex("^(?:stop|cancel|never ?mind|stop it|stop that)$")

    private val QUESTION_START = setOf(
        "what", "what's", "whats", "when", "when's", "where", "where's", "who", "who's", "whom", "whose", "why", "how", "how's", "which",
        "can", "could", "would", "will", "won't", "is", "isn't", "are", "aren't", "am", "do", "does", "doesn't", "did", "didn't", "should",
        "shall", "may", "might", "have", "has", "hasn't", "haven't", "any", "anything",
    )

    private val REQUEST_START = setOf(
        "turn", "switch", "set", "start", "stop", "pause", "resume", "play", "open", "close", "show", "tell", "give", "find", "search",
        "look", "check", "remind", "call", "text", "message", "email", "send", "reply", "add", "put", "make", "create", "write", "read",
        "book", "schedule", "cancel", "move", "delete", "remove", "clear", "save", "note", "remember", "forget", "list", "summarize",
        "summarise", "explain", "define", "translate", "convert", "calculate", "compare", "describe", "help", "get", "go", "take", "skip",
        "repeat", "say", "spell", "dim", "brighten", "lower", "raise", "increase", "decrease", "mute", "unmute", "wake", "run", "launch",
        "install", "update", "fix", "draft", "plan", "order", "buy", "track", "watch", "analyze", "analyse", "brief", "let's", "lets",
        "let", "keep", "try", "use", "change", "rename", "pick", "choose", "recommend", "suggest", "share", "copy", "print", "record",
        "navigate", "ask", "answer", "finish", "don't", "please",
    )

    private val LEAD_IN = setOf("okay", "ok", "alright", "right", "so", "and", "also", "then", "actually", "oh", "now", "quick", "quickly", "um", "uh", "hey", "well", "but")

    private val WANT = Regex(
        "^(?:i|we) (?:need|want|wanna|would like|wonder|was wondering|have to|forgot|can't remember|don't know|don't remember)\\b|^(?:i'd|we'd) (?:like|love)\\b|^(?:i'm|we're) (?:looking for|trying to|wondering|thinking about|going to need)\\b|^(?:remind|show|tell|give|help|let) me\\b|^(?:how|what) about\\b",
    )

    private val ASSISTANT_WORDS = setOf(
        "weather", "forecast", "temperature", "timer", "alarm", "alarms", "reminder", "reminders", "calendar", "schedule", "meeting",
        "meetings", "appointment", "email", "emails", "inbox", "news", "headlines", "briefing", "music", "song", "playlist", "volume",
        "stock", "stocks", "shopping", "groceries", "notes", "translate", "spell", "o'clock", "pc", "computer", "screen", "browser",
        "download", "battery", "phone", "texts", "traffic", "directions", "nearby",
    )

    private val STOP = setOf(
        "that", "this", "with", "from", "have", "what", "when", "where", "which", "there", "their", "they", "them", "then", "than", "about",
        "would", "could", "should", "your", "yours", "just", "like", "will", "been", "were", "it's", "that's", "there's", "here", "some",
        "into", "onto", "over", "also", "very", "really", "much", "more", "most", "only", "well", "know", "think", "going", "want", "need",
        "make", "made", "does", "doing", "done", "said", "says", "sure", "okay", "yeah", "right", "thing", "things", "something", "anything",
        "good", "great", "time", "today", "people", "because", "these", "those", "first", "after", "before", "still", "even", "back",
    )

    private val QUESTION_MARK = Regex("\\?[\"'”’)]*\\s*$")

    /**
     * Is this utterance, heard without a tap, meant for Argus? No model is asked; it leans towards taking. Taken: the
     * name; the mode commands; "say that again"; anything while a conversation is going on; a question; a request; a
     * short line naming something an assistant is asked about; words shared with the last exchange. Dropped: fillers
     * and recognizer noise, a closing "thanks", a lone word with nothing waiting on one, other statements.
     */
    fun verdict(text: String, ctx: Context): Verdict {
        val words = plainWords(text)
        if (words.isEmpty()) return Verdict(false, "empty")
        val joined = words.joinToString(" ")
        if (ctx.allowLone && CONTROL_ONLY.matches(joined)) return Verdict(true, "control")
        if (ctx.replying && STOP_WORDS.matches(joined)) return Verdict(true, "stop")
        if (words.all { it in FILLER_WORDS }) return Verdict(false, "filler")
        if (words.size >= 4 && words.toSet().size.toDouble() / words.size < 0.34) return Verdict(false, "garbled")
        if (ctx.named) return Verdict(true, "name")
        if (command(text) != null) return Verdict(true, "mode")
        if (isRepeatRequest(text)) return Verdict(true, "repeat")
        if (CONTROL_ONLY.matches(joined)) return Verdict(false, "control word, nothing to control")
        if (isClosingWord(text)) return Verdict(false, "closing")
        if (words.size < 2) return Verdict(false, "one word")
        if (ctx.recent) return Verdict(true, "conversation")
        var i = 0
        while (i < words.size - 1 && words[i] in LEAD_IN) i++
        val first = words[i]
        val rest = words.subList(i, words.size).joinToString(" ")
        if (QUESTION_MARK.containsMatchIn(text.trim()) || first in QUESTION_START) return Verdict(true, "question")
        if (first in REQUEST_START || WANT.containsMatchIn(rest)) return Verdict(true, "request")
        if (words.size <= 8 && words.any { it in ASSISTANT_WORDS }) return Verdict(true, "assistant topic")
        val topic = ctx.topic.flatMap { plainWords(it) }.filter { it.length >= 4 && it !in STOP }.toSet()
        if (topic.isNotEmpty() && words.any { it.length >= 4 && it !in STOP && it in topic }) return Verdict(true, "same topic")
        return Verdict(false, "statement")
    }

    /** The assistant's name (or "Argus") is one of the words. */
    fun named(text: String, name: String?): Boolean {
        val names = HashSet<String>().apply {
            add("argus")
            add("jarvis") // its name before 1.20, still said out of habit
            name?.let { n -> plainWords(n).firstOrNull()?.let { add(it) } }
        }
        return plainWords(text).any { it in names }
    }

    /**
     * The context the phone judges an utterance in. [lastSpokeAt]: Argus last finished speaking; [lastTakenAt]: the
     * last utterance taken (or a tap-to-talk); [lastStrongAt]: the last one clearly meant for Argus.
     */
    fun context(
        text: String,
        now: Long,
        name: String?,
        lastSpokeAt: Long,
        lastTakenAt: Long,
        lastStrongAt: Long,
        askedQuestion: Boolean,
        topic: List<String>,
    ): Context {
        val recent = now - maxOf(lastSpokeAt, lastTakenAt) < RECENT_MS && now - lastStrongAt < CHAIN_MS
        return Context(
            named = named(text, name),
            allowLone = askedQuestion && now - lastSpokeAt < RECENT_MS,
            recent = recent,
            topic = if (now - lastStrongAt < TOPIC_MS) topic else emptyList(),
        )
    }

    // ───────────────────────────── from core/src/voice/text.ts ─────────────────────────────

    private val REPEAT = listOf(
        "^(?:(?:can|could|would|will) you )?(?:please )?(?:say|repeat) (?:that|it|this|what you said)(?: again| once more| one more time)?$",
        "^(?:please )?repeat(?: yourself| that| it)?(?: again)?$",
        "^say (?:that |it )?again$",
        "^come again$",
        "^pardon(?: me)?$",
        "^what (?:did|was it) you (?:just )?said?$",
        "^what did you (?:just )?say$",
        "^i (?:didn't|did not|couldn't|could not) (?:catch|hear) (?:that|it|you|what you said)$",
        "^(?:didn't|did not) (?:catch|hear) (?:that|it|you)$",
        "^one more time$",
    ).map(::Regex)

    /** "Say that again", "repeat that", "pardon?", with the usual filler around it. */
    fun isRepeatRequest(text: String, name: String = "Argus"): Boolean {
        val nm = name.lowercase().replace(Regex("[^\\p{L}\\p{N}' ]+"), " ").trim()
        var t = " " + text.lowercase().replace(Regex("[^\\p{L}\\p{N}' ]+"), " ").replace(Regex("\\s+"), " ").trim() + " "
        val filler = mutableListOf("hey", "ok", "okay", "oh", "um", "uh", "er", "erm", "so", "sorry", "please", "sir", "madam", "mate", "for me", "again please")
        // The name, and the app's names old and new: "pardon, Jarvis" is still said out of habit after a rename.
        for (n in listOf(nm, "argus", "jarvis")) if (n.isNotEmpty() && n !in filler) filler += n
        var changed = true
        while (changed) {
            changed = false
            for (f in filler) {
                if (t.startsWith(" $f ") && t.trim() != f && !(f == "please" || f == "again please")) {
                    t = t.substring(f.length + 1)
                    changed = true
                }
                if (t.endsWith(" $f ") && t.trim() != f && f != "again please") {
                    t = t.substring(0, t.length - (f.length + 1))
                    changed = true
                }
            }
        }
        t = t.trim().replace(Regex("^please "), "")
        return REPEAT.any { it.containsMatchIn(t) }
    }

    private val CLOSING_A = Regex(
        "^(?:(?:ok|okay|alright|all right|right|great|perfect|cool|nice|lovely|brilliant|awesome|good|sounds good|got it|cheers|ta)\\s*)*(?:(?:thanks|thank you|thank you very much|thanks a lot|thanks so much|cheers)(?: (?:argus|jarvis|mate|sir|buddy))?)?(?: (?:that's all|that's it|that'll be all|nothing else|i'm good|i'm done|all good))?$",
    )
    private val CLOSING_B = Regex("^(?:no )?(?:that's all|that's it|that'll be all|nothing|nothing else|no thanks|no thank you|i'm good|i'm done|all good|never mind|nevermind)(?: thanks| thank you)?$")

    /** "Thanks", "okay great", "that's all": a close, not a request. */
    fun isClosingWord(text: String): Boolean {
        val t = text.lowercase().replace(Regex("[^\\p{L}\\p{N}'\\s]+"), " ").replace(Regex("\\s+"), " ").trim()
        if (t.isEmpty() || t.split(" ").size > 5) return false
        return CLOSING_A.containsMatchIn(t) || CLOSING_B.containsMatchIn(t)
    }
}
