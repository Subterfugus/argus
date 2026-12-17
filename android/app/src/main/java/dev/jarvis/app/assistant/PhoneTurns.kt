package dev.jarvis.app.assistant

import dev.jarvis.app.net.ChatMessage
import dev.jarvis.app.net.ConfirmRequest

/**
 * The turns this phone started (typed, spoken, shared, replied from a notification or sent from the outbox), so
 * their replies, and only theirs, can become notifications. Turns started on the PC are never in here. Pure.
 */
class OwnTurns(private val maxAgeMs: Long = MAX_AGE_MS) {
    data class Entry(
        val clientTurnId: String,
        val startedAt: Long,
        val conversationId: String? = null,
        val assistantMessageId: String? = null,
        /** The briefing: any assistant reply in [conversationId] finishes it (it has no message id up front). */
        val anyReply: Boolean = false,
        /** Sent by the outbox when the PC came back (the user may be looking at something else). */
        val fromOutbox: Boolean = false,
        val userText: String = "",
    )

    private val entries = LinkedHashMap<String, Entry>()

    @Synchronized
    fun started(clientTurnId: String, now: Long, userText: String = "", fromOutbox: Boolean = false) {
        prune(now)
        entries[clientTurnId] = Entry(clientTurnId, now, userText = userText, fromOutbox = fromOutbox)
    }

    /** The PC took it: from now on its reply is recognised by message id (or, [anyReply], by chat). */
    @Synchronized
    fun accepted(clientTurnId: String, conversationId: String, assistantMessageId: String?, now: Long, anyReply: Boolean = false) {
        val e = entries[clientTurnId] ?: Entry(clientTurnId, now)
        entries[clientTurnId] = e.copy(conversationId = conversationId, assistantMessageId = assistantMessageId, anyReply = anyReply || e.anyReply)
    }

    /** Cancelled, refused, or never left the phone. */
    @Synchronized
    fun dropped(clientTurnId: String) {
        entries.remove(clientTurnId)
    }

    /** A finished message: the turn it ends, removed, or null when it isn't one of this phone's. */
    @Synchronized
    fun finished(m: ChatMessage, now: Long): Entry? {
        if (m.role != "assistant") return null
        prune(now)
        val hit = entries.values.firstOrNull { it.assistantMessageId == m.id }
            ?: entries.values.firstOrNull { it.anyReply && it.conversationId == m.conversationId }
            ?: return null
        entries.remove(hit.clientTurnId)
        return hit
    }

    /** True while one of this phone's turns in [conversationId] is still being answered. */
    @Synchronized
    fun owns(conversationId: String, now: Long): Boolean {
        prune(now)
        return entries.values.any { it.conversationId == conversationId }
    }

    /** Turns the PC took whose replies haven't come yet (they can be looked for in their chats). */
    @Synchronized
    fun awaiting(now: Long): List<Entry> {
        prune(now)
        return entries.values.filter { it.conversationId != null && (it.assistantMessageId != null || it.anyReply) }
    }

    @Synchronized
    fun clear() = entries.clear()

    @Synchronized
    fun isEmpty(now: Long): Boolean {
        prune(now)
        return entries.isEmpty()
    }

    private fun prune(now: Long) {
        entries.values.removeAll { now - it.startedAt > maxAgeMs }
    }

    companion object {
        /** A reply that takes longer than this isn't waited for (the PC's watchdog gives up well before). */
        const val MAX_AGE_MS = 30 * 60_000L
    }
}

/** When a finished reply becomes a phone notification, and what it says. Pure. */
object ReplyNotices {
    /**
     * Only this phone's own turns. Normally only when no Argus screen is showing; a held message the outbox
     * sent is also announced in the app unless that chat is the one open.
     */
    fun shouldNotify(own: Boolean, foreground: Boolean, fromOutbox: Boolean, viewingThatChat: Boolean): Boolean =
        own && (!foreground || (fromOutbox && !viewingThatChat))

    /** The notification text: the reply as plain text (Markdown marks dropped), or the error. */
    fun body(m: ChatMessage, max: Int = 1_200): String {
        val text = plain(m.text).ifBlank { m.error?.let { "Couldn't answer: $it" }.orEmpty() }
        return if (text.length <= max) text else text.take(max - 1).trimEnd() + "…"
    }

    fun plain(md: String): String = md
        .replace(Regex("```[a-zA-Z0-9_-]*\\n?"), "")
        .replace(Regex("(?m)^\\s{0,3}#{1,6}\\s+"), "")
        .replace(Regex("(?m)^\\s*[-*+]\\s+"), "• ")
        .replace(Regex("\\*\\*|__|`"), "")
        .replace(Regex("\\[([^\\]]+)]\\(([^)]+)\\)"), "$1")
        .replace(Regex("\\n{3,}"), "\n\n")
        .trim()
}

/**
 * Which approval requests become notifications, and when. Requests from this phone's own turns (or for a phone
 * tool) are posted at once; one from a turn started on the PC only once it has waited [PC_TURN_DELAY_MS] unanswered
 * (the user is probably at the PC, which shows it too). Nothing is posted while an Argus screen shows the sheet. Pure.
 */
object ApprovalNotices {
    const val PC_TURN_DELAY_MS = 30_000L

    data class Plan(
        /** confirmId → delay before posting, for requests not yet posted or scheduled. */
        val schedule: Map<String, Long>,
        /** Posted or scheduled ones to take away (answered elsewhere, or expired). */
        val cancel: Set<String>,
    )

    /** How long to wait before posting it; null once it has expired. */
    fun delayMs(c: ConfirmRequest, ownTurn: Boolean, now: Long): Long? {
        if (c.expiresAt in 1..now) return null
        return if (ownTurn || c.toolName.startsWith("phone_")) 0L else PC_TURN_DELAY_MS
    }

    /**
     * [active]: posted or scheduled. Nothing new is scheduled while an Argus screen is up (it shows the sheet), but
     * one already posted stays until it's answered or expires.
     */
    fun plan(
        pending: Collection<ConfirmRequest>,
        active: Set<String>,
        foreground: Boolean,
        now: Long,
        ownTurn: (String) -> Boolean,
    ): Plan {
        val schedule = LinkedHashMap<String, Long>()
        val keep = HashSet<String>()
        for (c in pending) {
            val d = delayMs(c, ownTurn(c.conversationId), now) ?: continue
            keep += c.confirmId
            if (c.confirmId !in active && !foreground) schedule[c.confirmId] = d
        }
        return Plan(schedule, active - keep)
    }

    /** Only the PC may approve it (dangerous PC actions): the phone can only decline. */
    fun pcOnly(c: ConfirmRequest): Boolean = c.approveOn == "desktop"
}
