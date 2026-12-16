package dev.jarvis.app.assist

import dev.jarvis.app.assistant.Phase

/**
 * The Assist sheet gets out of the way after a quick action: opened from the side key, the tile, the widget or a
 * shortcut, asked one thing, given a short answer, it closes by itself a moment later. Anything that suggests the
 * owner wants to stay (touching the sheet, a long or visual answer, a card waiting, a question back, always-on,
 * a request still on its way, an offline answer offering "Send when PC is back") keeps it open.
 */
object QuickClose {
    /** After a spoken answer has been said. */
    const val AFTER_SPOKEN_MS = 2_000L
    /** After a written-only answer: time to read a line. */
    const val AFTER_WRITTEN_MS = 4_000L
    /** Longer answers are for reading: the sheet stays. */
    const val SHORT_CHARS = 220

    data class Snapshot(
        /** Opened by a quick entry (side key, tile, widget, shortcut, notification). */
        val quickEntry: Boolean,
        /** Something was asked since the sheet opened (it went to thinking). */
        val asked: Boolean,
        /** The owner touched the sheet: typed, scrolled, tapped. */
        val touched: Boolean,
        val phase: Phase,
        val alwaysOn: Boolean,
        /** A confirmation card, or a request waiting for the PC or for the unlock. */
        val waiting: Boolean,
        /** The latest answer: null while none came. */
        val replyText: String?,
        val replyError: Boolean = false,
        val replyHasVisual: Boolean = false,
        /** The answer offers "Send when PC is back". */
        val replyOffersHold: Boolean = false,
        /** The answer was spoken (shorter wait). */
        val spoken: Boolean = false,
    )

    /** How long to wait before closing, or null to stay open. */
    fun delayMs(s: Snapshot): Long? {
        if (!s.quickEntry || !s.asked || s.touched || s.alwaysOn || s.waiting) return null
        if (s.phase != Phase.IDLE) return null
        val text = s.replyText ?: return null
        if (s.replyError || s.replyHasVisual || s.replyOffersHold) return null
        if (text.isBlank() || text.length > SHORT_CHARS) return null
        // An answer that asks something back wants an answer, even if the follow-up listen has ended.
        if (text.trimEnd().endsWith("?")) return null
        return if (s.spoken) AFTER_SPOKEN_MS else AFTER_WRITTEN_MS
    }
}
