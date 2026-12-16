package dev.jarvis.app.assistant

/**
 * Which cached chats the phone lets go when it holds more than [max]: the least recently used first, never one
 * that is [pinned] (the open chat, the phone's own thread, or one holding messages only the phone has). Pure.
 */
class ThreadLru(private val max: Int = MAX) {
    private val order = LinkedHashMap<String, Unit>(32, 0.75f, true)

    @Synchronized
    fun touch(id: String) {
        order[id] = Unit
    }

    @Synchronized
    fun forget(id: String) {
        order.remove(id)
    }

    /** The ids to drop from [present] (least recently used first) so at most [max] stay. */
    @Synchronized
    fun victims(present: Set<String>, pinned: (String) -> Boolean): List<String> {
        order.keys.retainAll(present)
        var extra = present.size - max
        if (extra <= 0) return emptyList()
        // Chats never touched through here count as the oldest.
        val oldestFirst = present.filter { !order.containsKey(it) } + order.keys
        val out = ArrayList<String>()
        for (id in oldestFirst) {
            if (extra <= 0) break
            if (pinned(id)) continue
            out += id
            extra--
        }
        return out
    }

    companion object {
        const val MAX = 24
    }
}
