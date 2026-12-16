package dev.jarvis.app.assistant

/** Pure helpers for conversation search. */
object SearchText {
    /** Wait this long after the last keystroke before asking the PC. */
    const val DEBOUNCE_MS = 300L

    /** A PC without the method answers "Unknown method: conversations.search". */
    fun isUnknownMethod(message: String?): Boolean = message.orEmpty().startsWith("Unknown method")

    /** The query to send, or null when there's nothing worth searching for. */
    fun normalize(raw: String): String? = raw.trim().replace(Regex("\\s+"), " ").take(200).takeIf { it.any(Char::isLetterOrDigit) }

    /** The highlight ranges as safe, sorted, non-overlapping [start, end) pairs within [length]. */
    fun ranges(raw: List<List<Int>>, length: Int): List<IntRange> {
        val clean = raw.mapNotNull { r ->
            if (r.size < 2) return@mapNotNull null
            val s = r[0].coerceIn(0, length)
            val e = r[1].coerceIn(0, length)
            if (e > s) s until e else null
        }.sortedBy { it.first }
        val out = ArrayList<IntRange>()
        for (r in clean) {
            val last = out.lastOrNull()
            if (last != null && r.first <= last.last + 1) {
                out[out.size - 1] = last.first..maxOf(last.last, r.last)
            } else {
                out += r
            }
        }
        return out
    }
}
