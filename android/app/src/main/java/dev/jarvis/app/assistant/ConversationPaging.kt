package dev.jarvis.app.assistant

import dev.jarvis.app.net.ConversationSummary

/**
 * Paging through conversations.list (newest first, `before` = updatedAt of the oldest chat seen so far).
 * Pure, so it can be unit tested.
 */
object ConversationPaging {
    const val PAGE = 100

    data class State(val list: List<ConversationSummary>, val cursor: Long?, val more: Boolean)

    /**
     * The newest page after a (re)connect. Older pages already loaded stay (and keep their cursor), so a chat
     * the user scrolled down to doesn't vanish when the PC reconnects.
     */
    fun firstPage(current: State, page: List<ConversationSummary>): State {
        val sorted = page.sortedByDescending { it.updatedAt }
        // A short page describes the entire PC, including deletion of its last chat while offline.
        if (sorted.size < PAGE) return State(sorted, sorted.lastOrNull()?.updatedAt, false)
        val oldest = sorted.last().updatedAt
        val ids = sorted.mapTo(HashSet()) { it.id }
        val older = current.list.filter { it.id !in ids && it.updatedAt < oldest }
        return if (older.isNotEmpty() && current.cursor != null) {
            State(sorted + older, current.cursor, current.more)
        } else {
            State(sorted, sorted.lastOrNull()?.updatedAt, sorted.size >= PAGE)
        }
    }

    /** An older page appended (chats already present, e.g. opened from a notification, aren't repeated). */
    fun nextPage(current: State, page: List<ConversationSummary>): State {
        val have = current.list.mapTo(HashSet()) { it.id }
        val list = (current.list + page.filter { it.id !in have }).sortedByDescending { it.updatedAt }
        val cursor = page.minOfOrNull { it.updatedAt } ?: current.cursor
        return State(list, cursor, page.size >= PAGE)
    }
}
