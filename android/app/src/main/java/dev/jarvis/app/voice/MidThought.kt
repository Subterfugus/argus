package dev.jarvis.app.voice

/**
 * Requests the recognizer cut off in the middle ("Set my alarm for", "Call me at 4 p.m. and tell me to", "Turn"):
 * the phone listens once or twice more and joins the pieces before anything is sent. The desktop's rule
 * (core voice/text.ts `endsMidThought`), with a few one-word starts added, since Android's recognizer ends a listen on
 * a short pause. A wrong guess costs one more listen; a missed one cuts the request. Pure, unit-tested.
 */
object MidThought {
    /** At most this many extra listens per request. */
    const val MAX_EXTRA = 2

    private val DANGLING_END = setOf(
        "and", "but", "or", "because", "cause", "to", "the", "a", "an", "of", "for", "with", "my", "your", "his", "her",
        "their", "our", "its", "if", "when", "about", "um", "uh", "er", "erm", "uhm", "hmm", "which", "from", "into", "at",
        "than", "that's", "what's", "where's", "plus",
    )

    /**
     * A request that's only its first word ("Turn", "Set") isn't one yet. Not here: words that are whole on their own
     * ("Cancel", "Play", "Please", "Stop"), which must go at once.
     */
    private val ALONE = setOf(
        "turn", "set", "call", "text", "remind", "wake", "switch", "put", "add", "start", "tell", "send", "make",
        "open", "can", "could", "would", "will", "what's", "whats", "how", "um", "uh", "er", "erm", "hmm",
    )

    /** [lone]: false when one word is a whole answer (Argus just asked something: "Text", "Will", "Start"). */
    fun endsMidThought(text: String, lone: Boolean = true): Boolean {
        val t = text.trim()
        if (t.isEmpty()) return false
        if (Regex("(,|…|\\.\\.\\.|\\s-|—)$").containsMatchIn(t)) return true
        // A question or an exclamation is complete. A full stop isn't proof: recognizers put one wherever audio stopped.
        if (Regex("[!?][\"'”’)]*$").containsMatchIn(t)) return false
        val words = t.lowercase().replace('’', '\'').replace(Regex("[^\\p{L}\\p{N}'\\s]+"), " ").trim().split(Regex("\\s+"))
        val last = words.lastOrNull().orEmpty()
        if (words.size < 2) return lone && last in ALONE
        return last in DANGLING_END
    }

    /** "Set my alarm for" + "6:45" → "Set my alarm for 6:45". A trailing ellipsis or dash goes; a comma stays. */
    fun join(before: String, after: String): String {
        val a = after.trim()
        val b = before.trim().replace(Regex("(?:…|\\.\\.\\.|\\s-|—|(?<![.\\s][a-zA-Z])\\.)$"), "").trimEnd()
        if (b.isEmpty()) return a
        if (a.isEmpty()) return b
        return "$b $a"
    }

    /**
     * One request heard over one or more listens. [final] gets each listen's text: the whole request to send, or null
     * while it still ends mid-thought and another listen is due. [shown] is what goes on screen meanwhile.
     */
    class Request {
        var heard: String = ""
            private set
        private var extra = 0

        val waiting: Boolean get() = heard.isNotEmpty()

        fun reset() {
            heard = ""
            extra = 0
        }

        /**
         * [mayWait]: false when the user ended the listen themselves (tapped stop): take it as it is. [lone]: a lone
         * first word may be unfinished (false while answering a question Argus asked).
         */
        fun final(text: String, mayWait: Boolean = true, lone: Boolean = true): String? {
            val whole = join(heard, text)
            if (mayWait && extra < MAX_EXTRA && endsMidThought(whole, lone)) {
                heard = whole
                extra++
                return null
            }
            reset()
            return whole
        }

        fun shown(partial: String): String = join(heard, partial)

        /** The extra listen heard nothing: what was said before, as it is (empty = nothing). */
        fun silence(): String = heard.also { reset() }
    }
}
