package dev.jarvis.app.offline

import dev.jarvis.app.net.UserList
import dev.jarvis.app.net.UserListItem

/** Finds the list and the items a spoken list request means. Pure. */
object ListWords {
    sealed interface Target {
        data class One(val list: UserList) : Target
        data class Ask(val question: String) : Target
        data object None : Target
    }

    /** Shopping and groceries are the same list to most people. */
    private val SAME = listOf(setOf("shopping", "groceries", "grocery", "food shopping", "supermarket"))

    private fun key(s: String): String = Fuzzy.normalize(s).removeSuffix(" list").trim()

    /**
     * [name] null ("the list"): the only list, else ask which. A name: that list (exact, singular/plural, the
     * shopping/groceries pair, or a close match).
     */
    fun target(name: String?, lists: List<UserList>): Target {
        if (lists.isEmpty()) return Target.None
        if (name == null) {
            return if (lists.size == 1) Target.One(lists[0]) else Target.Ask("Which list: ${or(lists.map { it.name })}?")
        }
        val q = key(name)
        lists.firstOrNull { key(it.name) == q }?.let { return Target.One(it) }
        lists.firstOrNull { key(it.name).removeSuffix("s") == q.removeSuffix("s") }?.let { return Target.One(it) }
        SAME.firstOrNull { q in it }?.let { group -> lists.firstOrNull { key(it.name) in group }?.let { return Target.One(it) } }
        val best = Fuzzy.best(q, lists, minScore = 0.8) { key(it.name) } ?: return Target.None
        return Target.One(best.first)
    }

    /** The open item [said] means on [list] (null when it isn't there). */
    fun item(said: String, list: UserList, includeDone: Boolean = false): UserListItem? {
        val pool = list.items.filter { includeDone || !it.done }
        val q = Fuzzy.normalize(said)
        pool.firstOrNull { Fuzzy.normalize(it.text) == q }?.let { return it }
        pool.firstOrNull { Fuzzy.normalize(it.text).removeSuffix("s") == q.removeSuffix("s") }?.let { return it }
        return Fuzzy.best(said, pool, minScore = 0.85) { it.text }?.first
    }

    /** "milk", "milk and eggs", "milk, eggs and bread". */
    fun and(items: List<String>): String = when (items.size) {
        0 -> ""
        1 -> items[0]
        else -> items.dropLast(1).joinToString(", ") + " and " + items.last()
    }

    private fun or(items: List<String>): String = when (items.size) {
        0 -> ""
        1 -> items[0]
        else -> items.dropLast(1).joinToString(", ") + " or " + items.last()
    }
}
