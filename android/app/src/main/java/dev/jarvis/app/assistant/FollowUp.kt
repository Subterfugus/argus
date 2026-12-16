package dev.jarvis.app.assistant

/**
 * Listening again after a spoken reply that asks something, like the desktop's follow-up (core/src/chat.ts: a voice
 * reply ending in "?" reopens the mic). The mic closes again on its own if nothing is said. Pure.
 */
object FollowUp {
    /** How long the mic waits for the user to start answering. */
    const val LISTEN_MS = 5_000L

    private val TRAILING = Regex("""[\s*_`"'”’)\]]+$""")

    /** The reply ends in a question (markdown emphasis, quotes and brackets after the "?" don't count). */
    fun wants(text: String): Boolean = text.replace(TRAILING, "").endsWith("?")
}
